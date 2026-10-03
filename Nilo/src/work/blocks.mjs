import { INITIATIVE_ID } from "#core/json";
import { getWorkItem } from "#work/work-items";
import { blockAuditMode } from "#work/phase-kinds";
import { isNodeNumber, readInitiativeTree } from "#work/unit-placement";

/**
 * Un bloque del árbol y cómo se audita (8.1.0, #84).
 *
 * El bloque agrupa units que `next`, los claims y el write-gate reparten en
 * paralelo. Desde 8.1.0 también puede auditarse, certificarse y commitearse
 * entero (`audit: "block"`). Quién está en un bloque y cómo se audita se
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

function describe(initiativeId, phase, session, block) {
  return { ref: blockRef(initiativeId, block.id), initiative_id: initiativeId, path: `${phase.id}/${session.id}/${block.id}`,
    title: block.title, audit: blockAuditMode(block),
    units: (block.units ?? []).map((unit) => unit.work_item_id).filter((unit) => typeof unit === "string") };
}

function find(tree, initiativeId, matches) {
  for (const phase of tree?.phases ?? []) for (const session of phase.sessions ?? []) for (const block of session.blocks ?? []) {
    if (matches(block)) return describe(initiativeId, phase, session, block);
  }
  return null;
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

/** El bloque de una referencia; `BLOCK-UNKNOWN` si su initiative no lo tiene. */
export async function readBlock(root, ref) {
  const { initiative_id: initiativeId, block_id: blockId } = parseBlockRef(ref);
  const found = await readInitiativeTree(root, initiativeId);
  const block = find(found?.tree, initiativeId, (entry) => entry.id === blockId);
  if (!block) throw new Error(`BLOCK-UNKNOWN: ${ref} no es un bloque del árbol de ${initiativeId}`);
  return block;
}
