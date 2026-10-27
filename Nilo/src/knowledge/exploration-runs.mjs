import { join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths } from "#core/paths";
import { withLock } from "#core/lock";

/**
 * Las corridas de exploración (18.0.0): `.Nilo/exploration/runs.json`, la única
 * fuente de qué unit explora qué dimensión, cuál clasifica y cuándo se
 * clasificó y se aplicó. La escribe `nilo explore` y la leen el registro de
 * hallazgos, la clasificación, el informe y `next`.
 */

const RUNS_SCHEMA_VERSION = "1.0.0";
const LOCK = "exploration-runs";

export const runsPath = (root) => join(harnessPaths(root).exploration, "runs.json");

export async function readRuns(root) {
  const path = runsPath(root);
  return (await exists(path)) ? (await readJson(path)).runs ?? [] : [];
}

/** La corrida en curso (la última), o null. */
export async function currentRun(root) {
  return (await readRuns(root)).at(-1) ?? null;
}

/** Añade una corrida que compone `build(runs)`, bajo el lock de las corridas. */
export async function appendRun(root, build) {
  return withLock(harnessPaths(root).locks, LOCK, async () => {
    const runs = await readRuns(root);
    const run = build(runs);
    await writeJsonAtomic(runsPath(root), { schema_version: RUNS_SCHEMA_VERSION, runs: [...runs, run] });
    return run;
  });
}

/** Cambia la corrida `id` con `patch` (un objeto o una función de la corrida). */
export async function updateRun(root, id, patch) {
  return withLock(harnessPaths(root).locks, LOCK, async () => {
    const runs = await readRuns(root);
    const index = runs.findIndex((run) => run.id === id);
    if (index < 0) throw new Error(`EXPLORE-RUN-UNKNOWN: no hay corrida ${id}`);
    runs[index] = { ...runs[index], ...(typeof patch === "function" ? patch(runs[index]) : patch) };
    await writeJsonAtomic(runsPath(root), { schema_version: RUNS_SCHEMA_VERSION, runs });
    return runs[index];
  });
}
