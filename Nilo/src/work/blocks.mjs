import { INITIATIVE_ID } from "#core/json";
import { getWorkItem } from "#work/work-items";
import { isNodeNumber, readInitiativeTree, treeBlocks } from "#work/unit-placement";

/**
 * Un bloque del árbol (8.1.0, #84).
 *
 * El bloque agrupa units que `next`, los claims y el write-gate reparten en
 * paralelo, y es la unidad de auditoría: desde 9.0.0 todo bloque se audita
 * entero (U1), sin declaración que lo elija. Quién está en un bloque se
 * responde aquí, leyendo el árbol: la regresión del bloque, la auditoría por
 * bloque y `next` preguntan a este módulo, no recorren el árbol cada uno.
 *
 * La referencia de un bloque es `<initiative>/B-000`: los números son únicos en
 * toda la initiative.
 */

export function blockRef(initiativeId, blockId) {
  return `${initiativeId}/${blockId}`;
}

/** `{ initiative_id, block_id }` de una referencia `<initiative>/B-000`, o el error que la rechaza. */
export function parseBlockRef(ref) {
  const at = typeof ref === "string" ? ref.lastIndexOf("/") : -1;
  const initiativeId = at > 0 ? ref.slice(0, at) : null;
  const blockId = at > 0 ? ref.slice(at + 1) : null;
  if (!initiativeId || !INITIATIVE_ID.test(initiativeId) || !isNodeNumber(blockId, "block")) {
    throw new Error(`BLOCK-REF-INVALID: ${JSON.stringify(ref ?? null)} no es la referencia de un bloque (<initiative>/B-000)`);
  }
  return { initiative_id: initiativeId, block_id: blockId };
}

function describe(initiativeId, phase, block) {
  return { ref: blockRef(initiativeId, block.id), initiative_id: initiativeId, path: `${phase.id}/${block.id}`,
    title: block.title,
    units: (block.units ?? []).map((unit) => unit.work_item_id).filter((unit) => typeof unit === "string") };
}

function find(tree, initiativeId, matches) {
  const found = treeBlocks(tree).find(({ block }) => matches(block));
  return found ? describe(initiativeId, found.phase, found.block) : null;
}

/** El bloque de la initiative que contiene la unit, o `null` si no está en ningún bloque de su árbol. */
export async function blockContaining(root, initiativeId, unitId) {
  if (!initiativeId) return null;
  const found = await readInitiativeTree(root, initiativeId);
  return find(found?.tree, initiativeId, (block) => (block.units ?? []).some((unit) => unit.work_item_id === unitId));
}

/** El bloque de una unit, o `null` si no vive en un árbol. */
export async function blockOf(root, unitId) {
  const { initiative_id: initiativeId } = await getWorkItem(root, unitId);
  return blockContaining(root, initiativeId, unitId);
}

/**
 * ¿Construye una unit sobre la entrega de la otra? Sí, si las dos son de código
 * y del mismo bloque (21.1.0, #90): una unit de código sólo se cierra con el
 * PASS de su bloque, y el bloque no se audita hasta que entregan todas, así que
 * lo que una entregó es la base de sus hermanas y el bloque las juzga juntas.
 * Es la única fuente de la regla: la dependencia se cumple con la entrega
 * (`dependencyResolver`) y la reserva sin titular no retiene
 * (`retainingReservation`). Hasta 21.1.0 sólo la conocía la dependencia, y la
 * reserva de la entregada retenía a la hermana que debía entregar para cerrarla.
 *
 * Devuelve el predicado `(left, right)`, sobre units `{ id, kind }`, que
 * recuerda el bloque de cada unit que lee.
 */
export function blockSiblings(root) {
  const refs = new Map();
  const refOf = async (id) => {
    if (!refs.has(id)) refs.set(id, (await blockOf(root, id))?.ref ?? null);
    return refs.get(id);
  };
  return async (left, right) => {
    if (left?.kind !== "code" || right?.kind !== "code" || left.id === right.id) return false;
    const block = await refOf(left.id);
    return block !== null && block === await refOf(right.id);
  };
}

/** El bloque de una referencia; `BLOCK-UNKNOWN` si su initiative no lo tiene. */
export async function readBlock(root, ref) {
  const { initiative_id: initiativeId, block_id: blockId } = parseBlockRef(ref);
  const found = await readInitiativeTree(root, initiativeId);
  const block = find(found?.tree, initiativeId, (entry) => entry.id === blockId);
  if (!block) throw new Error(`BLOCK-UNKNOWN: ${ref} no es un bloque del árbol de ${initiativeId}`);
  return block;
}
