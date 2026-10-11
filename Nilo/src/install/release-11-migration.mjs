import { isOpenStatus } from "#work/unit-states";
import { unitWriteOutsideProblem } from "#work/work-items";

/**
 * Lo que `upgrade` hace con un proyecto 10.x al llevarlo a 11.0.0 (G1): una unit
 * sólo escribe en su repo.
 *
 * - Un mount `read-write` del runner (fuera del proyecto ya no se admite, y
 *   dentro nunca se admitió) pasa a `read-only`, y el informe dice cuáles: las
 *   pruebas siguen viendo el hermano, pero no escriben en él. Una copia efímera
 *   no es un mount del host y se conserva.
 * - Una unit abierta que escribe fuera no se toca: cambiar lo que entrega es
 *   decisión del planner. El informe la lista, y `claim` y `next` la retienen.
 */

/** La config del runner con cada mount escribible del host en sólo lectura, y cuáles cambiaron. */
export function readOnlyExtraMounts(docker = {}) {
  const converted = [];
  const extra_mounts = (docker.extra_mounts ?? []).map((entry) => {
    if (entry?.mode === "ephemeral" || entry?.read_only !== false) return entry;
    converted.push(entry.host_path);
    return { ...entry, read_only: true };
  });
  return { docker: { ...docker, extra_mounts }, converted };
}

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
