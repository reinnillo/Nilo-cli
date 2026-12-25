import { join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths } from "#core/paths";
import { withLock } from "#core/lock";
import { t } from "#core/texts";

/**
 * Las pasadas de la inspección (21.7.0): `.Nilo/exploration/inspections.json`,
 * la única fuente de qué comprobó cada pasada sin modelo (I1), qué alcance tuvo
 * cada pasada con modelo (I2) y su línea base: el HEAD hasta el que ya se
 * revisó. La escriben `nilo inspect`, `inspect:explore` e `inspect:triage`, y la
 * leen el registro de hallazgos y el parte.
 */

export const INSPECTIONS_FILE = "inspections.json";
/** La initiative fija de la capa con modelo: sus exploradores y la unit que convierte lo encontrado en trabajo. */
export const INSPECTION_INITIATIVE = "inspeccion-proyecto";
/** La initiative de lo que la inspección arregla sola, en la rama de lo desatendido (T1). */
export const MAINTENANCE_INITIATIVE = "mantenimiento";

const inspectionsPath = (root) => join(harnessPaths(root).exploration, INSPECTIONS_FILE);

export async function readInspections(root) {
  const path = inspectionsPath(root);
  return (await exists(path)) ? (await readJson(path)).runs ?? [] : [];
}

/** Añade una pasada (`build(runs)`) o cambia la `id` con `patch`, bajo el lock de las inspecciones. */
export async function writeInspection(root, { build = null, id = null, patch = null }) {
  return withLock(harnessPaths(root).locks, "inspections", async () => {
    const runs = await readInspections(root);
    let run;
    if (build) { run = build(runs); runs.push(run); } else {
      const index = runs.findIndex((entry) => entry.id === id);
      if (index < 0) throw new Error(t`INSPECT-RUN-UNKNOWN: no hay pasada de inspección ${id}`);
      run = runs[index] = { ...runs[index], ...(typeof patch === "function" ? patch(runs[index]) : patch) };
    }
    await writeJsonAtomic(inspectionsPath(root), { schema_version: "1.0.0", runs });
    return run;
  });
}

export const nextInspectionId = (runs) => `I-${String(runs.length + 1).padStart(3, "0")}`;

/** La pasada con modelo en curso (sus exploradores registran hallazgos), o null. */
export async function openModelInspection(root) {
  return (await readInspections(root)).filter((run) => run.layer === "model" && !run.finished_at).at(-1) ?? null;
}

/** La línea base: el HEAD de la última pasada con modelo terminada, o null si nunca hubo una. */
export async function inspectionBaseline(root) {
  const last = (await readInspections(root)).filter((run) => run.layer === "model" && run.finished_at && run.head).at(-1);
  return last ? { head: last.head, inspection: last.id, at: last.finished_at } : null;
}
