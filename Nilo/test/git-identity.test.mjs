import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { resolveProject } from "#core/paths";
import { setOwnerProfile } from "#governance/owner-profile";
import { applyGitIdentity, checkGitIdentity, gitIdentityBlockers, guardGitIdentity, installGitHooks, normalizeRemote, resolveGitAccount, showGitIdentity } from "#install/git-identity";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { syncAgentIntegration } from "#agents/hooks";
import { startAgentSession } from "#agents/agents";
import { sendFeedback } from "#runtime/harness-feedback";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";

const FAKE_GH = fileURLToPath(new URL("./support/fake-gh.mjs", import.meta.url));

/** Un directorio con NILO_HOME propio y sin la configuración Git global ni de sistema de esta máquina. */
async function entorno(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-git-identity-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  Object.assign(process.env, { NILO_HOME: join(parent, "home"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(parent, "global.gitconfig"),
    NILO_GH_PATH: FAKE_GH, FAKE_GH_TOKENS: JSON.stringify({ "alex-work": "gho_TOKEN_TRABAJO_1234567890" }) });
  return parent;
}

async function repo(parent, name, remotes = {}) {
  const path = join(parent, ...name.split("/"));
  await mkdir(path, { recursive: true });
  const git = (args) => execFileSync("git", args, { cwd: path, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(["init", "-q"]);
  for (const [remote, url] of Object.entries(remotes)) git(["remote", "add", remote, url]);
  return resolveProject(path);
}

const CUENTAS = {
  trabajo: { login: "alex-work", name: "Alex Work", email: "alex@work.invalid", transport: "https" },
  personal: { login: "alex", name: "Alex", email: "alex@personal.invalid", transport: "ssh", ssh_key: "~/.ssh/id_personal" },
};

async function perfil(root, parent, { withDefault = true } = {}) {
  await setOwnerProfile({ project: root, scope: "user", field: "accounts", value: JSON.stringify(CUENTAS), apply: true });
  const rules = [{ account: "trabajo", remote: "github.com/acme/*" }, { account: "personal", remote: "github.com/alex/*" },
    { account: "personal", path: `${parent.replaceAll("\\", "/")}/personal/**` }, ...(withDefault ? [{ account: "personal", default: true }] : [])];
  await setOwnerProfile({ project: root, scope: "user", field: "rules", value: JSON.stringify(rules), apply: true });
}

test("un remoto se normaliza igual en HTTPS, SSH y ssh://", () => {
  for (const url of ["https://github.com/acme/api.git", "git@github.com:acme/api.git", "ssh://git@github.com/acme/api", "https://token@GitHub.com/acme/api/"]) {
    assert.equal(normalizeRemote(url), "github.com/acme/api", url);
  }
  assert.equal(normalizeRemote("no es un remoto"), null);
});

test("la cuenta se resuelve por remoto HTTPS y SSH, por ruta, por defecto y por fijación del proyecto", async (t) => {
  const parent = await entorno(t);
  const https = await repo(parent, "acme-https", { origin: "https://github.com/acme/api.git" });
  await perfil(https, parent);
  const porHttps = await resolveGitAccount(https);
  assert.deepEqual([porHttps.status, porHttps.alias, porHttps.rule_index], ["resolved", "trabajo", 0]);
  assert.match(porHttps.reason, /regla 0 por remoto/);

  const ssh = await repo(parent, "acme-ssh", { origin: "git@github.com:acme/web.git" });
  assert.equal((await resolveGitAccount(ssh)).alias, "trabajo");

  // Sin remoto, por ruta; fuera de toda ruta, por defecto.
  const porRuta = await resolveGitAccount(await repo(parent, "personal/notas"));
  assert.deepEqual([porRuta.alias, porRuta.rule_index], ["personal", 2]);
  const porDefecto = await resolveGitAccount(await repo(parent, "otro"));
  assert.deepEqual([porDefecto.alias, porDefecto.rule_index], ["personal", 3]);
  assert.match(porDefecto.reason, /por defecto/);

  // La fijación del proyecto gana sobre las reglas.
  await setOwnerProfile({ project: https, scope: "project", field: "git_account", value: "personal", apply: true });
  const fijada = await resolveGitAccount(https);
  assert.deepEqual([fijada.alias, fijada.reason], ["personal", "fijada por git_account en .Nilo/OWNER.md"]);
});

test("remotos que apuntan a cuentas distintas son ambiguos, y sin regla que cubra el repo queda sin asignar", async (t) => {
  const parent = await entorno(t);
  const ambiguo = await repo(parent, "fork", { origin: "https://github.com/acme/api.git", upstream: "https://github.com/alex/api.git" });
  await perfil(ambiguo, parent, { withDefault: false });
  const resultado = await resolveGitAccount(ambiguo);
  assert.equal(resultado.status, "ambiguous");
  assert.deepEqual(resultado.candidates.map((entry) => entry.alias).sort(), ["personal", "trabajo"]);
  assert.match(resultado.reason, /git_account/);

  const ajeno = await resolveGitAccount(await repo(parent, "ajeno", { origin: "https://gitlab.com/otro/cosa.git" }));
  assert.equal(ajeno.status, "unassigned");
  // Sin cuentas en el perfil no se exige nada.
  process.env.NILO_HOME = join(parent, "home-vacio");
  assert.equal((await resolveGitAccount(ambiguo)).status, "no-profile");
});

test("git:identity:show dice la cuenta, la configuración con su ámbito y la sesión de gh, sin imprimir el token", async (t) => {
  const parent = await entorno(t);
  const root = await repo(parent, "mostrar", { origin: "https://github.com/acme/api.git" });
  await perfil(root, parent);
  execFileSync("git", ["config", "--local", "user.name", "Otra Persona"], { cwd: root });
  const shown = await showGitIdentity({ project: root });
  assert.equal(shown.expected.login, "alex-work");
  assert.equal(shown.gh.session, "active");
  assert.equal(shown.effective.user_name.scope, "local");
  assert.equal(shown.matches, false);
  assert.ok(shown.mismatches.some((entry) => entry.key === "user.name" && entry.observed === "Otra Persona"));
  assert.equal(shown.fix, "nilo git:identity:apply --apply");
  assert.doesNotMatch(JSON.stringify(shown), /gho_TOKEN_TRABAJO/);

  // Un login sin sesión se dice como tal.
  process.env.FAKE_GH_TOKENS = "{}";
  assert.equal((await showGitIdentity({ project: root })).gh.session, "missing");
});

// G2: la configuración del repo es local y la credencial la entrega la cuenta del repo.
async function repoConGlobalAjeno(t) {
  const parent = await entorno(t);
  process.env.FAKE_GH_TOKENS = JSON.stringify({ "alex-work": "gho_TRABAJO", alex: "gho_PERSONAL" });
  // La cuenta "activa" es la personal: así la dejaría un gh auth switch global.
  const global = [
    "[user]", "\tname = Alex Personal", "\temail = alex@personal.invalid",
    "[credential]", "\thelper = \"!f() { echo username=alex; echo password=gho_PERSONAL; }; f\"", "",
  ].join("\n");
  await writeFile(process.env.GIT_CONFIG_GLOBAL, global, "utf8");
  const root = await repo(parent, "acme-api", { origin: "https://github.com/acme/api.git" });
  await perfil(root, parent);
  return { parent, root };
}

const gitIn = (root, args, options = {}) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
  env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, ...options });
const localValues = (root, key) => { try { return gitIn(root, ["config", "--local", "--get-all", key]).split(/\r?\n/).filter((line, index, all) => index < all.length - 1 || line); } catch { return []; } };
// Lo que `git push` pide a los helpers de credencial para github.com. Un remoto
// local no autentica, así que la selección de cuenta se comprueba aquí.
const fill = (root) => gitIn(root, ["credential", "fill"], { input: "protocol=https\nhost=github.com\n\n" });

test("git:identity:apply ata el repo a su cuenta sin tocar lo global: autor y credencial salen de la cuenta del repo", async (t) => {
  const { root } = await repoConGlobalAjeno(t);
  const globalBefore = await readFile(process.env.GIT_CONFIG_GLOBAL, "utf8");
  assert.match(fill(root), /password=gho_PERSONAL/, "antes, la credencial es la de la cuenta activa");

  const preview = await applyGitIdentity({ project: root });
  assert.deepEqual([preview.status, preview.scope, preview.login], ["preview", "local", "alex-work"]);
  assert.deepEqual(localValues(root, "user.name"), [], "sin --apply no escribe");

  const applied = await applyGitIdentity({ project: root, apply: true });
  assert.equal(applied.status, "applied");
  const credential = fill(root);
  assert.match(credential, /username=alex-work/);
  assert.match(credential, /password=gho_TRABAJO/, "el helper local anula el global y entrega la cuenta del repo");

  await writeFile(join(root, "nota.md"), "hola\n", "utf8");
  gitIn(root, ["add", "nota.md"]); gitIn(root, ["commit", "-q", "-m", "nota"]);
  assert.equal(gitIn(root, ["log", "-1", "--format=%an <%ae>"]).trim(), "Alex Work <alex@work.invalid>");
  assert.equal(await readFile(process.env.GIT_CONFIG_GLOBAL, "utf8"), globalBefore, "--global queda intacto");

  // Aplicar dos veces no duplica claves: la lista es siempre [vacío, helper del repo].
  await applyGitIdentity({ project: root, apply: true });
  const helpers = localValues(root, "credential.https://github.com.helper");
  assert.equal(helpers.length, 2, JSON.stringify(helpers));
  assert.equal(helpers[0], "");
  assert.match(helpers[1], /git:credential --login alex-work --action$/);
  assert.deepEqual(localValues(root, "user.email"), ["alex@work.invalid"]);
});

test("sin sesión de gh para la cuenta del repo no se escribe el helper y se dice qué ejecutar; con ssh se fija su clave", async (t) => {
  const { parent, root } = await repoConGlobalAjeno(t);
  process.env.FAKE_GH_TOKENS = JSON.stringify({ alex: "gho_PERSONAL" });
  const result = await applyGitIdentity({ project: root, apply: true });
  assert.equal(result.credential_helper, null);
  assert.equal(result.gh_session, "missing");
  assert.match(result.owner_action, /! gh auth login/);
  assert.deepEqual(localValues(root, "credential.https://github.com.helper"), []);
  assert.deepEqual(localValues(root, "user.name"), ["Alex Work"], "el autor sí se fija");

  const personal = await repo(parent, "personal/diario", { origin: "git@github.com:alex/diario.git" });
  await applyGitIdentity({ project: personal, apply: true });
  assert.match(localValues(personal, "core.sshCommand")[0], /^ssh -i ".*\/\.ssh\/id_personal" -o IdentitiesOnly=yes$/);
});

// G3: guardas para cuando se olvida.
test("un commit con el autor equivocado se bloquea con el comando de arreglo, y tras apply pasa", async (t) => {
  const { root } = await repoConGlobalAjeno(t);
  const installed = await installGitHooks({ project: root, apply: true });
  assert.deepEqual(installed.hooks.map((entry) => entry.hook), ["pre-commit", "pre-push"]);
  await writeFile(join(root, "a.md"), "a\n", "utf8");
  gitIn(root, ["add", "a.md"]);
  assert.throws(() => gitIn(root, ["commit", "-q", "-m", "con la cuenta equivocada"]), (error) => {
    assert.match(String(error.stderr), /GIT-IDENTITY-MISMATCH: el autor efectivo es Alex Personal <alex@personal\.invalid>/);
    assert.match(String(error.stderr), /nilo git:identity:apply --apply/);
    return true;
  });
  await applyGitIdentity({ project: root, apply: true });
  gitIn(root, ["commit", "-q", "-m", "con la cuenta del repo"]);
  assert.equal(gitIn(root, ["log", "-1", "--format=%ae"]).trim(), "alex@work.invalid");
});

test("un core.hooksPath existente (como husky) sigue ejecutándose, encadenado", async (t) => {
  const { root } = await repoConGlobalAjeno(t);
  await mkdir(join(root, ".hooks"), { recursive: true });
  await writeFile(join(root, ".hooks", "pre-commit"), "#!/bin/sh\necho encadenado > \"$(git rev-parse --show-toplevel)/encadenado.txt\"\n", { encoding: "utf8", mode: 0o755 });
  gitIn(root, ["config", "--local", "core.hooksPath", ".hooks"]);
  const installed = await installGitHooks({ project: root, apply: true });
  assert.match(installed.hooks[0].chains, /pre-commit\.nilo-chained$/);
  await applyGitIdentity({ project: root, apply: true });
  await writeFile(join(root, "b.md"), "b\n", "utf8");
  gitIn(root, ["add", "b.md"]); gitIn(root, ["commit", "-q", "-m", "b"]);
  assert.equal((await readFile(join(root, "encadenado.txt"), "utf8")).trim(), "encadenado");
  // Reinstalar no encadena el propio hook sobre sí mismo.
  assert.equal((await installGitHooks({ project: root, apply: true })).hooks[0].chains, "(ya instalado)");
});

test("el hook de Claude deniega git push con la cuenta equivocada y calla con la del repo", async (t) => {
  const { root } = await repoConGlobalAjeno(t);
  await syncAgentIntegration({ project: root, apply: true });
  const handler = join(root, ".Nilo", "hooks", "claude-git-guard.mjs");
  const run = (command) => new Promise((resolveRun) => {
    const child = execFile(process.execPath, [handler], { cwd: root, env: process.env }, (error, stdout) => resolveRun({ error, stdout }));
    child.stdin.end(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", cwd: root, tool_input: { command } }));
  });
  const denied = await run("git push origin main");
  assert.equal(denied.error, null, "un hook nunca rompe la sesión");
  const decision = JSON.parse(denied.stdout).hookSpecificOutput;
  assert.equal(decision.permissionDecision, "deny");
  assert.match(decision.permissionDecisionReason, /credencial de https:\/\/github\.com no está atada a alex-work/);
  assert.match(decision.permissionDecisionReason, /nilo git:identity:apply --apply/);
  assert.equal((await run("ls -la")).stdout, "", "lo que no es git commit, git push ni gh no se evalúa");
  await applyGitIdentity({ project: root, apply: true });
  assert.equal((await run("git push origin main")).stdout, "");
});

test("sin perfil las guardas no bloquean nada; con él, next y la sesión al abrirse publican el desajuste", async (t) => {
  const { parent, root } = await repoConGlobalAjeno(t);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Identidad" }));
  const blockers = (await nextAction({ project: root })).blockers.filter((entry) => entry.code.startsWith("GIT-IDENTITY"));
  assert.deepEqual(blockers.map((entry) => [entry.code, entry.command]), [["GIT-IDENTITY-MISMATCH", "nilo git:identity:apply --apply"]]);
  assert.equal(blockers[0].owner_decision, undefined, "lo aplica el agente: la cuenta ya la decidió el perfil (F2, 8.0.0)");
  const session = await startAgentSession({ project: root, provider: "codex" });
  assert.equal(session.blockers[0].code, "GIT-IDENTITY-MISMATCH");
  await applyGitIdentity({ project: root, apply: true });
  assert.equal((await nextAction({ project: root })).blockers.some((entry) => entry.code.startsWith("GIT-IDENTITY")), false);

  process.env.NILO_HOME = join(parent, "sin-perfil");
  gitIn(root, ["config", "--local", "user.name", "Cualquiera"]);
  assert.equal((await guardGitIdentity({ project: root, hook: "pre-commit" })).ok, true);
  assert.deepEqual(await gitIdentityBlockers(root), []);
});

test("harness:feedback ejecuta gh con el GH_TOKEN de la cuenta del repo", async (t) => {
  const { parent, root } = await repoConGlobalAjeno(t);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Feedback" }));
  process.env.FAKE_GH_LOG = join(parent, "gh.log");
  t.after(() => { delete process.env.FAKE_GH_LOG; });
  const published = await sendFeedback({ project: root, title: "Algo falla al auditar", detail: "El detalle del fallo observado al auditar la unit" });
  assert.equal(published.status, "PUBLISHED");
  const calls = (await readFile(process.env.FAKE_GH_LOG, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(calls[0].args, ["auth", "token", "--user", "alex-work"]);
  const create = calls.find((call) => call.args[0] === "issue" && call.args[1] === "create");
  assert.equal(create.gh_token, "gho_TRABAJO", "el issue sale con la cuenta del repo, no con la activa");
  assert.equal(published.published_as, "alex-work");
  assert.doesNotMatch(JSON.stringify(published), /gho_TRABAJO/);
});

// G4: los commits sin publicar con otra identidad se detectan y se corrigen; los publicados no se tocan.
async function repoConHistoria(t, { withUpstream = true } = {}) {
  const { parent, root } = await repoConGlobalAjeno(t);
  const remote = join(parent, "remoto.git");
  execFileSync("git", ["init", "-q", "--bare", remote]);
  gitIn(root, ["remote", "set-url", "origin", remote]);
  // Con un remoto local no hay regla por remoto: la cuenta del repo se fija en el proyecto.
  await setOwnerProfile({ project: root, scope: "project", field: "git_account", value: "trabajo", apply: true });
  const commit = async (name) => { await writeFile(join(root, `${name}.md`), `${name}\n`, "utf8"); gitIn(root, ["add", `${name}.md`]); gitIn(root, ["commit", "-q", "-m", name]); };
  await commit("publicado");
  gitIn(root, ["push", "-q", ...(withUpstream ? ["-u"] : []), "origin", "HEAD:refs/heads/main"]);
  const publishedSha = gitIn(root, ["rev-parse", "HEAD"]).trim();
  await commit("local-1");
  await commit("local-2");
  return { root, publishedSha };
}

test("git:identity:check lista los commits sin publicar con otra identidad y --apply los corrige sin tocar lo publicado", async (t) => {
  const { root, publishedSha } = await repoConHistoria(t);
  const preview = await checkGitIdentity({ project: root });
  assert.equal(preview.status, "preview");
  assert.match(preview.criterion, /^upstream /);
  assert.equal(preview.commits.length, 2);
  assert.ok(preview.commits.every((commit) => commit.author === "Alex Personal <alex@personal.invalid>"));
  assert.deepEqual(preview.published_foreign.map((commit) => commit.sha), [publishedSha], "lo publicado se informa");

  // Un cambio sin commitear en un fichero versionado lo perdería el rebase: se rechaza.
  await writeFile(join(root, "local-2.md"), "sin commitear\n", "utf8");
  await assert.rejects(checkGitIdentity({ project: root, apply: true }), /GIT-IDENTITY-CHECK-DIRTY-TREE/);
  gitIn(root, ["checkout", "--", "local-2.md"]);

  const fixed = await checkGitIdentity({ project: root, apply: true });
  assert.equal(fixed.status, "fixed");
  assert.equal(fixed.rewritten, 2);
  assert.deepEqual(gitIn(root, ["log", "--format=%an <%ae>|%cn <%ce>", "origin/main..HEAD"]).trim().split("\n"),
    ["Alex Work <alex@work.invalid>|Alex Work <alex@work.invalid>", "Alex Work <alex@work.invalid>|Alex Work <alex@work.invalid>"]);
  assert.equal(gitIn(root, ["rev-parse", "HEAD~2"]).trim(), publishedSha, "el commit publicado sigue siendo el mismo");
  assert.equal((await checkGitIdentity({ project: root })).status, "clean");
});

test("sin upstream se usa lo que ningún remoto alcanza", async (t) => {
  const { root } = await repoConHistoria(t, { withUpstream: false });
  const preview = await checkGitIdentity({ project: root });
  assert.equal(preview.criterion, "alcanzabilidad desde los remotos");
  assert.equal(preview.commits.length, 2);
});

test("un issue o comentario a mano contra el tracker de Nilo se redirige a harness:feedback", async (t) => {
  const { root } = await repoConGlobalAjeno(t);
  const guard = (command) => guardGitIdentity({ project: root, hook: "claude", command });
  const create = await guard("gh issue create --repo reinnillo-labs/HARNESS --title Falla --body detalle");
  assert.equal(create.ok, false);
  assert.equal(create.code, "FEEDBACK-CHANNEL-REQUIRED");
  assert.equal(create.fix, "nilo harness:feedback --title TEXT --detail TEXT");
  for (const command of ["gh issue create -R reinnillo-labs/HARNESS -t x -b y", "cd x && gh issue create --repo=https://github.com/reinnillo-labs/HARNESS.git -t x"]) {
    assert.equal((await guard(command)).code, "FEEDBACK-CHANNEL-REQUIRED", command);
  }
  const comment = await guard("gh issue comment https://github.com/reinnillo-labs/HARNESS/issues/45 --body 'otra solución'");
  assert.equal(comment.fix, "nilo harness:feedback:comment --issue N --body TEXT");
  assert.equal((await guard("gh issue comment 45 --repo reinnillo-labs/HARNESS --body x")).code, "FEEDBACK-CHANNEL-REQUIRED");
  // Otros repos y las lecturas no se tocan; tampoco un repo cuyo nombre sólo empieza igual.
  for (const command of ["gh issue create --repo acme/app -t x -b y", "gh issue list --repo reinnillo-labs/HARNESS",
    "gh issue view 45 --repo reinnillo-labs/HARNESS", "gh issue create --repo reinnillo-labs/HARNESS-docs -t x"]) {
    assert.notEqual((await guard(command)).code, "FEEDBACK-CHANNEL-REQUIRED", command);
  }
  // Por el hook de Claude instalado, con su propio mensaje.
  await syncAgentIntegration({ project: root, apply: true });
  const handler = join(root, ".Nilo", "hooks", "claude-git-guard.mjs");
  const output = await new Promise((resolveRun) => {
    const child = execFile(process.execPath, [handler], { cwd: root, env: process.env }, (error, stdout) => resolveRun(stdout));
    child.stdin.end(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", cwd: root,
      tool_input: { command: "gh issue create --repo reinnillo-labs/HARNESS --title Falla --body detalle" } }));
  });
  const decision = JSON.parse(output).hookSpecificOutput;
  assert.equal(decision.permissionDecision, "deny");
  assert.match(decision.permissionDecisionReason, /^Nilo: los informes al tracker de Nilo se abren con harness:feedback.*Usa `nilo harness:feedback --title TEXT --detail TEXT`\.$/);
});
