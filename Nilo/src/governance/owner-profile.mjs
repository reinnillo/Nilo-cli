import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { canonicalJson, readJson, sha256, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject } from "#core/paths";

/**
 * Perfil del propietario: quién es, qué cuentas usa y qué permite de antemano.
 *
 * Hasta 5.11.1 `--approved-by` era un texto libre y el único gate humano real
 * era el prompt de permisos del proveedor. El perfil da una identidad estable,
 * pero un archivo que el agente puede editar no es autoridad por sí mismo. Por
 * eso: sólo `owner:set` lo escribe, el write-gate deniega editarlo y Nilo
 * registra el hash de su frontmatter. Una edición por fuera deja el perfil en
 * deriva y todo lo que dependa de él vuelve al comportamiento sin perfil.
 *
 * Dos niveles:
 *   - usuario (`~/.nilo/OWNER.md`, o `NILO_HOME`): identidad, cuentas Git,
 *     clave pública de firma y valores por defecto;
 *   - proyecto (`.Nilo/OWNER.md`): alias del propietario, cuenta del repo y
 *     aprobaciones permanentes, sin correos ni claves (el archivo se commitea).
 *
 * El frontmatter es JSON entre `---`: JSON es YAML válido, se lee sin parser
 * propio y no admite ambigüedad. La prosa de debajo es del propietario y Nilo
 * la conserva tal cual.
 */

export const OWNER_PROFILE_SCHEMA_VERSION = "1.0.0";
export const PROFILE_FILE = "OWNER.md";

const FENCE = "---";
const SECRET_KEY = /token|password|passwd|secret|private|credential/i;
const EMAIL = /[^\s@]+@[^\s@]+\.[^\s@]+/;

/**
 * Campos que cada nivel admite. Lo que no está aquí se rechaza: un campo
 * desconocido es un error de tipeo o un intento de colar algo que nadie lee.
 * `signing_public_key` no se escribe con `owner:set`, sólo con `owner:key:init`.
 */
const FIELDS = Object.freeze({
  user: new Set(["schema_version", "id", "name", "email", "aliases", "accounts", "rules", "signing_public_key", "defaults"]),
  project: new Set(["schema_version", "owner", "git_account", "standing_approvals"]),
});
const RESERVED_FIELDS = new Set(["schema_version", "signing_public_key"]);

/**
 * Aprobaciones permanentes del proyecto: reglas cerradas que Nilo evalúa por
 * código, nunca por interpretación. Una regla sólo puede cubrir ejecución
 * local, con red cerrada o con destinos concretos, y hasta un riesgo acotado.
 * Lo que la regla no puede declarar se rechaza al escribirla, no al usarla.
 */
const RISK_ORDER = Object.freeze(["docs", "low", "medium", "high", "critical", "l5"]);
const STANDING_MAX_RISKS = new Set(["docs", "low", "medium", "high"]);
const STANDING_NETWORKS = new Set(["deny", "loopback", "allowlist"]);
const STANDING_COMMANDS = new Set(["acceptance", "required-validations"]);
const STANDING_FIELDS = new Set(["id", "execution_class", "network", "network_allowlist", "environment_allowlist", "max_risk", "commands", "reason"]);
const HOST_PORT = /^[A-Za-z0-9][A-Za-z0-9.-]{0,252}:[0-9]{1,5}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

export function validateStandingApprovals(value) {
  if (!Array.isArray(value)) throw new Error("OWNER-STANDING-APPROVAL-INVALID: standing_approvals debe ser una lista de reglas");
  const ids = new Set();
  value.forEach((rule, index) => {
    const at = `standing_approvals[${index}]`;
    if (!rule || typeof rule !== "object" || Array.isArray(rule)) throw new Error(`OWNER-STANDING-APPROVAL-INVALID: ${at} debe ser un objeto`);
    for (const key of Object.keys(rule)) if (!STANDING_FIELDS.has(key)) throw new Error(`OWNER-STANDING-APPROVAL-INVALID: ${at}.${key} no existe`);
    if (typeof rule.id !== "string" || !/^[a-z0-9][a-z0-9._-]{1,63}$/.test(rule.id)) throw new Error(`OWNER-STANDING-APPROVAL-INVALID: ${at}.id debe ser 2-64 caracteres en minúsculas`);
    if (ids.has(rule.id)) throw new Error(`OWNER-STANDING-APPROVAL-INVALID: ${at}.id repetido: ${rule.id}`);
    ids.add(rule.id);
    // Por código, nunca: una regla no sustituye la aprobación de lo sensible,
    // de un release ni de la red abierta. Se rechaza con su nombre.
    if (rule.execution_class !== "local") {
      throw new Error(`OWNER-STANDING-APPROVAL-FORBIDDEN: ${at}.execution_class ${JSON.stringify(rule.execution_class)}: sólo local; sensitive, operational y release siguen pidiendo aprobación humana`);
    }
    if (!STANDING_NETWORKS.has(rule.network)) {
      throw new Error(`OWNER-STANDING-APPROVAL-FORBIDDEN: ${at}.network ${JSON.stringify(rule.network)}: sólo deny, loopback o allowlist; unrestricted sigue pidiendo aprobación humana`);
    }
    const hosts = rule.network_allowlist ?? [];
    if (!Array.isArray(hosts) || hosts.some((host) => typeof host !== "string" || !HOST_PORT.test(host))) {
      throw new Error(`OWNER-STANDING-APPROVAL-INVALID: ${at}.network_allowlist admite sólo destinos concretos HOST:PUERTO, sin comodines`);
    }
    if (rule.network === "allowlist" && !hosts.length) throw new Error(`OWNER-STANDING-APPROVAL-INVALID: ${at}.network allowlist exige network_allowlist`);
    if (rule.network !== "allowlist" && hosts.length) throw new Error(`OWNER-STANDING-APPROVAL-INVALID: ${at}.network_allowlist sólo va con network allowlist`);
    const names = rule.environment_allowlist ?? [];
    if (!Array.isArray(names) || names.some((name) => typeof name !== "string" || !ENV_NAME.test(name))) {
      throw new Error(`OWNER-STANDING-APPROVAL-INVALID: ${at}.environment_allowlist admite sólo nombres concretos de variables`);
    }
    if (!STANDING_MAX_RISKS.has(rule.max_risk)) {
      throw new Error(`OWNER-STANDING-APPROVAL-FORBIDDEN: ${at}.max_risk ${JSON.stringify(rule.max_risk)}: una regla cubre hasta high; critical y l5 piden aprobación humana`);
    }
    if (!STANDING_COMMANDS.has(rule.commands)) throw new Error(`OWNER-STANDING-APPROVAL-INVALID: ${at}.commands debe ser acceptance o required-validations`);
  });
  return value;
}

/**
 * Cuentas Git del propietario (G1): alias → cuenta, y reglas ordenadas que
 * dicen qué cuenta es dueña de cada repo. Sin tokens: la credencial sigue en el
 * llavero de `gh` o de SSH, y aquí sólo se nombra qué login la tiene.
 */
const ACCOUNT_ALIAS = /^[a-z0-9][a-z0-9._-]{1,31}$/;
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const ACCOUNT_FIELDS = new Set(["login", "name", "email", "signing_key", "sign_commits", "transport", "ssh_key", "host"]);

export function validateGitAccounts(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("OWNER-GIT-ACCOUNT-INVALID: accounts es un objeto alias → cuenta");
  for (const [alias, account] of Object.entries(value)) {
    const at = `accounts.${alias}`;
    if (!ACCOUNT_ALIAS.test(alias)) throw new Error(`OWNER-GIT-ACCOUNT-INVALID: el alias ${alias} debe ser 2-32 caracteres en minúsculas`);
    if (!account || typeof account !== "object" || Array.isArray(account)) throw new Error(`OWNER-GIT-ACCOUNT-INVALID: ${at} debe ser un objeto`);
    for (const key of Object.keys(account)) if (!ACCOUNT_FIELDS.has(key)) throw new Error(`OWNER-GIT-ACCOUNT-INVALID: ${at}.${key} no existe`);
    if (typeof account.login !== "string" || !GITHUB_LOGIN.test(account.login)) throw new Error(`OWNER-GIT-ACCOUNT-INVALID: ${at}.login debe ser un login de GitHub`);
    if (typeof account.name !== "string" || !account.name.trim()) throw new Error(`OWNER-GIT-ACCOUNT-INVALID: ${at}.name es el autor de los commits`);
    if (typeof account.email !== "string" || !EMAIL.test(account.email)) throw new Error(`OWNER-GIT-ACCOUNT-INVALID: ${at}.email es el correo de los commits`);
    if (!["https", "ssh"].includes(account.transport ?? "https")) throw new Error(`OWNER-GIT-ACCOUNT-INVALID: ${at}.transport es https o ssh`);
    if (account.transport === "ssh" && (typeof account.ssh_key !== "string" || !account.ssh_key.trim())) {
      throw new Error(`OWNER-GIT-ACCOUNT-INVALID: ${at}.ssh_key es la ruta a la clave SSH de esa cuenta`);
    }
    if (account.sign_commits !== undefined && typeof account.sign_commits !== "boolean") throw new Error(`OWNER-GIT-ACCOUNT-INVALID: ${at}.sign_commits es true o false`);
    if (account.sign_commits === true && !account.signing_key) throw new Error(`OWNER-GIT-ACCOUNT-INVALID: ${at}.sign_commits exige signing_key`);
  }
  return value;
}

export function validateGitRules(value, frontmatter = {}) {
  if (!Array.isArray(value)) throw new Error("OWNER-GIT-RULE-INVALID: rules es una lista ordenada; gana la primera que coincide");
  value.forEach((rule, index) => {
    const at = `rules[${index}]`;
    if (!rule || typeof rule !== "object" || Array.isArray(rule)) throw new Error(`OWNER-GIT-RULE-INVALID: ${at} debe ser un objeto`);
    for (const key of Object.keys(rule)) if (!["account", "remote", "path", "default"].includes(key)) throw new Error(`OWNER-GIT-RULE-INVALID: ${at}.${key} no existe`);
    if (!Object.hasOwn(frontmatter.accounts ?? {}, rule.account)) throw new Error(`OWNER-GIT-RULE-INVALID: ${at}.account ${JSON.stringify(rule.account)} no está en accounts`);
    const selectors = ["remote", "path", "default"].filter((key) => rule[key] !== undefined);
    if (selectors.length !== 1) throw new Error(`OWNER-GIT-RULE-INVALID: ${at} declara exactamente uno de remote, path o default`);
    if (rule.default !== undefined && rule.default !== true) throw new Error(`OWNER-GIT-RULE-INVALID: ${at}.default sólo puede ser true`);
    for (const key of ["remote", "path"]) {
      if (rule[key] !== undefined && (typeof rule[key] !== "string" || !rule[key].trim())) throw new Error(`OWNER-GIT-RULE-INVALID: ${at}.${key} es un patrón`);
    }
  });
  return value;
}

/** Validadores de campo con reglas propias, además de los campos admitidos y la ausencia de secretos. */
const FIELD_VALIDATORS = new Map([
  ["project:standing_approvals", validateStandingApprovals],
  ["user:accounts", validateGitAccounts],
  ["user:rules", validateGitRules],
]);

export function ownerHome(environment = process.env) {
  return resolve(environment.NILO_HOME?.trim() || join(homedir(), ".nilo"));
}

export function userProfilePath(environment = process.env) {
  return join(ownerHome(environment), PROFILE_FILE);
}

export function projectProfilePath(root) {
  return join(root, ".Nilo", PROFILE_FILE);
}

/** Dónde se registra el hash confirmado de cada nivel: junto a lo que protege. */
function lockPath(scope, root) {
  return scope === "user"
    ? join(ownerHome(), "runtime", "owner-profile.json")
    : join(harnessPaths(root).runtime, "owner-profile.json");
}

function comparable(path) {
  const normalized = String(path).replaceAll("\\", "/").replace(/\/+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

/**
 * ¿Esta ruta es parte de la autoridad del propietario? El write-gate la
 * deniega: el perfil, el hash que lo confirma y todo lo que vive en `NILO_HOME`
 * (claves incluidas). `relativePath` es relativa a la raíz del proyecto o absoluta.
 */
export function isOwnerAuthorityPath(relativePath, root = null) {
  const path = comparable(relativePath);
  if ([".nilo/owner.md", ".nilo/runtime/owner-profile.json"].includes(path.toLowerCase())) return true;
  const home = comparable(ownerHome());
  const absolute = root && !/^(?:[A-Za-z]:)?\//.test(path) ? comparable(resolve(root, String(relativePath))) : path;
  return absolute === home || absolute.startsWith(`${home}/`);
}

export function parseOwnerProfile(text) {
  const lines = String(text ?? "").replace(/^﻿/, "").split(/\r?\n/);
  if (lines[0]?.trim() !== FENCE) return { frontmatter: {}, prose: lines.join("\n"), valid: true };
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === FENCE);
  if (end === -1) return { frontmatter: {}, prose: "", valid: false, error: "frontmatter sin cierre ---" };
  const raw = lines.slice(1, end).join("\n").trim();
  let frontmatter;
  try { frontmatter = raw ? JSON.parse(raw) : {}; } catch (error) {
    return { frontmatter: {}, prose: lines.slice(end + 1).join("\n"), valid: false, error: `frontmatter no es JSON: ${error.message}` };
  }
  if (!frontmatter || typeof frontmatter !== "object" || Array.isArray(frontmatter)) {
    return { frontmatter: {}, prose: lines.slice(end + 1).join("\n"), valid: false, error: "frontmatter debe ser un objeto" };
  }
  return { frontmatter, prose: lines.slice(end + 1).join("\n"), valid: true };
}

export function renderOwnerProfile(frontmatter, prose = "") {
  const body = prose.replace(/^(?:\r?\n)+/, "").replace(/\s+$/, "");
  return `${FENCE}\n${JSON.stringify(frontmatter, null, 2)}\n${FENCE}\n${body ? `\n${body}\n` : ""}`;
}

export function frontmatterHash(frontmatter) {
  return sha256(canonicalJson(frontmatter ?? {}));
}

/** Un frontmatter sin datos propios (la plantilla de `init`) no necesita confirmación. */
function isEmptyFrontmatter(frontmatter) {
  return Object.entries(frontmatter ?? {}).every(([key, value]) => key === "schema_version"
    || value === null || (Array.isArray(value) && !value.length));
}

async function readLock(scope, root) {
  const path = lockPath(scope, root);
  return (await exists(path)) ? readJson(path).catch(() => null) : null;
}

/**
 * Un nivel del perfil con su estado de confirmación:
 *   - `absent`: no existe; nada cambia respecto de no tener perfil;
 *   - `empty`: existe sin datos (la plantilla); tampoco cambia nada;
 *   - `confirmed`: su frontmatter es el último que escribió `owner:set`;
 *   - `drift`: cambió por fuera de `owner:set`, o no se puede leer. Falla cerrado.
 */
export async function readProfileLevel(scope, root) {
  const path = scope === "user" ? userProfilePath() : projectProfilePath(root);
  if (!(await exists(path))) return { scope, path, exists: false, state: "absent", frontmatter: {}, prose: "", sha256: null };
  const parsed = parseOwnerProfile(await readFile(path, "utf8"));
  const hash = frontmatterHash(parsed.frontmatter);
  const lock = await readLock(scope, root);
  const recorded = lock?.frontmatter_sha256 ?? null;
  const state = !parsed.valid ? "drift"
    : recorded === hash ? "confirmed"
      : !recorded && isEmptyFrontmatter(parsed.frontmatter) ? "empty" : "drift";
  return { scope, path, exists: true, state, frontmatter: parsed.frontmatter, prose: parsed.prose, sha256: hash,
    recorded_sha256: recorded, ...(parsed.valid ? {} : { error: parsed.error }) };
}

/** Lo que `owner:show` puede imprimir: nunca un campo con pinta de secreto. */
function withoutSecrets(value) {
  if (Array.isArray(value)) return value.map(withoutSecrets);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !SECRET_KEY.test(key))
    .map(([key, entry]) => [key, withoutSecrets(entry)]));
}

function driftDetail(level) {
  return level.error
    ? `${level.path} no se puede leer (${level.error})`
    : `${level.path} cambió por fuera de owner:set`;
}

/**
 * Perfil efectivo de un proyecto: los dos niveles fusionados y el veredicto de
 * si se puede usar como autoridad.
 *
 * La identidad sale del usuario (`id`), y el proyecto sólo la referencia por
 * alias (`owner`). Si sólo hay perfil de proyecto, su alias es la identidad.
 * Un nivel en deriva no aporta nada: ni identidad ni aprobaciones permanentes.
 */
export async function loadOwnerProfile(project = ".") {
  const root = await resolveProject(project);
  const user = await readProfileLevel("user", root);
  const projectLevel = await readProfileLevel("project", root);
  const usable = (level) => level.state === "confirmed";
  const userData = usable(user) ? user.frontmatter : {};
  const projectData = usable(projectLevel) ? projectLevel.frontmatter : {};
  const drift = [user, projectLevel].filter((level) => level.state === "drift")
    .map((level) => ({ scope: level.scope, path: level.path, detail: driftDetail(level) }));
  const aliases = [userData.id, ...(Array.isArray(userData.aliases) ? userData.aliases : [])].filter(Boolean);
  const warnings = [];
  if (projectData.owner && aliases.length && !aliases.includes(projectData.owner)) {
    warnings.push(`OWNER-PROFILE-ALIAS-UNKNOWN: el proyecto referencia a ${projectData.owner}, que no es el id ni un alias del perfil de usuario`);
  }
  const id = userData.id ?? projectData.owner ?? null;
  // Las aprobaciones permanentes son del proyecto, pero la identidad que las
  // respalda es del usuario: si cualquiera de los dos está en deriva, no aplican.
  const standingActive = usable(projectLevel) && user.state !== "drift" && !warnings.length;
  return {
    root, user, project: projectLevel, drift, warnings,
    effective: {
      id, name: userData.name ?? null, aliases,
      git_account: projectData.git_account ?? null,
      accounts: userData.accounts ?? {},
      rules: userData.rules ?? [],
      signing_public_key: userData.signing_public_key ?? null,
      defaults: userData.defaults ?? {},
      standing_approvals: standingActive ? (projectData.standing_approvals ?? []) : [],
    },
    standing_approvals_active: standingActive,
    // Huella de lo que respalda una decisión tomada con este perfil.
    profile_sha256: id ? sha256({ user: usable(user) ? user.sha256 : null, project: usable(projectLevel) ? projectLevel.sha256 : null }) : null,
  };
}

export async function showOwnerProfile({ project = "." } = {}) {
  const profile = await loadOwnerProfile(project);
  const level = (entry) => ({ path: entry.path, exists: entry.exists, state: entry.state,
    frontmatter: withoutSecrets(entry.frontmatter), ...(entry.error ? { error: entry.error } : {}) });
  return { schema_version: OWNER_PROFILE_SCHEMA_VERSION, user: level(profile.user), project: level(profile.project),
    effective: withoutSecrets(profile.effective), standing_approvals_active: profile.standing_approvals_active,
    drift: profile.drift, warnings: profile.warnings, profile_sha256: profile.profile_sha256 };
}

function parseValue(raw) {
  if (raw === undefined) throw new Error("OWNER-SET-VALUE-REQUIRED: owner:set --field exige --value");
  try { return JSON.parse(raw); } catch { return raw; }
}

function assertNoSecrets(value, path) {
  if (Array.isArray(value)) { value.forEach((entry, index) => assertNoSecrets(entry, `${path}[${index}]`)); return; }
  if (!value || typeof value !== "object") return;
  for (const [key, entry] of Object.entries(value)) {
    if (SECRET_KEY.test(key)) throw new Error(`OWNER-PROFILE-SECRET-FORBIDDEN: ${path}.${key}: Nilo no guarda tokens ni secretos; siguen en el llavero de gh o de SSH`);
    assertNoSecrets(entry, `${path}.${key}`);
  }
}

function assertNoEmail(value, path) {
  if (typeof value === "string" && EMAIL.test(value)) {
    throw new Error(`OWNER-PROFILE-PERSONAL-DATA-FORBIDDEN: ${path}: el perfil del proyecto se commitea y no lleva correos; va en el perfil de usuario`);
  }
  if (Array.isArray(value)) value.forEach((entry, index) => assertNoEmail(entry, `${path}[${index}]`));
  else if (value && typeof value === "object") for (const [key, entry] of Object.entries(value)) assertNoEmail(entry, `${path}.${key}`);
}

/** Valida el frontmatter completo de un nivel: campos admitidos, sin secretos y con sus reglas propias. */
export function validateProfileFrontmatter(scope, frontmatter) {
  for (const key of Object.keys(frontmatter)) {
    if (!FIELDS[scope].has(key)) {
      throw new Error(`OWNER-PROFILE-FIELD-UNKNOWN: ${scope} no admite ${key} (admite: ${[...FIELDS[scope]].filter((field) => !RESERVED_FIELDS.has(field)).join(", ")})`);
    }
  }
  assertNoSecrets(frontmatter, scope);
  if (scope === "project") assertNoEmail(frontmatter, scope);
  for (const [key, value] of Object.entries(frontmatter)) {
    FIELD_VALIDATORS.get(`${scope}:${key}`)?.(value, frontmatter);
  }
  if (frontmatter.id !== undefined && (typeof frontmatter.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/.test(frontmatter.id))) {
    throw new Error("OWNER-PROFILE-ID-INVALID: id debe ser 2-64 caracteres de letras, dígitos, punto, guion o guion bajo");
  }
  if (frontmatter.git_account !== undefined && frontmatter.git_account !== null && (typeof frontmatter.git_account !== "string" || !ACCOUNT_ALIAS.test(frontmatter.git_account))) {
    throw new Error("OWNER-PROFILE-GIT-ACCOUNT-INVALID: git_account es el alias de una cuenta del perfil de usuario");
  }
  if (frontmatter.owner !== undefined && frontmatter.owner !== null && (typeof frontmatter.owner !== "string" || !frontmatter.owner.trim())) {
    throw new Error("OWNER-PROFILE-OWNER-INVALID: owner es el alias del propietario en el perfil de usuario");
  }
  return frontmatter;
}

function setPath(target, path, value) {
  const keys = path.split(".");
  if (keys.some((key) => !key || key === "__proto__" || key === "constructor" || key === "prototype")) {
    throw new Error(`OWNER-SET-FIELD-INVALID: ${path}`);
  }
  let cursor = target;
  for (const key of keys.slice(0, -1)) {
    if (!cursor[key] || typeof cursor[key] !== "object" || Array.isArray(cursor[key])) cursor[key] = {};
    cursor = cursor[key];
  }
  const last = keys.at(-1);
  if (value === null) delete cursor[last];
  else cursor[last] = value;
}

async function writeText(path, content) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.nilo-${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, "utf8");
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}

async function recordLock(scope, root, hash) {
  await writeJsonAtomic(lockPath(scope, root), { schema_version: OWNER_PROFILE_SCHEMA_VERSION, scope,
    frontmatter_sha256: hash, recorded_at: new Date().toISOString() });
}

/**
 * Única vía de escritura del perfil. Conserva la prosa, valida el frontmatter
 * entero y registra su hash. Sin `--field` no cambia nada: reconfirma el
 * contenido actual como del propietario, que es como se sale de una deriva
 * después de revisarla.
 */
export async function setOwnerProfile({ project = ".", scope, field, value, apply = false, internal = false } = {}) {
  if (!["user", "project"].includes(scope)) throw new Error("OWNER-SET-SCOPE-REQUIRED: owner:set exige --scope user|project");
  const root = await resolveProject(project);
  const current = await readProfileLevel(scope, root);
  if (current.error) throw new Error(`OWNER-PROFILE-UNREADABLE: ${current.error}; corrige el archivo a mano y reconfirma con owner:set`);
  // Escribir un campo sobre un nivel en deriva reconfirmaría a la vez lo que
  // cambió a mano sin que nadie lo revisara. Primero se revisa y reconfirma.
  if (field !== undefined && current.state === "drift") {
    throw new Error(`OWNER-PROFILE-DRIFT: ${current.path} cambió por fuera de owner:set; revísalo y reconfírmalo con `
      + `nilo owner:set --scope ${scope} --apply antes de cambiar ${field}`);
  }
  const frontmatter = structuredClone(current.frontmatter);
  frontmatter.schema_version ??= OWNER_PROFILE_SCHEMA_VERSION;
  if (field !== undefined) {
    const topLevel = String(field).split(".")[0];
    if (RESERVED_FIELDS.has(topLevel) && !internal) {
      throw new Error(`OWNER-SET-FIELD-RESERVED: ${topLevel} no se escribe con owner:set${topLevel === "signing_public_key" ? "; usa owner:key:init" : ""}`);
    }
    setPath(frontmatter, String(field), parseValue(value));
  }
  validateProfileFrontmatter(scope, frontmatter);
  const hash = frontmatterHash(frontmatter);
  const changed = hash !== current.sha256 || !current.exists;
  const result = { applied: apply, scope, path: current.path, field: field ?? null, changed,
    previous_state: current.state, frontmatter_sha256: hash, previous_sha256: current.sha256,
    frontmatter: withoutSecrets(frontmatter) };
  if (!apply) return { ...result, status: "preview" };
  if (changed) await writeText(current.path, renderOwnerProfile(frontmatter, current.exists ? current.prose : defaultProse(scope)));
  await recordLock(scope, root, hash);
  return { ...result, status: field === undefined ? "reconfirmed" : (changed ? "updated" : "unchanged") };
}

export function defaultProse(scope) {
  return scope === "user"
    ? [
      "# Perfil del propietario (usuario)",
      "",
      "Identidad, cuentas Git y clave pública de firma. Sólo `nilo owner:set --scope user` lo modifica:",
      "una edición a mano lo deja en deriva y Nilo deja de usarlo hasta que lo reconfirmes con",
      "`nilo owner:set --scope user --apply`. Nilo no guarda tokens: siguen en el llavero de gh o de SSH.",
      "",
    ].join("\n")
    : [
      "# Perfil del propietario (proyecto)",
      "",
      "Este archivo se commitea: no lleva correos, claves ni tokens. Referencia al propietario por su alias",
      "(`owner`, el `id` del perfil de usuario), fija la cuenta Git del repo (`git_account`) y declara las",
      "aprobaciones permanentes del proyecto (`standing_approvals`).",
      "",
      "Sólo `nilo owner:set --scope project --field CLAVE --value VALOR --apply` lo modifica. Una edición a",
      "mano desactiva las aprobaciones permanentes hasta que `nilo owner:set --scope project --apply` la",
      "reconfirme. Sin datos en el frontmatter, Nilo se comporta como si no hubiera perfil.",
      "",
    ].join("\n");
}

/** Plantilla que `init` crea en `.Nilo/OWNER.md`: sin datos personales. */
export function projectProfileTemplate() {
  return renderOwnerProfile({ schema_version: OWNER_PROFILE_SCHEMA_VERSION, owner: null, git_account: null, standing_approvals: [] },
    defaultProse("project"));
}

/**
 * Quién aprueba: la flag si la hay, si no el propietario del perfil.
 *
 * `--approved-by` era un texto libre que el agente escribía por el propietario.
 * Con perfil, omitirla toma su `id` y la aprobación registra de dónde salió:
 * `{ id, source: "flag"|"owner-profile", profile_sha256 }`. Una flag distinta
 * del propietario del perfil se acepta, pero queda escrita tal cual, junto al
 * propietario que el perfil declaraba. Un perfil en deriva no aporta identidad.
 *
 * @returns {Promise<null | {id: string, source: string, profile_sha256: string|null, profile_owner?: string}>}
 */
export async function resolveApprover(project, flag) {
  const profile = await loadOwnerProfile(project).catch(() => null);
  const owner = profile?.effective.id ?? null;
  if (typeof flag === "string" && flag.trim()) {
    const id = flag.trim();
    return { id, source: "flag", profile_sha256: profile?.profile_sha256 ?? null,
      ...(owner && owner !== id ? { profile_owner: owner } : {}) };
  }
  if (!owner) return null;
  return { id: owner, source: "owner-profile", profile_sha256: profile.profile_sha256 };
}

/** `resolveApprover` o el error de siempre, con la vía para no volver a escribir la flag. */
export async function requireApprover(project, flag, missingMessage) {
  const approver = await resolveApprover(project, flag);
  if (approver) return approver;
  const profile = await loadOwnerProfile(project).catch(() => null);
  const hint = profile?.drift.length
    ? `; el perfil del propietario está en deriva (${profile.drift.map((entry) => entry.scope).join(", ")}) y no aporta identidad hasta reconfirmarlo con nilo owner:set --scope ${profile.drift[0].scope} --apply`
    : "; o declara al propietario una vez con nilo owner:set --scope user --field id --value ID --apply";
  throw new Error(`${missingMessage}${hint}`);
}

/**
 * Bloqueos que `next` publica por el perfil. Un perfil en deriva no rompe
 * nada: desactiva lo que dependía de él y lo dice.
 */
export async function ownerProfileBlockers(project = ".") {
  const profile = await loadOwnerProfile(project).catch(() => null);
  if (!profile) return [];
  const blockers = profile.drift.map((entry) => ({ code: "OWNER-PROFILE-DRIFT", scope: entry.scope,
    detail: `${entry.detail}: las aprobaciones permanentes y la identidad del perfil quedan inactivas hasta reconfirmarlo`,
    command: `nilo owner:set --scope ${entry.scope} --apply`, owner_decision: true }));
  for (const warning of profile.warnings) {
    blockers.push({ code: warning.split(":")[0], detail: warning, command: "nilo owner:show", owner_decision: true });
  }
  return blockers;
}

/**
 * La regla permanente que cubre esta operación, o null.
 *
 * Se evalúa por código contra el perfil confirmado: con el perfil en deriva o
 * un alias desconocido no hay reglas. Nunca cubre otra clase que `local`, ni
 * red `unrestricted`, ni una unit de riesgo mayor que el de la regla; y los
 * destinos de red y las variables de entorno de la operación tienen que estar
 * todos en la regla. `commandKind` dice qué operación es: la aceptación de la
 * unit o una validación requerida de su Quality Plan.
 */
export function matchStandingApproval(profile, { operation, item, commandKind }) {
  if (!profile?.standing_approvals_active || !operation) return null;
  if (operation.execution_class !== "local" || operation.network_policy === "unrestricted") return null;
  const risk = RISK_ORDER.indexOf(item?.risk);
  if (risk === -1) return null;
  return profile.effective.standing_approvals.find((rule) => rule.commands === commandKind
    && rule.execution_class === "local"
    && RISK_ORDER.indexOf(rule.max_risk) >= risk
    && rule.network === operation.network_policy
    && (operation.network_allowlist ?? []).every((host) => (rule.network_allowlist ?? []).includes(host))
    && (operation.environment_allowlist ?? []).every((name) => (rule.environment_allowlist ?? []).includes(name))) ?? null;
}

/** Aprobador de una regla permanente: `policy:<regla>@<sha del perfil del proyecto>`. */
export function standingApprover(profile, rule) {
  const hash = profile.project.sha256;
  return { id: `policy:${rule.id}@${hash.slice(0, 12)}`, source: "standing-approval", rule_id: rule.id, profile_sha256: hash };
}
