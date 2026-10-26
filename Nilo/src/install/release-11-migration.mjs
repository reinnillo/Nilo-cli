import { isOpenStatus } from "#work/unit-states";
import { unitWriteOutsideProblem } from "#work/work-items";

/**
 * Lo que `upgrade` hace con un proyecto 10.x al llevarlo a 11.0.0 (G1): una unit
 * sólo escribe en su repo.
 *
 * - Una unit abierta que escribe fuera no se toca: cambiar lo que entrega es
 *   decisión del planner. El informe la lista, y `claim` y `next` la retienen.
 */

/** Las units abiertas de `entries` (las de `snapshotQueue`) que escriben fuera de su repo, con el motivo. */
export async function openUnitsWritingOutside(root, entries) {
  const found = [];
  for (const { id, item } of entries) {
    if (!isOpenStatus(item?.status)) continue;
    const problem = await unitWriteOutsideProblem(root, item);
    if (problem) found.push({ id, status: item.status, problem });
  }
  return found;
}
