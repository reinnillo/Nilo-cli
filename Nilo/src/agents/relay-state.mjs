import { mkdir } from "node:fs/promises";
import { noteDeadline } from "#core/operation-inputs";
import { join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject, writeManagedJson } from "#core/paths";
import { withLock } from "#core/lock";
import { safeSessionName } from "#agents/session-context";
import { t } from "#core/texts";

/**
 * Estado de la autonomía de la sesión: quién está presente y el progreso con
 * que Stop decide seguir. Vive en `.Nilo/runtime/relay` (el nombre es de cuando
 * guardaba también la cadena de relevos, que 15.0.0 retira) y es de esta
 * máquina: describe sesiones vivas aquí, no el plan.
 *
 * Aquí no se decide nada; las decisiones son de `#agents/relay`.
 */

/** Por defecto: autonomía activa, y el propietario está presente si escribió hace menos de 10 minutos. */
const LAST_MESSAGE_CHARS = 1_000;
export const AUTONOMY_DEFAULTS = Object.freeze({ enabled: true, presence_minutes: 10 });

export function relayPaths(root) {
  const directory = join(harnessPaths(root).runtime, "relay");
  return { directory, presence: join(directory, "presence.json"),
    progress: (sessionId) => join(directory, `progress-${safeSessionName(sessionId) ?? "sin-sesion"}.json`) };
}

/** La autonomía es del proyecto: `agent_runtime.autonomy` en la config, con los valores por defecto. */
export async function autonomySettings(root) {
  const config = await readJson(harnessPaths(root).config).catch(() => ({}));
  const autonomy = config?.agent_runtime?.autonomy ?? {};
  return { enabled: autonomy.enabled ?? AUTONOMY_DEFAULTS.enabled,
    presence_minutes: Number.isInteger(autonomy.presence_minutes) && autonomy.presence_minutes > 0
      ? autonomy.presence_minutes : AUTONOMY_DEFAULTS.presence_minutes };
}

/** `nilo agents:autonomy`: sin cambios, muestra; con ellos, los escribe en la config. */
export async function configureAutonomy({ project = ".", enabled, presenceMinutes } = {}) {
  const root = await resolveProject(project);
  if (presenceMinutes !== undefined && !(Number.isInteger(presenceMinutes) && presenceMinutes > 0)) {
    throw new Error(t("--presence-minutes debe ser un entero positivo"));
  }
  if (enabled === undefined && presenceMinutes === undefined) return { status: "current", autonomy: await autonomySettings(root) };
  const path = harnessPaths(root).config;
  const config = await readJson(path);
  const autonomy = { ...(config.agent_runtime?.autonomy ?? {}),
    ...(enabled === undefined ? {} : { enabled }), ...(presenceMinutes === undefined ? {} : { presence_minutes: presenceMinutes }) };
  // Un cambio gobernado de la config no es deriva: la via comun lo reestampa en el manifest.
  await writeManagedJson(path, { ...config, agent_runtime: { ...config.agent_runtime, autonomy } });
  return { status: "configured", autonomy: await autonomySettings(root) };
}

export async function readPresence(root) {
  const path = relayPaths(root).presence;
  return (await exists(path)) ? (await readJson(path).catch(() => null))?.sessions ?? {} : {};
}

/**
 * Registra un mensaje del propietario en una sesión, con la foto del estado en
 * ese momento: de ahí cuenta el parte de ausencia. `chat`: escribió desde un chat, no
 * desde la terminal (CH5, 1.7.5).
 */
export async function recordPresence(root, sessionId, { now = new Date(), snapshot = null, chat = false } = {}) {
  if (!sessionId) return null;
  const sessions = await readPresence(root);
  const entry = { last_prompt_at: now.toISOString(), ...(chat ? { chat: true } : {}), ...(snapshot ? { snapshot } : {}) };
  sessions[sessionId] = entry;
  await mkdir(relayPaths(root).directory, { recursive: true });
  await writeJsonAtomic(relayPaths(root).presence, { sessions });
  return entry;
}

/**
 * El turno de una sesión de la terminal terminó y le toca a él (CH5, 1.7.5): cuándo y lo último
 * que dijo. Dura hasta que vuelva a escribir en ella.
 */
export async function recordTurnEnd(root, sessionId, { now = new Date(), message = null } = {}) {
  const sessions = await readPresence(root);
  if (!sessions[sessionId] || sessions[sessionId].chat) return;
  sessions[sessionId] = { ...sessions[sessionId], ended_at: now.toISOString(), last_message: typeof message === "string" ? message.slice(0, LAST_MESSAGE_CHARS) : null };
  await writeJsonAtomic(relayPaths(root).presence, { sessions });
}

/** La última vez que escribió en una terminal de este proyecto, o null. */
export const terminalPresence = (sessions) => lastPresence(Object.fromEntries(Object.entries(sessions).filter(([, entry]) => !entry.chat)));

/** La última vez que el propietario escribió en cualquier sesión del proyecto, con su foto del estado. */
export function lastPresence(sessions) {
  return Object.entries(sessions).map(([session_id, entry]) => ({ session_id, ...entry }))
    .filter((entry) => !Number.isNaN(Date.parse(entry.last_prompt_at)))
    .sort((left, right) => Date.parse(right.last_prompt_at) - Date.parse(left.last_prompt_at))[0] ?? null;
}

/**
 * ¿Está el propietario presente? Escribió en alguna sesión del proyecto hace
 * menos de `presence_minutes` (W1, 21.6.0). Es lo que impide a `wake` lanzar y
 * lo que hace ceder a una sesión desatendida: él gana.
 */
export async function ownerPresence(root, { now = new Date() } = {}) {
  const { presence_minutes: minutes } = await autonomySettings(root);
  const last = lastPresence(await readPresence(root));
  const age = last ? now.getTime() - Date.parse(last.last_prompt_at) : null;
  return { present: age !== null && age >= 0 && age < minutes * 60_000, last_prompt_at: last?.last_prompt_at ?? null, session_id: last?.session_id ?? null, presence_minutes: minutes };
}

/**
 * Quién trabaja cada initiative (W3, 21.6.0; AU4, 1.3.0): un lease con
 * caducidad por initiative en `.Nilo/runtime/relay/leases.json`. Hasta 1.3.0 era
 * uno por proyecto, y un chat del propietario abierto para preguntar paraba toda
 * la autonomía aunque no tocara su initiative: el conflicto real es la
 * initiative, no la sesión. Lo toma la sesión que trabaja una initiative (la
 * desatendida al abrirse y en cada fin de turno, la del chat en su fin de turno)
 * y nadie se lo quita a una sesión viva: `next` en otra sesión deja fuera esa
 * initiative y lo dice. El relevo (`autonomy:takeover`) es la única forma de
 * pasarlo de la desatendida al chat. Uno caducado no retiene a nadie.
 *
 * Quien lo tiene lo suelta al terminar (U4, 22.4.1): la sesión en su SessionEnd,
 * la desatendida al cerrarla su supervisor. Tomarlo y soltarlo van bajo el mismo
 * candado.
 */
export const LEASE_MINUTES = 30;

/**
 * ¿Le queda a un lease propio menos de la mitad de su vida? Sólo entonces se
 * renueva (RD3, 1.6.0): renovarlo en cada mensaje reescribía el fichero sin
 * cambiar quién trabaja qué, y cada reescritura obligaba a repetir la decisión
 * de `next`, que lo lee. Con mensajes a menos de media vida de distancia sigue
 * sin caducar, como antes.
 */
const renewable = (lease, now) => Date.parse(lease.expires_at) - now.getTime() < (LEASE_MINUTES * 60_000) / 2;

const leasesPath = (root) => join(relayPaths(root).directory, "leases.json");
const withLease = (root, operation, options) => withLock(harnessPaths(root).locks, "lease", operation, options);

/**
 * Lo que un cierre de sesión espera por el candado (CX1, 1.7.1). Codex mata un
 * SessionEnd a los 3 s, y arrancar el hook y la CLI gasta cerca de uno, o dos con la
 * máquina cargada: con la espera de los demás comandos (5 s) moriría esperando, sin
 * dejar constancia. El candado se tiene milisegundos; si no se consigue, el lease
 * caduca solo.
 */
export const SESSION_END_LOCK_MS = 500;

async function readLeases(root) {
  const path = leasesPath(root);
  return (await exists(path)) ? (await readJson(path).catch(() => null))?.initiatives ?? {} : {};
}

async function writeLeases(root, initiatives) {
  await mkdir(relayPaths(root).directory, { recursive: true });
  await writeJsonAtomic(leasesPath(root), { schema_version: "2.0.0", initiatives });
}

const alive = (lease, now) => {
  const live = Boolean(lease) && !lease.released && Date.parse(lease.expires_at) > now.getTime();
  // Un lease vivo deja de serlo al vencer: la decisión que lo contó deja de valer entonces (RD3, 1.6.0).
  if (live) noteDeadline(lease.expires_at);
  return live;
};

/** Las initiatives con un lease vivo: `{ initiative: lease }`. */
export async function liveLeases(root, { now = new Date() } = {}) {
  return Object.fromEntries(Object.entries(await readLeases(root)).filter(([, lease]) => alive(lease, now)));
}

/**
 * Las initiatives que lleva una sesión, la última primero (SS1, 1.8.0). Valen
 * aunque su lease haya vencido, porque un turno puede durar más que él sin
 * renovarlo, pero no si la sesión lo soltó o si otra la tomó después.
 */
export async function carriedInitiatives(root, sessionId) {
  return Object.entries(await readLeases(root)).filter(([, lease]) => lease.holder === sessionId && !lease.released)
    .sort(([, left], [, right]) => Date.parse(right.renewed_at) - Date.parse(left.renewed_at)).map(([initiative]) => initiative);
}

/** La initiative que trabajaba una sesión que se acaba de cortar (MC7, 1.7.3), o null. */
export const heldInitiative = async (root, sessionId) => (await carriedInitiatives(root, sessionId))[0] ?? null;

/** Las initiatives que trabaja otra sesión viva que no es `sessionId`: las que `next` le deja fuera. */
export async function initiativesHeldByOthers(root, sessionId, { now = new Date() } = {}) {
  return Object.fromEntries(Object.entries(await liveLeases(root, { now })).filter(([, lease]) => lease.holder !== sessionId));
}

/**
 * Toma o renueva el lease de una initiative para una sesión. No se lo quita a
 * otra sesión viva: devuelve si quedó en sus manos y, si no, quién lo tiene.
 */
export async function takeLease(root, sessionId, { initiative, unattended = null, now = new Date() } = {}) {
  if (!sessionId || !initiative) return { held: false, holder: null };
  return withLease(root, async () => {
    const leases = await readLeases(root);
    const current = alive(leases[initiative], now) ? leases[initiative] : null;
    if (current && current.holder !== sessionId) return { held: false, holder: current.holder, unattended: current.unattended ?? null };
    if (current && (current.unattended ?? null) === unattended && !renewable(current, now)) return { held: true, holder: sessionId, initiative };
    leases[initiative] = { holder: sessionId, unattended, taken_at: current?.taken_at ?? now.toISOString(), renewed_at: now.toISOString(),
      expires_at: new Date(now.getTime() + LEASE_MINUTES * 60_000).toISOString() };
    await writeLeases(root, leases);
    return { held: true, holder: sessionId, initiative };
  });
}

/** Renueva los leases vivos de una sesión que pasaron de media vida (cada mensaje del propietario en ella); devuelve los renovados. */
export async function renewLeases(root, sessionId, { now = new Date() } = {}) {
  if (!sessionId) return [];
  return withLease(root, async () => {
    const leases = await readLeases(root);
    const own = Object.keys(leases).filter((id) => leases[id].holder === sessionId && alive(leases[id], now) && renewable(leases[id], now));
    for (const id of own) leases[id] = { ...leases[id], renewed_at: now.toISOString(), expires_at: new Date(now.getTime() + LEASE_MINUTES * 60_000).toISOString() };
    if (own.length) await writeLeases(root, leases);
    return own;
  });
}

/**
 * Suelta los leases de quien termina: la sesión del host por su `session_id`
 * (`holder`), o la desatendida por su id (`unattended`). A nadie más. Devuelve
 * las initiatives que soltó. `lockMs` acota la espera por el candado de quien tiene plazo.
 */
export async function releaseLease(root, { holder = null, unattended = null, now = new Date(), lockMs } = {}) {
  if (!holder && !unattended) return [];
  return withLease(root, async () => {
    const leases = await readLeases(root);
    const owned = Object.keys(leases).filter((id) => alive(leases[id], now)
      && ((holder && leases[id].holder === holder) || (unattended && leases[id].unattended === unattended)));
    for (const id of owned) leases[id] = { ...leases[id], expires_at: now.toISOString(), released: true, released_at: now.toISOString() };
    if (owned.length) await writeLeases(root, leases);
    return owned;
  }, { timeoutMs: lockMs });
}

/** El relevo (AU4): los leases de la sesión desatendida pasan a `to`. Devuelve las initiatives que pasaron. */
export async function transferLeases(root, { unattended, to, now = new Date() } = {}) {
  return withLease(root, async () => {
    const leases = await readLeases(root);
    const moved = Object.keys(leases).filter((id) => alive(leases[id], now) && leases[id].unattended === unattended);
    for (const id of moved) {
      leases[id] = { holder: to, unattended: null, taken_at: now.toISOString(), renewed_at: now.toISOString(), took_from: leases[id].holder,
        expires_at: new Date(now.getTime() + LEASE_MINUTES * 60_000).toISOString() };
    }
    if (moved.length) await writeLeases(root, leases);
    return moved;
  });
}
