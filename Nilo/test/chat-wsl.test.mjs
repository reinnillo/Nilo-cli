import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { HOST_ENV, fromHost, hostPath, placeOf, storedRoot } from "#core/host-paths";
import { resolveProject } from "#core/paths";
import { accountEnvironment, machinePaths } from "#autonomy/machine";
import { readConversation, updateConversation } from "#chat/conversation";
import { readChatProject, updateChatProject } from "#chat/projects";
import { openInTerminal } from "#chat/open";
import { openConversation, runTurn, sendMessage } from "#chat/turn";
import { wallFilter } from "#chat/wall-filter";
import { openWall, platformLimit } from "#chat/wall";
import { workInWsl } from "#chat/wsl";
import { fakeClis } from "./support/fake-cli.mjs";

/** CH6 (1.8.0): en Windows el agente trabaja dentro de WSL, con el encierro de Linux, y donde no se puede sólo consulta y dice qué falta. */

/** Corre el filtro como lo haría el núcleo. */
function judge(program, { system, call, first = 0 }) {
  const data = Buffer.alloc(64);
  data.writeUInt32LE(call >>> 0, 0); data.writeUInt32LE(system >>> 0, 4); data.writeUInt32LE(first, 16);
  let held = 0;
  for (let at = 0; ; at += 1) {
    const [code, yes, no, value] = [program.readUInt16LE(at * 8), program[at * 8 + 2], program[at * 8 + 3], program.readUInt32LE(at * 8 + 4)];
    if (code === 0x20) held = data.readUInt32LE(value);
    else if (code === 0x15) at += held === value ? yes : no;
    else if (code === 0x35) at += held >= value ? yes : no;
    else if (code === 0x06) return value === 0x7fff0000 ? "deja" : value & 0xffff;
    else throw new Error(`instrucción ${code}`);
  }
}

test("el filtro niega el canal con el equipo anfitrión y lo que lo rodearía, y deja lo demás", () => {
  const [VSOCK, INET, UNIX] = [40, 2, 1];
  for (const [arch, native, socket, small, smallSocket] of [["x64", 0xc000003e, 41, 0x40000003, 359], ["arm64", 0xc00000b7, 198, 0x40000028, 281]]) {
    const filter = wallFilter(arch);
    for (const [system, call] of [[native, socket], [small, smallSocket]]) {
      assert.equal(judge(filter, { system, call, first: VSOCK }), 97, `${arch}: vsock`);
      for (const first of [INET, UNIX, 10, 16]) assert.equal(judge(filter, { system, call, first }), "deja", `${arch}: familia ${first}`);
      assert.equal(judge(filter, { system, call: 425, first: 8 }), 38, `${arch}: io_uring`);
      for (const call of [0, 1, 59, 257]) assert.equal(judge(filter, { system, call, first: VSOCK }), "deja", `${arch}: llamada ${call}`);
    }
    assert.equal(judge(filter, { system: 0x1234, call: socket, first: INET }), 38, "programas de otro procesador");
  }
  assert.equal(judge(wallFilter("x64"), { system: 0xc000003e, call: 0x40000000 + 41, first: VSOCK }), 38, "la otra numeración de x64");
  assert.equal(judge(wallFilter("x64"), { system: 0x40000003, call: 102 }), 38, "la llamada de 32 bits que no enseña qué abre");
  assert.equal(wallFilter("riscv64"), null);
});

test("lo guardado en Windows se encuentra dentro, y fuera nada cambia", async (t) => {
  const known = { drives: "/mnt/", distro: "Ubuntu" };
  for (const [path, here] of [["C:\\Users\\Ana López\\tienda", "/mnt/c/Users/Ana López/tienda"], ["d:/x/", "/mnt/d/x"], ["C:\\", "/mnt/c"], ["\\\\wsl.localhost\\Ubuntu\\home\\ana\\x", "/home/ana/x"], ["\\\\wsl$\\ubuntu\\srv", "/srv"],
    ["\\\\wsl.localhost\\Debian\\srv", null], ["\\\\servidor\\compartida", null], ["/ya/es/linux", "/ya/es/linux"]]) assert.equal(hostPath(path, known), here, path);
  const directory = await mkdtemp(join(tmpdir(), "nilo-wsl-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = { NILO_HOME: directory };
  const inside = { ...env, [HOST_ENV]: JSON.stringify({ ...known, root: "C:\\tienda", here: "/mnt/c/tienda" }) };
  assert.deepEqual([fromHost("C:\\x", env), storedRoot("/mnt/c/tienda", env), placeOf(env)], ["C:\\x", "/mnt/c/tienda", ""]);
  assert.deepEqual([fromHost("C:\\x", inside), storedRoot("/mnt/c/tienda", inside), storedRoot("/otra", inside), placeOf(inside)], ["/mnt/c/x", "C:\\tienda", "/otra", ", dentro de WSL (Ubuntu)"]);
  // Lo decidido para el proyecto es lo mismo desde los dos lados.
  await updateChatProject("C:\\tienda", (project) => { project.repository = "ana/tienda"; }, env);
  assert.equal((await readChatProject("/mnt/c/tienda", inside)).repository, "ana/tienda");
  await updateChatProject("/mnt/c/tienda", (project) => { project.login = "ana"; }, inside);
  assert.equal((await readChatProject("C:\\tienda", env)).login, "ana");
  await mkdir(machinePaths(env).accounts, { recursive: true });
  await writeFile(join(machinePaths(env).accounts, "codex@taller.env"), "CODEX_HOME=C:\\Users\\ana\\.codex-taller\n");
  assert.equal((await accountEnvironment("codex", "taller", inside)).env.CODEX_HOME, "/mnt/c/Users/ana/.codex-taller");
});

/** Un `wsl.exe` que contesta lo que diga la prueba. `list`, las distribuciones que tiene. */
async function windows(t, { list = "Ubuntu", script = "" } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "nilo-wsl-"));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const program = join(directory, "wsl.mjs");
  await writeFile(program, `const said = (message) => console.log("NILO-WSL " + JSON.stringify(message));\nif (process.argv.includes("--list")) { if (${JSON.stringify(list)}) console.log(${JSON.stringify(list)}); else process.exit(1); }\nelse {\nconst asked = () => new Promise((done) => { let text = ""; process.stdin.on("data", (chunk) => { text += chunk; if (text.includes("\\n")) done(JSON.parse(text)); }); said({ listening: true }); });\n${script}\n}\n`);
  const log = join(directory, "encargo.json");
  const env = { ...process.env, NILO_HOME: join(directory, "nilo"), ENCARGO: log };
  delete env.NILO_CHAT_WSL;
  const work = (options = {}) => workInWsl({ id: "chat-x", turnId: "t", root: directory, env, show: ["C:\\datos"], secrets: true, provider: "claude", limitMs: 1000 }, { command: process.execPath, args: [program], ...options });
  return { directory, env, program, work, asked: async () => JSON.parse(await readFile(log, "utf8")) };
}

test("si dentro de WSL no se puede, dice qué falta y dónde; si se puede, el turno es suyo", async (t) => {
  const missing = await windows(t, { list: "", script: "process.exit(1);" });
  const none = await missing.work();
  assert.deepEqual([none.available, none.cause, none.steps], [false, "wsl-missing", ["wsl --install"]]);
  assert.equal((await missing.work({ command: join(missing.directory, "no-esta"), args: [] })).cause, "wsl-missing");
  assert.equal(await workInWsl({ env: { NILO_CHAT_WSL: "off" } }), undefined, "apagado, se queda con lo de siempre");

  const broken = await windows(t, { script: 'console.error("Catastrophic failure"); process.exit(1);' });
  assert.match((await broken.work()).why, /WSL no arranca \(Catastrophic failure\)/);
  assert.match((await (await windows(t, { script: "setInterval(() => {}, 1000);" })).work({ readyMs: 300 })).why, /tardó demasiado/);

  const node = await (await windows(t, { script: 'said({ missing: "node" }); process.exit(96);' })).work();
  assert.match(node.why, /^dentro de WSL \(Ubuntu\) falta Node\.js 20\.19/);
  assert.equal(node.steps[0], "wsl -d Ubuntu");

  const cli = await (await windows(t, { script: 'await asked(); said({ distro: "Debian", wall: { available: false, cause: "cli-missing", why: "falta Codex", steps: ["instala"] } }); process.exit(0);' })).work();
  assert.deepEqual([cli.cause, cli.why, cli.steps], ["cli-missing", "dentro de WSL (Debian) falta Codex", ["wsl -d Debian", "instala", "Después, abre otra conversación con /nueva."]]);

  const good = await windows(t, { script: '(await import("node:fs")).writeFileSync(process.env.ENCARGO, JSON.stringify(await asked())); said({ distro: "Ubuntu", ready: true }); console.log("ruido"); process.exit(0);' });
  assert.equal(await good.work(), null);
  const { id, turnId, root, home, show, secrets, provider, now } = await good.asked();
  assert.deepEqual([id, turnId, root, home, show, secrets, provider], ["chat-x", "t", good.directory, good.env.NILO_HOME, ["C:\\datos"], true, "claude"]);
  assert.ok(Math.abs(Date.now() - now) < 60_000);

  await assert.rejects((await windows(t, { script: 'await asked(); said({ ready: true }); console.error("se acabó la memoria"); process.exit(137);' })).work(), /se cortó lo que corría dentro de WSL \(se acabó la memoria\)/);
});

async function scene(t) {
  const directory = await mkdtemp(join(tmpdir(), "nilo-wsl-"));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const home = join(directory, "casa");
  await mkdir(join(home, "proyecto"), { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: join(home, "proyecto") });
  await applyInstallPlan(await buildInstallPlan({ project: join(home, "proyecto"), name: "proyecto" }));
  const root = await resolveProject(join(home, "proyecto"));
  const clis = await fakeClis(directory, ["claude", "codex"]);
  const env = { ...clis.env, HOME: home, NILO_HOME: join(home, ".nilo") };
  for (const key of ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "CODEX_API_KEY", "OPENAI_API_KEY", "NILO_ACCOUNT_CLAUDE", "NILO_ACCOUNT_CODEX", "NILO_CHAT_WSL"]) delete env[key];
  const talk = async (id, text, beyond) => {
    let turn;
    await sendMessage(id, { text }, { env, detach: async () => { turn = runTurn({ conversationId: id, env, beatMs: 50, pollMs: 50, unreadMs: 500, beyond }); } });
    await turn;
    return readConversation(id, env);
  };
  return { directory, home, root, env, clis, talk };
}

test("sin sitio dentro el turno consulta, lo dice una vez, y esa conversación ya no cambia de lado", async (t) => {
  const { root, env, talk } = await scene(t);
  const { id } = await openConversation({ project: root, env });
  let tried = 0;
  const wall = { available: false, cause: "wsl-missing", why: "falta WSL", steps: ["wsl --install"] };
  const beyond = async () => { tried += 1; return wall; };
  await talk(id, "Hola", beyond);
  const conversation = await talk(id, "Sigue", beyond);
  const notices = conversation.messages.filter((message) => message.role === "notice");
  assert.deepEqual(notices.map((message) => message.text), ["Aquí puedo mirar y contestarte, pero no cambiar código: falta WSL.\nPara que pueda, en ese equipo:\nwsl --install"]);
  assert.equal(tried, 1, "su sesión vive en Windows: aunque se instale después, dentro no la hay");
  assert.equal(conversation.last_turn.status, "COMPLETED");
  // Una que se trajo de la terminal tampoco entra, y se dice por qué.
  const { id: brought } = await openConversation({ project: root, env });
  await updateConversation(brought, (entry) => { entry.provider_session = "de-la-terminal"; entry.session_started = true; }, env);
  assert.ok((await talk(brought, "Sigue", beyond)).messages.some((message) => /ya empezó en Windows[\s\S]*\/nueva/.test(message.text)));
  // La que trabajó dentro no se abre en la terminal de Windows, donde no está.
  await updateConversation(id, (entry) => { entry.place = "wsl"; }, env);
  await assert.rejects(openInTerminal({ conversation: id, project: root, env, ui: { say: () => {} } }), /CHAT-OPEN-WSL/);
});

test("si muere quien lo lanzó, lo de dentro termina", async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../src/chat/wsl-turn.mjs", import.meta.url))], { stdio: ["pipe", "pipe", "ignore"] });
  await new Promise((done) => { child.stdout.on("data", (chunk) => { if (/"listening":true/.test(chunk)) done(); }); });
  child.stdin.end();
  assert.equal(await new Promise((done) => { child.once("close", done); }), 1);
});

const walls = (() => { try { execFileSync("bwrap", ["--ro-bind", "/", "/", "--unshare-pid", "true"], { stdio: "ignore" }); return process.platform === "linux"; } catch { return false; } })();
const real = { skip: walls ? false : "bubblewrap no arranca aquí" };

/** El otro lado de verdad, con un `wsl.exe` que sólo corre lo que se le pide. Los programas los pone el inicio de sesión, como nvm. */
async function linux(t) {
  const data = await scene(t);
  const { home, directory, env, clis } = data;
  const wsl = join(directory, "wsl");
  await writeFile(wsl, '#!/bin/sh\ncase "$*" in *--list*) echo Prueba; exit 0 ;; esac\nwhile [ "$1" != --exec ]; do shift; done\nshift\nexport WSL_DISTRO_NAME=Prueba\nexec "$@"\n');
  await writeFile(join(clis.bin, "wslpath"), '#!/bin/sh\ncase "$2" in C:*) echo /mnt/c/ ;; *) echo "$2" ;; esac\n');
  await writeFile(join(home, ".profile"), `export PATH="${clis.bin}:${join(process.execPath, "..")}:/usr/bin:/bin:/mnt/c/Windows:${directory}"\n`);
  for (const path of [wsl, join(clis.bin, "wslpath")]) await chmod(path, 0o755);
  return { ...data, beyond: (request) => workInWsl(request, { command: wsl }) };
}

test("dentro trabaja encerrado en una conversación que sigue siendo la misma", real, async (t) => {
  const { root, env, talk, beyond, clis } = await linux(t);
  const { id } = await openConversation({ project: root, env });
  const first = await talk(id, "Hola", beyond);
  assert.deepEqual([first.last_turn.status, first.place, first.consults, first.turn], ["COMPLETED", "wsl", undefined, null], JSON.stringify(first.messages));
  assert.ok(first.messages.some((message) => message.role === "agent"));
  const second = await talk(id, "Sigue", beyond);
  assert.deepEqual([second.last_turn.status, second.provider_session, second.session_started], ["COMPLETED", first.provider_session, true]);
  assert.ok(!second.messages.some((message) => message.kind === "consult" || message.kind === "ending"));
  await rm(join(clis.bin, "claude"));
  const { id: other } = await openConversation({ project: root, env });
  assert.match((await talk(other, "Hola", beyond)).messages.find((message) => message.kind === "consult").text, /dentro de WSL \(Prueba\) falta Claude/);
});

test("dentro del encierro no se abre el canal con el equipo anfitrión, y la red sigue", real, async (t) => {
  const { root, env, home } = await scene(t);
  const wall = await openWall({ root, env, homes: ["/otra/casa"], git: [["core.autocrlf", "true"], ["user.name", "Ana \"la\" López"]] });
  assert.equal(wall.available, true, wall.why);
  t.after(() => wall.close());
  const run = (command, args) => { const { command: own, args: before } = wall.agent(); return execFileSync(own, [...before, command, ...args], { env, encoding: "utf8" }).trim(); };
  assert.deepEqual([run("git", ["config", "core.autocrlf"]), run("git", ["config", "user.name"])], ["true", 'Ana "la" López']);
  assert.match(run("sh", ["-c", "grep Seccomp: /proc/self/status"]), /2$/, "el filtro está puesto");
  let perl = true;
  try { execFileSync("perl", ["-e", "1"]); } catch { perl = false; }
  if (perl) assert.equal(run("perl", ["-e", 'print socket(my $s,40,1,0) ? "abierto" : "cerrado", socket($s,2,1,0) ? " red" : ""']), "cerrado red");
  assert.equal((await openWall({ root, env, homes: [join(home, "proyecto", "dentro")] })).cause, "project-too-wide");
  assert.match(platformLimit("darwin"), /Mac/);
});
