import { mkdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject, writeManagedJson } from "#core/paths";
import { safeSessionName } from "#agents/session-context";
import { serviceId } from "#knowledge/ecosystem";

/**
 * Estado de la autonomía de la sesión: quién está presente y el progreso con
 * que Stop decide seguir. Vive en `.Nilo/runtime/relay` (el nombre es de cuando
 * guardaba también la cadena de relevos, que 15.0.0 retira) y es de esta
 * máquina: describe sesiones vivas aquí, no el plan.
 *
 * Aquí no se decide nada; las decisiones son de `#agents/relay`.
 */

/** Prefijo del prompt de una sesión despertada para atender una petición (W3, 10.1.0): no lo escribe el propietario. */
export const REQUEST_MARKER = "[nilo-peticion]";

/** Si el prompt lo escribió Nilo al despertar una sesión, no el propietario. */
export const isNiloPrompt = (prompt) => String(prompt ?? "").startsWith(REQUEST_MARKER);

/**
 * El nombre de toda sesión que Nilo abre (N1, 12.2.0): `nilo-<servicio>-<papel>`,
 * con un número detrás si lo lleva. En la lista de sesiones en segundo plano del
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
 * Registra un mensaje del propietario en una sesión, con la foto del estado en
 * ese momento: de ahí cuenta el parte de ausencia. El primer mensaje de una
 * sesión despertada lo escribe Nilo, no el propietario.
 */
export async function recordPresence(root, sessionId, prompt, { now = new Date(), snapshot = null } = {}) {
  if (!sessionId || isNiloPrompt(prompt)) return null;
  const sessions = await readPresence(root);
  const entry = { last_prompt_at: now.toISOString(), ...(snapshot ? { snapshot } : {}) };
  sessions[sessionId] = entry;
  await mkdir(relayPaths(root).directory, { recursive: true });
  await writeJsonAtomic(relayPaths(root).presence, { sessions });
  return entry;
}

/** La última vez que el propietario escribió en cualquier sesión del proyecto, con su foto del estado. */
export function lastPresence(sessions) {
  return Object.entries(sessions).map(([session_id, entry]) => ({ session_id, ...entry }))
    .filter((entry) => !Number.isNaN(Date.parse(entry.last_prompt_at)))
    .sort((left, right) => Date.parse(right.last_prompt_at) - Date.parse(left.last_prompt_at))[0] ?? null;
}
