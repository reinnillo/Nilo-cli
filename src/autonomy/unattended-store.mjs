import { randomBytes } from "node:crypto";
import { noteDeadline } from "#core/operation-inputs";
import { readdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths } from "#core/paths";
import { STALE_AFTER_MS } from "#agents/external-runs";
import { UNATTENDED_ENV } from "#autonomy/machine";
import { ownerPresence } from "#agents/relay-state";
import { archivedIds, markArchived } from "#core/archive-marks";
import { p, t } from "#core/texts";

/**
 * El almacén de las sesiones desatendidas de un proyecto (W2, 21.6.0):
 * `.Nilo/runtime/unattended/<id>/session.json`. Lo escribe su supervisor; lo
 * leen `wake` (una cuenta ocupada), `autonomy:status`, el parte y los comandos
 * que publican, que se niegan mientras una esté viva (L1). No depende de nada
 * que lance procesos: lo importan módulos que la sesión no conoce.
 */

const SESSION_ID = /^una-[a-z0-9]+-[a-f0-9]+$/;
export const newUnattendedId = () => `una-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;

export const unattendedDirectory = (root) => join(harnessPaths(root).runtime, "unattended");

export function unattendedSessionDirectory(root, sessionId) {
  if (!SESSION_ID.test(String(sessionId))) throw new Error(t`UNATTENDED-SESSION-UNKNOWN: ${JSON.stringify(sessionId)} no es una sesión desatendida (una-…)`);
  return join(unattendedDirectory(root), sessionId);
}

export const sessionPath = (root, sessionId) => join(unattendedSessionDirectory(root, sessionId), "session.json");
export const relativeToRoot = (root, path) => relative(root, path).split(sep).join("/");

export async function readUnattended(root, sessionId) {
  const path = sessionPath(root, sessionId);
  if (!(await exists(path))) throw new Error(t`UNATTENDED-SESSION-UNKNOWN: no hay sesión desatendida ${sessionId} en .Nilo/runtime/unattended`);
  return readJson(path);
}

export const writeUnattended = (root, record) => writeJsonAtomic(sessionPath(root, record.session_id), record).then(() => record);

/**
 * El relevo que pidió el propietario (AU4, 1.3.0), en su propio fichero (TK1,
 * 1.6.1): el registro lo reescribe entero el supervisor en cada latido, y un
 * latido en curso borraba la petición. Cada fichero tiene un solo escritor.
 */
const takeoverPath = (root, sessionId) => join(unattendedSessionDirectory(root, sessionId), "takeover.json");
export const requestTakeover = (root, sessionId, request) => writeJsonAtomic(takeoverPath(root, sessionId), request);
export async function requestedTakeover(root, sessionId) {
  const path = takeoverPath(root, sessionId);
  return (await exists(path)) ? readJson(path) : null;
}

/**
 * Las sesiones desatendidas del proyecto, de la más antigua a la más reciente.
 * Con `includeArchived: false` no abre las que el archivado marcó (N1, 1.0.25):
 * terminadas y ya nombradas al propietario, ninguna decisión pregunta por ellas.
 */
export async function listUnattended(root, { includeArchived = true } = {}) {
  const directory = unattendedDirectory(root);
  if (!(await exists(directory))) return [];
  const sessions = [];
  const entries = await readdir(directory, { withFileTypes: true });
  const archived = includeArchived ? new Set() : archivedIds(entries);
  for (const entry of entries) {
    if (!entry.isDirectory() || !SESSION_ID.test(entry.name) || archived.has(entry.name)) continue;
    const record = await readJson(join(directory, entry.name, "session.json")).catch(() => null);
    if (record) sessions.push(record);
  }
  return sessions.sort((left, right) => String(left.started_at).localeCompare(String(right.started_at)));
}

/** ¿Sigue viva? `RUNNING` con un latido reciente: uno sin latido perdió a su supervisor, como un run externo (K2). */
export function isAlive(session, now = Date.now()) {
  const beat = Date.parse(session.heartbeat_at ?? session.started_at);
  const alive = session.status === "RUNNING" && now - beat < STALE_AFTER_MS;
  // Viva hasta que su latido caduca (RD3, 1.6.0).
  if (alive) noteDeadline(beat + STALE_AFTER_MS);
  return alive;
}

/** Marca como archivada cada sesión desatendida terminada y ya nombrada (N1, 1.0.25). Devuelve las marcadas. */
export async function archiveSettledUnattended(root) {
  const marked = [];
  for (const session of await listUnattended(root, { includeArchived: false })) {
    if (session.status === "RUNNING" || !session.announced_at || !SESSION_ID.test(String(session.session_id))) continue;
    await markArchived(unattendedDirectory(root), session.session_id);
    marked.push(session.session_id);
  }
  return marked;
}

/** La sesión desatendida viva del proyecto, o null. */
export async function liveUnattended(root, { now = Date.now() } = {}) {
  // Una viva está RUNNING: nunca está archivada.
  return (await listUnattended(root, { includeArchived: false })).find((session) => isAlive(session, now)) ?? null;
}

/**
 * ¿Se pide publicar desde lo desatendido? (L1, 21.6.0). Lo es la propia sesión
 * (su entorno lleva su id) y, mientras haya una viva y el propietario no esté,
 * cualquier proceso del proyecto: así el agente no se libra quitando la
 * variable de su entorno. Desde 1.3.0 (AU4) el chat del propietario convive con
 * la desatendida en otra initiative: con él presente, lo que publica su sesión
 * es suyo. Devuelve la causa, o null.
 */
export async function unattendedPublishing(root, { env = process.env, now = Date.now() } = {}) {
  if (env[UNATTENDED_ENV]) return { session_id: env[UNATTENDED_ENV], source: t("entorno") };
  const live = await liveUnattended(root, { now });
  if (!live || (await ownerPresence(root, { now: new Date(now) })).present) return null;
  return { session_id: live.session_id, source: t("registro") };
}

/** Niega una acción que publica mientras trabaja lo desatendido: espera a que entre el propietario. */
export async function assertNotUnattended(root, action, { env = process.env } = {}) {
  const cause = await unattendedPublishing(root, { env });
  if (cause) {
    throw new Error(t(p`UNATTENDED-PUBLISH-FORBIDDEN: ${action} publica fuera de la máquina y lo desatendido es reversible: la sesión desatendida ${cause.session_id} `,
      "trabaja en su rama y lo que publica espera a que entre el propietario"));
  }
}

/**
 * Cómo terminó una sesión desatendida, leído de su registro (U5, 22.4.1): es la
 * única fuente de su final. El supervisor que muere por una señal escribe aquí
 * su INTERRUPTED y no llega a cerrar nada más, así que quien quiera el final (el
 * registro del despertar, `autonomy:status`) lo lee de aquí. Una que sigue
 * RUNNING sin latir perdió a su supervisor.
 */
export function sessionEnding(session, now = Date.now()) {
  const finished = session.status !== "RUNNING";
  const lost = !finished && !isAlive(session, now);
  const duration = Date.parse(session.finished_at ?? "") - Date.parse(session.started_at ?? "");
  const cause = session.interrupted ? (session.interrupted.signal ?? session.interrupted.by) : null;
  const summary = Object.fromEntries(Object.entries({ session_id: session.session_id, status: session.status, started_at: session.started_at ?? null,
    finished_at: session.finished_at ?? null, duration_s: finished && Number.isFinite(duration) ? Math.round(duration / 1000) : null,
    interrupted: session.interrupted?.by ?? null, signal: session.interrupted?.signal ?? null,
    account_paused: session.account_paused ? { reason: session.account_paused.reason, until: session.account_paused.until } : null,
    ...(lost ? { lost: true } : {}) }).filter(([, value]) => value !== null));
  const ended = finished ? `${session.status}${cause ? ` (${cause})` : ""}${summary.duration_s !== undefined ? t`, a los ${summary.duration_s} s` : ""}`
    : lost ? t`sin supervisor: dejó de latir el ${session.heartbeat_at ?? session.started_at}` : null;
  return { ...summary, ...(ended ? { ended } : {}) };
}
