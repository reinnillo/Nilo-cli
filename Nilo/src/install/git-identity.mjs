import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { git } from "#core/git";
import { resolveProject } from "#core/paths";
import { loadOwnerProfile } from "#governance/owner-profile";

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
export async function resolveGitAccount(project = ".") {
  const root = await resolveProject(project);
  const profile = await loadOwnerProfile(root);
  const accounts = profile.effective.accounts ?? {};
  const rules = profile.effective.rules ?? [];
  const remotes = repositoryRemotes(root);
  const base = { root, remotes };
  if (!Object.keys(accounts).length) return { ...base, status: "no-profile", account: null, alias: null, reason: "el perfil de usuario no declara cuentas Git" };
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

export async function showGitIdentity({ project = "." } = {}) {
  const resolution = await resolveGitAccount(project);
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
export async function applyGitIdentity({ project = ".", apply = false } = {}) {
  const resolution = await resolveGitAccount(project);
  if (resolution.status !== "resolved") {
    throw new Error(`GIT-IDENTITY-${resolution.status === "ambiguous" ? "AMBIGUOUS" : "UNASSIGNED"}: ${resolution.reason}`);
  }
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
