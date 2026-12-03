import { readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { exists } from "#core/paths";
import { ownerHome } from "#governance/owner-profile";
import { PROVIDER_IDS } from "#agents/roles";
import { shellRules } from "#agents/shell-tools";

/**
 * La máquina en que vive Nilo (M1, 21.6.0): qué es (un servidor siempre
 * encendido o una PC), qué proyectos despierta y con qué cuenta de IA trabaja
 * cada uno.
 *
 * Hasta 21.5.0 Nilo sólo existía dentro de una sesión que alguien abría. Para
 * que despierte solo (`nilo wake`) hace falta saber, sin ninguna sesión, qué
 * proyectos hay en la máquina y con qué cuenta se abre la de cada uno. Ese
 * registro es de la máquina y del propietario, no de un proyecto: vive en
 * `NILO_HOME` (`machine.json`), que el write gate ya niega al agente.
 *
 * Nilo no guarda tokens. Una cuenta es un nombre (`claude:cuenta-a`); su token
 * lo pone el propietario en `NILO_HOME/accounts/<proveedor>@<cuenta>.env`, que
 * Nilo sólo lee al lanzar la sesión de esa cuenta. La cuenta `default` es la
 * que la CLI tenga iniciada en la máquina y no necesita fichero.
 */

export const MACHINE_TYPES = Object.freeze(["server", "pc"]);
export const MACHINE_DEFAULTS = Object.freeze({ idle_minutes: 15, max_session_minutes: 120, interval_minutes: 15 });
const ACCOUNT = /^([a-z]+):([A-Za-z0-9._-]+)$/;

/**
 * El apagado de administrador: `NILO_WAKE_DISABLED=1` en el entorno del timer o
 * en `NILO_HOME/autonomy.env`. Está por encima de todo, y ni el agente ni
 * `.Nilo` lo cambian: los dos sitios son de quien administra la máquina.
 */
export const WAKE_SWITCH = "NILO_WAKE_DISABLED";

/**
 * Una sesión desatendida lleva en su entorno el id con que la lanzó `wake`
 * (W2): así la reconocen sus hooks y los comandos que no le corresponden (los
 * que activan la autonomía, fijan prioridades o publican) se niegan.
 */
export const UNATTENDED_ENV = "NILO_UNATTENDED";

/**
 * Ningún Nilo trabaja sobre otra máquina (X1, 22.0.0): el trabajo que cruza
 * máquinas es una initiative compartida que cada una hace con su cuenta. Son
 * reglas de denegación del sistema de permisos del proveedor, que se escribe por
 * patrones de comando: van en la sesión desatendida y en la configuración local
 * de cada proyecto, de la que heredan los subagentes.
 */
export const REMOTE_SHELL_DENY = Object.freeze(shellRules("ssh", "scp", "rsync"));

export const machinePaths = (env = process.env) => {
  const home = ownerHome(env);
  return { home, machine: join(home, "machine.json"), environment: join(home, "autonomy.env"), accounts: join(home, "accounts"),
    locks: join(home, "locks"), wake: join(home, "wake"), autonomy: join(home, "autonomy.json") };
};

/** Una cuenta `proveedor:nombre` partida, o un error que dice la forma. */
export function parseAccount(value) {
  const match = ACCOUNT.exec(String(value ?? ""));
  if (!match || !PROVIDER_IDS.includes(match[1])) {
    throw new Error(`AUTONOMY-ACCOUNT-INVALID: ${JSON.stringify(value ?? null)} no es una cuenta: PROVEEDOR:NOMBRE con proveedor ${PROVIDER_IDS.join(" o ")} y nombre de letras, números, punto, guion o guion bajo (claude:cuenta-a, codex:default)`);
  }
  return { provider: match[1], name: match[2], key: `${match[1]}:${match[2]}` };
}

/** El fichero de entorno de una cuenta: lo escribe el propietario, Nilo sólo lo lee al lanzar. */
export const accountEnvironmentPath = (account, env = process.env) => {
  const { provider, name } = parseAccount(account);
  return join(machinePaths(env).accounts, `${provider}@${name}.env`);
};

/** Los problemas de un `machine.json` (vacío si es válido). */
export function machineProblems(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return ["machine.json es un objeto"];
  const problems = [];
  if (!MACHINE_TYPES.includes(value.type)) problems.push(`type es ${MACHINE_TYPES.join(" o ")}`);
  for (const key of Object.keys(MACHINE_DEFAULTS)) {
    if (value[key] !== undefined && !(Number.isInteger(value[key]) && value[key] > 0)) problems.push(`${key} es un entero mayor que 0`);
  }
  if (value.max_budget_usd !== undefined && !(typeof value.max_budget_usd === "number" && value.max_budget_usd > 0)) problems.push("max_budget_usd es un número mayor que 0 (sólo cuenta con API key)");
  if (!Array.isArray(value.projects)) problems.push("projects es una lista");
  for (const [index, project] of (Array.isArray(value.projects) ? value.projects : []).entries()) {
    if (typeof project?.root !== "string" || !project.root) problems.push(`projects[${index}].root es la ruta del proyecto`);
    try { parseAccount(project?.account); } catch (error) { problems.push(`projects[${index}].account: ${error.message}`); }
    // Opcional (E1, 21.7.0): un registro de 21.6.0 no lo lleva y se lee con la inspección apagada.
    if (project?.inspect !== undefined && !(project.inspect && typeof project.inspect === "object" && !Array.isArray(project.inspect)
      && typeof project.inspect.enabled === "boolean" && Number.isFinite(Date.parse(project.inspect.changed_at)))) {
      problems.push(`projects[${index}].inspect es { enabled: true|false, changed_at: instante ISO }`);
    }
  }
  const roots = (value.projects ?? []).map((project) => comparable(project?.root ?? ""));
  if (new Set(roots).size !== roots.length) problems.push("projects repite un proyecto");
  if (value.accounts !== undefined && (!value.accounts || typeof value.accounts !== "object" || Array.isArray(value.accounts))) problems.push("accounts es un objeto");
  for (const [account, entry] of Object.entries(value.accounts && typeof value.accounts === "object" ? value.accounts : {})) {
    try { parseAccount(account); } catch (error) { problems.push(`accounts.${account}: ${error.message}`); }
    if (entry?.token_created_at !== undefined) { try { assertTokenDate(entry.token_created_at); } catch (error) { problems.push(`accounts.${account}.token_created_at: ${error.message}`); } }
  }
  return problems;
}

const comparable = (path) => {
  const normalized = resolve(String(path)).replaceAll("\\", "/").replace(/\/+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
};

export const sameRoot = (left, right) => comparable(left) === comparable(right);

/** El registro de la máquina, o null si no hay ninguno; uno inválido es un error que dice qué falla. */
export async function readMachine(env = process.env) {
  const path = machinePaths(env).machine;
  if (!(await exists(path))) return null;
  const machine = await readJson(path);
  const problems = machineProblems(machine);
  if (problems.length) throw new Error(`AUTONOMY-MACHINE-INVALID: ${path}: ${problems.join("; ")}`);
  return { ...MACHINE_DEFAULTS, accounts: {}, ...machine };
}

export async function writeMachine(machine, env = process.env) {
  const problems = machineProblems(machine);
  if (problems.length) throw new Error(`AUTONOMY-MACHINE-INVALID: ${problems.join("; ")}`);
  await writeJsonAtomic(machinePaths(env).machine, { schema_version: "1.0.0", ...machine, updated_at: new Date().toISOString() });
}

export async function removeMachine(env = process.env) {
  await rm(machinePaths(env).machine, { force: true });
}

/** El proyecto registrado en la máquina, o null. */
export async function machineProject(root, env = process.env) {
  const machine = await readMachine(env).catch(() => null);
  return machine?.projects.find((project) => sameRoot(project.root, root)) ?? null;
}

/**
 * ¿Se inspecciona este proyecto? (E1, 21.7.0). Es la única respuesta: la leen
 * `wake`, `nilo inspect`, la capa con modelo, el supervisor y el parte.
 *
 * Activar la autonomía autoriza una lista; que se inspeccione un proyecto es
 * otra decisión que el propietario toma proyecto a
 * proyecto. Vive en el registro de la máquina, en `NILO_HOME`, que el agente no
 * escribe: una sesión desatendida no puede encender su propia inspección. Sin
 * el campo, o sin registro, está apagada.
 */
export const inspectionOf = (project) => ({ enabled: project?.inspect?.enabled === true, changed_at: project?.inspect?.changed_at ?? null });

export async function projectInspection(root, env = process.env) {
  const project = await machineProject(root, env);
  return { registered: Boolean(project), ...inspectionOf(project) };
}

/**
 * Lo que una sesión desatendida no hace con la inspección del proyecto apagada:
 * inspeccionar. El propietario, a mano, sí: la capa sin modelo no gasta tokens.
 */
export async function assertInspectionAllowed(root, env, action) {
  if (!env?.[UNATTENDED_ENV]) return null;
  const inspection = await projectInspection(root, env);
  if (!inspection.enabled) {
    throw new Error(`INSPECT-OFF: ${action} no corre en una sesión desatendida (${env[UNATTENDED_ENV]}) con la inspección de ${root} apagada; `
      + "la enciende el propietario con nilo autonomy:inspect:on");
  }
  return inspection;
}

/**
 * Lee un fichero de entorno `CLAVE=valor` (líneas `#` y vacías fuera, `export`
 * delante y comillas alrededor admitidos). Es el formato del `EnvironmentFile`
 * de systemd, así que el mismo fichero sirve allí y aquí.
 */
export async function readEnvironmentFile(path) {
  if (!(await exists(path))) return {};
  const values = {};
  for (const raw of (await readFile(path, "utf8")).split(/\r?\n/)) {
    const line = raw.trim().replace(/^export\s+/, "");
    if (!line || line.startsWith("#")) continue;
    const separator = line.indexOf("=");
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim();
    let value = line.slice(separator + 1).trim();
    if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1);
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) values[key] = value;
  }
  return values;
}

/** El entorno de la máquina para `wake`: el del timer, con lo que el propietario dejó en `autonomy.env` por encima. */
export async function machineEnvironment(env = process.env) {
  return { ...env, ...await readEnvironmentFile(machinePaths(env).environment) };
}

/** ¿Está puesto el apagado de administrador? */
export async function wakeSwitch(env = process.env) {
  const machine = await machineEnvironment(env);
  const value = String(machine[WAKE_SWITCH] ?? "").trim().toLowerCase();
  return { disabled: ["1", "true", "yes", "on"].includes(value), source: env[WAKE_SWITCH] !== undefined ? "entorno" : value ? machinePaths(env).environment : null };
}

/**
 * Lo que una sesión desatendida no hace por sí misma: activar o apagar su
 * propia autonomía, instalar el timer, fijar prioridades. Se niega aquí y en las
 * reglas de denegación con que se lanza (L1).
 */
export function assertAttended(env, action) {
  if (env?.[UNATTENDED_ENV]) {
    throw new Error(`AUTONOMY-UNATTENDED-FORBIDDEN: ${action} es del propietario y esta es una sesión desatendida (${env[UNATTENDED_ENV]}); lo hace él cuando entre`);
  }
}

/**
 * La caducidad del token de una cuenta (Q2, 21.6.0). La cuenta por suscripción
 * trabaja con un token de `claude setup-token`, que dura un año. Nilo no lo
 * guarda: sólo la fecha en que el propietario lo generó (`autonomy:install
 * --token-created`). Desde 30 días antes de su año, `doctor` y el parte lo
 * avisan; antes, no.
 */
export const TOKEN_LIFETIME_DAYS = 365;
export const TOKEN_WARN_DAYS = 30;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;

export function assertTokenDate(value) {
  const parsed = DATE.test(String(value ?? "")) ? Date.parse(`${value}T00:00:00Z`) : NaN;
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 10) !== value) {
    throw new Error(`AUTONOMY-TOKEN-DATE: --token-created es la fecha AAAA-MM-DD en que generaste el token de la cuenta, no ${JSON.stringify(value ?? null)}`);
  }
  return value;
}

/** El estado del token de una cuenta, o null si no se registró su fecha. `warn` desde 30 días antes de su año. */
export function tokenExpiry(machine, account, now = new Date()) {
  const created = machine?.accounts?.[account]?.token_created_at;
  if (!created) return null;
  const expires = Date.parse(`${created}T00:00:00Z`) + TOKEN_LIFETIME_DAYS * DAY_MS;
  const day = new Date(expires).toISOString().slice(0, 10);
  const daysLeft = Math.ceil((expires - now.getTime()) / DAY_MS);
  const warn = daysLeft <= TOKEN_WARN_DAYS;
  return { account, token_created_at: created, expires_at: day, days_left: daysLeft, warn,
    why: daysLeft <= 0 ? `el token de ${account} caducó el ${day}: genera otro con claude setup-token y ponlo en su fichero de cuenta`
      : `el token de ${account} caduca el ${day} (en ${daysLeft} días)${warn ? ": genera otro con claude setup-token antes de esa fecha" : ""}` };
}

/** Los avisos de token de las cuentas de la máquina (o sólo la de un proyecto): los que ya están en sus 30 días. */
export async function tokenWarnings({ env = process.env, now = new Date(), root = null } = {}) {
  const machine = await readMachine(env).catch(() => null);
  if (!machine) return [];
  const accounts = root ? machine.projects.filter((project) => sameRoot(project.root, root)).map((project) => project.account) : Object.keys(machine.accounts ?? {});
  return [...new Set(accounts)].map((account) => tokenExpiry(machine, account, now)).filter((entry) => entry?.warn);
}
