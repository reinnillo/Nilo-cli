import { randomBytes } from "node:crypto";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { exists } from "#core/paths";
import { machinePaths, sameRoot } from "#autonomy/machine";

/**
 * Los registros de los despertares (W1, 21.6.0): uno por tick de `nilo wake`
 * en `NILO_HOME/wake/`, con su resultado y el motivo de cada proyecto. Los
 * escribe `wake`, el supervisor de la sesión desatendida deja en ellos su final
 * (W2) y los leen `wake:runs` y el parte.
 */

const KEEP_RECORDS = 500;
export const newWakeId = () => `wake-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
const WAKE_ID = /^wake-[a-z0-9]+-[a-f0-9]+$/;

export async function writeWakeRecord(env, record) {
  const directory = machinePaths(env).wake;
  await writeJsonAtomic(join(directory, `${record.wake_id}.json`), record);
  // Sólo los últimos: el registro es para saber qué pasó, no un archivo que crece sin fin.
  const names = (await readdir(directory)).filter((name) => WAKE_ID.test(name.replace(/\.json$/, ""))).sort();
  for (const name of names.slice(0, Math.max(0, names.length - KEEP_RECORDS))) await rm(join(directory, name), { force: true });
  return record;
}

/** Reescribe la entrada de un proyecto en el registro de un despertar: lo usa el supervisor para dejar el final de la sesión. */
export async function updateWakeProject(env, wakeId, root, patch) {
  const path = join(machinePaths(env).wake, `${wakeId}.json`);
  if (!(await exists(path))) return null;
  const record = await readJson(path);
  const projects = record.projects.map((entry) => (sameRoot(entry.root, root) ? { ...entry, ...patch } : entry));
  return writeJsonAtomic(path, { ...record, projects }).then(() => ({ ...record, projects }));
}

/** `nilo wake:runs`: los despertares, del más reciente al más antiguo, con su resultado y su motivo. */
export async function wakeRuns({ env = process.env, since, project } = {}) {
  const directory = machinePaths(env).wake;
  if (!(await exists(directory))) return { wakes: [] };
  const names = (await readdir(directory)).filter((name) => WAKE_ID.test(name.replace(/\.json$/, ""))).sort().reverse();
  const limit = since === undefined ? 20 : Infinity;
  const wakes = [];
  for (const name of names) {
    const record = await readJson(join(directory, name)).catch(() => null);
    if (!record) continue;
    if (since !== undefined && Date.parse(record.at) < Date.parse(since)) continue;
    if (project !== undefined && !record.projects.some((entry) => sameRoot(entry.root, project))) continue;
    wakes.push(record);
    if (wakes.length >= limit) break;
  }
  return { wakes };
}

/**
 * El último despertar que lanzó una sesión con ese motivo en el proyecto, o
 * null (I3, 21.7.0): de aquí sale cuándo vence la próxima inspección. Un
 * lanzamiento fallido no cuenta (el siguiente tick lo reintenta); uno que se
 * lanzó sí, aunque su sesión acabara mal: si no, una sesión que cae al arrancar
 * se relanzaría en cada tick.
 */
export async function lastLaunch(env, root, motive) {
  const directory = machinePaths(env).wake;
  if (!(await exists(directory))) return null;
  const names = (await readdir(directory)).filter((name) => WAKE_ID.test(name.replace(/\.json$/, ""))).sort().reverse();
  for (const name of names) {
    const record = await readJson(join(directory, name)).catch(() => null);
    const entry = record?.projects?.find((project) => sameRoot(project.root, root) && project.outcome === "launched" && project.motive === motive);
    if (entry) return { at: record.at, wake_id: record.wake_id, session: entry.session?.session_id ?? null };
  }
  return null;
}
