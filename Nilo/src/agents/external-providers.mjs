import { readdir } from "node:fs/promises";
import { noteDeadline } from "#core/operation-inputs";
import { join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { p, t } from "#core/texts";
import { recordStage } from "#runtime/timing-ledger";
import { exists } from "#core/paths";
import { insideWall } from "#core/wall";
import { CHAT_WALL } from "#agents/external-confinement";
import { readHarnessConfig } from "#install/install";
import { externalRunsDirectory } from "#agents/external-runs";
import { PROVIDER_IDS } from "#agents/roles";
import { DEFAULT_ACCOUNT, accountEnvironment, accountProjects, assignedAccount, markedAccount, namedAccounts, principalAccount, readRegistry, sameRoot, usableAccount } from "#autonomy/machine";

/**
 * El estado de cada cuenta de un proveedor externo (K3, 21.3.0; R1, 21.6.0):
 * si está en pausa, por qué, qué run la causó y hasta cuándo.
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
 *
 * El cupo y la sesión son de la cuenta, no del proyecto (MC3, 1.7.3): cada
 * proyecto anota lo que vio, y la pausa de una cuenta se lee de todos los de la
 * máquina, aquí y en ningún otro sitio. Lo último que se supo de ella manda: que
 * funcionó en uno (`worked_at`) levanta la pausa anterior de otro.
 */
export const EXTERNAL_DEFAULTS = Object.freeze({ pause_minutes: 60, max_attempts: 3 });

/**
 * El aislamiento del run de un rol (K3, 22.8.0): `owner` hereda el que el
 * propietario configuró en su CLI y el límite son los hooks de Nilo, como en
 * Claude; `restricted` vuelve al sandbox de la CLI (con la red local donde la CLI
 * lo admite). Por defecto `owner`: un developer que no puede levantar un servidor
 * local no puede correr la suite que lo prueba.
 */
export const ROLE_CONFINEMENTS = Object.freeze(["owner", "restricted"]);

/** Qué aislamiento tiene el run de un rol y de dónde sale: lo registra el run y lo dicen la delegación y `doctor`. */
export async function roleConfinement(root, cliName = t("la CLI"), { walled = insideWall() } = {}) {
  if (walled) return { restricted: false, confinement: CHAT_WALL, confinement_source: t("el encierro del turno de chat, donde el sandbox de la CLI no arranca") };
  return (await externalSettings(root)).confinement === "restricted"
    ? { restricted: true, confinement: "cli-sandbox", confinement_source: t("el proyecto pide external.confinement restricted: el sandbox de la CLI, con red local") }
    : { restricted: false, confinement: "nilo-hooks", confinement_source: t`el aislamiento que el propietario configuró en ${cliName}; el límite son los hooks de Nilo` };
}

/** Lo que el proyecto configura de los agentes externos (`external` en `.Nilo/config.json`), con los valores por defecto. */
export async function externalSettings(root) {
  const configured = (await readHarnessConfig(root).catch(() => null))?.external ?? {};
  const positive = (value, fallback) => (Number.isInteger(value) && value > 0 ? value : fallback);
  return { pause_minutes: positive(configured.pause_minutes, EXTERNAL_DEFAULTS.pause_minutes),
    max_attempts: positive(configured.max_attempts, EXTERNAL_DEFAULTS.max_attempts),
    confinement: ROLE_CONFINEMENTS.includes(configured.confinement) ? configured.confinement : "owner" };
}

/** Los problemas de la sección `external` de la configuración (vacío si es válida o no está). */
export function externalConfigProblems(value) {
  if (value === undefined) return [];
  if (!value || typeof value !== "object" || Array.isArray(value)) return [t("external es un objeto { pause_minutes, max_attempts, confinement }")];
  const problems = Object.keys(value).filter((key) => !Object.hasOwn(EXTERNAL_DEFAULTS, key) && key !== "confinement").map((key) => t`external.${key} no es un campo suyo`);
  for (const key of Object.keys(EXTERNAL_DEFAULTS)) {
    if (value[key] !== undefined && !(Number.isInteger(value[key]) && value[key] > 0)) problems.push(t`external.${key} es un entero mayor que 0`);
  }
  if (value.confinement !== undefined && !ROLE_CONFINEMENTS.includes(value.confinement)) problems.push(t`external.confinement es ${ROLE_CONFINEMENTS.join(t(" o "))}`);
  return problems;
}

export const providersDirectory = (root) => join(externalRunsDirectory(root), "providers");

/**
 * La pausa es de una cuenta, no de un proveedor (R1, 21.6.0). Con dos cuentas
 * de Claude en una máquina, que una agote su cupo no dice nada de la otra: el
 * estado se guarda por `proveedor:cuenta`. Lo que no tiene cuenta registrada es
 * la cuenta `default`, la que la CLI tenga iniciada. En disco el nombre es
 * `<proveedor>@<cuenta>.json`: `:` no vale en un nombre de fichero de Windows.
 */
export { DEFAULT_ACCOUNT };
export const ACCOUNT_NAME = /^[A-Za-z0-9._-]+$/;
export const accountKey = (provider, account = DEFAULT_ACCOUNT) => `${provider}:${account}`;

export function providerStatePath(root, provider, account = DEFAULT_ACCOUNT) {
  if (!ACCOUNT_NAME.test(String(account))) throw new Error(t`PROVIDER-ACCOUNT-INVALID: ${JSON.stringify(account)} no es un nombre de cuenta (${ACCOUNT_NAME.source})`);
  return join(providersDirectory(root), `${provider}@${account}.json`);
}

/**
 * La cuenta con que trabaja un proveedor en este proyecto: la que el registro
 * de la máquina le asigna (M1, 21.6.0) si es de ese proveedor; si no, la que
 * nombra la terminal o la sesión desde la que se lanza (MC2, 1.7.3); después, la
 * principal que eligió el propietario (MC4, 1.7.3), y sin ninguna, `default`. Una sin credenciales en su fichero no es ninguna cuenta.
 */
export async function providerAccount(root, provider, { env = process.env } = {}) {
  const name = await assignedAccount(root, provider, env) ?? markedAccount(provider, env)
    ?? principalAccount(await readRegistry(env).catch(() => null), provider);
  return name ? (await usableAccount(`${provider}:${name}`, env)).name : DEFAULT_ACCOUNT;
}

/** La cuenta de un proveedor en este proyecto con el entorno que la abre: lo que necesita quien vaya a arrancar su CLI. */
export async function providerEnvironment(root, provider, { env = process.env, account } = {}) {
  return accountEnvironment(provider, account ?? await providerAccount(root, provider, { env }), env);
}

const accountOf = async (root, provider, account) => account ?? await providerAccount(root, provider);

export async function readProviderState(root, provider, { account } = {}) {
  const name = await accountOf(root, provider, account);
  const path = providerStatePath(root, provider, name);
  return (await exists(path)) ? readJson(path) : { provider, account: name, pause: null };
}

/** Los demás proyectos que esta máquina tiene registrados: donde también se usa la misma cuenta. */
async function otherProjects(root, env) {
  const roots = [...new Set(accountProjects(await readRegistry(env).catch(() => null)).map((project) => project.root))];
  return roots.filter((other) => !sameRoot(other, root));
}

/**
 * La pausa vigente de la cuenta en la máquina, o null: una `EXHAUSTED` vencida
 * ya no lo es, ni una anterior a la última vez que la cuenta funcionó. Entre
 * varias, la que dura más. La que anotó otro proyecto lo dice en `project`.
 */
export async function providerPause(root, provider, { now = Date.now(), account, env = process.env } = {}) {
  const name = await accountOf(root, provider, account);
  const seen = [{ root, state: await readProviderState(root, provider, { account: name }) }];
  // Lo ilegible de otro proyecto lo dice su doctor: aquí no impide trabajar en éste.
  for (const other of await otherProjects(root, env)) {
    const state = await readProviderState(other, provider, { account: name }).catch(() => null);
    if (state) seen.push({ root: other, state });
  }
  const worked = Math.max(...seen.map(({ state }) => Date.parse(state.worked_at ?? "") || 0));
  const lasts = (pause) => (pause.until ? Date.parse(pause.until) : Infinity);
  const current = seen.filter(({ state: { pause } }) => pause && lasts(pause) > now && Date.parse(pause.since) >= worked)
    .sort((left, right) => lasts(right.state.pause) - lasts(left.state.pause) || Number(right.root === root) - Number(left.root === root))[0];
  if (!current) return null;
  const { pause } = current.state;
  // Vigente hasta que vence (RD3, 1.6.0).
  if (pause.until) noteDeadline(pause.until);
  return current.root === root ? pause : { ...pause, project: current.root };
}

/** Anota la pausa de la cuenta en este proyecto; `null` la levanta, y queda cuándo se supo que la cuenta funciona. */
async function writePause(root, provider, account, pause, now = Date.now()) {
  const state = await readProviderState(root, provider, { account });
  const previous = state.pause;
  // El vencimiento es la frontera declarada por el proveedor/configuración; no el momento de leerlo.
  if (previous?.timing_id) {
    const ended = previous.until && Date.parse(previous.until) <= now ? previous.until : new Date(now).toISOString();
    await recordStage(root, { id: previous.timing_id, kind: "wait-provider", source: "provider-pause",
      provider, account, started_at: previous.since, ended_at: ended, outcome: previous.until && ended === previous.until ? "EXPIRED" : "LIFTED" });
  }
  if (pause) {
    pause = { ...pause, timing_id: `pause:${provider}:${account}:${pause.run_id ?? pause.session_id}:${pause.since}` };
    await recordStage(root, { id: pause.timing_id, kind: "wait-provider", source: "provider-pause", provider, account,
      started_at: pause.since, ended_at: null, outcome: "PAUSED", expected_end_at: pause.until ?? null,
      ...(pause.until_source ? { expected_end_source: pause.until_source } : pause.until ? { expected_end_source: "provider-resets-at" } : {}) });
  }
  await writeJsonAtomic(providerStatePath(root, provider, account), { ...state, provider, account, pause,
    ...(pause ? {} : { worked_at: new Date(now).toISOString() }), updated_at: new Date().toISOString() });
  return pause;
}

/**
 * Lo que un run terminado le hace al estado de su cuenta: `EXHAUSTED` y `AUTH`
 * la pausan; `COMPLETED` levanta la pausa; el resto no lo cambia (un fallo de
 * la tarea no dice nada del proveedor). Devuelve la pausa que quedó. `run` puede
 * ser también una sesión del propietario (MC3, 1.7.3), que se nombra por su
 * `session_id` en vez de por un run.
 */
export async function recordProviderEnding(root, run, { now = Date.now(), env = process.env } = {}) {
  const account = await accountOf(root, run.provider, run.account);
  if (run.status === "COMPLETED") {
    const stale = (await readProviderState(root, run.provider, { account })).pause ?? await providerPause(root, run.provider, { now, account, env });
    if (stale) await writePause(root, run.provider, account, null, now);
    return null;
  }
  if (run.status !== "EXHAUSTED" && run.status !== "AUTH") return providerPause(root, run.provider, { now, account, env });
  const { pause_minutes: minutes } = await externalSettings(root);
  const until = run.status === "AUTH" ? null : run.resets_at ?? new Date(now + minutes * 60_000).toISOString();
  const pause = { reason: run.status, ...(run.session_id ? { session_id: run.session_id } : { run_id: run.run_id }), since: new Date(now).toISOString(), until,
    ...(run.status === "EXHAUSTED" && !run.resets_at ? { until_source: `external.pause_minutes (${minutes})` } : {}) };
  return writePause(root, run.provider, account, pause, now);
}

/**
 * Las pausas vigentes de las cuentas de este proyecto, sin arrancar ninguna CLI:
 * lo que `next` puede decir en cada turno. Son las que él ha usado y las que
 * usaría ahora, aunque la pausa la anotara otro proyecto de la máquina.
 */
export async function activePauses(root, { now = Date.now(), env = process.env } = {}) {
  const directory = providersDirectory(root);
  const accounts = new Map();
  for (const name of (await exists(directory)) ? await readdir(directory) : []) {
    const [, provider, account] = /^([a-z0-9-]+)@([A-Za-z0-9._-]+)\.json$/.exec(name) ?? [];
    if (provider) accounts.set(accountKey(provider, account), { provider, account });
  }
  for (const provider of PROVIDER_IDS) {
    const account = await providerAccount(root, provider, { env });
    accounts.set(accountKey(provider, account), { provider, account });
  }
  const pauses = [];
  for (const [key, { provider, account }] of [...accounts].sort(([left], [right]) => left.localeCompare(right))) {
    const pause = await providerPause(root, provider, { now, account, env });
    if (pause) pauses.push({ provider, account, key, ...pause });
  }
  return pauses;
}

/**
 * Las cuentas de la máquina con cupo, para decir cuáles quedan cuando una se
 * agota (MC3, 1.7.3): las que tienen nombre y, de un proveedor, la que su CLI
 * tenga iniciada si la última observación la vio iniciada.
 */
export async function freeAccounts(root, { now = Date.now(), env = process.env } = {}) {
  const accounts = (await namedAccounts(env)).map(({ provider, name }) => ({ provider, account: name }));
  for (const provider of PROVIDER_IDS) {
    const seen = await readProviderState(root, provider, { account: DEFAULT_ACCOUNT });
    if (seen.installed === true && seen.logged_in === true) accounts.push({ provider, account: DEFAULT_ACCOUNT });
  }
  const free = [];
  for (const { provider, account } of accounts) if (!(await providerPause(root, provider, { now, account, env }))) free.push(accountKey(provider, account));
  return free.sort();
}

/**
 * Lo que la última detección vio de la CLI (K4 y K5, 21.3.0), para que `next`
 * decida sin arrancar nada: si no estaba instalada, `missing` con el motivo;
 * instalada, el aislamiento observado de cada acceso (`confinement`) y, si no
 * arranca por una causa conocida, cuál y dónde quedó su arreglo
 * (`confinement_cause`, #98).
 */
function hookObservation(state, hooks) {
  const last = hooks.hooks === "trusted" || hooks.hooks === "untrusted"
    ? hooks.hooks : state.hooks_last_confirmed ?? (state.hooks === "trusted" || state.hooks === "untrusted" ? state.hooks : null);
  return { hooks: hooks.hooks, hooks_trust: hooks, hooks_last_confirmed: last };
}

export async function recordProviderPresence(root, provider, observed, { account } = {}) {
  const name = await accountOf(root, provider, account);
  const state = await readProviderState(root, provider, { account: name });
  const missing = observed.installed ? null : { reason: observed.reason, at: new Date().toISOString() };
  const confinement = observed.installed ? observed.confinement : state.confinement ?? null;
  const check = observed.confinement_check;
  const cause = !observed.installed ? state.confinement_cause ?? null
    : check?.cause ? { cause: check.cause, ...(check.remedy?.profile_file ? { profile_file: check.remedy.profile_file } : {}) } : null;
  // Cuándo se observó (E1, 22.5.0): una observación caducada no decide quién ejecuta un rol.
  const now = new Date().toISOString();
  await writeJsonAtomic(providerStatePath(root, provider, name), { ...state, provider, account: name, missing, confinement, confinement_cause: cause,
    installed: Boolean(observed.installed), version: observed.version ?? null, logged_in: observed.logged_in ?? null,
    // Si la CLI correrá los hooks de Nilo en este proyecto (K1, 22.8.0): lo que decidió el propietario en ella, observado.
    ...(observed.hooks ? hookObservation(state, observed.hooks) : {}), observed_at: now, updated_at: now });
}

/** La sesión de la cuenta volvió a estar iniciada: se levanta su pausa `AUTH`, la anotara el proyecto que la anotara. */
export async function liftAuthPause(root, provider, { account, env = process.env, now = Date.now() } = {}) {
  const name = await accountOf(root, provider, account);
  const pause = await providerPause(root, provider, { now, account: name, env });
  if (pause?.reason === "AUTH") await writePause(root, provider, name, null, now);
}

/** La pausa en palabras del orchestrator y del propietario: qué pasa, hasta cuándo y qué hace falta. */
export function describePause(agent, pause) {
  const seen = `${pause.session_id ? t`sesión ${pause.session_id}` : `run ${pause.run_id}`}${pause.project ? t` de ${pause.project}` : ""}`;
  if (pause.reason === "AUTH") {
    return t(p`la sesión de ${agent.name} en esta máquina no está iniciada o caducó (${seen}). No se vuelve a lanzar hasta que el propietario `,
      p`la inicie${agent.auth?.login ? ` (\`${agent.auth.login}\`)` : ""}; Nilo lo comprueba en el siguiente external:run o external:list`);
  }
  return t(p`${agent.name} agotó el cupo de la cuenta (${seen}); no se vuelve a lanzar hasta ${pause.until}`,
    p`${pause.until_source ? t`, la pausa por defecto (${pause.until_source})` : t(", cuando el proveedor dijo que vuelve")}`);
}
