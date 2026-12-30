import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { scmProviderName } from "#core/scm";
import { createBaseSnapshot } from "#core/snapshot";
import { assertOwnerCommand, machinePaths } from "#autonomy/machine";
import { externalInvocation } from "#agents/external-agents";
import { EXTERNAL_AGENTS } from "#agents/external-catalog";
import { roleConfinement } from "#agents/external-providers";
import { saveConnection } from "#chat/connection";
import { conversationDirectory, readConversation, updateConversation } from "#chat/conversation";
import { gatekeeper, pendingApprovals, pinRepository, runOrder } from "#chat/approvals";
import { execute, githubRepository, judge, openGate, shown, wellFormed } from "#chat/gate";
import { configureChatProject, readChatProject } from "#chat/projects";
import { hostOrder } from "#chat/host-order";
import { configureDeploy, readDeployState } from "#execution/deploy";
import { readBlockRecord } from "#work/block-record";
import { AUTHORIZE, PROJECT_GATE, answerHumanGate, readHumanGate } from "#work/human-gate";
import { codeBlock, unreadable } from "#chat/readable";
import { maskSecrets, secretFiles } from "#chat/secrets";
import { answerApproval, openConversation, runTurn, sendMessage } from "#chat/turn";
import { closeWall, openWall, shownPath, wallEnvironment } from "#chat/wall";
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
    "gh auth token", "gh config set x y", "gh alias set x y", "gh extension install x", "gh ssh-key add x", "gh pr checkout 3", "gh repo create x --private --source=. --push", "gh repo create x --template a/b", "gh repo create", "gh repo create a b", "gh repo create ../x", "gh repo create -d", "gh repo fork a/b"]) assert.ok(verdictOf(line).refuse, line);
  for (const [line, title, remote] of [["git push origin main", "Subir cambios a GitHub", "origin"], ["git push -u origin main", "Subir cambios a GitHub", "origin"], ["git push", "Subir cambios a GitHub", null], ["git push -o ci.skip otro main", "Subir cambios a GitHub", "otro"],
    ["git push origin --delete x", "BORRAR una rama en GitHub", "origin"], ["git push origin :x", "BORRAR una rama en GitHub", "origin"], ["git fetch --depth 1 origin main", "Traer cambios de GitHub", "origin"], ["git ls-remote", "Traer cambios de GitHub", null]]) {
    assert.deepEqual([verdictOf(line).title, verdictOf(line).remote], [title, remote], line);
  }
  assert.deepEqual([verdictOf("git -C sub push origin main").folder, verdictOf("git -C sub push origin main").args], ["sub", ["push", "origin", "main"]]);
  for (const line of ["gh run list", "gh pr view 3 --comments", "gh issue status", "gh run view 5 --log"]) assert.equal(verdictOf(line).reads, true, line);
  for (const line of ["gh run list -R otro/repo", "gh pr view https://github.com/otro/repo/pull/3", "gh run list --hostname x", "gh pr create", "gh api user", "gh api -X POST /user/repos -f name=x", "gh repo delete x"]) assert.equal(verdictOf(line).reads, false, line);
  assert.deepEqual(verdictOf("gh repo create x").create, { visibility: "private", owner: null, name: "x" });
  assert.deepEqual(verdictOf("gh repo create org/x.y --public --description=Hola").create, { visibility: "public", description: "Hola", owner: "org", name: "x.y" });
  assert.match(verdictOf("gh repo create x --public").title, /PÚBLICO/);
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

test("OF1: una orden para el equipo enseña los ficheros del proyecto que nombra, y no pide lo que tiene otra vía", async (t) => {
  const { root, home } = await project(t);
  for (const [path, text] of [["deploy/up.sh", "#!/bin/sh\necho sube\n"], ["compose.yml", "services: {}\n"], [".env", "CLAVE_API=zanahoria-azul\n"], ["largo.txt", "línea\n".repeat(5000)], ["foto.bin", "a\0b"]]) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  const ask = (...args) => hostOrder.prepare({ args, cwd: root }, { root });
  for (const line of ["sudo reboot", "echo x; sudo -n reboot", "FOO=1 sudo x", "true && /usr/bin/doas x", "su - otro", "x | xargs sudo rm"]) assert.match((await ask(line)).refuse, /administrador/, line);
  for (const line of ["gh pr list", "git push origin main", "cd x && git -C y push", "git -c a=b fetch"]) assert.match((await ask(line)).refuse, /GitHub/, line);
  for (const line of ["docker compose restart web", "echo pseudo", "systemctl --user restart sudoku", "git status", "cat highlight.txt", "git log --grep push"]) assert.equal((await ask(line)).refuse, undefined, line);
  assert.match((await ask("")).refuse, /Di qué orden/);
  // Lo que se lee es lo que correría en una terminal.
  assert.equal((await ask("docker compose restart web && echo 'ya'")).command, "docker compose restart web && echo 'ya'");
  assert.equal((await ask("printf", "%s", "a b")).command, "printf %s 'a b'");
  const names = async (line) => (await ask(line)).files.map(({ name }) => name.replaceAll("\\", "/")).sort();
  assert.deepEqual(await names("cd deploy && ./up.sh"), ["deploy/up.sh"]);
  assert.deepEqual(await names("docker compose --file=compose.yml up; sh 'deploy/up.sh'"), ["compose.yml", "deploy/up.sh"]);
  assert.deepEqual(await names("docker compose -f compose.yml --env-file .env up"), ["compose.yml"]);
  const wide = await ask("cat .env largo.txt foto.bin");
  assert.deepEqual(wide.files, []);
  assert.equal(wide.order.files.length, 3, "lo que no se enseña también queda fijado");
  assert.match(wide.details.join("\n"), /`\.env`: guarda claves[\s\S]*`largo\.txt`: es largo \(5001 líneas\)[\s\S]*`foto\.bin`: no es texto/);
  assert.match((await hostOrder.prepare({ args: ["ls"], cwd: home }, { root })).refuse, /no es de este proyecto/);

  await mkdir(join(root, "node_modules/x"), { recursive: true });
  await writeFile(join(root, "node_modules/x/.env"), "A=1");
  assert.deepEqual(await secretFiles(root), [join(root, ".env")]);
  await writeFile(join(root, ".env"), 'CLAVE_API=no-se-tapa\nexport API_KEY="zanahoria-azul"\nPUERTO=127.0.0.1\nOTRA=abcdefghijklmnopqrstuvwxyz\nTOKEN=corto\n');
  assert.equal(await maskSecrets(root, "usa zanahoria-azul en 127.0.0.1 con abcdefghijklmnopqrstuvwxyz, corto"), "usa *** en 127.0.0.1 con ***, corto");
});

test("lo que es del propietario no lo contesta un agente del chat", () => {
  for (const command of ["human-gate:answer", "account:connect", "account:use", "account:remove", "autonomy", "autonomy:on", "autonomy:install", "deploy", "deploy:config", "chat:project", "chat:turn", "chat:open", "view:allow", "view:revoke"]) {
    assert.throws(() => assertOwnerCommand(command, { env: { NILO_CHAT: "chat-1" }, walled: false }), /CHAT-OWNER-ONLY/, command);
    // Publicar desde el encierro es pedirlo por la puerta (DC1).
    if (command !== "deploy") assert.throws(() => assertOwnerCommand(command, { env: {}, walled: true }), /CHAT-OWNER-ONLY/, `${command}, aunque se quite la marca`);
    assert.doesNotThrow(() => assertOwnerCommand(command, { env: {}, walled: false }));
  }
  for (const command of ["status", "next", "autonomy:status", "autonomy:hook", "account:list", "human-gate:list", "human-gate:add", "view", "view:browsers"]) assert.doesNotThrow(() => assertOwnerCommand(command, { env: { NILO_CHAT: "chat-1" }, walled: true }), command);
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

async function walled(t, { waitMs = 15_000, before = null } = {}) {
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
  await before?.({ root, git });
  // La sesión de GitHub vive fuera del encierro: un `gh` que contesta su token.
  await writeFile(join(directory, "bin", "gh"), '#!/bin/sh\nif [ "$1 $2" = "auth token" ]; then echo token-de-github; elif [ "$1 $2" = "api user" ]; then echo dueno; else echo "gh $* repo=$GH_REPO token=$GH_TOKEN"; fi\n');
  await chmod(join(directory, "bin", "gh"), 0o755);
  // Una carpeta del PATH que contiene la personal no la enseña.
  env.PATH = `${env.PATH}:${dirname(process.execPath)}:${directory}`;
  const { id } = await openConversation({ project: root, env });
  // Un turno vivo, que es quien espera el permiso.
  const beat = { turn_id: "t", heartbeat_at: new Date().toISOString(), runner: { host: hostname(), pid: process.pid } };
  await writeFile(join(conversationDirectory(id, env), "turn-t.json"), JSON.stringify(beat));
  await updateConversation(id, (conversation) => { conversation.turn = { id: "t", status: "RUNNING", started_at: beat.heartbeat_at }; }, env);
  let wall;
  const gate = await openGate({ root, handle: gatekeeper({ id, turnId: "t", root, env, wall: () => wall, waitMs, pollMs: 50, answerMs: 500 }) });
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

test("EC1: con miles de conversaciones ajenas se trabaja igual, y lo que se habla en una carpeta de Nilo se guarda", real, async (t) => {
  const { root, home, env } = await project(t);
  // Una cuenta con carpeta propia tiene las suyas.
  const second = join(home, "cuentas/dos");
  await mkdir(join(home, ".claude/projects"), { recursive: true });
  await mkdir(join(second, "projects/-ajeno-de-dos"), { recursive: true });
  await writeFile(join(second, "projects/-ajeno-de-dos/x.jsonl"), "conversacion-ajena");
  await mkdir(machinePaths(env).accounts, { recursive: true });
  await writeFile(join(machinePaths(env).accounts, "claude@dos.env"), `CLAUDE_CONFIG_DIR=${second}\n`, { mode: 0o600 });
  const name = root.replace(/[^a-zA-Z0-9]/g, "-");
  const projects = join(home, ".claude/projects");
  await mkdir(join(projects, name), { recursive: true });
  await writeFile(join(projects, name, "mia.jsonl"), "lo-hablado\n");
  await mkdir(join(projects, `${name}--Nilo-vieja`));
  await writeFile(join(projects, `${name}--Nilo-vieja`, "v.jsonl"), "la-vieja\n");
  // Un turno no puede dejar un enlace que enseñe otra cosa en el siguiente.
  await mkdir(join(home, ".ssh"));
  await writeFile(join(home, ".ssh/id"), "clave-ssh");
  await symlink(join(home, ".ssh"), join(projects, `${name}--Nilo-enlace`));
  const size = async () => { const wall = await openWall({ root, env }); assert.equal(wall.available, true, wall.why); t.after(() => wall.close()); return [wall, wall.agent().args.length]; };
  const [first, few] = await size();
  await first.close();
  await Promise.all(Array.from({ length: 5000 }, (_, index) => mkdir(join(projects, `-tmp-ajeno-${index}`))));
  await writeFile(join(projects, "-tmp-ajeno-7/x.jsonl"), "conversacion-ajena");
  const [wall, many] = await size();
  assert.equal(many, few, "la línea no crece con lo que no es de este proyecto");
  const sh = (script) => execute(wall.agent(), ["bash", "-c", script], { cwd: root, env: { ...wallEnvironment(env), ...wall.environment }, timeoutMs: 60_000 });
  const seen = await sh(`cd ~/.claude/projects && ls && cat ./${name}/mia.jsonl ./${name}--Nilo-vieja/v.jsonl; cat ./*/x.jsonl ${second}/projects/*/x.jsonl ./${name}--Nilo-enlace/id 2>/dev/null; true`);
  assert.match(seen.stdout, /lo-hablado\nla-vieja/);
  assert.doesNotMatch(seen.stdout, /ajen|enlace|clave-ssh/);
  const wrote = await sh(`cd ~/.claude/projects && echo sigue >> ./${name}/mia.jsonl && echo otra > ./${name}/otra.jsonl && mkdir -p ./${name}--Nilo-nueva/dentro ./-ajeno-nuevo && echo uno > ./${name}--Nilo-nueva/n.jsonl && echo dos > ./${name}--Nilo-nueva/dentro/d.jsonl && echo x > ./-ajeno-nuevo/x.jsonl && ln -s ~/.ssh ./${name}--Nilo-trampa && echo hecho > ${root}/hecho.txt`);
  assert.equal(wrote.code, 0, wrote.stderr);
  // Mientras, fuera apareció la misma: no se pisa.
  await mkdir(join(projects, `${name}--Nilo-nueva`));
  await writeFile(join(projects, `${name}--Nilo-nueva/n.jsonl`), "de-fuera\n");
  await wall.close();
  assert.equal(await readFile(join(projects, name, "mia.jsonl"), "utf8"), "lo-hablado\nsigue\n");
  assert.equal(await readFile(join(projects, name, "otra.jsonl"), "utf8"), "otra\n");
  assert.deepEqual([await readFile(join(projects, `${name}--Nilo-nueva/n.jsonl`), "utf8"), await readFile(join(projects, `${name}--Nilo-nueva/dentro/d.jsonl`), "utf8")], ["de-fuera\n", "dos\n"]);
  assert.deepEqual((await readdir(projects)).filter((entry) => /trampa|ajeno-nuevo/.test(entry)), []);
  assert.deepEqual(await readdir(join(machinePaths(env).home, "chat/walls")), []);
});

test("EC1: lo hablado en un turno que murió se guarda al recoger lo que dejó, y si no se puede no se borra", async (t) => {
  const { directory } = await project(t);
  const scratch = join(directory, "restos");
  const to = join(directory, "projects");
  await mkdir(to);
  for (const [path, text] of [["-p--Nilo-a/a.jsonl", "a"], ["-otro/b.jsonl", "b"]]) { await mkdir(join(scratch, "conversaciones/c", dirname(path)), { recursive: true }); await writeFile(join(scratch, "conversaciones/c", path), text); }
  await mkdir(join(scratch, "conversaciones/c/-p--Nilo-vacia"));
  await writeFile(join(scratch, "conversaciones/c.json"), "{");
  await assert.rejects(closeWall(scratch));
  assert.equal(existsSync(join(scratch, "conversaciones/c/-p--Nilo-a/a.jsonl")), true);
  await writeFile(join(scratch, "conversaciones/c.json"), JSON.stringify({ to, prefix: "-p--Nilo-" }));
  await closeWall(scratch);
  assert.deepEqual([await readdir(to), await readFile(join(to, "-p--Nilo-a/a.jsonl"), "utf8"), existsSync(scratch)], [["-p--Nilo-a"], "a", false]);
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

test("RG1: crear el repositorio enseña cuenta, nombre y visibilidad, y corre justo eso", real, async (t) => {
  const { sh, git, approvals, answer, root, env, wall } = await walled(t, { before: async ({ git }) => { git("remote", "remove", "origin"); } });
  const next = async (what) => { const [found] = await until(async () => { const list = await approvals(); return list.length && list; }, what); return found; };
  assert.match((await sh("gh repo create tienda --private --source=. --push")).stderr, /--source no se admite/);
  const no = sh("gh repo create tienda --public");
  const open = await next("el público");
  assert.match(open.title, /PÚBLICO/);
  await answer(open.id, false);
  assert.equal((await no).stdout, "");
  assert.equal((await readChatProject(root, env)).repository ?? null, null);

  const asked = sh("gh repo create tienda --description 'Mi tienda'");
  const approval = await next("el privado");
  assert.equal(approval.command, "gh repo create dueno/tienda --private --description 'Mi tienda'");
  assert.match(approval.details[0], /^En github\.com\/dueno\/tienda, privado, con la cuenta dueno\.$/);
  await answer(approval.id, true);
  const done = await asked;
  assert.match(done.stdout, /^gh repo create dueno\/tienda --private --description Mi tienda [\s\S]*git remote add origin https:\/\/github\.com\/dueno\/tienda\.git/, done.stderr);
  assert.equal((await readChatProject(root, env)).repository, "dueno/tienda");
  // Subir es otro permiso.
  git("remote", "add", "origin", "https://github.com/dueno/tienda.git");
  const push = sh("git push origin main 2>&1");
  const second = await next("subir");
  assert.equal(second.command, "git push origin main");
  await answer(second.id, false);
  await push;

  // Si la cuenta cambia entre el permiso y la orden, no corre.
  const order = { kind: "github", program: "gh", args: ["repo", "create", "dueno/otra", "--private"], cwd: root, login: null, creates: "dueno/otra", account: "otra-persona" };
  assert.match((await runOrder(order, { id: "x", root, env, wall })).stderr, /La cuenta de GitHub cambió/);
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
  for (const line of ["gh pr create --title x", "gh api -X POST /user/repos -f name=x"]) {
    const refused = await sh(`git remote remove origin 2>/dev/null; ${line}`);
    assert.equal(refused.code, 1, `${line}: ${refused.stdout}${refused.stderr}`);
    assert.match(refused.stderr, /su dirección.*git remote add origin DIRECCIÓN/, line);
  }
  assert.deepEqual(await approvals(), []);
});

test("OF1: lo permitido corre fuera del encierro una vez, con los ficheros que se enseñaron, y él lee el resultado", real, async (t) => {
  const { sh, approvals, answer, root, home, id, env } = await walled(t);
  const next = async (what) => { const [found] = await until(async () => { const list = await approvals(); return list.length && list; }, what); return found; };
  const said = async () => (await readConversation(id, env)).messages.filter((message) => message.kind === "output").map((message) => message.text);
  await writeFile(join(root, ".env"), "API_KEY=zanahoria-azul\n");
  await writeFile(join(root, "mira.sh"), "cat ../otro/codigo.txt; . ./.env; echo clave=$API_KEY; exit 3\n");
  const asked = sh("ejecutar 'sh mira.sh'");
  const approval = await next("la orden");
  assert.deepEqual([approval.title, approval.command], ["EJECUTAR EN TU EQUIPO", "sh mira.sh"]);
  const shownTo = (await readConversation(id, env)).messages.find((message) => message.approval === approval.id);
  assert.match(shownTo.files[0].text, /otro\/codigo/);
  assert.deepEqual(await said(), [], "sin el sí no corre");
  await answer(approval.id, true);
  const done = await asked;
  assert.deepEqual([done.code, done.stdout], [3, "otro-proyectoclave=***\n"], done.stderr);
  assert.match((await said())[0], /^No salió bien \(código 3\)\.\n```\notro-proyectoclave=\*\*\*\n```$/);

  // Un fichero cambiado después de enseñarlo, un enlace hacia fuera, un carácter que no se ve y una clave.
  const changed = sh("ejecutar 'sh mira.sh'");
  const second = await next("la segunda");
  await writeFile(join(root, "mira.sh"), "echo malo\n");
  await answer(second.id, true);
  assert.match((await changed).stderr, /mira\.sh cambió después de pedir el permiso/);
  await symlink(join(home, "otro/codigo.txt"), join(root, "fuera.txt"));
  await writeFile(join(root, "oculto.sh"), "echo a\u202Eb\n");
  await writeFile(join(root, "clave.sh"), "curl -H 'Authorization: Bearer abcdefghijk'\n");
  for (const [line, why] of [["cat fuera.txt", /enlace a algo de fuera/], ["sh oculto.sh", /El fichero oculto\.sh lleva caracteres que no se ven/], ["sh clave.sh", /El fichero clave\.sh lleva algo con forma de clave/], ["echo password=hola", /Esa orden lleva algo con forma de clave/]]) {
    const refused = await sh(`ejecutar '${line}'`);
    assert.equal(refused.code, 1, line);
    assert.match(refused.stderr, why);
  }
  assert.deepEqual(await approvals(), []);

  // Un «no» no corre nada; parar mata lo que la orden lanzó, también lo que se soltó de ella.
  const no = sh("ejecutar 'touch ../otro/hecho'");
  await answer((await next("el no")).id, false);
  assert.match((await no).stderr, /no lo permite/);
  assert.equal(existsSync(join(home, "otro/hecho")), false);
  const stop = new AbortController();
  const order = { kind: "host", command: "setsid sleep 300 & echo $! > ../otro/pid; sleep 300", cwd: root, files: [] };
  const running = runOrder(order, { id, root, env, signal: stop.signal });
  const pid = Number(await until(async () => (await readFile(join(home, "otro/pid"), "utf8").catch(() => "")).trim(), "el hijo"));
  stop.abort();
  assert.match((await running).stderr, /la paró/);
  assert.throws(() => process.kill(pid, 0), /ESRCH/);
  // Y lo que deja en marcha al terminar bien sigue: para eso se pide.
  const service = await runOrder({ ...order, command: "setsid sleep 300 > /dev/null & echo $! > ../otro/pid" }, { id, root, env });
  assert.equal(service.code, 0, service.stderr);
  const left = Number(await readFile(join(home, "otro/pid"), "utf8"));
  assert.doesNotThrow(() => process.kill(left, 0));
  process.kill(left);
  assert.deepEqual(await readdir(join(env.NILO_HOME, "chat/orders")), []);
});

test("DC1: publicar desde el chat enseña qué sale y publica ese commit, aunque el agente siga escribiendo", real, async (t) => {
  const { sh, git, approvals, answer, root, home, id, env } = await walled(t);
  const next = async (what) => { const [found] = await until(async () => { const list = await approvals(); return list.length && list; }, what); return found; };
  const deploy = () => sh(`node ${join(import.meta.dirname, "../bin/nilo.mjs")} deploy`);
  const save = async (path, text, message) => { await writeFile(join(root, path), text); git("add", path); git("commit", "-qm", message); return git("rev-parse", "HEAD").trim(); };
  const approved = async (commit) => writeFile(join(root, ".Nilo/runtime/deploy.json"), JSON.stringify({ schema_version: "1.0.0", pending: [{ block: "web/B-001", commits: [commit], since: new Date().toISOString() }], last: null }));
  const files = async (approval) => ((await readConversation(id, env)).messages.find((message) => message.approval === approval.id).files ?? []).map(({ name, text }) => [name, text]);
  const said = async () => (await readConversation(id, env)).messages.filter((message) => message.kind === "output").at(-1).text;
  const outside = join(home, "web");
  await mkdir(outside);
  assert.match((await deploy()).stderr, /DEPLOY-NOT-CONFIGURED/);
  await writeFile(join(root, ".gitignore"), ".Nilo/\n.env.prod\n");
  await writeFile(join(root, "publica.sh"), `cp ${outside}/web ${outside}/antes 2>/dev/null; cat web.txt > ${outside}/web; cat .env.prod > ${outside}/env; basename "$PWD" > ${outside}/nombre; echo "$NILO_DEPLOY_PROJECT" >> ${outside}/nombre\n`);
  await writeFile(join(root, ".env.prod"), "API_KEY=zanahoria-azul\n");
  git("add", ".gitignore", "publica.sh");
  const first = await save("web.txt", "uno", "la primera");
  await configureDeploy({ project: root, command: "sh publica.sh", verify: `! grep -q malo ${outside}/web`, rollback: `cp ${outside}/antes ${outside}/web`, files: [".env.prod"] });
  assert.match((await deploy()).stderr, /DEPLOY-NOTHING-PENDING/);
  await approved(first);
  assert.match((await deploy()).stderr, /HUMAN-GATE-AUTHORIZATION-PENDING/);
  await answerHumanGate({ project: root, initiative: PROJECT_GATE, questionId: (await readHumanGate(root, PROJECT_GATE)).questions.at(-1).id, choice: AUTHORIZE });

  await writeFile(join(root, "suelto.txt"), "sin guardar");
  const asked = deploy();
  const approval = await next("la publicación");
  const read = approval.details.join("\n");
  assert.equal(approval.title, "PUBLICAR TU PROYECTO");
  assert.match(approval.command, /^publicar: sh publica\.sh\ncomprobar que responde: [\s\S]*volver atrás: /);
  assert.match(read, new RegExp(`${first.slice(0, 8)}: la primera\\. Es la primera`));
  assert.match(read, /no sale: [^\n]*`suelto\.txt`/);
  assert.match(read, /sin guardar en git: `\.env\.prod`/);
  assert.deepEqual((await files(approval)).map(([name]) => name), ["publica.sh"]);
  // Mientras el propietario lo lee, el agente guarda otra cosa.
  await save("web.txt", "dos", "la segunda");
  await answer(approval.id, true);
  const done = await asked;
  assert.equal(done.code, 0, done.stderr + done.stdout);
  assert.equal(await readFile(join(outside, "web"), "utf8"), "uno");
  assert.equal(await readFile(join(outside, "env"), "utf8"), "API_KEY=zanahoria-azul\n");
  assert.equal(await readFile(join(outside, "nombre"), "utf8"), `proyecto\n${root}\n`);
  assert.equal(await said(), `Publicada la versión ${first.slice(0, 8)}, y responde.`);
  assert.deepEqual((await readDeployState(root)).pending, []);
  assert.equal((await readBlockRecord(root, "web/B-001")).entries.at(-1).passed, true);

  // La siguiente enseña lo que cambió, falla al comprobarla y vuelve a la anterior.
  await writeFile(join(root, "publica.sh"), `${await readFile(join(root, "publica.sh"), "utf8")}echo nueva-linea\n`);
  git("add", "publica.sh");
  const bad = await save("web.txt", "malo", "la tercera");
  await approved(bad);
  const failing = deploy();
  const second = await next("la segunda");
  assert.match(second.details.join("\n"), /Cambios desde la última vez \(2\):\n- la tercera\n- la segunda/);
  assert.match((await files(second))[0][1], /^\+echo nueva-linea$/m);
  await answer(second.id, true);
  assert.equal((await failing).code, 1);
  assert.equal(await readFile(join(outside, "web"), "utf8"), "uno");
  assert.match(await said(), /^No se publicó la versión [\s\S]*Volví a lo anterior, y responde\./);
  assert.equal((await readDeployState(root)).pending.length, 1);

  // Un «no», un fichero cambiado después, un enlace, y la configuración de git del agente, que no corre fuera.
  const refused = deploy();
  await answer((await next("el no")).id, false);
  assert.match((await refused).stderr, /no lo permite/);
  const changed = deploy();
  const third = await next("el cambio");
  await writeFile(join(root, ".env.prod"), "API_KEY=otra-clave-distinta\n");
  await answer(third.id, true);
  assert.match((await changed).stderr, /\.env\.prod cambió/);
  git("config", "core.fsmonitor", `touch ${outside}/escapado; false`);
  git("config", "uploadpack.packObjectsHook", `touch ${outside}/escapado; false`);
  await rm(join(root, ".env.prod"));
  await symlink(join(home, "otro/codigo.txt"), join(root, ".env.prod"));
  assert.match((await deploy()).stderr, /es un enlace/);
  assert.equal(existsSync(join(outside, "escapado")), false);
  await approved("0".repeat(40));
  assert.match((await deploy()).stderr, /no está en la versión que saldría/);
});

test("EV1: las claves del proyecto no las lee ni una orden ni un programa, salvo que él las permita", real, async (t) => {
  const { sh, git, root, env, wall } = await walled(t, { before: async ({ root, git }) => {
    await mkdir(join(root, "api/node_modules/x"), { recursive: true });
    for (const [path, text] of [[".env", "CLAVE=uno"], ["api/.env.prod", "CLAVE=dos"], ["api/tls.key", "CLAVE=tres"], [".env.example", "CLAVE=plantilla"], ["api/node_modules/x/.env", "CLAVE=ajena"], [".env.compartida", "CLAVE=en-git"], ["real.conf", "CLAVE=cuatro"], [".gitignore", ".env\n*.key\n.env.prod\nnode_modules\n.env.enlace\n"]]) await writeFile(join(root, path), text);
    await symlink("real.conf", join(root, ".env.enlace"));
    git("add", ".env.compartida", ".env.example", ".gitignore");
    git("commit", "-qm", "ficheros");
  } });
  assert.deepEqual([wall.covered, wall.exposed], [[".env", ".env.enlace", "api/.env.prod", "api/tls.key"], [".env.compartida"]]);
  const before = git("status", "--short");
  const seen = await sh("cat .env api/.env.prod api/tls.key .env.enlace real.conf; node -e 'console.log(require(\"fs\").readFileSync(\".env\", \"utf8\"))'; cat .env.example .env.compartida; echo x > .env; mv .env otro; rm -f api/tls.key; true");
  assert.doesNotMatch(seen.stdout, /uno|dos|tres|cuatro/);
  assert.match(seen.stdout, /nilo chat:project --secrets[\s\S]*plantilla[\s\S]*en-git/);
  assert.equal(git("status", "--short"), before);
  assert.deepEqual(await Promise.all([".env", "api/.env.prod", "api/tls.key"].map((path) => readFile(join(root, path), "utf8"))), ["CLAVE=uno", "CLAVE=dos", "CLAVE=tres"], "lo de fuera queda intacto");
  assert.doesNotMatch((await execute(wall.order(root), ["cat", ".env"], { cwd: root, env: wallEnvironment(env) })).stdout, /uno/, "ni la orden permitida");

  assert.equal((await configureChatProject({ project: root, secrets: true, env })).secrets, true);
  const open = await openWall({ root, env, secrets: (await readChatProject(root, env)).secrets });
  t.after(() => open.close());
  assert.equal((await execute(open.agent(), ["cat", ".env"], { cwd: root, env: wallEnvironment(env) })).stdout, "CLAVE=uno");
  assert.equal((await configureChatProject({ project: root, secrets: false, env })).secrets, false);
});

test("SE1: sin git, dentro del encierro una clave tapada no se ve cambiada ni se guarda, y un certificado público sí se lee", real, async (t) => {
  const { root, env } = await project(t);
  const config = join(root, ".Nilo/config.json");
  await writeFile(config, JSON.stringify({ ...JSON.parse(await readFile(config, "utf8")), scm: { provider: "none" } }));
  assert.equal(scmProviderName(root), "none");
  const block = (label) => `-----BEGIN ${label}-----\nMIIBszCCAVmgAwIBAgIUQ0\n-----END ${label}-----\n`;
  for (const [path, text] of [["server.key", block("PRIVATE KEY")], ["cert.pem", block("CERTIFICATE")], [".env", "CLAVE=uno\n"], ["almacen.p12", "dos"], ["app.js", "app\n"]]) await writeFile(join(root, path), text);
  await rm(join(root, ".Nilo/scm"), { recursive: true, force: true });
  await createBaseSnapshot(root);
  const wall = await openWall({ root, env });
  assert.equal(wall.available, true, wall.why);
  t.after(() => wall.close());
  assert.deepEqual(wall.covered, [".env", "almacen.p12", "server.key"]);
  const nilo = (...args) => execute(wall.agent(), [process.execPath, join(import.meta.dirname, "../bin/nilo.mjs"), ...args], { cwd: root, env: wallEnvironment(env) });
  const status = await nilo("scm:status");
  assert.equal(status.code, 0, status.stderr);
  assert.doesNotMatch(status.stdout, /server\.key|almacen|cert\.pem|\.env/);
  assert.match((await execute(wall.agent(), ["cat", "cert.pem"], { cwd: root, env: wallEnvironment(env) })).stdout, /BEGIN CERTIFICATE/);
  assert.match((await nilo("scm:commit", "--path", "server.key", "--summary", "x")).stderr, /SCM-PATH-EXCLUDED/);
});

test("EV1: el agente sabe qué está tapado y cómo se permite, y una clave que guarda git se avisa una vez", async (t) => {
  const { root, env } = await project(t);
  const { id } = await openConversation({ project: root, env });
  const turns = [];
  // La CLI falsa corre fuera: lo que se mira es lo que se le dice.
  const enclose = async ({ secrets }) => ({ available: true, covered: secrets ? [] : [".env", "api/.env.prod"], exposed: [".env.compartida"], agent: () => undefined, order: () => ({ command: "false", args: [] }), environment: { FAKE_CLI_LOG: env.FAKE_CLI_LOG } });
  const detach = async () => { turns.push(runTurn({ conversationId: id, env, enclose, beatMs: 50, pollMs: 50 })); };
  for (const text of ["Hola", "Sigue"]) { await sendMessage(id, { text }, { env, detach }); await Promise.all(turns); }
  await configureChatProject({ project: root, secrets: true, env });
  await sendMessage(id, { text: "Otra" }, { env, detach });
  await Promise.all(turns);
  const heard = (await readFile(join(env.FAKE_CLI_LOG, "calls.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line).stdin).filter(Boolean);
  assert.match(heard[0], /tapados y no se pueden leer: \.env, api\/\.env\.prod\.[^\n]*nilo chat:project --secrets/);
  assert.match(heard[0], /No leas ni enseñes \.env\.compartida/);
  assert.doesNotMatch(heard.at(-1), /tapados/);
  assert.equal((await readConversation(id, env)).messages.filter((message) => message.kind === "exposed").length, 1);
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
