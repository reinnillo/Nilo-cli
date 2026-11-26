import { execFile, execFileSync } from "node:child_process";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { git } from "#core/git";
import { resolveProject } from "#core/paths";
import { scmFor, scmProviderName } from "#core/scm";
import { loadOwnerProfile } from "#governance/owner-profile";
import { unattendedPublishing } from "#autonomy/unattended-store";
import { EXTERNAL_ENV, ROLE_AGENT_ENV } from "#agents/roles";

/**
 * Qué cuenta de GitHub es dueña de cada repo (G1, 5.12.0).
 *
 * El error de origen era alternar la cuenta global (`gh auth switch`): afecta a
 * todas las terminales, y el commit o el push de otro repo sale con la cuenta
 * equivocada. Aquí no se alterna nada: cada repo se resuelve a su cuenta por el
 * perfil del propietario y la configuración que se aplique será local. Lo
 * global nunca se toca.
 *
 * Orden de resolución: `git_account` del perfil del proyecto; si no, la primera
 * regla del perfil de usuario que coincide (por remoto, por ruta o por
 * defecto). Si los remotos del repo apuntan a cuentas distintas, es ambiguo y
 * lo decide el propietario fijando `git_account`.
 */

/** `https://github.com/org/repo(.git)`, `git@github.com:org/repo.git` o `ssh://…` → `github.com/org/repo`. */
export function normalizeRemote(url) {
  const value = String(url ?? "").trim();
  let host; let path;
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/.exec(value);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    try { const parsed = new URL(value); host = parsed.hostname; path = parsed.pathname; } catch { return null; }
  } else if (scp) { host = scp[1]; path = scp[2]; } else return null;
  const clean = path.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/i, "");
  return clean ? `${host.toLowerCase()}/${clean}` : null;
}

/** Glob mínimo: `**` cruza directorios, `*` no, `?` es un carácter. */
function globToRegExp(pattern, { caseInsensitive = false } = {}) {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === "*" && pattern[index + 1] === "*") { source += ".*"; index += 1; }
    else if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source}$`, caseInsensitive ? "i" : "");
}

function comparablePath(path) {
  return String(path).replaceAll("\\", "/").replace(/\/+$/, "");
}

function expandHome(pattern) {
  return pattern.startsWith("~/") ? `${comparablePath(homedir())}/${pattern.slice(2)}` : pattern;
}

export function repositoryRemotes(root) {
  const names = (git(root, ["remote"], { optional: true }) ?? "").split(/\r?\n/).filter(Boolean);
  return names.map((name) => {
    const url = git(root, ["remote", "get-url", name], { optional: true });
    return { name, url, normalized: normalizeRemote(url) };
  });
}

function ruleMatches(rule, { remote, projectPath }) {
  const windows = process.platform === "win32";
  if (rule.remote !== undefined) return Boolean(remote) && globToRegExp(rule.remote.toLowerCase().replace(/\.git$/, "")).test(remote.toLowerCase());
  if (rule.path !== undefined) return globToRegExp(comparablePath(expandHome(rule.path)), { caseInsensitive: windows }).test(comparablePath(projectPath));
  return rule.default === true;
}

/**
 * La cuenta esperada del repo y por qué. `status`:
 *   - `no-profile`: el propietario no declara cuentas; nada se exige;
 *   - `resolved`: hay una cuenta y se dice qué la eligió;
 *   - `ambiguous`: los remotos apuntan a cuentas distintas;
 *   - `unassigned`: hay cuentas pero ninguna regla cubre este repo.
 */
/**
 * Sin git (`scm.provider: none`, 12.1.0) no hay commits ni pushes que firmar: no
 * hay identidad que resolver, ni que comprobar en cada `next`, y no se pregunta
 * nada a git (un repo padre contestaría por el suyo).
 */
function withoutGit(root) {
  return { root, remotes: [], status: "no-git", account: null, alias: null,
    reason: "el proyecto no tiene git (scm.provider none): no hay commits ni pushes que firmar" };
}

/** El error de una identidad que no se puede usar, con lo que falta. */
function identityError({ root, status, reason }) {
  if (status === "no-git") return new Error(`SCM-NOT-GIT: ${root}: ${reason}`);
  return new Error(`GIT-IDENTITY-${status === "ambiguous" ? "AMBIGUOUS" : "UNASSIGNED"}: ${reason}`);
}

/**
 * Los repos git de la instalación de `root` (U3, 16.0.0): cada uno firma con la
 * cuenta que le toca. La raíz entra sólo si su control de versiones es git.
 */
function gitRepositories(root) {
  return scmFor(root).repositories().filter((entry) => entry.provider === "git")
    .map((entry) => ({ repository: entry.path, path: entry.path === "." ? root : join(root, entry.path) }));
}

/** El repo git de la instalación que contiene `path` (el más profundo), o la raíz. */
function repositoryFor(root, path) {
  const target = resolve(root, path);
  const inside = gitRepositories(root).filter((entry) => {
    const child = relative(entry.path, target);
    return !child.startsWith("..") && !isAbsolute(child);
  });
  return inside.sort((left, right) => right.path.length - left.path.length)[0]?.path ?? root;
}

/**
 * `one` por cada repo git de la instalación (U3, 16.0.0), con su ruta; con la
 * raíz como único repo (o sin ninguno), `one(null)`, la respuesta de siempre. Lo
 * que falla en un repo es su respuesta: no impide a los demás.
 */
async function forEachRepository(project, one) {
  const root = await resolveProject(project);
  const repositories = gitRepositories(root);
  if (!repositories.length || (repositories.length === 1 && repositories[0].path === root)) return one(null);
  const results = [];
  for (const { repository, path } of repositories) {
    try { results.push({ repository, ...await one(path) }); } catch (error) { results.push({ repository, status: "error", error: error.message }); }
  }
  return { schema_version: "1.0.0", project: root, repositories: results };
}

/**
 * La cuenta de un repo de la instalación de `project`: `repository` (una ruta
 * dentro de él) o, sin él, la raíz. El perfil es el de la instalación; los
 * remotos y la ruta, los del repo.
 */
export async function resolveGitAccount(project = ".", { repository = null } = {}) {
  const installation = await resolveProject(project);
  const root = repository ? repositoryFor(installation, repository) : installation;
  if (root === installation && scmProviderName(installation) === "none") return withoutGit(installation);
  const profile = await loadOwnerProfile(installation);
  const accounts = profile.effective.accounts ?? {};
  const rules = profile.effective.rules ?? [];
  // Sin cuentas no se consulta nada más: next lo pregunta en cada turno.
  if (!Object.keys(accounts).length) return { root, remotes: [], status: "no-profile", account: null, alias: null, reason: "el perfil de usuario no declara cuentas Git" };
  const remotes = repositoryRemotes(root);
  const base = { root, remotes };
  const pick = (alias, reason, extra = {}) => ({ ...base, status: "resolved", alias, account: accounts[alias], reason, ...extra });
  const pinned = profile.effective.git_account;
  if (pinned) {
    if (!accounts[pinned]) return { ...base, status: "unassigned", alias: null, account: null, reason: `.Nilo/OWNER.md fija git_account ${pinned}, que no está en las cuentas del perfil de usuario` };
    return pick(pinned, "fijada por git_account en .Nilo/OWNER.md");
  }
  // Por remoto: la primera regla de remoto que casa con cada remoto. Si dos
  // remotos llevan a cuentas distintas, no se elige por el propietario.
  const byRemote = new Map();
  for (const remote of remotes) {
    const index = rules.findIndex((rule) => rule.remote !== undefined && ruleMatches(rule, { remote: remote.normalized }));
    if (index !== -1) byRemote.set(remote.name, { index, alias: rules[index].account, remote });
  }
  const aliases = [...new Set([...byRemote.values()].map((entry) => entry.alias))];
  if (aliases.length > 1) {
    return { ...base, status: "ambiguous", alias: null, account: null, candidates: [...byRemote.values()].map(({ index, alias, remote }) => ({ remote: remote.name, alias, rule_index: index })),
      reason: `los remotos del repo apuntan a cuentas distintas (${[...byRemote.values()].map(({ alias, remote }) => `${remote.name}→${alias}`).join(", ")}); fija la del repo con git_account en .Nilo/OWNER.md` };
  }
  if (aliases.length === 1) {
    const [{ index, remote }] = [...byRemote.values()].sort((left, right) => left.index - right.index);
    return pick(aliases[0], `regla ${index} por remoto (${remote.name}: ${remote.normalized} ~ ${rules[index].remote})`, { rule_index: index });
  }
  const index = rules.findIndex((rule) => rule.remote === undefined && ruleMatches(rule, { projectPath: root }));
  if (index !== -1) {
    return pick(rules[index].account, rules[index].path !== undefined ? `regla ${index} por ruta (${rules[index].path})` : `regla ${index} por defecto`, { rule_index: index });
  }
  return { ...base, status: "unassigned", alias: null, account: null, reason: "ninguna regla del perfil de usuario cubre este repo (ni remoto, ni ruta, ni defecto)" };
}

/**
 * `gh` que usa Nilo: el del PATH, o el que nombre `NILO_GH_PATH` (un
 * ejecutable, o un script de Node si termina en .js/.mjs/.cjs).
 */
export function runGh(args, { cwd, env = process.env } = {}) {
  const custom = env.NILO_GH_PATH?.trim();
  const [executable, prefix] = custom && /\.(?:c|m)?js$/i.test(custom) ? [process.execPath, [custom]] : [custom || "gh", []];
  return new Promise((done) => {
    const child = execFile(executable, [...prefix, ...args], { cwd, env, encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 },
      (error, stdout, stderr) => done({ ok: !error, code: error?.code ?? 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") }));
    child.once("error", () => {});
  });
}

/** ¿`gh` tiene sesión para este login? Se pregunta por el token y se descarta: nunca se imprime. */
export async function ghSession(login, { cwd } = {}) {
  const result = await runGh(["auth", "token", "--user", login], { cwd });
  if (result.code === "ENOENT") return "gh-unavailable";
  return result.ok && result.stdout.trim() ? "active" : "missing";
}

function configured(root, key) {
  const output = git(root, ["config", "--show-scope", "--get-all", key], { optional: true });
  if (!output) return [];
  return output.split(/\r?\n/).filter(Boolean).map((line) => { const [scope, ...value] = line.split("\t"); return { scope, value: value.join("\t") }; });
}

/** Configuración efectiva de identidad del repo, con de qué ámbito sale cada valor. */
export function effectiveGitIdentity(root) {
  const last = (key) => configured(root, key).at(-1) ?? null;
  return {
    user_name: last("user.name"), user_email: last("user.email"), signing_key: last("user.signingkey"), gpgsign: last("commit.gpgsign"),
    credential_helpers: [...configured(root, "credential.helper"), ...configured(root, "credential.https://github.com.helper")],
    credential_username: last("credential.https://github.com.username"), ssh_command: last("core.sshCommand"),
  };
}

/** Diferencias entre lo que el repo usa y lo que la cuenta espera. */
export function identityMismatches(account, effective) {
  if (!account) return [];
  const differences = [];
  if (effective.user_name?.value !== account.name) differences.push({ key: "user.name", expected: account.name, observed: effective.user_name?.value ?? null });
  if ((effective.user_email?.value ?? "").toLowerCase() !== account.email.toLowerCase()) {
    differences.push({ key: "user.email", expected: account.email, observed: effective.user_email?.value ?? null });
  }
  if ((account.transport ?? "https") === "https" && effective.credential_username?.value !== account.login) {
    differences.push({ key: "credential.https://github.com.username", expected: account.login, observed: effective.credential_username?.value ?? null });
  }
  return differences;
}

export async function showGitIdentity({ project = ".", repository = null } = {}) {
  return repository ? showOne(project, repository) : forEachRepository(project, (path) => showOne(project, path));
}

async function showOne(project, repository) {
  const resolution = await resolveGitAccount(project, { repository });
  if (resolution.status === "no-git") return { schema_version: "1.0.0", project: resolution.root, status: resolution.status, reason: resolution.reason };
  const effective = effectiveGitIdentity(resolution.root);
  const session = resolution.account ? await ghSession(resolution.account.login, { cwd: resolution.root }) : null;
  const mismatches = identityMismatches(resolution.account, effective);
  return {
    schema_version: "1.0.0", project: resolution.root, status: resolution.status, reason: resolution.reason,
    expected: resolution.account ? { alias: resolution.alias, login: resolution.account.login, name: resolution.account.name,
      email: resolution.account.email, transport: resolution.account.transport ?? "https", rule_index: resolution.rule_index ?? null } : null,
    ...(resolution.candidates ? { candidates: resolution.candidates } : {}),
    effective: { ...effective, remotes: resolution.remotes },
    // Sólo si hay sesión: el token se pidió y se descartó sin imprimirlo.
    gh: resolution.account ? { login: resolution.account.login, session } : null,
    matches: resolution.status === "resolved" ? mismatches.length === 0 : null,
    mismatches,
    ...(mismatches.length ? { fix: "nilo git:identity:apply --apply" } : {}),
  };
}

const CREDENTIAL_SECTION = "credential.https://github.com";

function cliEntry() {
  return resolve(fileURLToPath(new URL("../../bin/nilo.mjs", import.meta.url)));
}

/**
 * Helper de credencial local que entrega la cuenta del repo: Git lo invoca con
 * la operación al final (`get`, `store`, `erase`), que llega como `--action`.
 * Las rutas van con `/`: Git las ejecuta en `sh`, también en Windows.
 */
export function credentialHelper(login) {
  const node = process.execPath.replaceAll("\\", "/");
  const cli = cliEntry().replaceAll("\\", "/");
  return `!"${node}" "${cli}" git:credential --login ${login} --action`;
}

function sshCommand(account) {
  const key = account.ssh_key.startsWith("~/") ? `${homedir().replaceAll("\\", "/")}/${account.ssh_key.slice(2)}` : account.ssh_key.replaceAll("\\", "/");
  return `ssh -i "${key}" -o IdentitiesOnly=yes`;
}

/**
 * `git:identity:apply` (G2): fija en `.git/config` del repo —nunca en el
 * global— el autor, la firma y la credencial de su cuenta. Sin `--apply` sólo
 * dice lo que escribiría. Si `gh` no tiene sesión para ese login, no escribe el
 * helper y dice qué tiene que ejecutar el propietario.
 */
export async function applyGitIdentity({ project = ".", repository = null, apply = false } = {}) {
  return repository ? applyOne(project, repository, apply) : forEachRepository(project, (path) => applyOne(project, path, apply));
}

async function applyOne(project, repository, apply) {
  const resolution = await resolveGitAccount(project, { repository });
  if (resolution.status !== "resolved") throw identityError(resolution);
  const { root, account, alias } = resolution;
  const writes = [["user.name", account.name], ["user.email", account.email]];
  if (account.signing_key) writes.push(["user.signingkey", account.signing_key]);
  if (account.sign_commits === true) writes.push(["commit.gpgsign", "true"]);
  const transport = account.transport ?? "https";
  const session = transport === "https" ? await ghSession(account.login, { cwd: root }) : null;
  const helper = transport === "https" && session === "active";
  if (transport === "ssh") writes.push(["core.sshCommand", sshCommand(account)]);
  if (helper) writes.push([`${CREDENTIAL_SECTION}.username`, account.login]);
  const plan = { account: alias, login: account.login, transport, reason: resolution.reason, scope: "local",
    writes: writes.map(([key, value]) => ({ key, value })),
    credential_helper: helper ? { reset: true, helper: credentialHelper(account.login) } : null,
    ...(transport === "https" && !helper ? { gh_session: session,
      owner_action: `gh no tiene sesión para ${account.login}: el propietario la abre con \`! gh auth login\` y vuelve a aplicar; el helper no se escribió` } : {}) };
  if (!apply) return { status: "preview", project: root, ...plan };
  for (const [key, value] of writes) git(root, ["config", "--local", key, value]);
  if (helper) {
    // Primero un helper vacío, que reinicia la lista y anula los de ámbitos
    // superiores (global, sistema); después el del repo. Se reescribe entero
    // para que aplicar dos veces no duplique entradas.
    git(root, ["config", "--local", "--unset-all", `${CREDENTIAL_SECTION}.helper`], { optional: true });
    git(root, ["config", "--local", "--add", `${CREDENTIAL_SECTION}.helper`, ""]);
    git(root, ["config", "--local", "--add", `${CREDENTIAL_SECTION}.helper`, credentialHelper(account.login)]);
  }
  return { status: "applied", project: root, ...plan };
}

/**
 * `git:credential` (interno): el helper que escribe `git:identity:apply`.
 * Para `get` entrega el login y el token que `gh` tiene para esa cuenta; para
 * `store` y `erase` no hace nada, porque la credencial vive en `gh`.
 */
export async function gitCredential({ login, action, output = process.stdout } = {}) {
  if (action !== "get" || !login) return { action, provided: false };
  const result = await runGh(["auth", "token", "--user", login]);
  const token = result.ok ? result.stdout.trim() : "";
  if (!token) return { action, provided: false };
  output.write(`username=${login}\npassword=${token}\n`);
  return { action, provided: true };
}

const ZERO = /^0+$/;

function authorIdent(root) {
  const ident = git(root, ["var", "GIT_AUTHOR_IDENT"], { optional: true }) ?? "";
  const match = /^(.*) <([^>]*)>/.exec(ident);
  return match ? { name: match[1], email: match[2] } : null;
}

function sameIdentity(account, name, email) {
  return (email ?? "").toLowerCase() === account.email.toLowerCase() && name === account.name;
}

/** Commits que saldrían con un push y cuyo autor o committer no es la cuenta. */
function foreignCommits(root, account, range) {
  const output = git(root, ["log", "--format=%H%x09%an%x09%ae%x09%cn%x09%ce", ...range], { optional: true }) ?? "";
  return output.split(/\r?\n/).filter(Boolean).map((line) => {
    const [sha, authorName, authorEmail, committerName, committerEmail] = line.split("\t");
    return { sha, author: `${authorName} <${authorEmail}>`, committer: `${committerName} <${committerEmail}>`,
      ok: sameIdentity(account, authorName, authorEmail) && sameIdentity(account, committerName, committerEmail) };
  }).filter((commit) => !commit.ok).map(({ ok, ...commit }) => commit);
}

function unpublishedRange(root) {
  const upstream = git(root, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], { optional: true });
  return upstream ? [`${upstream}..HEAD`] : ["HEAD", "--not", "--remotes"];
}

/**
 * Guarda de identidad (G3): lo que `pre-commit`, `pre-push` y el hook de Claude
 * comprueban antes de que salga algo con la cuenta equivocada. Sin cuentas en
 * el perfil, o sin una cuenta resuelta para el repo, no bloquea nada.
 */
const FEEDBACK_TRACKER = "reinnillo-labs/" + "HARNESS";

/**
 * El tracker de Nilo sólo recibe informes y comentarios por `harness:feedback`.
 *
 * Abrir un issue o comentarlo a mano con `gh` contra él (#43 se abrió así)
 * llega sin versiones, sin redacción de secretos y sin la cabecera de contenido
 * no confiable. Se redirige al comando equivalente; otros repos y las lecturas
 * (`gh issue list`, `gh issue view`) no se tocan.
 */
export function feedbackChannelBypass(command = "") {
  const match = /(?:^|[\s;&|(])gh\s+issue\s+(create|comment)\b[^;&|]*/.exec(command);
  if (!match) return null;
  const tracker = FEEDBACK_TRACKER.replace("/", "\\/");
  const byFlag = new RegExp(`(?:--repo|-R)(?:=|\\s+)["']?(?:https:\\/\\/github\\.com\\/)?${tracker}(?:\\.git)?["']?(?=\\s|$)`, "i");
  const byUrl = new RegExp(`github\\.com\\/${tracker}\\/issues\\/\\d+`, "i");
  if (!byFlag.test(match[0]) && !byUrl.test(match[0])) return null;
  const create = match[1] === "create";
  const reason = create
    ? "los informes al tracker de Nilo se abren con harness:feedback, que captura versiones, redacta secretos y marca el contenido como no confiable"
    : "los comentarios en el tracker de Nilo van con harness:feedback:comment, que añade versiones, redacta secretos y sólo comenta informes propios";
  const fix = create ? "nilo harness:feedback --title TEXT --detail TEXT" : "nilo harness:feedback:comment --issue N --body TEXT";
  return { code: "FEEDBACK-CHANNEL-REQUIRED", reasons: [reason], fix, message: `Nilo: ${reason}. Usa \`${fix}\`.` };
}

/**
 * Git que cambia el índice, la historia o lo publicado. En el run de un rol es del
 * bloque (U1, 9.0.0; K2, 22.8.0): quien trabaja una unit escribe en su reserva y el
 * PASS del bloque commitea. Leer (status, diff, log, show) sigue libre.
 */
export const MUTATING_GIT = /\bgit\b[^;&|]*?\s(?:commit|add|push|reset|rebase|merge|cherry-pick|revert|stash|tag|am|rm|mv|clean|commit-tree|update-ref|update-index)\b/;

export async function guardGitIdentity({ project = ".", repository = null, hook, stdin = "", command = "", env = process.env } = {}) {
  // Antes que la identidad: vale aunque el proyecto no tenga cuentas en el perfil.
  const bypass = hook === "claude" ? feedbackChannelBypass(command) : null;
  if (bypass) return { ok: false, hook, status: "feedback-channel", ...bypass };
  if (hook === "claude" && env?.[EXTERNAL_ENV] && env?.[ROLE_AGENT_ENV] && MUTATING_GIT.test(command)) {
    const reason = "en el run de un rol el commit es del bloque: escribe en tu reserva y no toques el índice, la historia ni lo publicado (git commit, add, push, reset…)";
    return { ok: false, hook, status: "role-run", code: "ROLE-RUN-GIT-FORBIDDEN", reasons: [reason], fix: "entrega con nilo code:run:develop", message: `Nilo: ${reason}.` };
  }
  // Lo desatendido no publica (L1, 21.6.0): un push espera a que entre el propietario, desde la sesión o desde el hook de git.
  const pushing = hook === "pre-push" || (hook === "claude" && /\bgit\b[^;&|]*\bpush\b/.test(command));
  const unattended = pushing ? await unattendedPublishing(await resolveProject(project), { env }) : null;
  if (unattended) {
    const reason = `la sesión desatendida ${unattended.session_id} trabaja en su rama: el push espera a que entre el propietario`;
    return { ok: false, hook, status: "unattended", code: "UNATTENDED-PUBLISH-FORBIDDEN", reasons: [reason], message: `Nilo: ${reason}.` };
  }
  const resolution = await resolveGitAccount(project, { repository });
  if (resolution.status !== "resolved") {
    return { ok: true, hook, status: resolution.status, reason: resolution.reason, blocked: [] };
  }
  const { root, account } = resolution;
  const reasons = [];
  const effective = effectiveGitIdentity(root);
  const checksCommit = hook === "pre-commit" || (hook === "claude" && /\bgit\b[^;&|]*\bcommit\b/.test(command));
  const checksPush = hook === "pre-push" || (hook === "claude" && /\bgit\b[^;&|]*\bpush\b/.test(command));
  const checksGh = hook === "claude" && /(?:^|[\s;&|(])gh\s/.test(command);
  if (checksCommit) {
    const author = authorIdent(root);
    if (!author || !sameIdentity(account, author.name, author.email)) {
      reasons.push(`el autor efectivo es ${author ? `${author.name} <${author.email}>` : "desconocido"} y la cuenta del repo es ${account.name} <${account.email}>`);
    }
  }
  if (checksPush) {
    const ranges = hook === "pre-push"
      ? String(stdin).split(/\r?\n/).map((line) => line.trim().split(/\s+/)).filter((parts) => parts.length === 4 && !ZERO.test(parts[1]))
        .map(([, local, , remote]) => (ZERO.test(remote) ? [local, "--not", "--remotes"] : [`${remote}..${local}`]))
      : [unpublishedRange(root)];
    const foreign = ranges.flatMap((range) => foreignCommits(root, account, range));
    if (foreign.length) reasons.push(`${foreign.length} commit(s) sin publicar no son de ${account.name} <${account.email}>: ${foreign.slice(0, 3).map((entry) => entry.sha.slice(0, 7)).join(", ")}; corrígelos con nilo git:identity:check --apply`);
    if ((account.transport ?? "https") === "https") {
      const helpers = effective.credential_helpers.filter((entry) => entry.scope === "local").map((entry) => entry.value);
      if (effective.credential_username?.value !== account.login || !helpers.some((value) => value.includes(`--login ${account.login} `))) {
        reasons.push(`la credencial de https://github.com no está atada a ${account.login}: el push usaría la cuenta activa de gh o del sistema`);
      }
    }
  }
  if (checksGh) {
    const active = await runGh(["config", "get", "-h", "github.com", "user"], { cwd: root });
    const login = active.ok ? active.stdout.trim() : null;
    if (login && login !== account.login && !/\bGH_TOKEN=/.test(command)) {
      reasons.push(`gh usaría la cuenta activa ${login} y la del repo es ${account.login}: antepón GH_TOKEN="$(gh auth token --user ${account.login})"`);
    }
  }
  const ok = reasons.length === 0;
  return { ok, hook, status: "resolved", account: resolution.alias, login: account.login, reasons,
    ...(ok ? {} : { fix: "nilo git:identity:apply --apply" }) };
}

const HOOK_MARKER = "nilo-git-identity-guard";

function hookScript(name) {
  const node = process.execPath.replaceAll("\\", "/");
  const cli = cliEntry().replaceAll("\\", "/");
  return [
    "#!/bin/sh",
    `# ${HOOK_MARKER}: generado por nilo git:hooks:install. Comprueba que lo que sale es de la cuenta del repo`,
    "# y después ejecuta el hook que ya había, conservado como <hook>.nilo-chained.",
    'input=""',
    ...(name === "pre-push" ? ['input="$(cat)"'] : []),
    `printf '%s\n' "$input" | "${node}" "${cli}" git:identity:guard --hook ${name} --repository "$(git rev-parse --show-toplevel)" --project "$(git rev-parse --show-toplevel)" || exit 1`,
    'chained="$0.nilo-chained"',
    'if [ -f "$chained" ]; then',
    `  printf '%s\n' "$input" | "$chained" "$@"`,
    "  exit $?",
    "fi",
    "exit 0",
    "",
  ].join("\n");
}

/**
 * `git:hooks:install` (opt-in): instala `pre-commit` y `pre-push` donde Git los
 * busca —`core.hooksPath` si lo hay, como el de husky— y encadena el hook que
 * ya existiera, sin sustituirlo.
 */
export async function installGitHooks({ project = ".", apply = false } = {}) {
  return forEachRepository(project, async (repository) => {
    const root = repository ?? await resolveProject(project);
    if (!repository && scmProviderName(root) === "none") throw identityError(withoutGit(root));
    return installHooksIn(root, apply);
  });
}

async function installHooksIn(root, apply) {
  const directory = resolve(root, git(root, ["rev-parse", "--git-path", "hooks"]));
  const plan = [];
  for (const name of ["pre-commit", "pre-push"]) {
    const path = resolve(directory, name);
    const current = await readFile(path, "utf8").catch(() => null);
    const ours = current?.includes(HOOK_MARKER) ?? false;
    plan.push({ hook: name, path, chains: current !== null && !ours ? `${path}.nilo-chained` : (ours ? "(ya instalado)" : null) });
    if (!apply) continue;
    await mkdir(directory, { recursive: true });
    if (current !== null && !ours) await rename(path, `${path}.nilo-chained`);
    await writeFile(path, hookScript(name), "utf8");
    await chmod(path, 0o755).catch(() => {});
  }
  return { status: apply ? "installed" : "preview", project: root, hooks_directory: directory, hooks: plan };
}

/** Bloqueos de identidad que publican `next` y la sesión del orchestrator al abrirse. Sin cuentas, ninguno. */
export async function gitIdentityBlockers(project = ".") {
  const root = await resolveProject(project).catch(() => null);
  if (!root) return [];
  const repositories = gitRepositories(root);
  if (!repositories.length || (repositories.length === 1 && repositories[0].path === root)) return repositoryBlockers(root, null);
  const blockers = [];
  for (const { repository, path } of repositories) {
    for (const blocker of await repositoryBlockers(root, path)) blockers.push({ ...blocker, repository, detail: `${repository}: ${blocker.detail}` });
  }
  return blockers;
}

async function repositoryBlockers(root, repository) {
  const resolution = await resolveGitAccount(root, { repository }).catch(() => null);
  if (!resolution || resolution.status === "no-profile" || resolution.status === "no-git") return [];
  if (resolution.status !== "resolved") {
    return [{ code: "GIT-IDENTITY-UNASSIGNED", detail: resolution.reason, command: "nilo git:identity:show", owner_decision: true }];
  }
  const mismatches = identityMismatches(resolution.account, effectiveGitIdentity(resolution.root));
  if (!mismatches.length) return [];
  return [{ code: "GIT-IDENTITY-MISMATCH", account: resolution.alias,
    detail: `el repo espera ${resolution.account.login} (${resolution.reason}) y está configurado distinto: ${mismatches.map((entry) => `${entry.key}=${entry.observed ?? "sin valor"}`).join(", ")}`,
    command: "nilo git:identity:apply --apply" }];
}

function commitsIn(root, account, range) {
  const output = git(root, ["log", "--reverse", "--format=%H%x09%an%x09%ae%x09%cn%x09%ce", ...range], { optional: true }) ?? "";
  return output.split(/\r?\n/).filter(Boolean).map((line) => {
    const [sha, authorName, authorEmail, committerName, committerEmail] = line.split("\t");
    return { sha, author: `${authorName} <${authorEmail}>`, committer: `${committerName} <${committerEmail}>`,
      foreign: !sameIdentity(account, authorName, authorEmail) || !sameIdentity(account, committerName, committerEmail) };
  });
}

/**
 * `git:identity:check` (G4): los commits sin publicar cuyo autor o committer no
 * es la cuenta del repo, y cómo corregirlos. Sin publicar es `@{upstream}..HEAD`
 * o, sin upstream, lo que ningún remoto alcanza. Lo publicado se informa y no
 * se toca: reescribirlo cambiaría la historia de otros.
 */
export async function checkGitIdentity({ project = ".", repository = null, apply = false } = {}) {
  return repository ? checkOne(project, repository, apply) : forEachRepository(project, (path) => checkOne(project, path, apply));
}

async function checkOne(project, repository, apply) {
  const resolution = await resolveGitAccount(project, { repository });
  if (resolution.status !== "resolved") throw identityError(resolution);
  const { root, account } = resolution;
  const upstream = git(root, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], { optional: true });
  const criterion = upstream ? `upstream ${upstream}` : "alcanzabilidad desde los remotos";
  const range = upstream ? [`${upstream}..HEAD`] : ["HEAD", "--not", "--remotes"];
  const unpublished = commitsIn(root, account, range);
  const foreign = unpublished.filter((commit) => commit.foreign).map(({ foreign: _, ...commit }) => commit);
  const pending = new Set(unpublished.map((commit) => commit.sha));
  const published = commitsIn(root, account, ["-50", "HEAD"]).filter((commit) => commit.foreign && !pending.has(commit.sha))
    .map(({ foreign: _, ...commit }) => commit);
  const expected = `${account.name} <${account.email}>`;
  const base = unpublished.length ? git(root, ["rev-parse", "--verify", "--quiet", `${unpublished[0].sha}^`], { optional: true }) : null;
  const exec = 'test "$(git log -1 --format="%ae|%an|%ce|%cn")" = "$NILO_EXPECTED_IDENTITY" || git commit --amend --no-edit --reset-author';
  const summary = { project: root, account: resolution.alias, expected, criterion, commits: foreign,
    published_foreign: published, ...(published.length ? { published_note: "ya publicados: se informan y no se tocan" } : {}) };
  if (!foreign.length) return { status: "clean", ...summary };
  const proposal = `GIT_AUTHOR_NAME/EMAIL y GIT_COMMITTER_NAME/EMAIL = ${expected}; git rebase ${base ?? "--root"} --exec '${exec}'`;
  if (!apply) return { status: "preview", ...summary, proposal, apply_with: "nilo git:identity:check --apply" };
  if (git(root, ["status", "--porcelain", "--untracked-files=no"])) {
    throw new Error("GIT-IDENTITY-CHECK-DIRTY-TREE: el árbol tiene cambios sin commitear; commitéalos o guárdalos antes de reescribir los commits");
  }
  // La identidad va por entorno, no por texto en el --exec: vale para las
  // enmiendas y para cada commit que el rebase reaplica, y no hay que citarla.
  const env = { ...process.env, GIT_AUTHOR_NAME: account.name, GIT_AUTHOR_EMAIL: account.email,
    GIT_COMMITTER_NAME: account.name, GIT_COMMITTER_EMAIL: account.email,
    NILO_EXPECTED_IDENTITY: `${account.email}|${account.name}|${account.email}|${account.name}` };
  try {
    execFileSync("git", ["rebase", "-q", ...(base ? [base] : ["--root"]), "--exec", exec], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  } catch (error) {
    git(root, ["rebase", "--abort"], { optional: true });
    throw new Error(`GIT-IDENTITY-CHECK-REBASE-FAILED: el rebase no terminó y se abortó; la historia sigue como estaba: ${String(error.stderr ?? error.message).trim()}`);
  }
  const remaining = commitsIn(root, account, range).filter((commit) => commit.foreign);
  return { status: remaining.length ? "partial" : "fixed", ...summary, rewritten: foreign.length, remaining: remaining.map(({ foreign: _, ...commit }) => commit) };
}
