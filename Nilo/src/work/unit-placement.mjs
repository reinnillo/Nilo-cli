import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { NODE_SEQ_ID, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths } from "#core/paths";
import { NODE_DECLARATIONS, TREE_LIMITS, assertTreeWritable, declarationErrors, declarationFlag, isMarkedForRestructure, isPhaseKind,
  normalizeScope, phaseKindError, phaseKindMismatches } from "#work/phase-kinds";
import { scopeFitsWorkSet } from "#execution/code-unit";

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
 * Desde 7.0.0 no queda ningún camino que fabrique ubicación: ni el árbol de
 * relleno, ni `UNASSIGNED` como destino, ni la rama de recuperación. Todo nodo
 * lo declara el planner y lo numera Nilo, y una unit que no está en ningún
 * árbol es una huérfana que `work:reconcile` bloquea con el comando que la
 * ubica, no una unit colgada de un nodo que nadie eligió.
 */

const KINDS = Object.freeze(["phase", "session", "block"]);
const CHILDREN = Object.freeze({ phase: "sessions", session: "blocks", block: "units" });

/**
 * Número de cada nivel del árbol (7.0.0).
 *
 * Hasta 6.x el id de cada nodo lo elegía el planner: cada uno nombraba a su
 * manera y el nombre no decía el nivel. Desde 7.0.0 Nilo lo asigna: `P-000`,
 * `S-000`, `B-000`, `U-000`, secuenciales en toda la initiative (no por padre)
 * y desde `000`. `sequences` guarda el siguiente número de cada nivel y nunca
 * retrocede: un número archivado o retirado no se reutiliza, porque la
 * referencia `<initiative>/U-000` es la clave de todo el runtime de la unit.
 */
export const NODE_LEVELS = Object.freeze({ phase: "P", session: "S", block: "B", unit: "U" });

const levelPattern = (level) => new RegExp(`^${NODE_LEVELS[level]}-\\d{3,}$`);

/** ¿Es `id` un número de ese nivel asignado por Nilo? */
export function isNodeNumber(id, level) {
  return typeof id === "string" && NODE_SEQ_ID.test(id) && levelPattern(level).test(id);
}

function highestNumber(tree, level) {
  let highest = -1;
  const visit = (node, depth) => {
    for (const child of node?.[CHILDREN_OF[depth]] ?? []) {
      if (LEVEL_AT[depth] === level && isNodeNumber(child.id, level)) highest = Math.max(highest, Number(child.id.slice(2)));
      if (depth < 3) visit(child, depth + 1);
    }
  };
  visit(tree, 0);
  return highest;
}

const LEVEL_AT = Object.freeze(["phase", "session", "block", "unit"]);
const CHILDREN_OF = Object.freeze(["phases", "sessions", "blocks", "units"]);

/**
 * El siguiente número de un nivel. Cuenta `sequences` del árbol activo y del
 * archivado y el mayor número presente en ambos, así que un árbol al que le
 * falta `sequences` (o uno archivado entero y reabierto) no repite un número.
 */
export function nextNodeNumber(tree, level, archived = null) {
  const next = Math.max(tree.sequences?.[level] ?? 0, archived?.sequences?.[level] ?? 0,
    highestNumber(tree, level) + 1, highestNumber(archived, level) + 1);
  tree.sequences = { ...emptySequences(), ...(tree.sequences ?? {}), [level]: next + 1 };
  return `${NODE_LEVELS[level]}-${String(next).padStart(3, "0")}`;
}

export function emptySequences() {
  return { phase: 0, session: 0, block: 0, unit: 0 };
}

/** Las secuencias de dos árboles de la misma initiative: la mayor de cada nivel. */
export function mergedSequences(...trees) {
  const merged = emptySequences();
  for (const tree of trees) {
    if (!tree) continue;
    for (const level of LEVEL_AT) merged[level] = Math.max(merged[level], tree.sequences?.[level] ?? 0, highestNumber(tree, level) + 1);
  }
  return merged;
}

const FLAG_NAMES = Object.freeze({ phase: "--phase", session: "--session", block: "--block" });

/**
 * Normaliza la ubicación de `work:add`/`work:place` (flags o `--from`), o
 * `null` cuando no se declaró ninguna.
 *
 * Cada nivel referencia un nodo que ya existe por su número (`P-000`) o
 * declara uno nuevo con sus campos (`--phase-title TEXT`, o un objeto en
 * `--from`), y Nilo le asigna el número. Un id que no tiene forma de número
 * asignado se rechaza: el planner ya no elige ids. Fallar aquí, antes de tocar
 * disco, impide una unit persistida con media ubicación.
 */
export function normalizePlacement({ phase, phaseTitle, phaseKind, phaseDeliverable, phaseExitCriteria, session, sessionTitle, sessionGoal,
  block, blockTitle, blockScope } = {}) {
  const raw = { phase: [phase, phaseTitle], session: [session, sessionTitle], block: [block, blockTitle] };
  const extra = { phase: { kind: phaseKind, deliverable: phaseDeliverable, exit_criteria: phaseExitCriteria }, session: { goal: sessionGoal },
    block: { scope: blockScope } };
  const given = (kind) => [...raw[kind], ...Object.values(extra[kind])].some((value) => value !== undefined && value !== null);
  const declared = KINDS.filter(given);
  if (!declared.length) return null;
  if (declared.length !== KINDS.length) {
    throw new Error(`UNIT-PLACEMENT-INCOMPLETE: una ubicación declara fase, sesión y bloque; faltan ${KINDS.filter((kind) => !declared.includes(kind)).join(", ")}`);
  }
  const placement = {};
  for (const kind of KINDS) {
    const [reference, title] = raw[kind];
    const fields = Object.fromEntries(Object.entries(extra[kind]).filter(([, value]) => value !== undefined && value !== null));
    if (reference !== undefined && reference !== null && typeof reference === "object" && !Array.isArray(reference)) {
      placement[kind] = declaredNode(kind, { ...fields, ...reference, title: reference.title ?? title });
      continue;
    }
    if (reference !== undefined && reference !== null) {
      if (title !== undefined && title !== null) {
        throw new Error(`UNIT-PLACEMENT-AMBIGUOUS: ${FLAG_NAMES[kind]} ${reference} referencia una ${kind} existente y ${FLAG_NAMES[kind]}-title declara una nueva; usa uno de los dos`);
      }
      // Lo que declara un nodo (tipo, entregable, objetivo, ámbito) es de un
      // nodo nuevo; el existente ya lo tiene y no se redefine al colgarle una unit.
      const declared = Object.keys(fields);
      if (declared.length) {
        throw new Error(`UNIT-PLACEMENT-AMBIGUOUS: ${FLAG_NAMES[kind]} ${reference} referencia una ${kind} existente y ${declared.map((field) => NODE_DECLARATIONS[kind][field]).join(", ")} declara una nueva; usa uno de los dos`);
      }
      if (!isNodeNumber(String(reference), kind)) {
        throw new Error(`UNIT-PLACEMENT-ID-ASSIGNED: ${reference} no es un número de ${kind} asignado por Nilo (${NODE_LEVELS[kind]}-000). `
          + `Para referenciar una ${kind} existente usa su número; para una nueva omite ${FLAG_NAMES[kind]} y declárala con ${newNodeFlags(kind)}: Nilo le asigna el número`);
      }
      placement[kind] = { id: String(reference) };
      continue;
    }
    placement[kind] = declaredNode(kind, { ...fields, title });
  }
  // Un nodo nuevo no tiene hijos todavía: referenciar uno existente debajo de él
  // sería colgarlo de dos padres.
  for (const [parent, child] of [["phase", "session"], ["session", "block"]]) {
    if (placement[parent].id === null && placement[child].id !== null) {
      throw new Error(`UNIT-PLACEMENT-PARENT-NEW: ${child} ${placement[child].id} ya existe bajo otra ${parent}; una ${parent} nueva sólo admite una ${child} nueva`);
    }
  }
  return placement;
}

function declaredNode(kind, fields) {
  const title = fields.title === undefined || fields.title === null ? "" : String(fields.title).trim();
  if (title.length < 3) {
    throw new Error(`UNIT-PLACEMENT-INVALID-TITLE: una ${kind} nueva declara su título (${FLAG_NAMES[kind]}-title TEXT, al menos 3 caracteres)`);
  }
  const { id, ...rest } = fields;
  if (id !== undefined && id !== null) {
    throw new Error(`UNIT-PLACEMENT-ID-ASSIGNED: una ${kind} nueva no trae id; Nilo le asigna el número`);
  }
  // Cada nivel nace con lo que lo define (7.0.0): la fase, su tipo, lo que
  // produce y cuándo termina; la sesión, su objetivo; el bloque, su ámbito.
  const missing = declarationErrors(kind, rest);
  if (missing.length) {
    throw new Error(`UNIT-PLACEMENT-DECLARATION: ${LEVEL_NAMES[kind]} ${kind === "block" ? "nuevo" : "nueva"} «${title}» ${missing.map((entry) => entry.problem).join("; ")}`);
  }
  for (const field of Object.keys(NODE_DECLARATIONS[kind])) {
    if (field === "scope") rest.scope = normalizeScope(rest.scope);
    else if (typeof rest[field] === "string") rest[field] = rest[field].trim();
  }
  return { ...rest, id: null, title };
}

function findOrCreate(tree, parent, plural, node, kind, archived) {
  const children = Array.isArray(parent[plural]) ? parent[plural] : (parent[plural] = []);
  if (node.id !== null) {
    const existing = children.find((entry) => entry.id === node.id);
    if (!existing) {
      const known = children.map((entry) => entry.id).join(", ") || "ninguna";
      throw new Error(`UNIT-PLACEMENT-UNKNOWN-NUMBER: ${kind} ${node.id} no existe en ${tree.id} bajo ese padre (existen: ${known}); `
        + `referencia una existente o declara una nueva con ${newNodeFlags(kind)}`);
    }
    return existing;
  }
  const { id, ...fields } = node;
  const created = { id: nextNodeNumber(tree, kind, archived), ...fields, status: "READY", [CHILDREN[kind]]: [] };
  children.push(created);
  return created;
}

/**
 * Inserta la unit en `initiative.json` en la fase, sesión y bloque declarados,
 * creando y numerando los nodos nuevos. Devuelve el nodo de la unit.
 *
 * Una unit nueva (sin `item.id`) recibe aquí su número y su referencia
 * `<initiative>/U-###`. Una que ya existe conserva su número al reubicarse: se
 * retira de su bloque antes de insertarla, para que no acabe en dos sitios.
 */
export function placeUnitInTree(initiative, item, placement, { archived = null } = {}) {
  assertTreeWritable(initiative);
  initiative.sequences = mergedSequences(initiative, archived);
  // Los nodos referenciados se resuelven antes de retirar la unit de su bloque:
  // la poda de nodos vacíos no puede llevarse la fase a la que se reubica.
  const previous = item.id ? unitNodes(initiative).find((entry) => entry.work_item_id === item.id) ?? null : null;
  const phase = findOrCreate(initiative, initiative, "phases", placement.phase, "phase", archived);
  const session = findOrCreate(initiative, phase, "sessions", placement.session, "session", archived);
  const block = findOrCreate(initiative, session, "blocks", placement.block, "block", archived);
  const number = isNodeNumber(previous?.id, "unit") ? previous.id
    : unitNumberOf(item.id, initiative.id) ?? nextNodeNumber(initiative, "unit", archived);
  // Un número tomado de la unit o de su referencia también consume la secuencia.
  initiative.sequences.unit = Math.max(initiative.sequences.unit, Number(number.slice(2)) + 1);
  if (item.id) detachUnit(initiative, item.id);
  const node = { id: number, title: item.goal ?? item.title ?? item.id, status: "READY", work_item_id: item.id ?? `${initiative.id}/${number}` };
  block.units.push(node);
  pruneEmpty(initiative);
  return node;
}

const LEVEL_NAMES = Object.freeze({ phase: "la fase", session: "la sesión", block: "el bloque" });
const nodeLabel = (level, node) => `${LEVEL_NAMES[level]} ${node.id ?? "nueva"} «${node.title}»`;

/**
 * Todo lo que el árbol de una initiative incumple del estándar, a la vez: el
 * tipo de cada fase y las units que admite (F1), lo que declara cada nivel, los
 * topes y el ámbito de cada bloque (F2). `items` es la unit de cada
 * `work_item_id`, y la que falta no se comprueba: su existencia es de quien lee
 * el árbol. Un árbol marcado para reestructurar es anterior al estándar: sólo
 * se comprueba que una fase con tipo lo tenga válido y admita sus units.
 */
export function initiativeTreeErrors(tree, items = new Map()) {
  const errors = [];
  const marked = isMarkedForRestructure(tree);
  const declarations = (level, node) => {
    if (marked) return;
    for (const { problem } of declarationErrors(level, node)) errors.push(`WORK-TREE-DECLARATION: ${nodeLabel(level, node)} ${problem}`);
  };
  const limit = (level, node, count, max, what, next) => {
    if (!marked && count > max) errors.push(`WORK-TREE-LIMIT: ${nodeLabel(level, node)} tiene ${count} ${what} y el máximo es ${max}; ${next}`);
  };
  for (const phase of tree.phases ?? []) {
    if (marked && phase.kind !== null && !isPhaseKind(phase.kind)) errors.push(`WORK-TREE-DECLARATION: ${nodeLabel("phase", phase)} PHASE-KIND-UNKNOWN: ${JSON.stringify(phase.kind)}`);
    declarations("phase", phase);
    const sessions = phase.sessions ?? [];
    limit("phase", phase, sessions.length, TREE_LIMITS.sessions_per_phase, "sesiones", `abre otra fase ${phase.kind ?? ""} con ${newNodeFlags("phase")}`);
    for (const session of sessions) {
      declarations("session", session);
      const blocks = session.blocks ?? [];
      limit("session", session, blocks.length, TREE_LIMITS.blocks_per_session, "bloques", `abre otra sesión con ${newNodeFlags("session")}`);
      for (const block of blocks) {
        declarations("block", block);
        const units = block.units ?? [];
        limit("block", block, units.length, TREE_LIMITS.units_per_block, "units", `abre otro bloque con ${newNodeFlags("block")}`);
        let scope = null;
        try { scope = marked ? null : normalizeScope(block.scope); } catch { /* ya es un WORK-TREE-DECLARATION */ }
        for (const unit of units) {
          const item = items.get(unit.work_item_id);
          if (!item) continue;
          if (isPhaseKind(phase.kind) && phaseKindMismatches(phase.kind, item).length) errors.push(phaseKindError(tree, phase, item).message);
          const outside = scope ? (item.write_set ?? []).filter((path) => !scopeFitsWorkSet(scope, [path])) : [];
          if (outside.length) {
            errors.push(`WORK-TREE-SCOPE: ${unit.work_item_id} escribe ${outside.join(", ")} fuera del ámbito del bloque ${block.id} «${block.title}» (${scope.join(", ")}); `
              + `va en un bloque cuyo ámbito lo cubra o abre uno con ${newNodeFlags("block")}`);
          }
        }
      }
    }
  }
  return errors;
}

/** Lanza `WORK-TREE-INVALID` con todos los incumplimientos del árbol, o nada si cumple. */
export function assertInitiativeTree(tree, items = new Map()) {
  const errors = initiativeTreeErrors(tree, items);
  if (!errors.length) return tree;
  const error = new Error(`WORK-TREE-INVALID: ${errors.length} error(es) en ${tree.id}; no se escribió nada:\n${errors.map((entry) => `  - ${entry}`).join("\n")}`);
  error.code = "WORK-TREE-INVALID";
  error.errors = errors;
  throw error;
}

function unitNodes(initiative) {
  return (initiative.phases ?? []).flatMap((phase) => (phase.sessions ?? []).flatMap((session) => (session.blocks ?? []).flatMap((block) => block.units ?? [])));
}

function detachUnit(initiative, workItemId) {
  let removed = null;
  for (const phase of initiative.phases ?? []) for (const session of phase.sessions ?? []) for (const block of session.blocks ?? []) {
    removed ??= (block.units ?? []).find((entry) => entry.work_item_id === workItemId) ?? null;
    block.units = (block.units ?? []).filter((entry) => entry.work_item_id !== workItemId);
  }
  return removed;
}

function pruneEmpty(initiative) {
  for (const phase of initiative.phases ?? []) {
    for (const session of phase.sessions ?? []) session.blocks = (session.blocks ?? []).filter((block) => (block.units ?? []).length);
    phase.sessions = (phase.sessions ?? []).filter((session) => session.blocks.length);
  }
  initiative.phases = (initiative.phases ?? []).filter((phase) => phase.sessions.length);
}

/**
 * Numera el árbol que escribe `work:plan:write`.
 *
 * Un nodo sin id es nuevo y recibe el siguiente número de su nivel. Uno con id
 * tiene que llevar un número que Nilo ya asignó en esa initiative (está en el
 * árbol activo): un id inventado por el planner se rechaza, porque el planner
 * ya no elige ids. Una unit conserva su número; si no lo tiene, lo recibe.
 */
export function numberInitiativeTree(incoming, current = null, archived = null) {
  const assigned = { phase: new Set(), session: new Set(), block: new Set(), unit: new Map() };
  for (const phase of current?.phases ?? []) {
    assigned.phase.add(phase.id);
    for (const session of phase.sessions ?? []) {
      assigned.session.add(session.id);
      for (const block of session.blocks ?? []) {
        assigned.block.add(block.id);
        for (const unit of block.units ?? []) assigned.unit.set(unit.work_item_id, unit.id);
      }
    }
  }
  const tree = { ...incoming, sequences: mergedSequences(current, archived) };
  const seen = { phase: new Set(), session: new Set(), block: new Set(), unit: new Set() };
  const number = (node, level) => {
    if (node.id === undefined || node.id === null) return { ...node, id: nextNodeNumber(tree, level, archived), status: node.status ?? "READY" };
    if (!assigned[level].has(node.id)) {
      throw new Error(`WORK-PLAN-ID-FOREIGN: ${level} ${node.id} no es un número que Nilo haya asignado en ${incoming.id}; `
        + "quita el id de un nodo nuevo y Nilo lo numera");
    }
    if (seen[level].has(node.id)) throw new Error(`WORK-PLAN-ID-DUPLICATE: ${level} ${node.id} aparece dos veces en ${incoming.id}`);
    seen[level].add(node.id);
    return { ...node, status: node.status ?? "READY" };
  };
  const unitNode = (node) => {
    const kept = assigned.unit.get(node.work_item_id) ?? unitNumberOf(node.work_item_id, incoming.id);
    if (node.id !== undefined && node.id !== null && node.id !== kept) {
      throw new Error(`WORK-PLAN-ID-FOREIGN: la unit ${node.work_item_id} tiene el número ${kept ?? "(ninguno)"}, no ${node.id}; omite el id de la unit`);
    }
    const id = kept ?? nextNodeNumber(tree, "unit", archived);
    if (seen.unit.has(id)) throw new Error(`WORK-PLAN-ID-DUPLICATE: unit ${id} aparece dos veces en ${incoming.id}`);
    seen.unit.add(id);
    return { ...node, id, status: node.status ?? "READY" };
  };
  tree.phases = (incoming.phases ?? []).map((phase) => {
    const numbered = number(phase, "phase");
    return { ...numbered, sessions: (phase.sessions ?? []).map((session) => {
      const numberedSession = number(session, "session");
      return { ...numberedSession, blocks: (session.blocks ?? []).map((block) => ({ ...number(block, "block"),
        units: (block.units ?? []).map(unitNode) })) };
    }) };
  });
  return tree;
}

/** El número de unit de una referencia `<initiative>/U-###` de esa initiative, o `null`. */
function unitNumberOf(ref, initiativeId) {
  if (typeof ref !== "string" || !ref.startsWith(`${initiativeId}/`)) return null;
  const number = ref.slice(initiativeId.length + 1);
  return isNodeNumber(number, "unit") ? number : null;
}

/** Quita la unit de cualquier bloque, poda los nodos que queden vacíos y devuelve su nodo. */
export function removeUnitFromTree(initiative, workItemId) {
  const removed = detachUnit(initiative, workItemId);
  pruneEmpty(initiative);
  return removed;
}

/** Ubicación efectiva de una unit, leída del árbol de su iniciativa. */
export function locateUnitInTree(initiative, workItemId) {
  for (const phase of initiative.phases ?? []) {
    for (const session of phase.sessions ?? []) {
      for (const block of session.blocks ?? []) {
        if ((block.units ?? []).some((entry) => entry.work_item_id === workItemId)) {
          return { phase: { id: phase.id, title: phase.title, kind: phase.kind ?? null }, session: { id: session.id, title: session.title }, block: { id: block.id, title: block.title } };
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

/** El árbol archivado de la initiative (`history/<id>/initiative.json`), o `null`. */
export async function readArchivedTree(root, initiativeId) {
  const path = join(harnessPaths(root).work, "history", initiativeId, "initiative.json");
  if (!(await exists(path))) return null;
  return JSON.parse(await readFile(path, "utf8"));
}

export async function writeInitiativeTree(path, tree) {
  const { $schema, schema_version: version, ...rest } = tree;
  await writeJsonAtomic(path, { $schema: "../../../schema/initiative-plan.schema.json", schema_version: "1.0.0", ...rest });
}

/**
 * ¿Está esta unit ubicada de verdad?
 *
 * Dos formas de no estarlo, y el informe las distingue porque la salida es
 * distinta en cada una: un directorio sin árbol no es una initiative, y un
 * árbol sin la unit es una incoherencia del plan.
 */
export async function reviewUnitPlacement(root, initiativeId, workItemId) {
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
  return { ok: true, code: null, placement, reason: null };
}

/**
 * El rechazo de `work:add`: una unit no puede nacer fuera del plan.
 *
 * El mensaje lleva la forma exacta del comando porque el unico modo de que una
 * regla absoluta no sea una pared es que diga como pasarla.
 */
export function requiredPlacementError(initiativeId = null) {
  const initiative = initiativeId ?? "INITIATIVE";
  return "UNIT-PLACEMENT-REQUIRED: toda unit vive en una posicion del arbol y esa posicion se declara al crearla. "
    + `Anade: --initiative ${initiative} y, por nivel, el numero de un nodo existente (${EXISTING_NODE_FLAGS}) `
    + `o un nodo nuevo con lo que declara (${NEW_NODE_FLAGS}). `
    + "Nilo numera los nodos nuevos y la unit.";
}

/** Cómo se referencia un nodo que existe y cómo se declara uno nuevo: el texto que citan todos los mensajes. */
const NEW_NODE_BY_LEVEL = Object.freeze(Object.fromEntries(KINDS.map((level) => [level,
  [`${FLAG_NAMES[level]}-title TEXT`, ...Object.keys(NODE_DECLARATIONS[level]).map((field) => declarationFlag(level, field))].join(" ")])));
const newNodeFlags = (level) => NEW_NODE_BY_LEVEL[level];
export const EXISTING_NODE_FLAGS = KINDS.map((level) => `${FLAG_NAMES[level]} ${NODE_LEVELS[level]}-000`).join(" ");
export const NEW_NODE_FLAGS = KINDS.map(newNodeFlags).join(" ");
/** Por nivel, la referencia a uno existente o la declaración de uno nuevo. */
export const NODE_FLAGS_BY_LEVEL = Object.freeze(Object.fromEntries(KINDS.map((level) =>
  [level, `${FLAG_NAMES[level]} ${NODE_LEVELS[level]}-000|${newNodeFlags(level)}`])));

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
    + "Ubicala con work:place --id UNIT --initiative INITIATIVE, por nivel el numero de un nodo existente "
    + `(${EXISTING_NODE_FLAGS}) o uno nuevo con lo que declara (${NEW_NODE_FLAGS}), y --apply. `
    + "close rechaza una unit sin ubicar.";
}

export const unitPlacementConstants = Object.freeze({ kinds: [...KINDS] });
