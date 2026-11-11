import { randomBytes } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths } from "#core/paths";

/**
 * El almacén de los runs de agentes externos (R1, 21.3.0): el único que sabe
 * dónde vive un run y cómo se lee y se escribe su `run.json`.
 *
 * En 21.2.0 `runExternalAgent` lo escribía en línea. Lo leen también `next`, el
 * brief del rol, `external:list` y la detección de runs huérfanos: cada uno con
 * su propia lectura sería la misma regla repetida.
 */

/** Donde viven los runs de agentes externos: los escribe la CLI, salvo el `out/` de cada uno (`HARNESS_AREAS`). */
export const externalRunsDirectory = (root) => join(harnessPaths(root).runtime, "external");

/** Un id de run: `ext-<tiempo>-<azar>`. Nada más en el directorio empieza así. */
export const newExternalRunId = () => `ext-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;

const RUN_ID = /^ext-[a-z0-9]+-[a-f0-9]+$/;

export function externalRunDirectory(root, runId) {
  if (typeof runId !== "string" || !RUN_ID.test(runId)) throw new Error(`EXTERNAL-RUN-UNKNOWN: ${JSON.stringify(runId)} no es un id de run externo (ext-…)`);
  return join(externalRunsDirectory(root), runId);
}

export const externalRunPath = (root, runId) => join(externalRunDirectory(root, runId), "run.json");

export async function writeExternalRun(root, record) {
  await writeJsonAtomic(externalRunPath(root, record.run_id), record);
  return record;
}

/** El run, o un error que dice que no existe. */
export async function readExternalRun(root, runId) {
  const path = externalRunPath(root, runId);
  if (!(await exists(path))) throw new Error(`EXTERNAL-RUN-UNKNOWN: no hay run ${runId} en .Nilo/runtime/external`);
  return readJson(path);
}

/**
 * Los runs, del más antiguo al más reciente, filtrados por unit, proveedor o
 * initiative. Un directorio sin `run.json` legible no es un run.
 */
export async function listExternalRuns(root, { unit, provider, initiative } = {}) {
  const directory = externalRunsDirectory(root);
  if (!(await exists(directory))) return [];
  const runs = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || !RUN_ID.test(entry.name)) continue;
    const record = await readJson(join(directory, entry.name, "run.json")).catch(() => null);
    if (!record) continue;
    if (unit !== undefined && record.work_item_id !== unit) continue;
    if (provider !== undefined && record.provider !== provider) continue;
    if (initiative !== undefined && record.initiative_id !== initiative) continue;
    runs.push(record);
  }
  return runs.sort((left, right) => String(left.started_at).localeCompare(String(right.started_at)) || left.run_id.localeCompare(right.run_id));
}
