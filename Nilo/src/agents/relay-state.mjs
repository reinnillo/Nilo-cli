import { appendFile, mkdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject, writeManagedJson } from "#core/paths";
import { safeSessionName } from "#agents/session-context";
import { serviceId } from "#knowledge/ecosystem";

/**
 * Estado del relevo autónomo: quién está presente, qué sesiones son del
 * propietario y la cadena de relevos. Vive en `.Nilo/runtime/relay` y es de
 * esta máquina: describe sesiones de Claude Code vivas aquí, no el plan.
 *
 * Aquí no se decide nada; las decisiones son de `#agents/relay`, que lee este
 * estado junto con `next`. `next` lee sólo el último fallo, para decir que la
 * sesión no se pudo relevar.
 */

/** Prefijo del prompt de una sesión de relevo: su primer mensaje no es del propietario. */
export const RELAY_MARKER = "[nilo-relevo]";
/** Prefijo del prompt de una sesión despertada para atender una petición (W3, 10.1.0): tampoco lo escribe el propietario. */
export const REQUEST_MARKER = "[nilo-peticion]";

/** Si el prompt lo escribió Nilo al abrir una sesión, no el propietario: los dos marcadores se reconocen aquí. */
export const isNiloPrompt = (prompt) => [RELAY_MARKER, REQUEST_MARKER].some((marker) => String(prompt ?? "").startsWith(marker));

/**
 * El nombre de toda sesión que Nilo abre (N1, 12.2.0): `nilo-<servicio>-<papel>`,
 * con el número del relevo detrás. En la lista de sesiones en segundo plano del
 * proveedor el nombre es lo único que se ve, y hasta 12.1.0 cada llamador lo
 * armaba sin el servicio: no se sabía qué repo trabajaba. Sólo lo usa el
 * adaptador del proveedor (`#agents/host-cli`) al lanzar.
 */
export const sessionName = ({ service, role, n = null }) => ["nilo", service, role, ...(n === null ? [] : [n])].join("-");

/**
 * El servicio con el que un proyecto nombra sus sesiones: el id de su
 * `project.name`, el mismo que el de un servicio de ecosistema, o el de su
 * carpeta si el nombre no da uno.
 */
export async function sessionService(root) {
  const config = await readJson(harnessPaths(root).config).catch(() => ({}));
  return serviceId(config.project?.name) ?? serviceId(basename(root)) ?? "proyecto";
}

/** Por defecto: autonomía activa, y el propietario está presente si escribió hace menos de 10 minutos. */
export const AUTONOMY_DEFAULTS = Object.freeze({ enabled: true, presence_minutes: 10 });

export function relayPaths(root) {
  const directory = join(harnessPaths(root).runtime, "relay");
  return { directory, presence: join(directory, "presence.json"), chain: join(directory, "chain.jsonl"),
    failure: join(directory, "failure.json"),
    progress: (sessionId) => join(directory, `progress-${safeSessionName(sessionId) ?? "sin-sesion"}.json`),
    // El mensaje del propietario que el límite de contexto retuvo (C1, 12.0.0).
    held: (sessionId) => join(directory, `held-${safeSessionName(sessionId) ?? "sin-sesion"}.json`) };
}

/** El id corto de Claude Code: los 8 primeros caracteres del sessionId. */
export const shortId = (sessionId) => String(sessionId ?? "").slice(0, 8);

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
    throw new Error("--presence-minutes debe ser un entero positivo");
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
 * Registra un mensaje del propietario en una sesión. Una sesión en la que el
 * propietario escribió alguna vez es suya (adoptada): nunca se detiene sola.
 * El primer mensaje de un relevo lo escribe Nilo, no el propietario.
 */
export async function recordPresence(root, sessionId, prompt, { now = new Date(), snapshot = null, notifiedRelay = null } = {}) {
  if (!sessionId || isNiloPrompt(prompt)) return null;
  const sessions = await readPresence(root);
  // A qué relevo vivo ya se le avisó en esta sesión: el aviso va una vez por relevo.
  const notified = notifiedRelay ?? sessions[sessionId]?.notified_relay ?? null;
  const entry = { last_prompt_at: now.toISOString(), ...(snapshot ? { snapshot } : {}), ...(notified ? { notified_relay: notified } : {}) };
  sessions[sessionId] = entry;
  await mkdir(relayPaths(root).directory, { recursive: true });
  await writeJsonAtomic(relayPaths(root).presence, { sessions });
  return entry;
}

/** ¿Está el propietario en esta sesión ahora, y es suya? */
export function presenceOf(sessions, sessionId, { now = new Date(), minutes = AUTONOMY_DEFAULTS.presence_minutes } = {}) {
  const entry = sessions[sessionId];
  if (!entry) return { adopted: false, present: false, last_prompt_at: null };
  const age = now.getTime() - Date.parse(entry.last_prompt_at);
  return { adopted: true, present: Number.isFinite(age) && age < minutes * 60_000, last_prompt_at: entry.last_prompt_at };
}

/** La última vez que el propietario escribió en cualquier sesión del proyecto, con su foto del estado. */
export function lastPresence(sessions) {
  return Object.entries(sessions).map(([session_id, entry]) => ({ session_id, ...entry }))
    .filter((entry) => !Number.isNaN(Date.parse(entry.last_prompt_at)))
    .sort((left, right) => Date.parse(right.last_prompt_at) - Date.parse(left.last_prompt_at))[0] ?? null;
}

export async function readChain(root) {
  const path = relayPaths(root).chain;
  if (!(await exists(path))) return [];
  return (await readFile(path, "utf8")).split("\n").filter(Boolean).flatMap((line) => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
}

export async function appendChain(root, entry) {
  await mkdir(relayPaths(root).directory, { recursive: true });
  const line = { at: new Date().toISOString(), ...entry };
  await appendFile(relayPaths(root).chain, `${JSON.stringify(line)}\n`, "utf8");
  return line;
}

/**
 * El último relevo lanzado que nadie cerró ni detuvo. Si sigue vivo lo dice
 * Claude Code (`claude agents --json`), no la cadena.
 */
export function openRelay(chain) {
  const relays = chain.filter((entry) => entry.event === "relay");
  const last = relays.at(-1);
  if (!last) return null;
  const ended = chain.some((entry) => ["stopped", "closed"].includes(entry.event) && entry.short_id === last.short_id
    && Date.parse(entry.at) >= Date.parse(last.at));
  return ended ? null : last;
}

/** ¿Es esta sesión la de un relevo? Se reconoce por el id corto que devolvió `claude --bg`. */
export function relayEntryFor(chain, sessionId) {
  const short = shortId(sessionId);
  return short ? chain.filter((entry) => entry.event === "relay").findLast((entry) => entry.short_id === short) ?? null : null;
}

export async function recordFailure(root, failure) {
  await mkdir(relayPaths(root).directory, { recursive: true });
  const entry = { at: new Date().toISOString(), ...failure };
  await writeJsonAtomic(relayPaths(root).failure, entry);
  await appendChain(root, { event: "failed", ...failure });
  return entry;
}

/**
 * El último intento de relevo que falló y que ningún relevo posterior superó.
 * `next` lo publica: una sesión que debía relevarse y no pudo está esperando.
 */
export async function pendingFailure(root) {
  const path = relayPaths(root).failure;
  if (!(await exists(path))) return null;
  const failure = await readJson(path).catch(() => null);
  if (!failure) return null;
  const relays = (await readChain(root)).filter((entry) => entry.event === "relay");
  const superseded = relays.some((entry) => Date.parse(entry.at) > Date.parse(failure.at));
  return superseded ? null : failure;
}
