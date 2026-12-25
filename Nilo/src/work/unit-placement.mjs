import { join } from "node:path";
import { usageError } from "#core/error-class";
import { INITIATIVE_ID, NODE_SEQ_ID, UNIT_REF, canonicalJson, describePattern } from "#core/json";
import { harnessPaths } from "#core/paths";
import { scopedText } from "#core/read-scope";
import { either, p, t } from "#core/texts";
import { NODE_DECLARATIONS, assertTreeWritable, declarationErrors, declarationFlag, declarationFlagName,
  isMarkedForRestructure, isPhaseKind, normalizeScope, phaseKindError, phaseKindMismatches } from "#work/phase-kinds";
import { scopeFitsWorkSet } from "#execution/code-unit";
import { TREE_STATUSES } from "#work/unit-states";
import { PRIORITY_RANGE, isPriority } from "#work/priority";
import { interfaceErrors } from "#work/interface-shape";
import { signalsProblem } from "#quality/suggestion-catalog";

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

const KINDS = Object.freeze(["phase", "block"]);
const CHILDREN = Object.freeze({ phase: "blocks", block: "units" });

/**
 * Número de cada nivel del árbol (7.0.0).
 *
 * Desde 9.0.0 el árbol es Initiative → Fase → Bloque → Unit: la sesión salió
 * (sólo agrupaba bloques y su nombre chocaba con la sesión de chat que mide el
 * relevo), y los números de fase, bloque y unit no cambiaron.
 *
 * Hasta 6.x el id de cada nodo lo elegía el planner: cada uno nombraba a su
 * manera y el nombre no decía el nivel. Desde 7.0.0 Nilo lo asigna: `P-000`,
 * `B-000`, `U-000`, secuenciales en toda la initiative (no por padre)
 * y desde `000`. `sequences` guarda el siguiente número de cada nivel y nunca
 * retrocede: un número archivado o retirado no se reutiliza, porque la
 * referencia `<initiative>/U-000` es la clave de todo el runtime de la unit.
 */
export const NODE_LEVELS = Object.freeze({ phase: "P", block: "B", unit: "U" });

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
      if (depth < 2) visit(child, depth + 1);
    }
  };
  visit(tree, 0);
  return highest;
}

const LEVEL_AT = Object.freeze(["phase", "block", "unit"]);
const CHILDREN_OF = Object.freeze(["phases", "blocks", "units"]);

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
  return { phase: 0, block: 0, unit: 0 };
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

const FLAG_NAMES = Object.freeze({ phase: "--phase", block: "--block" });

/**
 * Normaliza la ubicación de `work:add` (flags o `--from`) y `work:update` (`placement`), o
 * `null` cuando no se declaró ninguna.
 *
 * Cada nivel referencia un nodo que ya existe por su número (`P-000`) o
 * declara uno nuevo con sus campos (`--phase-title TEXT`, o un objeto en
 * `--from`), y Nilo le asigna el número. Un id que no tiene forma de número
 * asignado se rechaza: el planner ya no elige ids. Fallar aquí, antes de tocar
 * disco, impide una unit persistida con media ubicación.
 */
export function normalizePlacement({ initiativePurpose, initiativeRelease, initiativeSignals, phase, phaseTitle, phaseKind, phaseDeliverable, phaseExitCriteria,
  session, sessionTitle, sessionGoal, block, blockTitle, blockScope } = {}) {
  const present = (value) => value !== undefined && value !== null;
  // La sesión salió del árbol (9.0.0). Se lee sólo para rechazarla: ignorarla
  // dejaría la ubicación a medias con un error que no dice por qué.
  if ([session, sessionTitle, sessionGoal].some(present)) throw new Error(SESSION_RETIRED_ERROR);
  const raw = { phase: [phase, phaseTitle], block: [block, blockTitle] };
  const extra = { phase: { kind: phaseKind, deliverable: phaseDeliverable, exit_criteria: phaseExitCriteria }, block: { scope: blockScope } };
  const given = (kind) => [...raw[kind], ...Object.values(extra[kind])].some(present);
  const declared = KINDS.filter(given);
  if (!declared.length) return null;
  if (declared.length !== KINDS.length) {
    throw new Error(t`UNIT-PLACEMENT-INCOMPLETE: una ubicación declara fase y bloque; falta ${KINDS.filter((kind) => !declared.includes(kind)).join(", ")}`);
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
        throw new Error(t`UNIT-PLACEMENT-AMBIGUOUS: ${FLAG_NAMES[kind]} ${reference} referencia una ${kind} existente y ${FLAG_NAMES[kind]}-title declara una nueva; usa uno de los dos`);
      }
      // Lo que declara un nodo (tipo, entregable, objetivo, ámbito) es de un
      // nodo nuevo; el existente ya lo tiene y no se redefine al colgarle una unit.
      const declared = Object.keys(fields);
      if (declared.length) {
        throw new Error(t`UNIT-PLACEMENT-AMBIGUOUS: ${FLAG_NAMES[kind]} ${reference} referencia una ${kind} existente y ${declared.map((field) => declarationFlagName(kind, field)).join(", ")} declara una nueva; usa uno de los dos`);
      }
      if (!isNodeNumber(String(reference), kind)) {
        throw new Error(t(p`UNIT-PLACEMENT-ID-ASSIGNED: ${reference} no es un número de ${kind} asignado por Nilo (${NODE_LEVELS[kind]}-000). `,
          p`Para referenciar una ${kind} existente usa su número; para una nueva omite ${FLAG_NAMES[kind]} y declárala con ${newNodeFlags(kind)}: Nilo le asigna el número`));
      }
      placement[kind] = { id: String(reference) };
      continue;
    }
    placement[kind] = declaredNode(kind, { ...fields, title });
  }
  // Un nodo nuevo no tiene hijos todavía: referenciar uno existente debajo de él
  // sería colgarlo de dos padres.
  if (placement.phase.id === null && placement.block.id !== null) {
    throw new Error(t`UNIT-PLACEMENT-PARENT-NEW: el bloque ${placement.block.id} ya existe bajo otra fase; una fase nueva sólo admite un bloque nuevo`);
  }
  // Lo que declara una initiative nueva (19.0.0). Si existe o no lo sabe quien lee el árbol (`initiativeTreeFor`).
  const initiative = Object.fromEntries(Object.entries({ purpose: initiativePurpose, release: initiativeRelease, signals: initiativeSignals }).filter(([, value]) => present(value))
    .map(([field, value]) => [field, typeof value === "string" ? value.trim() : value]));
  return Object.keys(initiative).length ? { ...placement, initiative } : placement;
}

/**
 * El árbol al que se cuelga una unit: el vigente o, si la initiative es nueva,
 * uno vacío con lo que declara (`placement.initiative`, 19.0.0). Una que se
 * reabre tras archivarse conserva el título y lo que declaró. Una initiative que
 * ya existe tiene lo suyo declarado: no se redefine al colgarle una unit, como
 * una fase o un bloque existentes. Lo que falte lo rechaza el validador del árbol.
 */
export function initiativeTreeFor(id, current, archived, placement) {
  const declared = placement?.initiative ?? null;
  if (current) {
    if (declared) {
      throw new Error(t(p`UNIT-PLACEMENT-AMBIGUOUS: la initiative ${id} ya existe y declara su propósito y su publicación; `,
        p`${Object.keys(declared).map((field) => declarationFlagName("initiative", field) ?? `--initiative-${field}`).join(", ")} sólo declara una nueva. `,
        "Para cambiarlas, reescribe su árbol con nilo work:plan:write"));
    }
    return current;
  }
  const inherited = Object.fromEntries([...Object.keys(NODE_DECLARATIONS.initiative), "interfaces", "signals"].filter((field) => archived?.[field] !== undefined)
    .map((field) => [field, archived[field]]));
  return { id, title: archived?.title ?? t`Iniciativa ${id}`, ...inherited, ...(declared ?? {}),
    ...(archived?.stream || placement?.stream ? { stream: archived?.stream ?? placement.stream } : {}), status: "READY", sequences: emptySequences(), phases: [] };
}

function declaredNode(kind, fields) {
  const title = fields.title === undefined || fields.title === null ? "" : String(fields.title).trim();
  if (title.length < 3) {
    throw new Error(t`UNIT-PLACEMENT-INVALID-TITLE: una ${kind} nueva declara su título (${FLAG_NAMES[kind]}-title TEXT, al menos 3 caracteres)`);
  }
  const { id, title: _title, ...rest } = fields;
  if (id !== undefined && id !== null) {
    throw new Error(t`UNIT-PLACEMENT-ID-ASSIGNED: una ${kind} nueva no trae id; Nilo le asigna el número`);
  }
  // Cada nivel nace con lo que lo define (7.0.0): la fase, su tipo, lo que
  // produce y cuándo termina; el bloque, su ámbito.
  // Y sólo con eso: un campo que su nivel no declara no se guarda en el árbol como si decidiera algo.
  const unknown = Object.keys(rest).filter((field) => !Object.hasOwn(NODE_DECLARATIONS[kind], field))
    .map((field) => ({ field, problem: t`${field} no es un campo que ${LEVEL_NAMES[kind]} declare (declara ${Object.keys(NODE_DECLARATIONS[kind]).join(", ")})` }));
  const missing = [...declarationErrors(kind, rest), ...unknown];
  if (missing.length) {
    throw new Error(t`UNIT-PLACEMENT-DECLARATION: ${LEVEL_NAMES[kind]} ${either(kind === "block", "nuevo", "nueva")} «${title}» ${missing.map((entry) => entry.problem).join("; ")}`);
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
      const known = children.map((entry) => entry.id).join(", ") || t("ninguna");
      throw new Error(t(p`UNIT-PLACEMENT-UNKNOWN-NUMBER: ${kind} ${node.id} no existe en ${tree.id} bajo ese padre (existen: ${known}); `,
        p`referencia una existente o declara una nueva con ${newNodeFlags(kind)}`));
    }
    return existing;
  }
  const { id, ...fields } = node;
  const created = { id: nextNodeNumber(tree, kind, archived), ...fields, status: "READY", [CHILDREN[kind]]: [] };
  children.push(created);
  return created;
}

/**
 * Inserta la unit en `initiative.json` en la fase y el bloque declarados,
 * creando y numerando los nodos nuevos. Devuelve el nodo de la unit.
 *
 * Una unit nueva (sin `item.id`) recibe aquí su número y su referencia
 * `<initiative>/U-###`. Una que ya existe conserva su número al reubicarse: se
 * retira de su bloque antes de insertarla, para que no acabe en dos sitios.
 */
export function placeUnitInTree(initiative, item, placement, { archived = null } = {}) {
  assertTreeWritable(initiative);
  assertTreeTraversable(initiative);
  initiative.sequences = mergedSequences(initiative, archived);
  // Los nodos referenciados se resuelven antes de retirar la unit de su bloque:
  // la poda de nodos vacíos no puede llevarse la fase a la que se reubica.
  const previous = item.id ? unitNodes(initiative).find((entry) => entry.work_item_id === item.id) ?? null : null;
  const phase = findOrCreate(initiative, initiative, "phases", placement.phase, "phase", archived);
  const block = findOrCreate(initiative, phase, "blocks", placement.block, "block", archived);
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

const LEVEL_NAMES = Object.freeze({ initiative: t("la initiative"), phase: t("la fase"), block: t("el bloque") });
const nodeLabel = (level, node) => t`${LEVEL_NAMES[level]} ${node.id ?? t("nueva")} «${node.title}»`;

const TREE_STATUS_SET = new Set(TREE_STATUSES);
const isRecord = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const listOf = (value) => (Array.isArray(value) ? value.filter(isRecord) : []);

/**
 * Todo lo que el árbol de una initiative incumple, a la vez. Es el único
 * validador del árbol: lo usan `work:add`, `work:update`,
 * `work:plan:write`, `work:reconcile` y toda lectura del plan, así que el mismo
 * árbol da la misma lista en todos.
 *
 *   - la forma: números asignados por Nilo (N2) y únicos en la initiative,
 *     título, estado, hijos, y units que existen y están en un solo bloque;
 *   - el tipo de cada fase y las units que admite (F1);
 *   - lo que declara cada nivel y el ámbito de cada bloque (F2), y desde
 *     19.0.0 el propósito y la publicación de la initiative;
 *   - las interfaces entre sus units (CT1, 1.8.0): sus dos lados y sus campos.
 *
 * Un bloque de una sola unit es válido (F2, 15.0.0): un pedido suelto es un
 * bloque de una unit, que se lanza y se audita en cuanto entrega.
 *
 * `items` es la unit de cada `work_item_id` de este árbol. Un árbol marcado
 * para reestructurar es anterior al estándar: de F1 y F2 sólo se comprueba que
 * una fase con tipo lo tenga válido y admita sus units.
 */
export function initiativeTreeErrors(tree, items = new Map()) {
  if (!isRecord(tree)) return [t("WORK-TREE-SHAPE: el árbol de una initiative es un objeto")];
  const errors = [];
  const marked = isMarkedForRestructure(tree);
  const numbers = new Map(); const refs = new Map();
  const count = (map, key) => map.set(key, (map.get(key) ?? 0) + 1);
  const shape = (level, node, label, plural) => {
    if (level !== "initiative" && !isNodeNumber(node.id, level)) {
      // Un árbol anterior a 7.0.0 nombra sus nodos a mano; el upgrade los numera.
      errors.push(t(p`WORK-TREE-UNNUMBERED: ${level} ${JSON.stringify(node.id ?? null)} no es un número asignado por Nilo (${NODE_LEVELS[level]}-000); `,
        "un árbol de una versión vieja se renumera con nilo upgrade --apply"));
    } else if (level !== "initiative") count(numbers, node.id);
    if (typeof node.title !== "string" || node.title.trim().length < 3) errors.push(t`WORK-TREE-SHAPE: ${label} no tiene título (al menos 3 caracteres)`);
    if (!TREE_STATUS_SET.has(node.status)) errors.push(t`WORK-TREE-SHAPE: ${label} tiene un status desconocido: ${JSON.stringify(node.status ?? null)}`);
    if (plural && !listOf(node[plural]).length) errors.push(t`WORK-TREE-SHAPE: ${label} no tiene ${plural}`);
    if (plural && Array.isArray(node[plural]) && listOf(node[plural]).length !== node[plural].length) errors.push(t`WORK-TREE-SHAPE: ${label} tiene ${plural} que no son objetos`);
  };
  if (tree.priority !== undefined && !isPriority(tree.priority)) errors.push(t`WORK-TREE-SHAPE: la prioridad de la initiative ${tree.id} es un entero de ${PRIORITY_RANGE.min} a ${PRIORITY_RANGE.max}`);
  if (tree.signals !== undefined && signalsProblem(tree.signals)) errors.push(t`WORK-TREE-SHAPE: en la initiative ${tree.id}, ${signalsProblem(tree.signals)}`);
  if (tree.stream !== undefined && (typeof tree.stream !== "string" || !INITIATIVE_ID.test(tree.stream))) errors.push(t`WORK-TREE-SHAPE: el frente de ${tree.id} no tiene un id válido`);
  if (typeof tree.id !== "string" || !INITIATIVE_ID.test(tree.id)) errors.push(t`WORK-TREE-SHAPE: la initiative ${JSON.stringify(tree.id ?? null)} no tiene un id válido (${describePattern(INITIATIVE_ID)})`);
  shape("initiative", tree, t`la initiative ${tree.id}`, "phases");
  const declarations = (level, node) => {
    if (marked) return;
    for (const { problem } of declarationErrors(level, node)) errors.push(`WORK-TREE-DECLARATION: ${nodeLabel(level, node)} ${problem}`);
  };
  declarations("initiative", tree);
  for (const phase of listOf(tree.phases)) {
    // Un árbol anterior a 9.0.0 cuelga sus bloques de sesiones: se aplana con el
    // upgrade, y leerlo a medias daría una lista de errores que no dice por qué.
    if (Object.hasOwn(phase, "sessions")) {
      errors.push(t(p`WORK-TREE-SESSION-RETIRED: ${nodeLabel("phase", phase)} tiene sesiones, y los bloques cuelgan de su fase. `,
        "Un árbol de una versión vieja se aplana con nilo upgrade --apply; uno que escribes declara phases[].blocks[]"));
      continue;
    }
    shape("phase", phase, nodeLabel("phase", phase), "blocks");
    if (marked && phase.kind !== null && !isPhaseKind(phase.kind)) errors.push(`WORK-TREE-DECLARATION: ${nodeLabel("phase", phase)} PHASE-KIND-UNKNOWN: ${JSON.stringify(phase.kind ?? null)}`);
    declarations("phase", phase);
    for (const block of listOf(phase.blocks)) {
      shape("block", block, nodeLabel("block", block), "units");
      declarations("block", block);
      const units = listOf(block.units);
      let scope = null;
      try { scope = marked ? null : normalizeScope(block.scope); } catch { /* ya es un WORK-TREE-DECLARATION */ }
      for (const unit of units) {
        shape("unit", unit, t`la unit ${unit.id} (${unit.work_item_id})`, null);
        if (typeof unit.work_item_id !== "string" || !UNIT_REF.test(unit.work_item_id)) {
          errors.push(t`WORK-TREE-SHAPE: la unit ${unit.id} no referencia una unit (work_item_id ${JSON.stringify(unit.work_item_id ?? null)})`);
          continue;
        }
        count(refs, unit.work_item_id);
        const item = items.get(unit.work_item_id);
        if (!item) { errors.push(t`WORK-TREE-UNKNOWN-UNIT: la unit ${unit.id} referencia ${unit.work_item_id}, que no existe en la initiative`); continue; }
        if (isPhaseKind(phase.kind) && phaseKindMismatches(phase.kind, item).length) errors.push(phaseKindError(tree, phase, item).message);
        const outside = scope ? (item.write_set ?? []).filter((path) => !scopeFitsWorkSet(scope, [path])) : [];
        if (outside.length) {
          errors.push(t(p`WORK-TREE-SCOPE: ${unit.work_item_id} escribe ${outside.join(", ")} fuera del ámbito del bloque ${block.id} «${block.title}» (${scope.join(", ")}); `,
            p`va en un bloque cuyo ámbito lo cubra, amplía este con nilo work:block:scope --block ${tree.id}/${block.id} --add PATH --reason TEXT `,
            p`--session-id ID, o abre uno con ${newNodeFlags("block")}`));
        }
      }
    }
  }
  // Los números son únicos en toda la initiative, no sólo entre hermanos.
  const repeated = [...numbers].filter(([, times]) => times > 1).map(([id]) => id);
  if (repeated.length) errors.push(t`WORK-TREE-SHAPE: la initiative ${tree.id} repite números: ${repeated.join(", ")}`);
  const twice = [...refs].filter(([, times]) => times > 1).map(([ref]) => ref);
  if (twice.length) errors.push(t`WORK-TREE-SHAPE: la initiative ${tree.id} tiene en más de un bloque: ${twice.join(", ")}`);
  errors.push(...interfaceErrors(tree, { placed: new Set(refs.keys()), nextUnit: mergedSequences(tree).unit, items,
    phaseOf: (ref) => (tree.phases ?? []).findIndex((phase) => (phase.blocks ?? []).some((block) => (block.units ?? []).some((unit) => unit.work_item_id === ref))) }));
  return errors;
}

/** Lanza `WORK-TREE-INVALID` con todos los incumplimientos del árbol, o nada si cumple. */
export function assertInitiativeTree(tree, items = new Map()) {
  return throwTreeErrors(tree, initiativeTreeErrors(tree, items));
}

/**
 * Lo que impide recorrer el árbol para colgarle una unit: una fase con sesiones
 * no tiene bloques en su sitio. Se rechaza con el error del validador antes de
 * buscar nodos, que si no darían un «no existe» que no dice por qué.
 */
function assertTreeTraversable(tree) {
  throwTreeErrors(tree, initiativeTreeErrors(tree).filter((entry) => entry.startsWith("WORK-TREE-SESSION-RETIRED")));
}

function throwTreeErrors(tree, errors) {
  if (!errors.length) return tree;
  const error = usageError(t`WORK-TREE-INVALID: ${errors.length} error(es) en ${tree.id}; no se escribió nada:\n${errors.map((entry) => `  - ${entry}`).join("\n")}`);
  error.code = "WORK-TREE-INVALID";
  error.errors = errors;
  throw error;
}

/**
 * Los bloques del árbol en su orden, cada uno con su fase. Es el único
 * recorrido del árbol: quien necesita bloques o units no baja nivel a nivel por
 * su cuenta, así que la forma del árbol se decide aquí y en ningún otro sitio.
 * Devuelve los nodos del árbol, no copias: quien los muta, muta el árbol.
 */
export function treeBlocks(tree) {
  return listOf(tree?.phases).flatMap((phase) => listOf(phase.blocks).map((block) => ({ phase, block })));
}

/** Las units del árbol en su orden, cada una con su fase y su bloque. */
export function treeUnits(tree) {
  return treeBlocks(tree).flatMap(({ phase, block }) => listOf(block.units).map((unit) => ({ phase, block, unit })));
}

function unitNodes(initiative) {
  return treeUnits(initiative).map(({ unit }) => unit);
}

function detachUnit(initiative, workItemId) {
  let removed = null;
  for (const { block } of treeBlocks(initiative)) {
    removed ??= (block.units ?? []).find((entry) => entry.work_item_id === workItemId) ?? null;
    block.units = (block.units ?? []).filter((entry) => entry.work_item_id !== workItemId);
  }
  return removed;
}

function pruneEmpty(initiative) {
  for (const phase of initiative.phases ?? []) phase.blocks = (phase.blocks ?? []).filter((block) => (block.units ?? []).length);
  initiative.phases = (initiative.phases ?? []).filter((phase) => phase.blocks.length);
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
  // La prioridad es del propietario (P1, 21.6.0): quien reescribe el árbol la conserva y no la cambia.
  if (incoming?.priority !== undefined && incoming.priority !== current?.priority) {
    throw new Error(t(p`INITIATIVE-PRIORITY-OWNER: la prioridad de ${incoming.id} la fija el propietario con nilo initiative:priority; `,
      "omítela del árbol: se conserva la que tenga. Si crees que debe cambiar, pregúntaselo en el Human-Gate"));
  }
  // Una interfaz se declara y se cambia con su comando, que mira sus dos lados (CT1, 1.8.0); aquí se conserva.
  const interfaces = (current ?? archived)?.interfaces;
  if (incoming?.interfaces !== undefined && canonicalJson(incoming.interfaces) !== canonicalJson(interfaces ?? [])) {
    throw new Error(t(p`INTERFACE-VIA-COMMAND: las interfaces de ${incoming.id} se declaran, cambian y quitan con nilo work:interface --initiative ${incoming.id}; `,
      "omítelas del árbol: se conservan las que tenga"));
  }
  const { priority: _ignored, interfaces: _declared, ...rest } = incoming ?? {};
  incoming = { ...rest, ...(current?.priority !== undefined ? { priority: current.priority } : {}), ...(interfaces !== undefined ? { interfaces } : {}) };
  const assigned = { phase: new Set(listOf(current?.phases).map((phase) => phase.id)),
    block: new Set(treeBlocks(current).map(({ block }) => block.id)),
    unit: new Map(treeUnits(current).map(({ unit }) => [unit.work_item_id, unit.id])) };
  const tree = { ...incoming, sequences: mergedSequences(current, archived) };
  const seen = { phase: new Set(), block: new Set(), unit: new Set() };
  const number = (node, level) => {
    if (node.id === undefined || node.id === null) return { ...node, id: nextNodeNumber(tree, level, archived), status: node.status ?? "READY" };
    if (!assigned[level].has(node.id)) {
      throw new Error(t(p`WORK-PLAN-ID-FOREIGN: ${level} ${node.id} no es un número que Nilo haya asignado en ${incoming.id}; `,
        "quita el id de un nodo nuevo y Nilo lo numera"));
    }
    if (seen[level].has(node.id)) throw new Error(t`WORK-PLAN-ID-DUPLICATE: ${level} ${node.id} aparece dos veces en ${incoming.id}`);
    seen[level].add(node.id);
    return { ...node, status: node.status ?? "READY" };
  };
  const unitNode = (node) => {
    const kept = assigned.unit.get(node.work_item_id) ?? unitNumberOf(node.work_item_id, incoming.id);
    if (node.id !== undefined && node.id !== null && node.id !== kept) {
      throw new Error(t`WORK-PLAN-ID-FOREIGN: la unit ${node.work_item_id} tiene el número ${kept ?? t("(ninguno)")}, no ${node.id}; omite el id de la unit`);
    }
    const id = kept ?? nextNodeNumber(tree, "unit", archived);
    if (seen.unit.has(id)) throw new Error(t`WORK-PLAN-ID-DUPLICATE: unit ${id} aparece dos veces en ${incoming.id}`);
    seen.unit.add(id);
    return { ...node, id, status: node.status ?? "READY" };
  };
  // Una fase con `sessions` se deja tal cual: el validador la rechaza con
  // WORK-TREE-SESSION-RETIRED, que dice cuál es la forma nueva.
  tree.phases = (incoming.phases ?? []).map((phase) => (isRecord(phase) && Object.hasOwn(phase, "sessions") ? phase : {
    ...number(phase, "phase"), blocks: (phase.blocks ?? []).map((block) => ({ ...number(block, "block"), units: (block.units ?? []).map(unitNode) })) }));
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
  const found = treeUnits(initiative).find(({ unit }) => unit.work_item_id === workItemId);
  if (!found) return null;
  const { phase, block } = found;
  return { phase: { id: phase.id, title: phase.title, kind: phase.kind ?? null }, block: { id: block.id, title: block.title } };
}

/** El árbol de la initiative, o `null`; en un ámbito de lectura (N2, 1.0.24), su fichero se lee una vez. */
export async function readInitiativeTree(root, initiativeId) {
  const path = join(harnessPaths(root).queue, initiativeId, "initiative.json");
  const text = await scopedText(path);
  return text === null ? null : { path, tree: JSON.parse(text) };
}

/** El árbol archivado de la initiative (`history/<id>/initiative.json`), o `null`. */
export async function readArchivedTree(root, initiativeId) {
  const text = await scopedText(join(harnessPaths(root).work, "history", initiativeId, "initiative.json"));
  return text === null ? null : JSON.parse(text);
}

/**
 * Dónde está una unit, con los ids que se muestran (`P-000/B-009/U-000`), y el
 * tamaño de su initiative: cuántas fases, bloques y units tiene, contando las
 * archivadas. El tamaño real lo dice el árbol, no el nombre.
 */
export async function unitPosition(root, initiativeId, workItemId) {
  const trees = [(await readInitiativeTree(root, initiativeId))?.tree, await readArchivedTree(root, initiativeId)].filter(Boolean);
  const seen = { phase: new Set(), block: new Set(), unit: new Set() };
  let placement = null;
  for (const tree of trees) {
    for (const phase of listOf(tree.phases)) seen.phase.add(phase.id);
    for (const { block } of treeBlocks(tree)) seen.block.add(block.id);
    for (const { phase, block, unit } of treeUnits(tree)) {
      seen.unit.add(unit.work_item_id);
      if (!placement && unit.work_item_id === workItemId) placement = { initiative: initiativeId, phase: phase.id, block: block.id, unit: unit.id ?? null };
    }
  }
  return { placement, initiative_size: trees.length ? { phases: seen.phase.size, blocks: seen.block.size, units: seen.unit.size } : null };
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
      reason: t`la initiative ${initiativeId} no tiene initiative.json` };
  }
  const placement = locateUnitInTree(found.tree, workItemId);
  if (!placement) {
    return { ok: false, code: "UNIT-PLACEMENT-ABSENT", placement: null,
      reason: t`la unit no aparece en ningún bloque de ${initiativeId}` };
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
  return t("UNIT-PLACEMENT-REQUIRED: toda unit vive en una posicion del arbol y esa posicion se declara al crearla. ",
    p`Anade: --initiative ${initiative} (una nueva declara ${NEW_INITIATIVE_FLAGS}) y, por nivel, el numero de un nodo existente (${EXISTING_NODE_FLAGS}) `,
    p`o un nodo nuevo con lo que declara (${NEW_NODE_FLAGS}). `,
    "Nilo numera los nodos nuevos y la unit.");
}

/** Cómo se referencia un nodo que existe y cómo se declara uno nuevo: el texto que citan todos los mensajes. */
const NEW_NODE_BY_LEVEL = Object.freeze(Object.fromEntries(KINDS.map((level) => [level,
  [`${FLAG_NAMES[level]}-title TEXT`, ...Object.keys(NODE_DECLARATIONS[level]).map((field) => declarationFlag(level, field))].join(" ")])));
const newNodeFlags = (level) => NEW_NODE_BY_LEVEL[level];
export const EXISTING_NODE_FLAGS = KINDS.map((level) => `${FLAG_NAMES[level]} ${NODE_LEVELS[level]}-000`).join(" ");
/** Lo que declara una initiative nueva: qué resuelve y qué publica sola (19.0.0). */
export const NEW_INITIATIVE_FLAGS = Object.keys(NODE_DECLARATIONS.initiative).map((field) => declarationFlag("initiative", field)).join(" ");
export const NEW_NODE_FLAGS = KINDS.map(newNodeFlags).join(" ");
/** Por nivel, la referencia a uno existente o la declaración de uno nuevo. */
export const NODE_FLAGS_BY_LEVEL = Object.freeze(Object.fromEntries(KINDS.map((level) =>
  [level, `${FLAG_NAMES[level]} ${NODE_LEVELS[level]}-000|${newNodeFlags(level)}`])));

export const SESSION_RETIRED_ERROR = t("UNIT-PLACEMENT-SESSION-RETIRED: la sesión ya no es un nivel del árbol: un bloque cuelga de su fase. ",
  "Quita --session, --session-title y --session-goal (session, session_title y session_goal en --from) y declara, por nivel, ",
  p`el número de un nodo existente (${EXISTING_NODE_FLAGS}) o uno nuevo con lo que declara (${NEW_NODE_FLAGS})`);

/**
 * El diagnostico de lo que ya existe: units nacidas antes de 5.0.0.
 *
 * `work:add` ya no puede producirlas, pero el arbol de un proyecto en vuelo
 * sigue lleno de ellas, y `close` las bloquea. Esto es lo que `work:review`
 * muestra para que la migracion sea recorrible.
 */
export function placementWarning(review) {
  if (review.ok) return null;
  return t(p`UNIT-PLACEMENT-REQUIRED (${review.code}): ${review.reason}. Ubícala con ${placeCommand("UNIT")}: por nivel, `,
    'el número de un nodo existente o uno nuevo con lo que declara ({"title": ..., "kind": ...}), como en work:add --from. ',
    "close rechaza una unit sin ubicar.");
}

/** Lo que trae el `--from` de `work:update` que reubica una unit (A3, 10.0.0). */
export const placementFile = (placement) => JSON.stringify({ placement });

/**
 * El remedio que reubica una unit: `work:update` con `placement`, la forma de
 * `work:add --from` (A3, 10.0.0; antes `work:place` con flags). Una sola
 * redacción para cada error y diagnóstico que lo nombra.
 */
export const placeCommand = (id, placement = { initiative: "SLUG", phase: "P-000", block: "B-000" }) =>
  t`nilo work:update --id ${id} --from FILE --reason TEXT, con FILE ${placementFile(placement)}`;

export const unitPlacementConstants = Object.freeze({ kinds: [...KINDS] });
