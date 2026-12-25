import { randomBytes } from "node:crypto";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { exists } from "#core/paths";
import { basename } from "node:path";
import { machinePaths, sameRoot } from "#autonomy/machine";
import { readUnattended, sessionEnding } from "#autonomy/unattended-store";
import { t } from "#core/texts";

/**
 * Los registros de los despertares (W1, 21.6.0): uno por tick de `nilo wake`
 * en `NILO_HOME/wake/`, con su resultado y el motivo de cada proyecto. Los
 * escribe `wake` y los leen `wake:runs`, el parte y el hub. El final de cada
 * sesión que lanzó no se copia aquí: se lee de su registro en el proyecto al
 * leer el despertar (U5, 22.4.1), porque un supervisor muerto por una señal sólo
 * llega a escribir ahí.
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

/** Cuántos proyectos dieron cada motivo. */
export function countReasons(projects) {
  const reasons = {};
  for (const entry of projects) if (entry.reason) reasons[entry.reason] = (reasons[entry.reason] ?? 0) + 1;
  return reasons;
}

/**
 * El motivo de un despertar que no lanzó nada sale de sus proyectos (U5,
 * 22.4.1): uno solo se nombra con su porqué; varios se resumen con sus cuentas.
 * Si lanzó o falló algo, el motivo está en cada proyecto.
 */
export function wakeReason(outcome, projects) {
  const reasons = countReasons(projects);
  if (outcome !== "skipped") return { reasons, reason: null, why: null };
  const codes = Object.keys(reasons);
  if (codes.length === 1) {
    const [code] = codes;
    return { reasons, reason: code, why: `${code}${projects.length > 1 ? t` en los ${projects.length} proyectos` : ""}: ${projects[0].why}` };
  }
  return { reasons, reason: "several", why: codes.map((code) => `${code} (${reasons[code]})`).join(", ") };
}

/** El despertar con el final de cada sesión que lanzó, leído del proyecto, y su resumen arriba. */
async function withSessionEnds(record) {
  const projects = [];
  for (const entry of record.projects) {
    const id = entry.outcome === "launched" ? entry.session?.session_id : null;
    const session = id ? await readUnattended(entry.root, id).catch(() => null) : null;
    projects.push(session ? { ...entry, session: { ...entry.session, ...sessionEnding(session) } } : entry);
  }
  const ended = projects.filter((entry) => entry.session?.ended);
  const sessionEnded = ended.length === 1 ? ended[0].session.ended : ended.map((entry) => `${basename(entry.root)}: ${entry.session.ended}`).join("; ");
  return { ...record, reasons: record.reasons ?? countReasons(record.projects), projects, ...(sessionEnded ? { session_ended: sessionEnded } : {}) };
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
    wakes.push(await withSessionEnds(record));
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
