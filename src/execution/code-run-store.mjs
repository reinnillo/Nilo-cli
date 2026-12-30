import { join } from "node:path";
import { UNIT_REF, readJson } from "#core/json";
import { harnessPaths, resolveProject } from "#core/paths";
import { scopedList, scopedText } from "#core/read-scope";
import { unitFile, unitKey } from "#work/unit-ref";

/**
 * Dónde está el run de una unit y cómo se lee. Aparte de `#execution/code-run`,
 * que lo mueve y carga todo lo que ejecuta: `next` sólo lo lee, y lo que un
 * comando importa es más de la mitad de lo que tarda (MT1, 1.8.0).
 */

/** El id de una unit, comprobado antes de nombrar un fichero con él. */
export function runUnit(id) {
  if (typeof id !== "string" || !UNIT_REF.test(id)) throw new Error(`CODE-RUN-ID-INVALID: ${id}`);
  return id;
}

export function runPath(paths, id) {
  return unitFile(paths.codeRuns, runUnit(id));
}

const archiveDirectory = (paths) => join(paths.codeRuns, "archive");

/** Dónde queda un run cuando otro lo sustituye. */
export function archivePath(paths, unitId, runId) {
  const suffix = String(runId ?? "sin-run-id").replace(/[^A-Za-z0-9._-]/g, "_") || "sin-run-id";
  return unitFile(archiveDirectory(paths), runUnit(unitId), `.${suffix}.json`);
}

/** Los runs archivados de una unit, del más reciente al más antiguo. */
export async function archivedRuns(root, unitId) {
  const directory = archiveDirectory(harnessPaths(root));
  const runs = [];
  for (const { name } of (await scopedList(directory)).filter((entry) => entry.name.startsWith(`${unitKey(unitId)}.`) && entry.name.endsWith(".json"))) {
    const run = await readJson(join(directory, name)).catch(() => null);
    if (run?.unit_id === unitId) runs.push(run);
  }
  return runs.sort((left, right) => Date.parse(right.created_at) - Date.parse(left.created_at));
}

/**
 * El run vigente de la unit, o `null` si no tiene; en un ámbito de lectura (N2, 1.0.24), su fichero se lee una vez. Un run
 * ilegible sigue siendo un error. Hasta 1.8.3 abrir un ciclo movía el anterior al archivo antes de escribir el nuevo, y un corte
 * en medio dejaba la unit sin ninguno y sin salida: si falta, el vigente es el último archivado (EN3, 1.8.4).
 */
export async function currentRun(root, id) {
  const text = await scopedText(runPath(harnessPaths(root), id));
  return text === null ? (await archivedRuns(root, id))[0] ?? null : JSON.parse(text);
}

/** El run de la unit; sin ninguno es un error. */
export async function loadRun(root, id) {
  const run = await currentRun(root, id);
  if (!run) throw new Error(`CODE-RUN-NOT-FOUND: ${id}`);
  return run;
}

export async function readCodeRun(project = ".", id) {
  return loadRun(await resolveProject(project), id);
}

export async function findCodeRun(project = ".", id) {
  return currentRun(await resolveProject(project), id);
}

/** El fichero del run vigente de la unit. */
export function codeRunPath(root, id) {
  return runPath(harnessPaths(root), id);
}
