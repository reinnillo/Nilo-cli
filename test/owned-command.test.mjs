import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { TREE_PREFIX, abandonedWork, runOwned } from "#core/owned-command";
import { processIdentity, windowsFamily } from "#core/process-table";
import { runShell } from "#execution/deploy";

/**
 * RC1 (1.8.0): un comando que Nilo lanza tiene dueño. Su resultado es el suyo en
 * cuanto termina, no deja nada en marcha termine como termine, y si Nilo muere lo
 * cierra la siguiente orden. Los procesos son de verdad: es el sistema el que
 * hereda salidas, separa grupos y reutiliza números.
 */

const windows = process.platform === "win32";
const alive = (pid) => { try { process.kill(pid, 0); return processIdentity(pid) !== null || windows; } catch { return false; } };
const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
async function until(check, what, ms = 15_000) {
  for (const end = Date.now() + ms; Date.now() < end; await delay(50)) if (await check()) return;
  assert.fail(`no pasó a tiempo: ${what}`);
}

async function bench(t) {
  const directory = await mkdtemp(join(tmpdir(), "nilo-owned-"));
  const spawned = [];
  t.after(async () => {
    for (const pid of spawned) if (alive(pid)) process.kill(pid, "SIGKILL");
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const previous = process.env.NILO_HOME;
  process.env.NILO_HOME = join(directory, "home");
  t.after(() => { process.env.NILO_HOME = previous; });
  const pidFile = join(directory, "hijo.pid");
  // Un comando que arranca un hijo, apunta su pid y después hace `then`.
  const script = async (name, { inherit = false, detached = true, then = "process.exit(0)" } = {}) => {
    const path = join(directory, `${name}.mjs`);
    await writeFile(path, `import { spawn } from "node:child_process"; import { writeFileSync } from "node:fs";
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: ${detached}, windowsHide: true, stdio: ${inherit ? '["ignore", "inherit", "inherit"]' : '"ignore"'} });
child.unref(); writeFileSync(${JSON.stringify(pidFile)}, String(child.pid)); console.log("lista"); ${then};\n`);
    return path;
  };
  const child = async () => { await until(() => existsSync(pidFile), "el hijo arrancó"); const pid = Number(await readFile(pidFile, "utf8")); spawned.push(pid); return pid; };
  return { directory, script, child, home: process.env.NILO_HOME, own: (pid) => spawned.push(pid),
    records: () => readdir(join(process.env.NILO_HOME, "processes")).catch(() => []) };
}

test("RC1: un comando que termina bien vuelve en cuanto termina, y lo que dejó en marcha se cierra", async (t) => {
  for (const inherit of [false, true]) {
    const data = await bench(t);
    const path = await data.script("deja-algo", { inherit });
    const started = Date.now();
    const result = await runOwned({ command: process.execPath, args: [path], cwd: data.directory, timeoutMs: 60_000 });
    const pid = await data.child();
    assert.equal(result.code, 0);
    assert.equal(result.stdout.trim(), "lista");
    assert.deepEqual(result.closed.map((entry) => entry.pid), [pid]);
    await until(() => !alive(pid), "el hijo se cerró");
    assert.ok(Date.now() - started < 20_000, "no espera a la salida heredada");
    assert.deepEqual(await data.records(), [], "sin ficha: no queda nada suyo");
    assert.equal(result.problems, undefined);
  }
});

test("RC1: al vencer el tiempo se cierran el comando y lo que lanzó, también por el shell", async (t) => {
  const data = await bench(t);
  const path = await data.script("colgada", { detached: false, inherit: true, then: "setInterval(() => {}, 1000)" });
  const result = await runOwned({ command: process.execPath, args: [path], cwd: data.directory, timeoutMs: 1_500 });
  const pid = await data.child();
  assert.equal(result.timedOut, true);
  assert.equal(result.stdout.trim(), "lista", "lo que dijo hasta entonces se conserva");
  await until(() => !alive(pid), "el hijo se cerró");

  await rm(join(data.directory, "hijo.pid"));
  const shell = await runShell(`"${process.execPath}" "${path}"`, { cwd: data.directory, timeoutMs: 2_500 });
  const other = await data.child();
  assert.equal(shell.exit_code, -1);
  assert.match(shell.output, /lista[\s\S]*timeout tras 2500 ms/);
  await until(() => !alive(other), "lo que lanzó el shell se cerró");
});

test("RC1: un despliegue deja en marcha lo que arrancó, y su salida queda en un fichero", async (t) => {
  const data = await bench(t);
  const path = await data.script("despliega", { inherit: true });
  const logFile = join(data.directory, "deploy", "uno.log");
  const result = await runShell(`"${process.execPath}" "${path}"`, { cwd: data.directory, timeoutMs: 60_000, keep: true, logFile });
  const pid = await data.child();
  assert.equal(result.exit_code, 0);
  assert.match(result.output, /lista/);
  await delay(500);
  assert.equal(alive(pid), true, "el servicio sigue");
  assert.deepEqual(await data.records(), []);
});

test("OF1: al parar un comando se cierra con todo lo suyo, aunque lo que deje en marcha fuera a quedarse", async (t) => {
  const data = await bench(t);
  const path = await data.script("parado", { then: "setInterval(() => {}, 1000)" });
  const stop = new AbortController();
  const running = runOwned({ command: process.execPath, args: [path], cwd: data.directory, timeoutMs: 60_000, keep: true, logFile: join(data.directory, "salida.log"), signal: stop.signal });
  const pid = await data.child();
  stop.abort();
  const result = await running;
  assert.deepEqual([result.aborted, result.timedOut], [true, false]);
  await until(() => !alive(pid), "su hijo se cerró");
  const late = await runOwned({ command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], cwd: data.directory, timeoutMs: 60_000, signal: stop.signal });
  assert.equal(late.aborted, true, "parado antes de empezar tampoco sigue");
});

test("RC1: lo que no arranca lo dice, y no toca nada ajeno con el mismo nombre", async (t) => {
  const data = await bench(t);
  const foreign = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", detached: true, windowsHide: true });
  foreign.unref(); data.own(foreign.pid);
  const missing = await runOwned({ command: join(data.directory, "no-existe"), cwd: data.directory, timeoutMs: 5_000 });
  assert.equal(missing.started, false);
  assert.match(missing.error, /ENOENT/);
  assert.equal((await runOwned({ command: process.execPath, args: ["-e", "process.exit(3)"], cwd: data.directory, timeoutMs: 20_000 })).code, 3);
  assert.equal(alive(foreign.pid), true);
});

const RUNNER = `import { runOwned, ownTree } from ${JSON.stringify(pathToFileURL(fileURLToPath(new URL("../src/core/owned-command.mjs", import.meta.url))).href)};
const [, , mode, script, tree] = process.argv;
if (mode === "corre") {
  if (tree) await ownTree({ root: null, tree, release: async () => {} });
  await runOwned({ command: process.execPath, args: [script], cwd: process.cwd(), timeoutMs: 60_000, tree });
} else console.log(JSON.stringify(await runOwned({ command: process.execPath, args: ["-e", "0"], cwd: process.cwd(), timeoutMs: 60_000 })));\n`;

test("RC1: si Nilo muere sin poder cerrar, la siguiente orden cierra el comando y quita su árbol sin seguir los enlaces", async (t) => {
  const data = await bench(t);
  const runner = join(data.directory, "nilo.mjs");
  await writeFile(runner, RUNNER);
  const dependencies = join(data.directory, "dependencias");
  await mkdir(join(dependencies, "paquete"), { recursive: true });
  await writeFile(join(dependencies, "paquete", "index.js"), "1");
  const tree = await mkdtemp(join(tmpdir(), TREE_PREFIX));
  t.after(() => rm(tree, { recursive: true, force: true }));
  await mkdir(join(tree, "tree", "src"), { recursive: true });
  await symlink(dependencies, join(tree, "tree", "node_modules"), "junction");
  const path = await data.script("larga", { detached: true, then: "setInterval(() => {}, 1000)" });
  // En Windows el comando muere con Nilo; lo que separó se reconoce porque nombra el árbol.
  const nilo = spawn(process.execPath, [runner, "corre", path, tree], { cwd: data.directory, stdio: "ignore", env: process.env });
  const pid = await data.child();
  await until(async () => (await data.records()).length === 2, "hay una ficha del comando y otra del árbol");
  nilo.kill("SIGKILL");
  await new Promise((resolve) => { nilo.once("close", resolve); });

  const found = await abandonedWork();
  assert.equal(found.commands.length, 1);
  assert.deepEqual(found.trees.filter((entry) => entry === tree), [tree]);
  const next = spawn(process.execPath, [runner, "siguiente"], { cwd: data.directory, stdio: ["ignore", "pipe", "inherit"], env: process.env });
  await new Promise((resolve) => { next.once("close", resolve); });
  assert.equal(existsSync(tree), false, "el árbol se quitó");
  assert.equal(await readFile(join(dependencies, "paquete", "index.js"), "utf8"), "1", "lo enlazado sigue entero");
  assert.deepEqual(await data.records(), []);
  if (!windows) await until(() => !alive(pid), "lo que dejó el comando se cerró");
});

test("RC1: una ficha cuyo número tiene hoy otro proceso no lo cierra", async (t) => {
  const data = await bench(t);
  const foreign = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", detached: true, windowsHide: true });
  foreign.unref(); data.own(foreign.pid);
  await mkdir(join(data.home, "processes"), { recursive: true });
  const gone = spawn(process.execPath, ["-e", "0"], { stdio: "ignore" });
  await new Promise((resolve) => { gone.once("close", resolve); });
  await writeFile(join(data.home, "processes", "vieja.json"), JSON.stringify({ kind: "command", mark: "0".repeat(32), root: null, tree: null, program: "node",
    owner: { pid: gone.pid, identity: "otro arranque:1", started_at: 1 }, child: { pid: foreign.pid, identity: "otro arranque:1", started_at: 1 }, expires_at: 1 }));
  const runner = join(data.directory, "nilo.mjs");
  await writeFile(runner, RUNNER);
  const next = spawn(process.execPath, [runner, "siguiente"], { cwd: data.directory, stdio: "ignore", env: process.env });
  await new Promise((resolve) => { next.once("close", resolve); });
  assert.equal(alive(foreign.pid), true);
  assert.deepEqual(await data.records(), []);
});

test("RC1: una señal que mata a Nilo cierra antes el comando", { skip: windows && "Windows no manda señales entre procesos" }, async (t) => {
  const data = await bench(t);
  const runner = join(data.directory, "nilo.mjs");
  await writeFile(runner, RUNNER);
  const nilo = spawn(process.execPath, [runner, "corre", await data.script("larga", { then: "setInterval(() => {}, 1000)" })], { cwd: data.directory, stdio: "ignore", env: process.env });
  const pid = await data.child();
  await until(async () => (await data.records()).length === 1, "hay ficha");
  nilo.kill("SIGTERM");
  assert.equal(await new Promise((resolve) => { nilo.once("close", resolve); }), 143);
  assert.equal(alive(pid), false);
  assert.deepEqual(await data.records(), []);
});

test("RC1: en Windows sólo es suyo lo que arrancó su pid mientras lo tenía, y lo que éste arrancó", () => {
  const entry = (pid, ppid, start, name = "node.exe", command = "") => ({ pid, ppid, start, name, command });
  const processes = [entry(10, 1, 1_000_000), entry(11, 10, 1_005_000), entry(12, 11, 1_006_000), entry(13, 10, 900_000), entry(14, 10, 1_100_000), entry(15, 10, 1_005_000, "conhost.exe"),
    entry(16, 99, 1_004_000, "node.exe", "node C:/T/nilo-block-abc123/tree/server.js"), entry(17, 11, 1_000_000)];
  const pids = (options) => windowsFamily(processes, { pid: 10, from: 1_000_000, to: 1_010_000, ...options }).map(({ pid }) => pid);
  assert.deepEqual(pids(), [11, 12], "ni lo anterior, ni lo de quien recibió después el número, ni la consola");
  assert.deepEqual(pids({ tree: "C:\\T\\nilo-block-abc123\\tree" }), [11, 16, 12]);
});

test("AM3: la salida entera se conserva si se pide, en orden, y pasado su tope quedan principio y final por líneas", async (t) => {
  const data = await bench(t);
  const path = join(data.directory, "habla.mjs");
  await writeFile(path, `console.log("✖ la que falla: precio con IVA");
for (let index = 0; index < 20000; index += 1) console.log("línea " + index);
console.error("fin");\n`);
  const run = (whole) => runOwned({ command: process.execPath, args: [path], cwd: data.directory, timeoutMs: 60_000, whole });
  const [entire, cut, plain] = await Promise.all([run(8 * 1024 * 1024), run(10_000), run(0)]);
  assert.doesNotMatch(entire.output, /la que falla/, "el final solo no la lleva: es el caso del reporte");
  assert.match(entire.whole, /^✖ la que falla: precio con IVA\r?\nlínea 0\r?\n/);
  assert.equal(entire.whole.split("\n").filter((line) => line.startsWith("línea ")).length, 20_000);
  const lines = cut.whole.trimEnd().split("\n");
  assert.ok(cut.whole.length < 90_000, "el tope manda");
  assert.match(lines[0], /la que falla/);
  assert.equal(lines.filter((line) => /^\[Nilo no guardó \d+ caracteres de en medio\]$/.test(line)).length, 1);
  for (const line of lines) assert.match(line.trimEnd(), /^(✖ la que falla: precio con IVA|línea \d+|fin|\[Nilo no guardó .*\])$/, "ninguna línea a medias");
  assert.equal(plain.whole, undefined);
});
