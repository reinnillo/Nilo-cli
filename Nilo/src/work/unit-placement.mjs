import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { sha256, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths } from "#core/paths";

/**
 * Ubicación semántica de una unit dentro de su iniciativa.
 *
 * El modelo —Initiative, Phase, Session, Block, Unit— existía en
 * `initiative-plan.schema.json` desde 2.2.0, pero nada obligaba a poblarlo. El
 * planner creaba units por tres caminos y ninguno le pedía la ubicación:
 *
 *   1. `work:add` sin `--initiative` las mandaba a `UNASSIGNED`, sin
 *      `initiative.json` siquiera; el índice les inventaba "Sin fase asignada".
 *   2. `work:add --initiative X` fabricaba un árbol de relleno —"Planificación
 *      inicial" / "Trabajo inicial" / "Units sin clasificar"— y apilaba toda
 *      unit posterior en `phases[0].sessions[0].blocks[0]`.
 *   3. No había forma de declarar fase, sesión y bloque al crear la unit: la
 *      única vía era reescribir el manifiesto entero después.
 *
 * El resultado era un modelo nominalmente presente y semánticamente vacío. Un
 * prompt no lo arregla: los prompts son advisory y el planner los interpreta.
 * Lo vinculante es esto.
 *
 * ## Los ids de relleno son el marcador
 *
 * Saber si una unit está ubicada de verdad tiene que derivarse de los datos que
 * ya existen, sin migrar nada ni añadir campos a un schema cerrado. Los nodos
 * que el arranque fabricaba tienen ids con forma propia
 * —`<INITIATIVE>-PHASE`, `<INITIATIVE>-SESSION`, `<INITIATIVE>-BLOCK`, y su
 * variante `PHASE-<hash>` para ids largos—, así que esa forma *es* la marca.
 * Para que la marca no sea ambigua, una ubicación explícita no puede reutilizar
 * esos ids: si un nodo lleva un id de relleno es porque nadie lo eligió.
 */

const NODE_ID = /^[A-Z0-9][A-Z0-9._-]{2,79}$/;
const KINDS = Object.freeze(["phase", "session", "block"]);
const CHILDREN = Object.freeze({ phase: "sessions", session: "blocks", block: "units" });
export const UNPLACED_INITIATIVE = "UNASSIGNED";

export function generatedNodeId(prefix, value) {
  const direct = `${value}-${prefix}`;
  return direct.length <= 80 ? direct : `${prefix}-${sha256(value).slice(0, 16).toUpperCase()}`;
}

/** ¿Este id lo eligió alguien, o lo fabricó el arranque? */
export function isGeneratedNodeId(id, kind, initiativeId) {
  const prefix = kind.toUpperCase();
  return id === generatedNodeId(prefix, initiativeId) || new RegExp(`^${prefix}-[A-F0-9]{16}$`).test(String(id));
}

/**
 * Normaliza `--phase/--phase-title` y sus hermanos en una ubicación, o `null`
 * cuando el planner no declaró ninguna.
 *
 * Fallar aquí, antes de tocar disco, es lo que impide una unit persistida con
 * media ubicación: o vienen los tres niveles o no viene ninguno.
 */
export function normalizePlacement({ phase, phaseTitle, session, sessionTitle, block, blockTitle } = {}, initiativeId = null) {
  const raw = { phase: { id: phase, title: phaseTitle }, session: { id: session, title: sessionTitle }, block: { id: block, title: blockTitle } };
  const declared = KINDS.filter((kind) => raw[kind].id !== undefined && raw[kind].id !== null);
  if (!declared.length) return null;
  if (declared.length !== KINDS.length) {
    throw new Error(`UNIT-PLACEMENT-INCOMPLETE: una ubicación declara fase, sesión y bloque; faltan ${KINDS.filter((kind) => !declared.includes(kind)).join(", ")}`);
  }
  const placement = {};
  for (const kind of KINDS) {
    const { id, title } = raw[kind];
    if (!NODE_ID.test(String(id))) throw new Error(`UNIT-PLACEMENT-INVALID-ID: ${kind} debe ser un ID en MAYÚSCULAS de 3 a 80 caracteres, recibido: ${id}`);
    if (initiativeId && isGeneratedNodeId(id, kind, initiativeId)) {
      throw new Error(`UNIT-PLACEMENT-RESERVED-ID: ${id} es un id de relleno reservado; elige un id que describa la ${kind}`);
    }
    if (title !== undefined && title !== null && String(title).trim().length < 3) {
      throw new Error(`UNIT-PLACEMENT-INVALID-TITLE: el título de ${kind} necesita al menos 3 caracteres`);
    }
    placement[kind] = { id: String(id), title: title === undefined || title === null ? null : String(title).trim() };
  }
  return placement;
}

function findOrCreate(parent, plural, node, kind) {
  const children = Array.isArray(parent[plural]) ? parent[plural] : (parent[plural] = []);
  const existing = children.find((entry) => entry.id === node.id);
  if (existing) {
    // Un título nuevo sobre un nodo existente sería un renombrado silencioso, y
    // renombrar la estructura del plan es trabajo de `work:plan:write`.
    if (node.title && existing.title !== node.title) {
      throw new Error(`UNIT-PLACEMENT-TITLE-CONFLICT: ${kind} ${node.id} ya se titula "${existing.title}"; `
        + "renómbrala con work:plan:write en vez de redefinirla al crear una unit");
    }
    return existing;
  }
  if (!node.title) {
    throw new Error(`UNIT-PLACEMENT-TITLE-REQUIRED: ${kind} ${node.id} no existe todavía; declara su título con --${kind}-title`);
  }
  const created = { id: node.id, title: node.title, status: "READY", [CHILDREN[kind]]: [] };
  children.push(created);
  return created;
}

/**
 * Inserta la unit en `initiative.json` en la fase, sesión y bloque declarados,
 * creando los nodos que falten. Devuelve el árbol modificado.
 *
 * Reubicar es explícito: una unit que ya cuelga de otro bloque se retira de él
 * antes de insertarla, para que no acabe en dos sitios y el plan siga teniendo
 * una sola respuesta a "dónde vive esta unit".
 */
export function placeUnitInTree(initiative, item, placement) {
  removeUnitFromTree(initiative, item.id);
  const phase = findOrCreate(initiative, "phases", placement.phase, "phase");
  const session = findOrCreate(phase, "sessions", placement.session, "session");
  const block = findOrCreate(session, "blocks", placement.block, "block");
  block.units.push({ id: generatedNodeId("NODE", item.id), title: item.goal ?? item.title ?? item.id, status: "READY", work_item_id: item.id });
  return initiative;
}

/** Quita la unit de cualquier bloque y poda los nodos que queden vacíos. */
export function removeUnitFromTree(initiative, workItemId) {
  let removed = false;
  for (const phase of initiative.phases ?? []) {
    for (const session of phase.sessions ?? []) {
      for (const block of session.blocks ?? []) {
        const before = (block.units ?? []).length;
        block.units = (block.units ?? []).filter((entry) => entry.work_item_id !== workItemId);
        if (block.units.length !== before) removed = true;
      }
      session.blocks = (session.blocks ?? []).filter((block) => block.units.length);
    }
    phase.sessions = (phase.sessions ?? []).filter((session) => session.blocks.length);
  }
  initiative.phases = (initiative.phases ?? []).filter((phase) => phase.sessions.length);
  return removed;
}

/** Ubicación efectiva de una unit, leída del árbol de su iniciativa. */
export function locateUnitInTree(initiative, workItemId) {
  for (const phase of initiative.phases ?? []) {
    for (const session of phase.sessions ?? []) {
      for (const block of session.blocks ?? []) {
        if ((block.units ?? []).some((entry) => entry.work_item_id === workItemId)) {
          return { phase: { id: phase.id, title: phase.title }, session: { id: session.id, title: session.title }, block: { id: block.id, title: block.title } };
        }
      }
    }
  }
  return null;
}

export async function readInitiativeTree(root, initiativeId) {
  const path = join(harnessPaths(root).queue, initiativeId, "initiative.json");
  if (!(await exists(path))) return null;
  return { path, tree: JSON.parse(await readFile(path, "utf8")) };
}

export async function writeInitiativeTree(path, tree) {
  const { $schema, schema_version: version, ...rest } = tree;
  await writeJsonAtomic(path, { $schema: "../../../schema/initiative-plan.schema.json", schema_version: "1.0.0", ...rest });
}

/**
 * ¿Está esta unit ubicada de verdad?
 *
 * Tres formas de no estarlo, y el informe las distingue porque la salida es
 * distinta en cada una: la iniciativa por defecto no tiene árbol que arreglar,
 * un árbol sin la unit es una incoherencia del plan, y un nodo de relleno es
 * una unit que nadie clasificó.
 */
export async function reviewUnitPlacement(root, initiativeId, workItemId) {
  if (initiativeId === UNPLACED_INITIATIVE) {
    return { ok: false, code: "UNIT-PLACEMENT-UNASSIGNED", placement: null,
      reason: `la unit vive en ${UNPLACED_INITIATIVE}, que no es una initiative y no tiene fase, sesión ni bloque` };
  }
  const found = await readInitiativeTree(root, initiativeId);
  if (!found) {
    return { ok: false, code: "UNIT-PLACEMENT-TREE-MISSING", placement: null,
      reason: `la initiative ${initiativeId} no tiene initiative.json` };
  }
  const placement = locateUnitInTree(found.tree, workItemId);
  if (!placement) {
    return { ok: false, code: "UNIT-PLACEMENT-ABSENT", placement: null,
      reason: `la unit no aparece en ningún bloque de ${initiativeId}` };
  }
  const generated = KINDS.filter((kind) => isGeneratedNodeId(placement[kind].id, kind, initiativeId));
  if (generated.length) {
    return { ok: false, code: "UNIT-PLACEMENT-GENERATED", placement,
      reason: `la unit cuelga de ${generated.join(", ")} de relleno que nadie eligió (${generated.map((kind) => placement[kind].id).join(", ")})` };
  }
  return { ok: true, code: null, placement, reason: null };
}

/**
 * El rechazo de `work:add`: una unit no puede nacer fuera del plan.
 *
 * El mensaje lleva la forma exacta del comando porque el unico modo de que una
 * regla absoluta no sea una pared es que diga como pasarla.
 */
export function requiredPlacementError(initiativeId = null) {
  const initiative = initiativeId ?? "INITIATIVE-ID";
  return "UNIT-PLACEMENT-REQUIRED: toda unit vive en una posicion del arbol y esa posicion se declara al crearla. "
    + `Anade: --initiative ${initiative} --phase PHASE-ID --phase-title TEXT --session SESSION-ID `
    + "--session-title TEXT --block BLOCK-ID --block-title TEXT. "
    + "Los nodos que falten se crean con su titulo; los que existan se reutilizan por id.";
}

/**
 * El diagnostico de lo que ya existe: units nacidas antes de 5.0.0.
 *
 * `work:add` ya no puede producirlas, pero el arbol de un proyecto en vuelo
 * sigue lleno de ellas, y `close` las bloquea. Esto es lo que `work:placement`
 * y `work:review` muestran para que la migracion sea recorrible.
 */
export function placementWarning(review) {
  if (review.ok) return null;
  return `UNIT-PLACEMENT-REQUIRED (${review.code}): ${review.reason}. `
    + "Ubicala con work:place --id UNIT --initiative ID --phase ID --phase-title TEXT "
    + "--session ID --session-title TEXT --block BLOCK-ID --block-title TEXT --apply. "
    + "close rechaza una unit sin ubicar.";
}

export const unitPlacementConstants = Object.freeze({ kinds: [...KINDS], unplaced_initiative: UNPLACED_INITIATIVE });
