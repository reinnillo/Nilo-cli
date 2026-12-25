import { readFile, readdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { fromHost } from "#core/host-paths";
import { exists, ownerHome } from "#core/paths";
import { p, t } from "#core/texts";
import { insideWall } from "#core/wall";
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
 * Nilo no guarda tokens. Una cuenta es un nombre (`claude:cuenta-a`); su token,
 * o la carpeta donde inició sesión, lo pone el propietario en
 * `NILO_HOME/accounts/<proveedor>@<cuenta>.env`, que Nilo sólo lee al arrancar
 * la CLI con esa cuenta (`accountEnvironment`). La cuenta `default` es la que la
 * CLI tenga iniciada en la máquina y no necesita fichero.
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

/** Un turno que lanzó el chat (CH1, 1.7.5) lleva en su entorno el id de su conversación: así lo reconocen los comandos que son sólo del propietario. */
export const CHAT_ENV = "NILO_CHAT";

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
    throw new Error(t`AUTONOMY-ACCOUNT-INVALID: ${JSON.stringify(value ?? null)} no es una cuenta: PROVEEDOR:NOMBRE con proveedor ${PROVIDER_IDS.join(t(" o "))} y nombre de letras, números, punto, guion o guion bajo (claude:cuenta-a, codex:default)`);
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
  if (!value || typeof value !== "object" || Array.isArray(value)) return [t("machine.json es un objeto")];
  const problems = [];
  // Sin tipo no hay autonomía instalada: el registro sólo guarda cuentas (MC4, 1.7.3).
  if ((value.type !== undefined || value.projects?.length) && !MACHINE_TYPES.includes(value.type)) problems.push(t`type es ${MACHINE_TYPES.join(t(" o "))}`);
  for (const key of Object.keys(MACHINE_DEFAULTS)) {
    if (value[key] !== undefined && !(Number.isInteger(value[key]) && value[key] > 0)) problems.push(t`${key} es un entero mayor que 0`);
  }
  if (value.max_budget_usd !== undefined && !(typeof value.max_budget_usd === "number" && value.max_budget_usd > 0)) problems.push(t("max_budget_usd es un número mayor que 0 (sólo cuenta con API key)"));
  if (!Array.isArray(value.projects)) problems.push(t("projects es una lista"));
  for (const [index, project] of (Array.isArray(value.projects) ? value.projects : []).entries()) {
    if (typeof project?.root !== "string" || !project.root) problems.push(t`projects[${index}].root es la ruta del proyecto`);
    try { parseAccount(project?.account); } catch (error) { problems.push(`projects[${index}].account: ${error.message}`); }
    // Opcional (E1, 21.7.0): un registro de 21.6.0 no lo lleva y se lee con la inspección apagada.
    if (project?.inspect !== undefined && !(project.inspect && typeof project.inspect === "object" && !Array.isArray(project.inspect)
      && typeof project.inspect.enabled === "boolean" && Number.isFinite(Date.parse(project.inspect.changed_at)))) {
      problems.push(t`projects[${index}].inspect es { enabled: true|false, changed_at: instante ISO }`);
    }
  }
  const roots = (value.projects ?? []).map((project) => comparable(project?.root ?? ""));
  if (new Set(roots).size !== roots.length) problems.push(t("projects repite un proyecto"));
  for (const [provider, name] of Object.entries(value.principal ?? {})) {
    try { parseAccount(`${provider}:${name}`); } catch (error) { problems.push(`principal.${provider}: ${error.message}`); }
  }
  if (value.share !== undefined && !Array.isArray(value.share?.accounts)) problems.push(t("share.accounts es una lista de cuentas"));
  for (const account of Array.isArray(value.share?.accounts) ? value.share.accounts : []) { try { parseAccount(account); } catch (error) { problems.push(`share.accounts: ${error.message}`); } }
  if (value.project_accounts !== undefined && !Array.isArray(value.project_accounts)) problems.push(t("project_accounts es una lista"));
  for (const [index, entry] of (Array.isArray(value.project_accounts) ? value.project_accounts : []).entries()) {
    if (typeof entry?.root !== "string" || !entry.root) problems.push(t`project_accounts[${index}].root es la ruta del proyecto`);
    try { parseAccount(entry?.account); } catch (error) { problems.push(`project_accounts[${index}].account: ${error.message}`); }
  }
  if (value.accounts !== undefined && (!value.accounts || typeof value.accounts !== "object" || Array.isArray(value.accounts))) problems.push(t("accounts es un objeto"));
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

/** La cuenta que la CLI tenga iniciada en la máquina: no necesita fichero. */
export const DEFAULT_ACCOUNT = "default";

/**
 * Lo que dice a cada CLI con qué cuenta trabaja (MC2, 1.7.3): sus credenciales
 * y la carpeta donde guarda su inicio de sesión. Aplicar una cuenta quita antes
 * todas las de su proveedor: una que quedara mandaría sobre la elegida.
 */
export const ACCOUNT_CREDENTIALS = Object.freeze({
  claude: Object.freeze({ tokens: Object.freeze(["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]), folder: "CLAUDE_CONFIG_DIR" }),
  codex: Object.freeze({ tokens: Object.freeze(["CODEX_API_KEY", "OPENAI_API_KEY"]), folder: "CODEX_HOME" }),
});

/**
 * La marca que nombra la cuenta de un entorno, sin ningún secreto. Claude Code
 * no pasa `CLAUDE_CODE_OAUTH_TOKEN` a sus hooks ni a sus comandos (contrastado
 * con 2.1.355), pero sí una variable cualquiera: es lo que deja saber, desde
 * dentro de una sesión, con qué cuenta se abrió.
 */
export const ACCOUNT_MARKS = Object.freeze({ claude: "NILO_ACCOUNT_CLAUDE", codex: "NILO_ACCOUNT_CODEX" });

/** La cuenta de un proveedor que nombra este entorno, o null si no lleva marca: entonces no se sabe cuál es. */
export function markedAccount(provider, env = process.env) {
  const name = env?.[ACCOUNT_MARKS[provider]];
  return typeof name === "string" && /^[A-Za-z0-9._-]+$/.test(name) ? name : null;
}

/**
 * La cuenta de una sesión que no abrió Nilo, para apuntar lo que gasta (MC5,
 * 1.7.3): la de su marca. Sin marca sólo se sabe si el proveedor no tiene cuentas
 * conectadas en la máquina: entonces no puede ser otra que la de su CLI.
 */
export async function sessionAccount(provider, env = process.env) {
  return markedAccount(provider, env) ?? ((await namedAccounts(env)).some((account) => account.provider === provider) ? null : DEFAULT_ACCOUNT);
}

/** Lo que el fichero de una cuenta aporta: sus variables y qué clase de credencial trae (`token`, `folder` o ninguna). */
export async function accountFile(provider, name, env = process.env) {
  if (name === DEFAULT_ACCOUNT || !ACCOUNT_CREDENTIALS[provider]) return { path: null, values: {}, credential: null };
  const path = accountEnvironmentPath(`${provider}:${name}`, env);
  const values = await readEnvironmentFile(path);
  const { folder } = ACCOUNT_CREDENTIALS[provider];
  if (values[folder]) values[folder] = fromHost(values[folder], env);
  return { path, values, credential: credentialOf(provider, values) };
}

/** Con qué entra una cuenta que trae estas variables: `token`, `folder` o nada. */
const credentialOf = (provider, values) => {
  const { tokens, folder } = ACCOUNT_CREDENTIALS[provider];
  return tokens.some((key) => values[key]) ? "token" : values[folder] ? "folder" : null;
};

/** Las cuentas con nombre de la máquina que tienen con qué entrar (MC3, 1.7.3): un fichero de cuenta con sus credenciales. */
export async function namedAccounts(env = process.env) {
  const directory = machinePaths(env).accounts;
  const names = (await exists(directory)) ? await readdir(directory) : [];
  const accounts = [];
  for (const file of names.sort()) {
    const [, provider, name] = /^([a-z]+)@([A-Za-z0-9._-]+)\.env$/.exec(file) ?? [];
    if (!PROVIDER_IDS.includes(provider) || name === DEFAULT_ACCOUNT) continue;
    const { credential } = await accountFile(provider, name, env);
    if (credential) accounts.push({ provider, name, key: `${provider}:${name}`, credential });
  }
  return accounts;
}

/**
 * La cuenta con que se trabaja de verdad: la pedida si su fichero trae con qué
 * entrar, y si no `default`, que es la que la CLI usaría igualmente. Así una
 * pausa o un consumo no se apuntan a una cuenta que no los tuvo (MC2, 1.7.3).
 */
export async function usableAccount(account, env = process.env) {
  const wanted = parseAccount(account);
  const usable = wanted.name === DEFAULT_ACCOUNT || Boolean((await accountFile(wanted.provider, wanted.name, env)).credential);
  return usable ? wanted : parseAccount(`${wanted.provider}:${DEFAULT_ACCOUNT}`);
}

const unnamed = (code, message) => Object.assign(new Error(`${code}: ${message}`), { code });

/** La cuenta que nombra el propietario: `claude:omar`, `omar` o un comienzo que sólo pueda ser de una. */
export async function findAccount(name, { provider = null, env = process.env } = {}) {
  if (!name) throw unnamed("ACCOUNT-NAME-REQUIRED", t("di qué cuenta: nilo account:list las enseña"));
  if (provider !== null && !PROVIDER_IDS.includes(provider)) throw unnamed("ACCOUNT-PROVIDER", t`--provider es ${PROVIDER_IDS.join(t(" o "))}`);
  const known = [...await namedAccounts(env), ...PROVIDER_IDS.map((id) => ({ provider: id, name: DEFAULT_ACCOUNT, key: `${id}:${DEFAULT_ACCOUNT}`, credential: "session" }))]
    .filter((account) => !provider || account.provider === provider);
  const wanted = String(name).toLowerCase();
  const exact = known.filter((account) => [account.key, account.name].some((value) => value.toLowerCase() === wanted));
  const found = exact.length ? exact : known.filter((account) => account.name !== DEFAULT_ACCOUNT && account.name.toLowerCase().startsWith(wanted));
  if (found.length === 1) return found[0];
  if (found.length) throw unnamed("ACCOUNT-AMBIGUOUS", t`${name} puede ser ${found.map((account) => account.key).join(", ")}: escribe el nombre completo`);
  const named = known.filter((account) => account.name !== DEFAULT_ACCOUNT).map((account) => account.key);
  throw unnamed("ACCOUNT-UNKNOWN", t`no hay ninguna cuenta ${name} en esta máquina${named.length ? t` (están ${named.join(", ")})` : ""}: conéctala con nilo account:connect ${/^[\w.-]+$/.test(name) ? name : "NOMBRE"}`);
}

/**
 * El entorno con que se arranca la CLI de una cuenta (MC2, 1.7.3), y la cuenta
 * que ese entorno es: el único dueño de cómo se cambia de cuenta. Lo aplica
 * quien arranca la CLI, al arrancarla, así que el token no pasa por un registro
 * ni por una línea de comandos. `default` conserva lo que el propietario puso en
 * su terminal, salvo que sea de otra cuenta que cargó Nilo (lo dice su marca).
 */
export async function accountEnvironment(provider, name = DEFAULT_ACCOUNT, env = process.env) {
  if (!ACCOUNT_CREDENTIALS[provider]) return { env: { ...env }, account: DEFAULT_ACCOUNT, credential: null, path: null };
  const { path, values, credential } = await accountFile(provider, name, env);
  const account = credential ? name : DEFAULT_ACCOUNT;
  return { env: environmentWith(provider, account, values, env), account, credential, path };
}

/** El entorno de una cuenta a partir de sus variables, también las que aún no están en su fichero (al conectarla, MC4). */
export function environmentWith(provider, account, values, env = process.env) {
  const credentials = ACCOUNT_CREDENTIALS[provider];
  const inherited = markedAccount(provider, env);
  const next = { ...env };
  if (credentialOf(provider, values) || (inherited !== null && inherited !== DEFAULT_ACCOUNT)) for (const key of [...credentials.tokens, credentials.folder]) delete next[key];
  return { ...next, ...values, [ACCOUNT_MARKS[provider]]: account };
}

/**
 * El registro de la máquina entero, o null si no hay ninguno; uno inválido es un
 * error que dice qué falla. Desde 1.7.3 (MC4) puede existir sin autonomía: con
 * las cuentas, cuál es la principal y los proyectos que usan otra.
 */
export async function readRegistry(env = process.env) {
  const path = machinePaths(env).machine;
  if (!(await exists(path))) return null;
  const machine = await readJson(path);
  const problems = machineProblems(machine);
  if (problems.length) throw new Error(`AUTONOMY-MACHINE-INVALID: ${path}: ${problems.join("; ")}`);
  return { ...MACHINE_DEFAULTS, accounts: {}, ...machine };
}

/** El registro de la autonomía de la máquina, o null si no está instalada: tener cuentas conectadas no la instala. */
export async function readMachine(env = process.env) {
  const registry = await readRegistry(env);
  return registry?.type ? registry : null;
}

/** La cuenta principal de un proveedor que eligió el propietario (MC4, 1.7.3), o null si no eligió ninguna. */
export const principalAccount = (registry, provider) => registry?.principal?.[provider] ?? null;

/**
 * La cuenta que de verdad es `key`: la sesión de la CLI (`claude:default`) y una
 * con nombre pueden ser la misma, si el propietario le dio su token de un año
 * (`cli_session`, CU6, 1.7.4). Sin esto se contaría dos veces al repartir.
 */
export function canonicalAccount(registry, key) {
  const { provider, name } = parseAccount(key);
  if (name !== DEFAULT_ACCOUNT) return key;
  return Object.entries(registry?.accounts ?? {}).find(([other, entry]) => entry?.cli_session === true && parseAccount(other).provider === provider)?.[0] ?? key;
}

/** Lo que el propietario tiene que saber antes de que Nilo siga en otra cuenta suya de Claude (condiciones leídas para MC6, 1.7.3). */
export const CLAUDE_LIMITS_NOTICE = t("Anthropic prohíbe eludir sus medidas de protección y no aclara si un límite de uso lo es: lo activas tú, bajo tu criterio, y sólo con cuentas tuyas.");

/** Las cuentas que el propietario ofrece para repartir los agentes (CU2, 1.7.4), sin repetir ninguna; vacío si no lo activó. */
export const sharedAccounts = (registry) => [...new Set((registry?.share?.accounts ?? []).map((key) => canonicalAccount(registry, key)))];

/** Los proyectos con una cuenta propia: los de la autonomía y los que el propietario separó con `account:use --project`. */
export const accountProjects = (registry) => [...(registry?.projects ?? []), ...(registry?.project_accounts ?? [])]
  .map(({ root, account }) => ({ root, account, provider: parseAccount(account).provider }));

/** La cuenta de un proveedor asignada a este proyecto en la máquina, o null si no tiene una suya. */
export async function assignedAccount(root, provider, env = process.env) {
  const registry = await readRegistry(env).catch(() => null);
  const own = accountProjects(registry).find((entry) => entry.provider === provider && sameRoot(entry.root, root));
  return own ? parseAccount(own.account).name : null;
}

export async function writeMachine(machine, env = process.env) {
  const problems = machineProblems(machine);
  if (problems.length) throw new Error(`AUTONOMY-MACHINE-INVALID: ${problems.join("; ")}`);
  await writeJsonAtomic(machinePaths(env).machine, { schema_version: "1.0.0", ...machine, updated_at: new Date().toISOString() });
}

/** Quita la autonomía del registro. Lo que es de las cuentas se queda; sin nada de ellas, no queda registro. */
export async function removeMachine(env = process.env) {
  const { accounts, principal, share, project_accounts: projectAccounts } = (await readRegistry(env)) ?? {};
  if (Object.keys(principal ?? {}).length || share || projectAccounts?.length) {
    await writeMachine({ projects: [], accounts, ...(principal ? { principal } : {}), ...(share ? { share } : {}), ...(projectAccounts ? { project_accounts: projectAccounts } : {}) }, env);
  } else await rm(machinePaths(env).machine, { force: true });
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
    throw new Error(t(p`INSPECT-OFF: ${action} no corre en una sesión desatendida (${env[UNATTENDED_ENV]}) con la inspección de ${root} apagada; `,
      "la enciende el propietario con nilo autonomy:inspect:on"));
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
  return { disabled: ["1", "true", "yes", "on"].includes(value), source: env[WAKE_SWITCH] !== undefined ? t("entorno") : value ? machinePaths(env).environment : null };
}

/**
 * Lo que una sesión desatendida no hace por sí misma: activar o apagar su
 * propia autonomía, instalar el timer, fijar prioridades. Se niega aquí y en las
 * reglas de denegación con que se lanza (L1).
 */
export function assertAttended(env, action) {
  if (env?.[UNATTENDED_ENV]) {
    throw new Error(t`AUTONOMY-UNATTENDED-FORBIDDEN: ${action} es del propietario y esta es una sesión desatendida (${env[UNATTENDED_ENV]}); lo hace él cuando entre`);
  }
}

/** Lo que decide el propietario, de lo que un agente sólo mira: cuentas y autonomía. Los hooks no son órdenes suyas. */
const OWNER_COMMAND = /^(?:human-gate:answer|deploy|account(?!:list$)|autonomy(?!:(?:status|hook)$)|chat|improve|language|view:(?:allow|revoke))(?:$|:)/;

/**
 * Un agente que trabaja para un turno de chat no contesta por el propietario ni toca
 * sus cuentas, su autonomía o el propio chat (CH2, 1.7.5). Lo dice el encierro; donde
 * no lo hay, la marca del turno.
 */
export function assertOwnerCommand(command, { env = process.env, walled = insideWall() } = {}) {
  // Publicar desde el encierro es pedírselo por la puerta (DC1, 1.8.0): lo decide él.
  if (walled && command === "deploy") return;
  if ((walled || env?.[CHAT_ENV]) && OWNER_COMMAND.test(command)) {
    throw new Error(t`CHAT-OWNER-ONLY: nilo ${command} es del propietario, y lo está pidiendo un agente desde el chat; pregúntaselo en tu respuesta`);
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
    throw new Error(t`AUTONOMY-TOKEN-DATE: --token-created es la fecha AAAA-MM-DD en que generaste el token de la cuenta, no ${JSON.stringify(value ?? null)}`);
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
    why: daysLeft <= 0 ? t`el token de ${account} caducó el ${day}: renuévalo`
      : t`el token de ${account} caduca el ${day} (en ${daysLeft} días)${warn ? t`: renuévalo antes de esa fecha` : ""}`,
    ...(warn ? { command: `nilo account:connect ${parseAccount(account).name}` } : {}) };
}

/** Las cuentas con que trabaja un proyecto, de cada proveedor: la suya o, sin ella, la principal que haya elegida. */
export async function projectAccounts(root, env = process.env) {
  const registry = await readRegistry(env).catch(() => null);
  const accounts = [];
  for (const provider of PROVIDER_IDS) {
    const name = await assignedAccount(root, provider, env) ?? principalAccount(registry, provider);
    if (name) accounts.push(`${provider}:${name}`);
  }
  return accounts;
}

/** Los avisos de token de las cuentas de la máquina (o sólo la de un proyecto): los que ya están en sus 30 días. */
export async function tokenWarnings({ env = process.env, now = new Date(), root = null } = {}) {
  const machine = await readRegistry(env).catch(() => null);
  if (!machine) return [];
  const accounts = root ? await projectAccounts(root, env) : Object.keys(machine.accounts ?? {});
  return [...new Set(accounts)].map((account) => tokenExpiry(machine, account, now)).filter((entry) => entry?.warn);
}
