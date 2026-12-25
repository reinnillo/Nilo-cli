import { UNIT_REF, readJson } from "#core/json";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { scopedText } from "#core/read-scope";
import { unitFile } from "#work/unit-ref";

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

/** El run de la unit; en un ámbito de lectura (N2, 1.0.24), su fichero se lee una vez. */
export async function loadRun(root, id) {
  const text = await scopedText(runPath(harnessPaths(root), id));
  if (text === null) throw new Error(`CODE-RUN-NOT-FOUND: ${id}`);
  return JSON.parse(text);
}

export async function readCodeRun(project = ".", id) {
  return loadRun(await resolveProject(project), id);
}

/** El run vigente de la unit, o `null` si no tiene: un run ilegible sigue siendo un error. */
export async function findCodeRun(project = ".", id) {
  const root = await resolveProject(project);
  const path = runPath(harnessPaths(root), id);
  return (await exists(path)) ? readJson(path) : null;
}

/** El fichero del run vigente de la unit. */
export function codeRunPath(root, id) {
  return runPath(harnessPaths(root), id);
}
