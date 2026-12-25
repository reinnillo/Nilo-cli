import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXTERNAL_ENV } from "#agents/roles";
import { autonomyHook } from "#agents/relay";
import { sessionHook } from "#agents/agents";
import { endOwner, hostProcess, openOwner, readOwners } from "#core/process-owners";
import { RUN_MARK, processIdentity } from "#core/process-table";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { cleanLeftovers, closeOrphanTests, leftoverProcesses, leftoversNotice, listLeftovers, runningCommand } from "#execution/leftovers";
import { SESSION_ENV } from "#work/planning-authority";

/**
 * RC3 (1.8.0): lo que un agente dejó abierto lleva la marca de su sesión. De una
 * terminada se cierran solas las pruebas; lo que puede ser un servicio se enseña.
 * Los procesos son de verdad y sólo Linux deja saber de quién son.
 */

const linux = { skip: process.platform === "linux" ? false : "sólo Linux deja leer de qué sesión es un proceso" };
const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const alive = (pid) => processIdentity(pid) !== null;
const noDocker = () => ({ code: null, stdout: "", stderr: "spawnSync docker ENOENT" });

async function home(t) {
  const directory = await mkdtemp(join(tmpdir(), "nilo-leftovers-"));
  const previous = process.env.NILO_HOME;
  process.env.NILO_HOME = join(directory, "home");
  const started = [];
  t.after(async () => {
    process.env.NILO_HOME = previous;
    // Cada uno es dueño de su grupo: con él va lo que lanzara.
    for (const pid of started) try { process.kill(process.platform === "win32" ? pid : -pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  // Un programa instalado de mentira: su nombre es el de verdad y sólo espera.
  const program = async (path, body = "setInterval(() => {}, 1000);") => {
    const file = join(directory, path);
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, `process.stdout.write("listo\\n");${body}`);
    return file;
  };
  /** Lo que un agente deja: separado, sin padre y con la marca de su sesión. */
  const leave = async (args, env = {}, { command = process.execPath } = {}) => {
    const { [SESSION_ENV]: _session, [EXTERNAL_ENV]: _run, [RUN_MARK]: _mark, ...clean } = process.env;
    const child = spawn(command, args, { cwd: directory, detached: true, stdio: ["ignore", "pipe", "inherit"], env: { ...clean, ...env } });
    started.push(child.pid);
    await new Promise((resolve) => { child.stdout.once("data", resolve); });
    return child.pid;
  };
  return { directory, program, leave };
}

const SERVER = "const s = require('node:http').createServer(() => {}); s.listen(0, '127.0.0.1');";

test("RC3: un proceso se reconoce por el programa que corre, no por quien lo interpreta", () => {
  const cases = [[["node", "/p/node_modules/vitest/vitest.mjs", "run"], ["vitest", "run"]], [["node", "/p/node_modules/.bin/jest"], ["jest"]],
    [["/usr/bin/node", "/p/node_modules/typescript/bin/tsc", "--noEmit"], ["tsc", "--noEmit"]], [["node", "/p/node_modules/@playwright/test/cli.js", "test"], ["playwright", "test"]],
    [["node (vitest 3)"], ["vitest", "3"]], [["node", "server.mjs"], ["node", "server.mjs"]], [["node", "--test"], ["node", "--test"]], [["python", "-m", "pytest"], ["python", "-m", "pytest"]]];
  for (const [argv, expected] of cases) assert.deepEqual(runningCommand(argv), expected, argv.join(" "));
});

test("RC3: de una sesión terminada se cierra la suite y se enseñan el servidor y lo que no se reconoce", linux, async (t) => {
  const data = await home(t);
  const mark = { [SESSION_ENV]: "S-FIN" };
  await openOwner({ id: "S-FIN", kind: "session", root: "/p", provider: "claude", host: null });
  const suite = await data.leave([await data.program("node_modules/vitest/vitest.mjs"), "run"], mark);
  const shell = await data.leave(["-c", `node ${await data.program("node_modules/jest/bin/jest.js")}; true`], mark, { command: "/bin/sh" });
  const server = await data.leave([await data.program("node_modules/vite/bin/vite.js", SERVER)], mark);
  const testing = await data.leave([await data.program("node_modules/mocha/bin/mocha.js", SERVER)], mark);
  const pm2 = await data.leave([await data.program("node_modules/pm2/lib/Daemon.js")], mark);
  const unmarked = await data.leave([await data.program("node_modules/ava/entrypoints/cli.mjs")]);
  const nilo = await data.leave([await data.program("node_modules/ava/entrypoints/cli.mjs")], { ...mark, [RUN_MARK]: "de-nilo" });
  await delay(300);

  const live = await leftoverProcesses();
  assert.equal(live.length, 5, "ni lo que no lleva marca ni lo que corre Nilo aparecen");
  assert.ok(live.every((entry) => !entry.closable && entry.session_state === "unknown"), "sin saber si terminó, nada se cierra");
  assert.deepEqual((await closeOrphanTests()).closed, []);

  await endOwner("S-FIN");
  const plan = await cleanLeftovers({ run: noDocker });
  assert.equal(plan.status, "DRY_RUN");
  assert.deepEqual(plan.processes.map((entry) => entry.pid).sort(), [suite, shell].sort());
  assert.ok(alive(suite), "sin --apply no cierra nada");
  const notice = await leftoversNotice();
  assert.match(notice, /Cerró 2 de prueba: .*vitest.*Siguen abiertos 3, que pueden ser un servicio: .*escucha en localhost:\d+.*Díselo al propietario/s);
  assert.deepEqual([suite, shell, server, testing, pm2, unmarked, nilo].map(alive), [false, false, true, true, true, true, true]);

  const listed = await listLeftovers({ run: noDocker });
  const entry = listed.processes.find(({ pid }) => pid === server);
  assert.ok(entry.memory_mb > 0 && entry.ports.length === 1 && entry.close === `nilo processes:clean --pid ${server} --apply`, JSON.stringify(entry));
  assert.equal(listed.unknown, undefined);
  await cleanLeftovers({ pids: [server], apply: true, run: noDocker });
  assert.deepEqual([server, pm2].map(alive), [false, true], "con --pid cierra ése y nada más");
  await assert.rejects(cleanLeftovers({ pids: [unmarked], apply: true, run: noDocker }), /PROCESS-UNKNOWN/);
});

test("RC3: una sesión termina cuando lo dice o cuando su programa ya no existe, y con él vivo no se toca nada", linux, async (t) => {
  const data = await home(t);
  const claude = join(data.directory, "claude");
  await symlink(process.execPath, claude);
  // El anfitrión: un `claude` que corre el hook por una shell y deja una suite colgando de él.
  const suite = await data.program("node_modules/vitest/vitest.mjs");
  const url = new URL("../src/core/process-owners.mjs", import.meta.url).href;
  const hook = join(data.directory, "hook.mjs");
  await writeFile(hook, `import { hostProcess } from ${JSON.stringify(url)}; process.stdout.write(JSON.stringify(hostProcess("claude")));`);
  const main = join(data.directory, "principal.cjs");
  await writeFile(main, `const { spawn, execFileSync } = require("node:child_process");
const host = execFileSync("/bin/sh", ["-c", ${JSON.stringify(`"${process.execPath}" "${hook}"; true`)}], { encoding: "utf8" });
const child = spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(suite)}, "run"], { env: { ...process.env, ${SESSION_ENV}: "S-VIVA" }, stdio: "ignore", detached: true });
process.stdout.write(JSON.stringify({ host: JSON.parse(host), suite: child.pid }) + "\\n"); setInterval(() => {}, 1000);`);
  const program = spawn(claude, [main], { stdio: ["ignore", "pipe", "inherit"], env: process.env });
  const told = JSON.parse(await new Promise((resolve) => { program.stdout.once("data", resolve); }));
  t.after(() => { try { process.kill(told.suite, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; } });
  assert.deepEqual(told.host, { pid: program.pid, identity: processIdentity(program.pid) }, "el padre del hook, saltando la shell");
  assert.equal(hostProcess("codex"), null, "sin reconocerlo, no inventa");
  await openOwner({ id: "S-VIVA", kind: "session", root: "/p", provider: "claude", host: told.host });
  await delay(200);
  assert.deepEqual((await leftoverProcesses()).map((entry) => [entry.session_state, entry.closable, entry.why]), [["live", false, "su sesión sigue abierta"]]);
  await assert.rejects(cleanLeftovers({ pids: [told.suite], apply: true, run: noDocker }), /PROCESS-SESSION-LIVE/);
  await endOwner("S-VIVA");
  assert.deepEqual((await leftoverProcesses()).map((entry) => [entry.session_state, entry.closable, entry.why]), [["ended", false, "su programa sigue abierto"]], "con /clear la tarea puede seguir en uso");
  await openOwner({ id: "S-VIVA", kind: "session", root: "/p", provider: "claude", host: told.host });
  program.kill("SIGKILL");
  await new Promise((resolve) => { program.once("exit", resolve); });
  assert.equal((await readOwners()).get("S-VIVA").state, "ended", "murió sin decirlo");
  assert.equal((await closeOrphanTests()).closed.length, 1);
  assert.equal(alive(told.suite), false);
});

test("RC3: lo que dejó un run de otra IA es del run, no de la sesión que lo lanzó", linux, async (t) => {
  const data = await home(t);
  const own = { pid: process.pid, identity: processIdentity(process.pid) };
  await openOwner({ id: "S-MADRE", kind: "session", root: "/p", provider: "claude", host: own });
  await openOwner({ id: "EXT-1", kind: "run", root: "/p", provider: "codex", host: own });
  await endOwner("S-MADRE");
  const pid = await data.leave(["-c", `node ${await data.program("node_modules/vitest/vitest.mjs")} run & wait`], { [SESSION_ENV]: "S-MADRE", [EXTERNAL_ENV]: "EXT-1" }, { command: "/bin/sh" });
  assert.equal((await closeOrphanTests()).closed.length, 0, "la sesión terminó, el run no");
  await endOwner("EXT-1");
  const [entry] = await leftoverProcesses();
  assert.deepEqual([entry.pid, entry.session], [pid, "EXT-1"]);
});

test("RC3: sólo se borra un contenedor de prueba con etiqueta y sesión terminada, y nunca un volumen", async (t) => {
  await home(t);
  await openOwner({ id: "S-FIN", kind: "session", root: "/p", provider: "claude", host: null });
  await endOwner("S-FIN");
  const calls = [];
  const run = (command, args) => {
    calls.push([command, ...args].join(" "));
    return { code: 0, stderr: "", stdout: args[0] === "ps" ? "a1\tprueba\tUp 2 days\tS-FIN\nb2\tproduccion\tUp 9 days\t\nc3\totra\tExited (0)\tS-NADIE\n" : "" };
  };
  const listed = await listLeftovers({ run });
  assert.deepEqual([listed.containers.map((entry) => [entry.name, entry.closable]), listed.other_containers], [[["prueba", true], ["otra", false]], 1]);
  if (process.platform !== "linux") assert.match(listed.unknown[0], /de qué sesión es un proceso/);
  assert.equal((await cleanLeftovers({ run })).containers[0].name, "prueba");
  const done = await cleanLeftovers({ apply: true, run });
  assert.equal(done.status, "APPLIED");
  assert.deepEqual(calls.filter((call) => !call.startsWith("docker ps")), ["docker rm -f a1"]);
  const broken = await cleanLeftovers({ apply: true, run: () => ({ code: 1, stdout: "", stderr: "Cannot connect to the Docker daemon" }) });
  assert.deepEqual([broken.status, broken.problems], ["PARTIAL", ["no se pudieron mirar los contenedores: Cannot connect to the Docker daemon"]]);
});

test("RC3: abrir una sesión la apunta con quien la lleva, y cerrarla lo dice y deja el cierre a otro proceso", async (t) => {
  const data = await home(t);
  const root = join(data.directory, "proyecto");
  await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Sobras", scm: "none" }));
  await sessionHook({ project: root, host: "claude", input: { hook_event_name: "SessionStart", session_id: "S-1" } });
  assert.deepEqual([(await readOwners()).get("S-1").kind, (await readOwners()).get("S-1").ended_at], ["session", null]);
  const launched = [];
  await autonomyHook({ project: root, input: { hook_event_name: "SessionEnd", session_id: "S-1" }, detach: async (args) => { launched.push(args.join(" ")); } });
  assert.equal((await readOwners()).get("S-1").state, "ended");
  assert.deepEqual(launched, process.platform === "linux" ? ["processes:clean --session-id S-1 --apply"] : []);
  await sessionHook({ project: root, host: "claude", input: { hook_event_name: "SessionStart", session_id: "S-1", source: "resume" } });
  assert.equal((await readOwners()).get("S-1").ended_at, null, "reanudarla la vuelve a abrir");
});
