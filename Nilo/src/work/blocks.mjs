import { INITIATIVE_ID } from "#core/json";
import { t } from "#core/texts";
import { getWorkItem } from "#work/work-items";
import { isNodeNumber, readArchivedTree, readInitiativeTree, treeBlocks } from "#work/unit-placement";

/**
 * Un bloque del árbol (8.1.0, #84).
 *
 * El bloque agrupa units que `next`, los claims y el write-gate reparten en
 * paralelo. Cada entrega se juzga por separado (VF2, 1.7.0) y, con la última, el
 * bloque se comprueba junto. Quién está en un bloque se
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
    throw new Error(t`BLOCK-REF-INVALID: ${JSON.stringify(ref ?? null)} no es la referencia de un bloque (<initiative>/B-000)`);
  }
  return { initiative_id: initiativeId, block_id: blockId };
}

const unitIds = (block) => (block?.units ?? []).map((unit) => unit.work_item_id).filter((unit) => typeof unit === "string");

/**
 * El bloque que cumple `matches`, o `null`. Una unit que se cierra pasa al árbol
 * archivado sin esperar a sus hermanas (VF2, 1.7.0), así que el bloque son las
 * dos partes: primero lo cerrado y después lo que sigue en la cola.
 */
async function findBlock(root, initiativeId, matches) {
  const trees = [(await readInitiativeTree(root, initiativeId))?.tree, await readArchivedTree(root, initiativeId)].filter(Boolean);
  const found = trees.flatMap((tree) => treeBlocks(tree)).find(({ block }) => matches(block));
  if (!found) return null;
  const id = found.block.id;
  const parts = trees.toReversed().map((tree) => treeBlocks(tree).find(({ block }) => block.id === id)?.block);
  return { ref: blockRef(initiativeId, id), initiative_id: initiativeId, path: `${found.phase.id}/${id}`, title: found.block.title,
    units: [...new Set(parts.flatMap(unitIds))] };
}

/** El bloque de la initiative que contiene la unit, o `null` si no está en ningún bloque de su árbol. */
export async function blockContaining(root, initiativeId, unitId) {
  return initiativeId ? findBlock(root, initiativeId, (block) => unitIds(block).includes(unitId)) : null;
}

/** El bloque de una unit, o `null` si no vive en un árbol. */
export async function blockOf(root, unitId) {
  const { initiative_id: initiativeId } = await getWorkItem(root, unitId);
  return blockContaining(root, initiativeId, unitId);
}

/**
 * ¿Construye una unit sobre la entrega de la otra? Sí, si las dos son de código
 * y del mismo bloque (12.3.0; #90 en 21.1.0): la que depende empieza con la
 * entrega de la otra, sin esperar su veredicto (`dependencyResolver`), y se juzga
 * detrás de ella (`blockAuditState`). Es la única fuente de la regla.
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
  const block = await findBlock(root, initiativeId, (entry) => entry.id === blockId);
  if (!block) throw new Error(t`BLOCK-UNKNOWN: ${ref} no es un bloque del árbol de ${initiativeId}`);
  return block;
}
