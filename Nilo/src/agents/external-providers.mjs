import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { exists } from "#core/paths";
import { readHarnessConfig } from "#install/install";
import { externalRunsDirectory } from "#agents/external-runs";

/**
 * El estado de cada proveedor externo (K3, 21.3.0): si está en pausa, por qué,
 * qué run la causó y hasta cuándo.
 *
 * Un run que agota el cupo de la cuenta o encuentra la sesión cerrada (K1) no
 * es un error de la tarea: es un estado del proveedor, que dura más que el run.
 * Sin recordarlo, el siguiente `external:run` volvía a lanzarlo, gastaba o
 * fallaba otra vez y el orchestrator podía entrar en bucle. Mientras dura la
 * pausa nadie lo lanza (`EXTERNAL-PROVIDER-PAUSED`):
 * - `EXHAUSTED` dura hasta `resets_at` o, si el proveedor no lo dijo, la pausa
 *   por defecto (`external.pause_minutes`), y vence sola;
 * - `AUTH` no vence por tiempo: la levanta una detección que vuelva a ver la
 *   sesión iniciada, y eso lo hace el propietario.
 * Un run completado la levanta.
 */
export const EXTERNAL_DEFAULTS = Object.freeze({ pause_minutes: 60, max_attempts: 3 });

/** Lo que el proyecto configura de los agentes externos (`external` en `.Nilo/config.json`), con los valores por defecto. */
export async function externalSettings(root) {
  const configured = (await readHarnessConfig(root).catch(() => null))?.external ?? {};
  const positive = (value, fallback) => (Number.isInteger(value) && value > 0 ? value : fallback);
  return { pause_minutes: positive(configured.pause_minutes, EXTERNAL_DEFAULTS.pause_minutes),
    max_attempts: positive(configured.max_attempts, EXTERNAL_DEFAULTS.max_attempts) };
}

/** Los problemas de la sección `external` de la configuración (vacío si es válida o no está). */
export function externalConfigProblems(value) {
  if (value === undefined) return [];
  if (!value || typeof value !== "object" || Array.isArray(value)) return ["external es un objeto { pause_minutes, max_attempts }"];
  const problems = Object.keys(value).filter((key) => !Object.hasOwn(EXTERNAL_DEFAULTS, key)).map((key) => `external.${key} no es un campo suyo`);
  for (const key of Object.keys(EXTERNAL_DEFAULTS)) {
    if (value[key] !== undefined && !(Number.isInteger(value[key]) && value[key] > 0)) problems.push(`external.${key} es un entero mayor que 0`);
  }
  return problems;
}

export const providersDirectory = (root) => join(externalRunsDirectory(root), "providers");
const statePath = (root, provider) => join(providersDirectory(root), `${provider}.json`);

export async function readProviderState(root, provider) {
  const path = statePath(root, provider);
  return (await exists(path)) ? readJson(path) : { provider, pause: null };
}

/** La pausa vigente del proveedor, o null: una `EXHAUSTED` vencida ya no lo es. */
export async function providerPause(root, provider, { now = Date.now() } = {}) {
  const { pause } = await readProviderState(root, provider);
  if (!pause) return null;
  if (pause.until && Date.parse(pause.until) <= now) return null;
  return pause;
}

async function writePause(root, provider, pause) {
  const state = await readProviderState(root, provider);
  await writeJsonAtomic(statePath(root, provider), { ...state, provider, pause, updated_at: new Date().toISOString() });
}

/**
 * Lo que un run terminado le hace al estado de su proveedor: `EXHAUSTED` y
 * `AUTH` lo pausan; `COMPLETED` levanta la pausa; el resto no lo cambia (un
 * fallo de la tarea no dice nada del proveedor). Devuelve la pausa que quedó.
 */
export async function recordProviderEnding(root, run, { now = Date.now() } = {}) {
  if (run.status === "COMPLETED") {
    if ((await readProviderState(root, run.provider)).pause) await writePause(root, run.provider, null);
    return null;
  }
  if (run.status !== "EXHAUSTED" && run.status !== "AUTH") return providerPause(root, run.provider, { now });
  const { pause_minutes: minutes } = await externalSettings(root);
  const until = run.status === "AUTH" ? null : run.resets_at ?? new Date(now + minutes * 60_000).toISOString();
  const pause = { reason: run.status, run_id: run.run_id, since: new Date(now).toISOString(), until,
    ...(run.status === "EXHAUSTED" && !run.resets_at ? { until_source: `external.pause_minutes (${minutes})` } : {}) };
  await writePause(root, run.provider, pause);
  return pause;
}

/** Las pausas vigentes de todos los proveedores, sin arrancar ninguna CLI: lo que `next` puede decir en cada turno. */
export async function activePauses(root, { now = Date.now() } = {}) {
  const directory = providersDirectory(root);
  if (!(await exists(directory))) return [];
  const pauses = [];
  for (const name of (await readdir(directory)).filter((entry) => entry.endsWith(".json")).sort()) {
    const provider = name.slice(0, -".json".length);
    const pause = await providerPause(root, provider, { now });
    if (pause) pauses.push({ provider, ...pause });
  }
  return pauses;
}

/**
 * Lo que la última detección vio de la CLI (K4 y K5, 21.3.0), para que `next`
 * decida sin arrancar nada: si no estaba instalada, `missing` con el motivo;
 * instalada, el aislamiento observado de cada acceso (`confinement`) y, si no
 * arranca por una causa conocida, cuál y dónde quedó su arreglo
 * (`confinement_cause`, #98).
 */
export async function recordProviderPresence(root, provider, observed) {
  const state = await readProviderState(root, provider);
  const missing = observed.installed ? null : { reason: observed.reason, at: new Date().toISOString() };
  const confinement = observed.installed ? observed.confinement : state.confinement ?? null;
  const check = observed.confinement_check;
  const cause = !observed.installed ? state.confinement_cause ?? null
    : check?.cause ? { cause: check.cause, ...(check.remedy?.profile_file ? { profile_file: check.remedy.profile_file } : {}) } : null;
  const seen = (entry) => JSON.stringify([entry.missing?.reason ?? null, entry.confinement ?? null, entry.confinement_cause ?? null]);
  if (seen({ missing, confinement, confinement_cause: cause }) === seen(state)) return;
  await writeJsonAtomic(statePath(root, provider), { ...state, provider, missing, confinement, confinement_cause: cause, updated_at: new Date().toISOString() });
}

/** La sesión del proveedor volvió a estar iniciada: se levanta su pausa `AUTH`. */
export async function liftAuthPause(root, provider) {
  const { pause } = await readProviderState(root, provider);
  if (pause?.reason === "AUTH") await writePause(root, provider, null);
}

/** La pausa en palabras del orchestrator y del propietario: qué pasa, hasta cuándo y qué hace falta. */
export function describePause(agent, pause) {
  if (pause.reason === "AUTH") {
    return `la sesión de ${agent.name} en esta máquina no está iniciada o caducó (run ${pause.run_id}). No se vuelve a lanzar hasta que el propietario `
      + `la inicie${agent.auth?.login ? ` (\`${agent.auth.login}\`)` : ""}; Nilo lo comprueba en el siguiente external:run o external:list`;
  }
  return `${agent.name} agotó el cupo de la cuenta (run ${pause.run_id}); no se vuelve a lanzar hasta ${pause.until}`
    + `${pause.until_source ? `, la pausa por defecto (${pause.until_source})` : ", cuando el proveedor dijo que vuelve"}`;
}
