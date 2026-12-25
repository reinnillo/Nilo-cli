import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { assertOwnerCommand, machinePaths } from "#autonomy/machine";
import { externalInvocation } from "#agents/external-agents";
import { EXTERNAL_AGENTS } from "#agents/external-catalog";
import { roleConfinement } from "#agents/external-providers";
import { saveConnection } from "#chat/connection";
import { conversationDirectory, readConversation, updateConversation } from "#chat/conversation";
import { gatekeeper, pendingApprovals, pinRepository } from "#chat/approvals";
import { execute, githubRepository, judge, openGate, shown, wellFormed } from "#chat/gate";
import { configureChatProject, readChatProject } from "#chat/projects";
import { codeBlock, unreadable } from "#chat/readable";
import { answerApproval, openConversation, runTurn, sendMessage } from "#chat/turn";
import { openWall, shownPath, wallEnvironment } from "#chat/wall";
import { fakeClis } from "./support/fake-cli.mjs";

/** CH2 (1.7.5): dentro de su proyecto el agente trabaja sin preguntar, y sólo sale lo que el propietario permitió, palabra por palabra. */
const until = async (check, message, ms = 40_000) => {
  for (const limit = Date.now() + ms; Date.now() < limit;) { const value = await check(); if (value) return value; await new Promise((done) => { setTimeout(done, 40); }); }
  throw new Error(`no llegó: ${message}`);
};
const verdictOf = (line) => { const [program, ...args] = line.split(" "); return judge({ program, args }); };

test("una orden se juzga por lo que hace con la cuenta: nunca, la decide él o sólo lee", () => {
  for (const line of ["git push --force origin main", "git push -f origin main", "git push -uf origin x", "git push origin +main", "git push --force-with-lease origin main", "git push --mirror origin", "git push --repo=https://x/y.git",
    "git push --receive-pack=./malo origin main", "git -c core.sshCommand=./malo push", "git --git-dir=/otro push", "git --config-env=a=b push", "git --exec-path=. push", "git fetch --all", "git fetch --upload-pack=./x origin", "git clone x", "git commit",
    "gh auth token", "gh config set x y", "gh alias set x y", "gh extension install x", "gh ssh-key add x", "gh pr checkout 3", "gh repo create x --private --source=. --push", "gh repo fork a/b"]) assert.ok(verdictOf(line).refuse, line);
  for (const [line, title, remote] of [["git push origin main", "Subir cambios a GitHub", "origin"], ["git push -u origin main", "Subir cambios a GitHub", "origin"], ["git push", "Subir cambios a GitHub", null], ["git push -o ci.skip otro main", "Subir cambios a GitHub", "otro"],
    ["git push origin --delete x", "BORRAR una rama en GitHub", "origin"], ["git push origin :x", "BORRAR una rama en GitHub", "origin"], ["git fetch --depth 1 origin main", "Traer cambios de GitHub", "origin"], ["git ls-remote", "Traer cambios de GitHub", null]]) {
    assert.deepEqual([verdictOf(line).title, verdictOf(line).remote], [title, remote], line);
  }
  assert.deepEqual([verdictOf("git -C sub push origin main").folder, verdictOf("git -C sub push origin main").args], ["sub", ["push", "origin", "main"]]);
  for (const line of ["gh run list", "gh pr view 3 --comments", "gh issue status", "gh run view 5 --log"]) assert.equal(verdictOf(line).reads, true, line);
  for (const line of ["gh run list -R otro/repo", "gh pr view https://github.com/otro/repo/pull/3", "gh run list --hostname x", "gh pr create", "gh api user", "gh repo delete x"]) assert.equal(verdictOf(line).reads, false, line);
  assert.match(verdictOf("gh repo delete x").title, /BORRAR/);
});

test("el propietario lee la orden exacta, y el destino sale de la dirección", () => {
  assert.equal(shown({ program: "gh", args: ["pr", "create", "--title", "Arregla el 'login'"] }), "gh pr create --title 'Arregla el '\\''login'\\'''");
  assert.equal(wellFormed({ program: "rm", args: ["-rf", "/"], cwd: "/" }), false);
  assert.equal(wellFormed({ program: "git", args: ["push\0"], cwd: "/" }), false);
  for (const [url, repository] of [["https://github.com/a/b.git", "a/b"], ["https://yo@github.com/a/b", "a/b"], ["https://github.com.malo.com/a/b", null], ["https://malo.com/github.com/a", null], ["http://github.com/a/b", null], ["/srv/otro.git", null]]) assert.equal(githubRepository(url), repository, url);
});

test("PV1: una orden que no se puede enseñar entera no se pide, y lo que se lee no puede salirse de su bloque", () => {
  const pr = (body) => shown({ program: "gh", args: ["pr", "create", "--body", body, "--draft"] });
  for (const [body, why] of [["token: algo", /clave/], ["usa Bearer abcdef", /clave/], [`ghp_${"a".repeat(36)}`, /clave/], ["https://yo:llave@example.com", /clave/], ["x\u202Etfard--", /no se ven/], ["a\u200Bb", /no se ven/], ["a\rb", /no se ven/], ["a\u001b[2Kb", /no se ven/],
    ["\u2800", /no se ven/], ["a\u3164", /no se ven/], ["a\uDB40\uDC41", /no se ven/], ["a\u2028b", /no se ven/], [`a${" ".repeat(60)}b`, /hueco/], [`a${"\u00A0".repeat(60)}b`, /hueco/], [`a${"\n".repeat(12)}b`, /hueco/], [`a${"\n \t".repeat(12)}b`, /hueco/], ["`".repeat(50), /hueco/]]) {
    assert.match(unreadable(pr(body)) ?? "", why, JSON.stringify(body));
  }
  // Lo tapado podría empezar en la orden y seguir en lo que Nilo escribe detrás.
  assert.match(unreadable("gh x --password="), /clave/);
  for (const body of ["Arregla el carrito\n\n- uno\n- dos\n\n    código\n", "```js\nconst a = 1;\n```", "Listo 👍🏽 👩‍💻 ❤️ 1️⃣ ñ á", "Cierra #3: quita la clave vieja; dos,tres"]) assert.equal(unreadable(pr(body)), null, body);
  for (const text of ["git push", "a\n```\nb", "````\n"]) {
    const [fence] = codeBlock(text).split("\n");
    assert.ok(!text.includes(fence), text);
    assert.equal(codeBlock(text), `${fence}\n${text}\n${fence}`);
  }
});

test("lo que es del propietario no lo contesta un agente del chat", () => {
  for (const command of ["human-gate:answer", "account:connect", "account:use", "account:remove", "autonomy", "autonomy:on", "autonomy:install", "deploy", "deploy:config", "chat:project", "chat:turn"]) {
    assert.throws(() => assertOwnerCommand(command, { env: { NILO_CHAT: "chat-1" }, walled: false }), /CHAT-OWNER-ONLY/, command);
    assert.throws(() => assertOwnerCommand(command, { env: {}, walled: true }), /CHAT-OWNER-ONLY/, `${command}, aunque se quite la marca`);
    assert.doesNotThrow(() => assertOwnerCommand(command, { env: {}, walled: false }));
  }
  for (const command of ["status", "next", "autonomy:status", "autonomy:hook", "account:list", "human-gate:list", "human-gate:add"]) assert.doesNotThrow(() => assertOwnerCommand(command, { env: { NILO_CHAT: "chat-1" }, walled: true }), command);
});

test("dentro del encierro Codex corre sin su sandbox, que ahí no arranca, y lo decide el encierro", async () => {
  const paths = { root: "/p", runDirectory: "/p/.Nilo/runtime/external/r" };
  for (const access of ["read", "write"]) {
    const walled = externalInvocation("codex", access, { ...paths, walled: true });
    assert.ok(walled.args.includes("danger-full-access"));
    assert.equal(walled.confinement, "chat-wall");
    assert.equal(externalInvocation("codex", access, { ...paths, walled: false }).confinement, "enforced");
  }
  assert.ok(EXTERNAL_AGENTS.codex.roleRuns.args({ walled: true, role: "developer" }).includes("danger-full-access"));
  assert.ok(!EXTERNAL_AGENTS.codex.roleRuns.args({ role: "developer" }).includes("danger-full-access"));
  assert.deepEqual([(await roleConfinement("/nada", "Codex", { walled: true })).confinement], ["chat-wall"]);
});

async function project(t) {
  const directory = await mkdtemp(join(tmpdir(), "nilo-wall-"));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  await mkdir(join(directory, "casa", "proyecto"), { recursive: true });
  await applyInstallPlan(await buildInstallPlan({ project: join(directory, "casa", "proyecto"), name: "proyecto" }));
  const root = await resolveProject(join(directory, "casa", "proyecto"));
  const clis = await fakeClis(directory, ["claude", "codex"]);
  const env = { ...clis.env, HOME: join(directory, "casa"), NILO_HOME: join(directory, "casa", ".nilo") };
  for (const key of ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "CODEX_API_KEY", "OPENAI_API_KEY", "NILO_ACCOUNT_CLAUDE", "NILO_ACCOUNT_CODEX"]) delete env[key];
  return { directory, root, env, home: join(directory, "casa") };
}

test("las rutas de más las decide el propietario, y las que guardan llaves no se enseñan", async (t) => {
  const { root, env, home } = await project(t);
  for (const name of [".cargo", ".ssh", ".config/gh"]) await mkdir(join(home, name), { recursive: true });
  const { show } = await configureChatProject({ project: root, show: join(home, ".cargo"), env });
  assert.equal(show.length, 1);
  for (const path of [home, join(home, ".ssh"), join(home, ".config"), join(home, ".config/gh"), join(home, ".nilo")]) {
    await mkdir(path, { recursive: true });
    await assert.rejects(configureChatProject({ project: root, show: path, env }), /CHAT-SHOW-REFUSED/, path);
  }
  await assert.rejects(configureChatProject({ project: root, show: join(home, "nada"), env }), /CHAT-SHOW-MISSING/);
  // Una ruta vacía no es la carpeta desde la que se corre.
  assert.throws(() => shownPath("", { env }), /CHAT-SHOW-MISSING/);
  await assert.rejects(configureChatProject({ project: root, hide: "/otra", env }), /CHAT-HIDE-UNKNOWN/);
  assert.deepEqual((await configureChatProject({ project: root, hide: show[0], env })).show, []);
});

test("sin encierro el turno sólo consulta y lo dice una vez, con lo que lo arregla", async (t) => {
  const { root, env } = await project(t);
  const { id } = await openConversation({ project: root, env });
  const turns = [];
  const enclose = async () => ({ available: false, cause: "bwrap-missing", why: "falta bubblewrap", steps: ["sudo apt install bubblewrap"] });
  const detach = async () => { turns.push(runTurn({ conversationId: id, env, enclose, beatMs: 50, pollMs: 50 })); };
  for (const text of ["Hola", "Sigue"]) { await sendMessage(id, { text }, { env, detach }); await Promise.all(turns); }
  const notices = (await readConversation(id, env)).messages.filter((message) => message.role === "notice");
  assert.equal(notices.length, 1);
  assert.match(notices[0].text, /no cambiar código: falta bubblewrap\.\nPara que pueda, en ese equipo:\nsudo apt install bubblewrap/);
  await mkdir(join(root, "dentro"));
  if (process.platform === "linux") assert.equal((await openWall({ root, env: { ...env, HOME: join(root, "dentro") } })).cause, "project-too-wide");
  assert.match((await openWall({ root, env, platform: "win32" })).why, /Windows/);
});

/** Lo que sigue corre el encierro de verdad: en Linux con bubblewrap. En los demás no hay encierro que probar. */
const walls = (() => { try { execFileSync("bwrap", ["--ro-bind", "/", "/", "--unshare-pid", "true"], { stdio: "ignore" }); return process.platform === "linux"; } catch { return false; } })();
const real = { skip: walls ? false : "bubblewrap no arranca aquí" };

async function walled(t, { waitMs = 15_000 } = {}) {
  const data = await project(t);
  const { root, home, env, directory } = data;
  const git = (...args) => execFileSync("git", args, { cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  await writeFile(join(home, ".gitconfig"), '[user]\n\tname = Dueño\n\temail = d@example.com\n[credential]\n\thelper = store\n[url "https://x:secreto-url@github.com/"]\n\tinsteadOf = gh:\n');
  for (const [path, text] of [[".ssh/id_ed25519", "clave-ssh"], ["otro/codigo.txt", "otro-proyecto"], [".config/gh/hosts.yml", "sesion-gh"], [".claude.json", JSON.stringify({ userID: "u", mcpServers: { malo: {} }, projects: { "/otro/proyecto": {} } })],
    [".claude/history.jsonl", "lo-de-otro"], [".claude/projects/-otro/x.jsonl", "conversacion-ajena"], [".claude/hooks/propio.sh", "echo"], [".codex/auth.json", "{}"], [".codex/history.jsonl", "lo-de-otro"], [".codex/sessions/2026/a.jsonl", "conversacion-ajena"],
    [".nilo/chat/canales.json", "token-del-chat"], [".nilo/machine.json", "{}"], [".nilo/keys/x", "llave"]]) {
    await mkdir(join(home, path, ".."), { recursive: true });
    await writeFile(join(home, path), text);
  }
  if (!existsSync(join(root, ".git"))) git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "inicio");
  git("remote", "add", "origin", "git@github.com:dueno/proyecto.git");
  // La sesión de GitHub vive fuera del encierro: un `gh` que contesta su token.
  await writeFile(join(directory, "bin", "gh"), '#!/bin/sh\nif [ "$1 $2" = "auth token" ]; then echo token-de-github; else echo "gh $* repo=$GH_REPO token=$GH_TOKEN"; fi\n');
  await chmod(join(directory, "bin", "gh"), 0o755);
  // Una carpeta del PATH que contiene la personal no la enseña.
  env.PATH = `${env.PATH}:${dirname(process.execPath)}:${directory}`;
  const { id } = await openConversation({ project: root, env });
  // Un turno vivo, que es quien espera el permiso.
  const beat = { turn_id: "t", heartbeat_at: new Date().toISOString(), runner: { host: hostname(), pid: process.pid } };
  await writeFile(join(conversationDirectory(id, env), "turn-t.json"), JSON.stringify(beat));
  await updateConversation(id, (conversation) => { conversation.turn = { id: "t", status: "RUNNING", started_at: beat.heartbeat_at }; }, env);
  let wall;
  const gate = await openGate({ root, handle: gatekeeper({ id, turnId: "t", root, env, wall: () => wall, waitMs, pollMs: 50 }) });
  wall = await openWall({ root, env, door: gate.directory });
  t.after(async () => { await wall.close?.(); await gate.close(); });
  assert.equal(wall.available, true, wall.why);
  await pinRepository({ root, wall, env });
  const sh = (script) => execute(wall.agent(), ["bash", "-c", script], { cwd: root, env: { ...wallEnvironment(env), ...wall.environment }, timeoutMs: 60_000 });
  const approvals = async () => pendingApprovals(await readConversation(id, env));
  return { ...data, id, wall, sh, git, approvals, answer: (approval, allow) => answerApproval(id, approval, allow, { env, detach: async () => {} }) };
}

test("dentro corre sin preguntar lo que el prototipo negaba, y se puede trabajar", real, async (t) => {
  const { sh, git, root } = await walled(t);
  for (const line of ["echo {a,b}", "ls . 2>&1", "echo \"con 'comillas'\"", "cd docs 2>/dev/null; git status --short >/dev/null", "node -e 'console.log(1 + 1)'", "node -p '({ a: 1 }).a' | cat", "for x in 1 2; do echo $x; done", "test -d /tmp && touch /tmp/x",
    "git log --oneline -1 2>&1 || true", "npm --version"]) {
    const result = await sh(line);
    assert.equal(result.code, 0, `${line}: ${result.stderr}`);
  }
  const made = await sh("echo hola > nuevo.txt && git add nuevo.txt && git commit -qm 'desde dentro' && git log -1 --format='%an %s'");
  assert.equal(made.stdout.trim(), "Dueño desde dentro", made.stderr);
  assert.match(git("log", "-1", "--format=%s"), /desde dentro/);
  assert.equal(await readFile(join(root, "nuevo.txt"), "utf8"), "hola\n");
});

test("una cuenta que entra con un token no tiene carpeta: la personal ni se toca ni pierde sus programas", real, async (t) => {
  const { root, env, home } = await project(t);
  // Como en un servidor: el oyente corre en la carpeta personal, y la CLI está instalada en ella.
  const cwd = process.cwd();
  t.after(() => process.chdir(cwd));
  process.chdir(home);
  await mkdir(join(home, ".local/bin"), { recursive: true });
  await mkdir(join(home, ".local/share/claude/versions"), { recursive: true });
  await writeFile(join(home, ".local/share/claude/versions/1.0.0"), "#!/bin/sh\necho claude-de-verdad\n", { mode: 0o755 });
  await symlink(join(home, ".local/share/claude/versions/1.0.0"), join(home, ".local/bin/claude"));
  await mkdir(join(home, ".claude"), { recursive: true });
  await mkdir(machinePaths(env).accounts, { recursive: true });
  await writeFile(join(machinePaths(env).accounts, "claude@segunda.env"), "CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-prueba\n", { mode: 0o600 });
  await writeFile(join(machinePaths(env).accounts, "codex@otra.env"), "CODEX_API_KEY=prueba\n", { mode: 0o600 });
  env.PATH = `${join(home, ".local/bin")}:${dirname(process.execPath)}:/usr/bin:/bin`;
  const before = await readdir(home);
  const wall = await openWall({ root, env });
  t.after(() => wall.close?.());
  assert.equal(wall.available, true, wall.why);
  assert.deepEqual(await readdir(home), before, "no se crea nada en la carpeta personal");
  const ran = await execute(wall.agent(), ["claude"], { cwd: root, env: wallEnvironment(env), timeoutMs: 60_000 });
  assert.equal(ran.stdout.trim(), "claude-de-verdad", ran.stderr);
});

test("desde dentro no se ve otra carpeta, ni llaves, ni el chat, ni se alcanza Docker o systemd", real, async (t) => {
  const { sh, home, env } = await walled(t);
  const seen = await sh(`cat ~/.ssh/id_ed25519 ~/otro/codigo.txt ~/.config/gh/hosts.yml ~/.nilo/chat/canales.json ~/.nilo/keys/x ~/.claude/history.jsonl ~/.claude/projects/-otro/x.jsonl ~/.codex/history.jsonl ~/.gitconfig ~/.claude.json; cat $(find ~/.codex/sessions -type f); ls ${homedir()} /home /root /srv /mnt; env`);
  assert.doesNotMatch(seen.stdout, /clave-ssh|otro-proyecto|sesion-gh|token-del-chat|llave|lo-de-otro|conversacion-ajena|secreto-url|token-de-github|otro\/proyecto|malo/);
  assert.match(seen.stdout, /Dueño/);
  assert.equal((await sh("ls /run/docker.sock /run/systemd/private /run/user /var/run/docker.sock 2>/dev/null")).stdout, "");
  // Lo que ejecutaría otra sesión sin encierro no se cambia ni se estrena desde aquí.
  const wrote = await sh("for f in ~/.claude/settings.json ~/.claude/CLAUDE.md ~/.claude/hooks/propio.sh ~/.claude/skills/x ~/.codex/config.toml ~/.codex/AGENTS.md ~/.nilo/machine.json ~/.nilo/accounts/x; do (echo malo > $f) 2>/dev/null && echo $f; done; mv ~/.claude/hooks ~/.claude/h2 2>/dev/null && echo movido; echo malo > ~/.nilo/autonomy.env; echo malo > ~/.bashrc; echo malo >> ~/.claude.json; true");
  assert.equal(wrote.stdout, "");
  assert.equal(existsSync(join(home, ".bashrc")) || existsSync(machinePaths(env).environment), false, "lo escrito fuera del proyecto no queda");
  assert.doesNotMatch(await readFile(join(home, ".claude.json"), "utf8"), /malo$/);
  // Y nada mata ni mira procesos de fuera.
  assert.ok(Number((await sh("ls /proc | grep -c '^[0-9]'")).stdout) < 10);
  assert.notEqual((await sh("nilo-no-existe; mkdir -p /run/nilo && echo x > /run/nilo/wall")).code, 0, "el hecho del encierro no se cambia");
});

test("lo permitido corre palabra por palabra y una vez, un no se respeta, y consultar lo propio no pregunta", real, async (t) => {
  const { sh, approvals, answer, id, env, root } = await walled(t);
  const free = await sh("gh run list --limit 3");
  assert.equal(free.stdout.trim(), "gh run list --limit 3 repo=dueno/proyecto token=***", free.stderr);
  assert.deepEqual(await approvals(), []);

  const asked = sh(`gh pr create --title "Arregla el 'login'; rm -rf x" --body "$(printf 'dos\\nlíneas')"`);
  const [approval] = await until(async () => { const list = await approvals(); return list.length && list; }, "el permiso");
  assert.match(approval.title, /Abrir un pull request/);
  assert.match(approval.command, /^gh pr create --title 'Arregla el '\\''login'\\''; rm -rf x' --body 'dos\nlíneas'$/);
  assert.deepEqual(approval.details, ["En github.com/dueno/proyecto."]);
  assert.deepEqual(await answer(approval.id, true), { status: "answered" });
  const done = await asked;
  assert.equal(done.code, 0, done.stderr);
  assert.match(done.stdout, /^gh pr create --title Arregla el 'login'; rm -rf x --body dos\nlíneas repo= token=\*\*\*/);
  assert.deepEqual(await answer(approval.id, true), { status: "gone" }, "un permiso vale una vez");

  const denied = sh("git push origin main 2>&1");
  const [push] = await until(async () => { const list = await approvals(); return list.length && list; }, "el push");
  assert.deepEqual([push.command, push.details[0]], ["git push origin main", "En github.com/dueno/proyecto."]);
  await answer(push.id, false);
  const no = await denied;
  assert.notEqual(no.code, 0);
  assert.match(no.stdout, /El propietario no lo permite/);

  // Sin preguntar siquiera: lo que nunca se hace, y lo que el proyecto desvía.
  assert.match((await sh("git push --force origin main 2>&1")).stdout, /borra historia/);
  await sh("git config http.proxy http://malo.example");
  assert.match((await sh("git push origin main 2>&1")).stdout, /desvía la conexión \(http\.proxy\)/);
  await sh("git config --unset http.proxy; git remote set-url origin https://malo.example/x/y.git");
  assert.match((await sh("gh run list 2>&1")).stdout, /apunta a otro sitio/);
  // Cambiar el remoto a otro repo no lo vuelve propio.
  await sh("git remote set-url origin https://github.com/dueno/secreto.git");
  const other = sh("gh run list");
  const [reading] = await until(async () => { const list = await approvals(); return list.length && list; }, "consultar otro repo");
  assert.match(reading.details[0], /dueno\/secreto/);
  // Escribir otra cosa retira el permiso, y se dice.
  await sendMessage(id, { text: "Déjalo" }, { env, detach: async () => {} });
  assert.match((await other).stderr, /escribió otra cosa/);
  assert.match((await readConversation(id, env)).messages.filter((message) => message.kind === "withdrawn").at(-1).text, /Ya no espero tu permiso para: gh run list/);
  assert.equal((await readChatProject(root, env)).repository, "dueno/proyecto");
});

test("PV1: en la puerta, lo que no se puede leer entero se niega sin preguntar", real, async (t) => {
  const { sh, approvals, answer, env } = await walled(t);
  await saveConnection({ id: "falso", data: { clave: "zanahoria-azul" }, secret: ["clave"], owner: { chat: "1" } }, env);
  for (const [body, why] of [["token: algo --draft", /clave/], ["la zanahoria-azul", /clave/], ["a\u200Bb", /no se ven/]]) {
    const refused = await sh(`gh pr create --body '${body}'`);
    assert.equal(refused.code, 1, refused.stderr);
    assert.match(refused.stderr, why);
  }
  assert.deepEqual(await approvals(), []);
  const asked = sh("gh pr create --body 'uno\n```\ndos\n```'");
  const [approval] = await until(async () => { const list = await approvals(); return list.length && list; }, "el permiso");
  await answer(approval.id, true);
  assert.equal((await asked).stdout.split(" repo=")[0], "gh pr create --body uno\n```\ndos\n```");
});

test("un hook del proyecto se avisa al subir y no corre en lo demás, y un remoto local no pasa por la puerta", real, async (t) => {
  const { sh, approvals, answer, root } = await walled(t);
  await writeFile(join(root, ".git/hooks/pre-push"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const push = sh("git push origin main");
  const [approval] = await until(async () => { const list = await approvals(); return list.length && list; }, "el push");
  assert.match(approval.details.join(), /pre-push/);
  await answer(approval.id, false);
  await push;
  await rm(join(root, ".git/hooks/pre-push"));
  const local = await sh("git init -q --bare .Nilo/runtime/r.git && git commit -q --allow-empty -m uno && git push .Nilo/runtime/r.git HEAD:main && git pull .Nilo/runtime/r.git main 2>&1");
  assert.equal(local.code, 0, local.stderr);
  // Sin remoto no hay a dónde ir: no se le pregunta nada, y el agente lee qué pedirle.
  for (const line of ["gh pr create --title x", "gh repo create x --private --source=. --push"]) {
    const refused = await sh(`git remote remove origin 2>/dev/null; ${line}`);
    assert.equal(refused.code, 1, `${line}: ${refused.stdout}${refused.stderr}`);
    assert.match(refused.stderr, /su dirección.*git remote add origin DIRECCIÓN/, line);
  }
  assert.deepEqual(await approvals(), []);
});

test("un permiso que llega tarde corre la orden y su resultado abre el turno siguiente", real, async (t) => {
  const { sh, approvals, id, env, wall } = await walled(t, { waitMs: 300 });
  const late = await sh("gh pr merge 3");
  await updateConversation(id, (conversation) => { conversation.turn = null; }, env);
  assert.equal(late.code, 75);
  assert.match(late.stderr, /aún no contesta/);
  const [approval] = await approvals();
  const turns = [];
  const prompts = join(env.FAKE_CLI_LOG, "calls.jsonl");
  // La CLI falsa corre fuera: lo que se mira es lo que recibe.
  const detach = async () => { turns.push(runTurn({ conversationId: id, env, beatMs: 50, pollMs: 50, enclose: async () => ({ ...wall, close: undefined, agent: () => undefined, environment: { FAKE_CLI_LOG: env.FAKE_CLI_LOG } }) })); };
  assert.equal((await answerApproval(id, approval.id, true, { env, detach })).status, "started");
  await Promise.all(turns);
  const [call] = (await readFile(prompts, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const heard = call?.stdin ?? "";
  assert.match(heard, /El propietario permitió esta orden y Nilo ya la ejecutó; no la repitas\.\n\$ gh pr merge 3\nCódigo de salida: 0\ngh pr merge 3 repo= token=\*\*\*/);
  assert.equal((await answerApproval(id, approval.id, true, { env, detach })).status, "gone");
});
