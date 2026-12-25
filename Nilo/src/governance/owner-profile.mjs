import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { usageError } from "#core/error-class";
import { canonicalJson, readJson, sha256, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, ownerHome, resolveProject } from "#core/paths";
import { scopedText } from "#core/read-scope";
import { p, t, toOwner } from "#core/texts";

/**
 * Perfil del propietario: quién es y qué cuentas Git usa (M5, 17.0.0: sólo eso;
 * las preferencias de trabajo van en la memoria del proyecto, `--type feedback`).
 *
 * Hasta 5.11.1 `--approved-by` era un texto libre y el único gate humano real
 * era el prompt de permisos del proveedor. El perfil da una identidad estable,
 * pero un archivo que el agente puede editar no es autoridad por sí mismo. Por
 * eso: sólo `owner:set` lo escribe, el write-gate deniega editarlo y Nilo
 * registra el hash de su frontmatter. Una edición por fuera deja el perfil en
 * deriva y todo lo que dependa de él vuelve al comportamiento sin perfil.
 *
 * Dos niveles:
 *   - usuario (`~/.nilo/OWNER.md`, o `NILO_HOME`): identidad y cuentas Git;
 *   - proyecto (`.Nilo/OWNER.md`): identidad privada y cuenta del repo.
 *
 * El frontmatter es JSON entre `---`: JSON es YAML válido, se lee sin parser
 * propio y no admite ambigüedad. La prosa de debajo es del propietario y Nilo
 * la conserva tal cual.
 */

export const OWNER_PROFILE_SCHEMA_VERSION = "1.1.0";
export const PROFILE_FILE = "OWNER.md";

const FENCE = "---";
const SECRET_KEY = /token|password|passwd|secret|private|credential/i;
const EMAIL = /[^\s@]+@[^\s@]+\.[^\s@]+/;
export const isOwnerAlias = (value) => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/.test(value);
export const isOwnerName = (value) => typeof value === "string" && Boolean(value.trim()) && !/[\r\n]/.test(value)
  && !EMAIL.test(value) && !/\+?\d[\d ()-]{6,}\d/.test(value);

/**
 * Campos que cada nivel admite. Lo que no está aquí se rechaza: un campo
 * desconocido es un error de tipeo o un intento de colar algo que nadie lee.
 * `signing_public_key` lo escribía `owner:key:init` hasta 7.1.2: se sigue admitiendo
 * en un perfil existente para no rechazarlo, pero nadie lo lee ni se escribe (S1, 8.0.0). Lo mismo
 * `standing_approvals`, las aprobaciones permanentes de ejecución que 9.0.0 retira con las aprobaciones, y
 * `defaults`, las preferencias que nadie leía y que desde 17.0.0 (M5) son de la memoria del proyecto.
 */
const FIELDS = Object.freeze({
  user: new Set(["schema_version", "id", "name", "email", "aliases", "accounts", "rules", "signing_public_key", "defaults"]),
  project: new Set(["schema_version", "owner", "git_account", "standing_approvals", "name", "email", "phone", "organization", "role", "location", "timezone", "links", "identity_prompted"]),
});
const RESERVED_FIELDS = new Set(["schema_version", "signing_public_key", "standing_approvals", "defaults"]);

/**
 * Cuentas Git del propietario (G1): alias → cuenta, y reglas ordenadas que
 * dicen qué cuenta es dueña de cada repo. Sin tokens: la credencial sigue en el
 * llavero de `gh` o de SSH, y aquí sólo se nombra qué login la tiene.
 */
const ACCOUNT_ALIAS = /^[a-z0-9][a-z0-9._-]{1,31}$/;
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const ACCOUNT_FIELDS = new Set(["login", "name", "email", "signing_key", "sign_commits", "transport", "ssh_key", "host"]);

export function validateGitAccounts(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(t("OWNER-GIT-ACCOUNT-INVALID: accounts es un objeto alias → cuenta"));
  for (const [alias, account] of Object.entries(value)) {
    const at = `accounts.${alias}`;
    if (!ACCOUNT_ALIAS.test(alias)) throw new Error(t`OWNER-GIT-ACCOUNT-INVALID: el alias ${alias} debe ser 2-32 caracteres en minúsculas`);
    if (!account || typeof account !== "object" || Array.isArray(account)) throw usageError(t`OWNER-GIT-ACCOUNT-INVALID: ${at} debe ser un objeto`);
    for (const key of Object.keys(account)) if (!ACCOUNT_FIELDS.has(key)) throw new Error(t`OWNER-GIT-ACCOUNT-INVALID: ${at}.${key} no existe`);
    if (typeof account.login !== "string" || !GITHUB_LOGIN.test(account.login)) throw new Error(t`OWNER-GIT-ACCOUNT-INVALID: ${at}.login debe ser un login de GitHub`);
    if (typeof account.name !== "string" || !account.name.trim()) throw new Error(t`OWNER-GIT-ACCOUNT-INVALID: ${at}.name es el autor de los commits`);
    if (typeof account.email !== "string" || !EMAIL.test(account.email)) throw new Error(t`OWNER-GIT-ACCOUNT-INVALID: ${at}.email es el correo de los commits`);
    if (!["https", "ssh"].includes(account.transport ?? "https")) throw new Error(t`OWNER-GIT-ACCOUNT-INVALID: ${at}.transport es https o ssh`);
    if (account.transport === "ssh" && (typeof account.ssh_key !== "string" || !account.ssh_key.trim())) {
      throw new Error(t`OWNER-GIT-ACCOUNT-INVALID: ${at}.ssh_key es la ruta a la clave SSH de esa cuenta`);
    }
    if (account.sign_commits !== undefined && typeof account.sign_commits !== "boolean") throw new Error(t`OWNER-GIT-ACCOUNT-INVALID: ${at}.sign_commits es true o false`);
    if (account.sign_commits === true && !account.signing_key) throw new Error(t`OWNER-GIT-ACCOUNT-INVALID: ${at}.sign_commits exige signing_key`);
  }
  return value;
}

export function validateGitRules(value, frontmatter = {}) {
  if (!Array.isArray(value)) throw new Error(t("OWNER-GIT-RULE-INVALID: rules es una lista ordenada; gana la primera que coincide"));
  value.forEach((rule, index) => {
    const at = `rules[${index}]`;
    if (!rule || typeof rule !== "object" || Array.isArray(rule)) throw usageError(t`OWNER-GIT-RULE-INVALID: ${at} debe ser un objeto`);
    for (const key of Object.keys(rule)) if (!["account", "remote", "path", "default"].includes(key)) throw new Error(t`OWNER-GIT-RULE-INVALID: ${at}.${key} no existe`);
    if (!Object.hasOwn(frontmatter.accounts ?? {}, rule.account)) throw new Error(t`OWNER-GIT-RULE-INVALID: ${at}.account ${JSON.stringify(rule.account)} no está en accounts`);
    const selectors = ["remote", "path", "default"].filter((key) => rule[key] !== undefined);
    if (selectors.length !== 1) throw new Error(t`OWNER-GIT-RULE-INVALID: ${at} declara exactamente uno de remote, path o default`);
    if (rule.default !== undefined && rule.default !== true) throw new Error(t`OWNER-GIT-RULE-INVALID: ${at}.default sólo puede ser true`);
    for (const key of ["remote", "path"]) {
      if (rule[key] !== undefined && (typeof rule[key] !== "string" || !rule[key].trim())) throw new Error(t`OWNER-GIT-RULE-INVALID: ${at}.${key} es un patrón`);
    }
  });
  return value;
}

/** Validadores de campo con reglas propias, además de los campos admitidos y la ausencia de secretos. */
const FIELD_VALIDATORS = new Map([
  ["user:accounts", validateGitAccounts],
  ["user:rules", validateGitRules],
]);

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
  if (end === -1) return { frontmatter: {}, prose: "", valid: false, error: t("frontmatter sin cierre ---") };
  const raw = lines.slice(1, end).join("\n").trim();
  let frontmatter;
  try { frontmatter = raw ? JSON.parse(raw) : {}; } catch (error) {
    return { frontmatter: {}, prose: lines.slice(end + 1).join("\n"), valid: false, error: t`frontmatter no es JSON: ${error.message}` };
  }
  if (!frontmatter || typeof frontmatter !== "object" || Array.isArray(frontmatter)) {
    return { frontmatter: {}, prose: lines.slice(end + 1).join("\n"), valid: false, error: t("frontmatter debe ser un objeto") };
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
    || value === null || (Array.isArray(value) && !value.length)
    || (key === "links" && value && typeof value === "object" && !Array.isArray(value) && !Object.keys(value).length));
}

async function readLock(scope, root) {
  const text = await scopedText(lockPath(scope, root));
  if (text === null) return null;
  try { return JSON.parse(text); } catch { return null; }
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
  // En un ámbito de lectura (1.0.24) se lee una vez: una decisión carga el perfil una vez por repo.
  const text = await scopedText(path);
  if (text === null) return { scope, path, exists: false, state: "absent", frontmatter: {}, prose: "", sha256: null };
  const parsed = parseOwnerProfile(text);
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
    ? t`${level.path} no se puede leer (${level.error})`
    : t`${level.path} cambió por fuera de owner:set`;
}

/**
 * Perfil efectivo de un proyecto: los dos niveles fusionados y el veredicto de
 * si se puede usar como autoridad.
 *
 * La identidad sale del usuario (`id`), y el proyecto sólo la referencia por
 * alias (`owner`). Si sólo hay perfil de proyecto, su alias es la identidad.
 * Un nivel en deriva no aporta identidad.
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
    warnings.push(t`OWNER-PROFILE-ALIAS-UNKNOWN: el proyecto referencia a ${projectData.owner}, que no es el id ni un alias del perfil de usuario`);
  }
  const id = userData.id ?? projectData.owner ?? null;
  return {
    root, user, project: projectLevel, drift, warnings,
    effective: {
      id, name: projectData.name ?? userData.name ?? null, aliases,
      email: projectData.email ?? userData.email ?? null,
      phone: projectData.phone ?? null, organization: projectData.organization ?? null,
      role: projectData.role ?? null, location: projectData.location ?? null,
      timezone: projectData.timezone ?? null, links: projectData.links ?? {},
      git_account: projectData.git_account ?? null,
      accounts: userData.accounts ?? {},
      rules: userData.rules ?? [],
    },
    // Huella de lo que respalda una decisión tomada con este perfil.
    profile_sha256: id ? sha256({ user: usable(user) ? user.sha256 : null, project: usable(projectLevel) ? projectLevel.sha256 : null }) : null,
  };
}

export async function showOwnerProfile({ project = "." } = {}) {
  const profile = await loadOwnerProfile(project);
  const level = (entry) => ({ path: entry.path, exists: entry.exists, state: entry.state,
    frontmatter: withoutSecrets(entry.frontmatter), ...(entry.error ? { error: entry.error } : {}) });
  return { schema_version: OWNER_PROFILE_SCHEMA_VERSION, user: level(profile.user), project: level(profile.project),
    effective: withoutSecrets(profile.effective),
    identity: { name: profile.effective.name, alias: profile.effective.id, organization: profile.effective.organization,
      role: profile.effective.role, location: profile.effective.location, timezone: profile.effective.timezone },
    contact: { email: profile.effective.email, phone: profile.effective.phone }, links: profile.effective.links,
    drift: profile.drift, warnings: profile.warnings, profile_sha256: profile.profile_sha256 };
}

function parseValue(raw) {
  if (raw === undefined) throw new Error(t("OWNER-SET-VALUE-REQUIRED: owner:set --field exige --value"));
  try { return JSON.parse(raw); } catch { return raw; }
}

function assertNoSecrets(value, path) {
  if (Array.isArray(value)) { value.forEach((entry, index) => assertNoSecrets(entry, `${path}[${index}]`)); return; }
  if (!value || typeof value !== "object") return;
  for (const [key, entry] of Object.entries(value)) {
    if (SECRET_KEY.test(key)) throw new Error(t`OWNER-PROFILE-SECRET-FORBIDDEN: ${path}.${key}: Nilo no guarda tokens ni secretos; siguen en el llavero de gh o de SSH`);
    assertNoSecrets(entry, `${path}.${key}`);
  }
}

function assertProfilePrivate(root) {
  const path = ".Nilo/OWNER.md";
  const run = (args) => spawnSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true, env: { ...process.env, LC_ALL: "C" } });
  const repository = run(["rev-parse", "--is-inside-work-tree"]);
  if (repository.status !== 0) {
    if (repository.status === 128 && /not a git repository/i.test(repository.stderr ?? "")) return;
    throw new Error(t`OWNER-PROFILE-PRIVACY-UNKNOWN: no se pudo comprobar Git: ${repository.error?.message ?? repository.stderr}`);
  }
  const tracked = run(["--literal-pathspecs", "ls-files", "--error-unmatch", "--", path]);
  const ignored = run(["check-ignore", "-q", "--", path]);
  if (![0, 1].includes(tracked.status) || ![0, 1].includes(ignored.status)) throw new Error(t("OWNER-PROFILE-PRIVACY-UNKNOWN: Git no pudo comprobar el perfil"));
  if (tracked.status === 0 || ignored.status !== 0) throw new Error(t("OWNER-PROFILE-NOT-PRIVATE: .Nilo/OWNER.md está rastreado o no está ignorado; retíralo del índice y ejecuta nilo upgrade"));
}

function hasProjectIdentity(frontmatter) {
  return (frontmatter.owner != null && !isOwnerAlias(frontmatter.owner)) || ["name", "email", "phone", "organization", "role", "location", "timezone", "links"]
    .some((key) => frontmatter[key] != null && (key !== "links" || Object.keys(frontmatter.links).length));
}

/** Valida el frontmatter completo de un nivel: campos admitidos, sin secretos y con sus reglas propias. */
export function validateProfileFrontmatter(scope, frontmatter) {
  for (const key of Object.keys(frontmatter)) {
    if (!FIELDS[scope].has(key)) {
      throw new Error(t`OWNER-PROFILE-FIELD-UNKNOWN: ${scope} no admite ${key} (admite: ${[...FIELDS[scope]].filter((field) => !RESERVED_FIELDS.has(field)).join(", ")})`);
    }
  }
  assertNoSecrets(frontmatter, scope);
  if (scope === "project") {
    if (frontmatter.identity_prompted != null && typeof frontmatter.identity_prompted !== "boolean") throw new Error(t("OWNER-PROFILE-FIELD-INVALID: identity_prompted debe ser booleano"));
    if (frontmatter.name != null && !isOwnerName(frontmatter.name)) throw new Error(t("OWNER-PROFILE-FIELD-INVALID: name debe ser un nombre sin datos de contacto"));
    for (const key of ["name", "email", "phone", "organization", "role", "location", "timezone"]) {
      const value = frontmatter[key];
      if (value != null && (typeof value !== "string" || !value.trim() || /[\r\n]/.test(value))) throw usageError(t`OWNER-PROFILE-FIELD-INVALID: ${key} debe ser texto no vacío`);
    }
    if (frontmatter.email != null && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(frontmatter.email)) throw new Error(t("OWNER-PROFILE-EMAIL-INVALID: correo inválido"));
    if (frontmatter.phone != null && !/^\+?[0-9 ()-]{7,25}$/.test(frontmatter.phone)) throw new Error(t("OWNER-PROFILE-PHONE-INVALID: teléfono inválido"));
    if (frontmatter.timezone != null) {
      try { new Intl.DateTimeFormat("en", { timeZone: frontmatter.timezone }); } catch { throw new Error(t("OWNER-PROFILE-TIMEZONE-INVALID: zona horaria IANA inválida")); }
    }
    if (frontmatter.links != null) {
      if (typeof frontmatter.links !== "object" || Array.isArray(frontmatter.links)) throw usageError(t("OWNER-PROFILE-LINKS-INVALID: links debe ser un objeto"));
      for (const [network, value] of Object.entries(frontmatter.links)) {
        if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(network) || typeof value !== "string" || !value.trim() || /\s/.test(value) || (!/^https:\/\/[^\s]+$/.test(value) && !/^@?[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value))) throw new Error(`OWNER-PROFILE-LINKS-INVALID: ${network}`);
      }
    }
  }
  for (const [key, value] of Object.entries(frontmatter)) {
    FIELD_VALIDATORS.get(`${scope}:${key}`)?.(value, frontmatter);
  }
  if (frontmatter.id !== undefined && !isOwnerAlias(frontmatter.id)) {
    throw new Error(t("OWNER-PROFILE-ID-INVALID: id debe ser 2-64 caracteres de letras, dígitos, punto, guion o guion bajo"));
  }
  if (frontmatter.git_account !== undefined && frontmatter.git_account !== null && (typeof frontmatter.git_account !== "string" || !ACCOUNT_ALIAS.test(frontmatter.git_account))) {
    throw new Error(t("OWNER-PROFILE-GIT-ACCOUNT-INVALID: git_account es el alias de una cuenta del perfil de usuario"));
  }
  if (frontmatter.owner !== undefined && frontmatter.owner !== null && (typeof frontmatter.owner !== "string" || !frontmatter.owner.trim() || EMAIL.test(frontmatter.owner))) {
    throw new Error(t("OWNER-PROFILE-OWNER-INVALID: owner es el alias del propietario en el perfil de usuario"));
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
export async function setOwnerProfile({ project = ".", scope, field, value, fields, apply = false, internal = false } = {}) {
  if (!["user", "project"].includes(scope)) throw new Error(t("OWNER-SET-SCOPE-REQUIRED: owner:set exige --scope user|project"));
  if (fields !== undefined && (field !== undefined || !fields || typeof fields !== "object" || Array.isArray(fields) || !Object.keys(fields).length)) throw new Error(t("OWNER-SET-FIELDS-INVALID: --from exige un objeto no vacío y no se combina con --field"));
  const root = await resolveProject(project);
  const current = await readProfileLevel(scope, root);
  if (current.error) throw new Error(t`OWNER-PROFILE-UNREADABLE: ${current.error}; corrige el archivo a mano y reconfirma con owner:set`);
  // Escribir un campo sobre un nivel en deriva reconfirmaría a la vez lo que
  // cambió a mano sin que nadie lo revisara. Primero se revisa y reconfirma.
  if ((field !== undefined || fields !== undefined) && current.state === "drift") {
    throw new Error(t(p`OWNER-PROFILE-DRIFT: ${current.path} cambió por fuera de owner:set; revísalo y reconfírmalo con `,
      p`nilo owner:set --scope ${scope} --apply antes de cambiar ${field}`));
  }
  const frontmatter = structuredClone(current.frontmatter);
  frontmatter.schema_version ??= OWNER_PROFILE_SCHEMA_VERSION;
  const updates = fields !== undefined ? Object.entries(fields) : field !== undefined ? [[String(field), parseValue(value)]] : [];
  for (const [path, entry] of updates) {
    const topLevel = path.split(".")[0];
    if (RESERVED_FIELDS.has(topLevel) && !internal) {
      const why = { signing_public_key: t(": Nilo ya no usa clave del propietario"), standing_approvals: t(": las aprobaciones de ejecución ya no existen; los comandos de la unit corren por su carril sin aprobación"),
        defaults: t(": el perfil es identidad y cuentas Git; una preferencia de trabajo va en la memoria del proyecto con nilo memory:add --type feedback") }[topLevel] ?? "";
      throw new Error(t`OWNER-SET-FIELD-RESERVED: ${topLevel} no se escribe con owner:set${why}`);
    }
    setPath(frontmatter, path, entry);
  }
  validateProfileFrontmatter(scope, frontmatter);
  if (scope === "project" && hasProjectIdentity(frontmatter)) assertProfilePrivate(root);
  const hash = frontmatterHash(frontmatter);
  const changed = hash !== current.sha256 || !current.exists;
  const result = { applied: apply, scope, path: current.path, field: field ?? null, changed,
    previous_state: current.state, frontmatter_sha256: hash, previous_sha256: current.sha256,
    frontmatter: withoutSecrets(frontmatter) };
  if (!apply) return { ...result, status: "preview" };
  if (changed) await writeText(current.path, renderOwnerProfile(frontmatter, current.exists ? current.prose : defaultProse(scope)));
  await recordLock(scope, root, hash);
  return { ...result, status: updates.length === 0 ? "reconfirmed" : (changed ? "updated" : "unchanged") };
}

export function defaultProse(scope) { return toOwner(() => {
  return scope === "user"
    ? [
      t("# Perfil del propietario (usuario)"),
      "",
      t("Identidad y cuentas Git; las preferencias de trabajo van en la memoria del proyecto."),
      t("Sólo `nilo owner:set --scope user` lo modifica: una edición a mano lo deja en deriva y Nilo deja de"),
      t("usarlo hasta que lo reconfirmes con `nilo owner:set --scope user --apply`. Nilo no guarda tokens:"),
      t("siguen en el llavero de gh o de SSH."),
      "",
    ].join("\n")
    : [
      t("# Perfil del propietario (proyecto)"),
      "",
      t("Este archivo es privado y queda fuera del repositorio. Guarda la identidad y el contacto del propietario"),
      t("del proyecto, su alias (`owner`) y la cuenta Git del repo (`git_account`); no guarda claves ni tokens."),
      t("Antes de guardar datos personales, Nilo comprueba que Git lo ignore y no lo rastree."),
      "",
      t("Sólo `nilo owner:set --scope project` lo modifica; admite `--field` o `--from` y requiere `--apply`."),
      t("Una edición a"),
      t("mano desactiva la identidad del perfil hasta que `nilo owner:set --scope project --apply` la"),
      t("reconfirme. Sin datos en el frontmatter, Nilo se comporta como si no hubiera perfil."),
      "",
    ].join("\n");
}); }

/** Plantilla que `init` crea en `.Nilo/OWNER.md`: campos vacíos y sin datos personales. */
export function projectProfileTemplate() {
  return renderOwnerProfile({ schema_version: OWNER_PROFILE_SCHEMA_VERSION, owner: null, git_account: null,
    name: null, email: null, phone: null, organization: null, role: null, location: null, timezone: null, links: {}, identity_prompted: null },
    defaultProse("project"));
}

/**
 * Quién decide: la flag si la hay, si no el agente que ejecuta el comando.
 *
 * Hasta 7.1.2, omitir `--approved-by` tomaba el `id` del perfil del
 * propietario. Desde 8.0.0 todos los comandos de Nilo los ejecuta un agente sin
 * preguntar (P1), así que eso dejaba escrito que el propietario aprobó lo que
 * aprobó un agente. El perfil ya no aporta identidad a nadie: la decisión queda
 * con quien la tomó, `{ id, source: "flag"|"agent" }`. Lo que es del
 * propietario se le pregunta en el Human-Gate de la initiative.
 *
 * @param {string} [flag] el `--approved-by` explícito.
 * @param {{ actor?: string }} [context] el agente que ejecuta: el del claim o `--agent-id`.
 * @returns {Promise<null | {id: string, source: "flag"|"agent"}>}
 */
export async function resolveApprover(_project, flag, { actor } = {}) {
  if (typeof flag === "string" && flag.trim()) return { id: flag.trim(), source: "flag" };
  if (typeof actor === "string" && actor.trim()) return { id: actor.trim(), source: "agent" };
  return null;
}

/** `resolveApprover` o un error que nombra la flag que falta. */
export async function requireApprover(project, flag, missingMessage, context = {}) {
  const approver = await resolveApprover(project, flag, context);
  if (approver) return approver;
  throw new Error(t`${missingMessage}: pasa el id del agente que decide`);
}

/**
 * Bloqueos que `next` publica por el perfil. Un perfil en deriva no rompe
 * nada: desactiva lo que dependía de él y lo dice.
 */
export async function ownerProfileBlockers(project = ".") {
  const profile = await loadOwnerProfile(project).catch(() => null);
  if (!profile) return [];
  const blockers = profile.drift.map((entry) => ({ code: "OWNER-PROFILE-DRIFT", scope: entry.scope,
    detail: t`${entry.detail}: la identidad del perfil queda inactiva hasta reconfirmarlo`,
    command: `nilo owner:set --scope ${entry.scope} --apply`, owner_decision: true }));
  if (profile.project.state === "confirmed" && hasProjectIdentity(profile.project.frontmatter)) {
    try { assertProfilePrivate(profile.root); } catch (error) {
      if (!String(error.message).startsWith("OWNER-PROFILE-NOT-PRIVATE:")) throw error;
      blockers.push({ code: "OWNER-PROFILE-NOT-PRIVATE", scope: "project", detail: error.message,
        command: "nilo upgrade", owner_decision: true });
    }
  }
  for (const warning of profile.warnings) {
    blockers.push({ code: warning.split(":")[0], detail: warning, command: "nilo owner:show", owner_decision: true });
  }
  return blockers;
}
