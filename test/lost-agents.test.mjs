import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeLostUnattended } from "#autonomy/unattended";
import { readUnattended, writeUnattended } from "#autonomy/unattended-store";
import { closeLostAgents } from "#core/lost-agents";
import { agentProgram, pidExists, processIdentity } from "#core/process-table";
import { agentProcesses, agentTrees } from "#execution/agent-processes";
import { cleanLeftovers, leftoversNotice, listLeftovers } from "#execution/leftovers";
import { applyInstallPlan, buildInstallPlan } from "#install/install";

/**
 * AG1 (1.8.0): un agente que lanzó Nilo y perdió a su supervisor se cierra; con el
 * supervisor vivo, o sin poder probar que es el mismo proceso, no se toca. Los
 * procesos son de verdad, en Windows y en Linux.
 */

const windows = process.platform === "win32";
const unproven = { skip: windows || process.platform === "linux" ? false : "en macOS no está comprobado" };
const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const alive = (pid) => (process.platform === "linux" ? processIdentity(pid) !== null : pidExists(pid));
const noDocker = () => ({ code: null, stdout: "", stderr: "spawnSync docker ENOENT" });
const url = (path) => JSON.stringify(new URL(`../src/${path}`, import.meta.url).href);

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "nilo-huerfanos-"));
  const previous = process.env.NILO_HOME;
  process.env.NILO_HOME = join(directory, "home");
  const started = new Set();
  t.after(async () => {
    process.env.NILO_HOME = previous;
    for (const pid of started) try { process.kill(pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const agent = join(directory, "agente.mjs");
  await writeFile(agent, "process.stdout.write(process.pid + '\\n'); setInterval(() => {}, 1000);");
  const supervisor = join(directory, "supervisor.mjs");
  await writeFile(supervisor, `import { spawn } from "node:child_process"; import { superviseProcess } from ${url("core/processes.mjs")};
// Como runCli: en Windows, desde una shell.
const windows = process.platform === "win32"; const stdio = ["ignore", "inherit", "ignore"];
const child = windows ? spawn(${JSON.stringify(`"${process.execPath}" "${agent}"`)}, { shell: true, stdio, windowsHide: true }) : spawn(process.execPath, [${JSON.stringify(agent)}], { detached: true, stdio });
const supervisor = superviseProcess({ [process.argv[2]]: process.argv[3], provider: "codex" }, { root: ${JSON.stringify(directory)}, persist: async () => {} });
supervisor.attach(child); setInterval(() => {}, 1000);`);
  const cards = async () => (await readdir(join(process.env.NILO_HOME, "processes")).catch(() => [])).filter((name) => name.startsWith("agent-"));
  /** Un supervisor de verdad con su agente; `die` lo mata en seco, sin que pueda cerrar nada. */
  const supervised = async (id, key = "run_id") => {
    const child = spawn(process.execPath, [supervisor, key, id], { stdio: ["ignore", "pipe", "inherit"], env: process.env });
    const pid = Number(String(await new Promise((resolve) => { child.stdout.once("data", resolve); })).trim());
    started.add(child.pid); started.add(pid);
    while (!(await cards()).length) await delay(50);
    return { pid, async die() { const gone = new Promise((resolve) => { child.once("exit", resolve); }); child.kill("SIGKILL"); await gone; } };
  };
  return { directory, cards, supervised };
}

test("AG1: muerto su supervisor, el agente se cierra; con él vivo no se toca", unproven, async (t) => {
  const data = await fixture(t);
  const run = await data.supervised("ext-a-abc123");
  assert.deepEqual((await closeLostAgents({ run: "ext-a-abc123" })).map(({ outcome }) => outcome), ["supervised"]);
  assert.deepEqual(await closeLostAgents(), []);
  assert.equal(alive(run.pid), true);
  await run.die();
  assert.equal(alive(run.pid), true, "nadie lo cerró todavía");
  const listed = await listLeftovers({ run: noDocker });
  assert.equal(listed.status, "PASS");
  assert.deepEqual((await cleanLeftovers({ run: noDocker })).status, "DRY_RUN");
  assert.equal(alive(run.pid), true, "mirar no cierra");
  assert.match(await leftoversNotice(), /^Nilo cerró 1 agente que había perdido a quien lo lanzó y seguía gastando memoria: codex \(ext-a-abc123\)\./);
  assert.equal(alive(run.pid), false);
  // Lo cerró otro: su run lo sabrá al leerse, una vez.
  assert.deepEqual((await closeLostAgents({ run: "ext-a-abc123" })).map(({ outcome }) => outcome), ["closed"]);
  assert.deepEqual(await data.cards(), []);
});

test("AG1: un número reutilizado por otro programa no se cierra", unproven, async (t) => {
  const data = await fixture(t);
  const run = await data.supervised("ext-b-abc123");
  await run.die();
  const [name] = await data.cards();
  const path = join(process.env.NILO_HOME, "processes", name);
  const card = JSON.parse(await readFile(path, "utf8"));
  // El mismo número, pero de quien arrancó a otra hora.
  await writeFile(path, JSON.stringify({ ...card, child: { ...card.child, identity: card.child.identity && "otro-arranque:1", started_at: card.child.started_at - 3_600_000 } }));
  assert.deepEqual((await closeLostAgents({ run: "ext-b-abc123" })).map(({ outcome }) => outcome), ["gone"]);
  assert.equal(alive(run.pid), true);
});

test("AG1: la sesión desatendida que perdió a su supervisor queda cortada y suelta lo suyo", unproven, async (t) => {
  const data = await fixture(t);
  const created = join(data.directory, "proyecto");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Huérfanos" }));
  const id = "una-prueba-abcdef";
  const late = new Date(Date.now() - 3_600_000).toISOString();
  const run = await data.supervised(id, "session_id");
  await writeUnattended(created, { schema_version: "1.0.0", session_id: id, status: "RUNNING", started_at: late, heartbeat_at: late, child_pid: run.pid });
  assert.deepEqual(await closeLostUnattended(created), [], "un latido parado no prueba que muriera");
  assert.equal(alive(run.pid), true);
  await run.die();
  assert.deepEqual(await closeLostUnattended(created), [id]);
  assert.equal(alive(run.pid), false);
  const { status, interrupted } = await readUnattended(created, id);
  assert.deepEqual([status, interrupted.by, interrupted.agent], ["INTERRUPTED", "heartbeat", "closed"]);
  assert.deepEqual(await closeLostUnattended(created), []);
});

test("AG1: un agente se reconoce por su programa, y lo que cuelga de él no sale aparte", () => {
  const cases = [[{ name: "claude", argv: ["claude"] }, "claude"], [{ name: "node", argv: ["node", "/x/@anthropic-ai/claude-code/cli.js"] }, "claude"], [{ name: "claude.exe", argv: ["C:\\Users\\u\\.local\\bin\\claude.exe"] }, "claude"],
    [{ name: "codex.exe", argv: ["codex.exe"] }, "codex"], [{ name: "node.exe", argv: ["node", "C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js", "app-server"] }, "codex"],
    [{ name: "claude.exe", argv: ["C:\\Users\\u\\AppData\\Local\\AnthropicClaude\\app-1.2\\claude.exe"] }, null], [{ name: "ChatGPT.exe", argv: ["ChatGPT.exe"] }, null],
    [{ name: "node", argv: ["node", "servidor.mjs", "codex"] }, null], [{ name: "claude-reporte", argv: ["claude-reporte"] }, null], [{ name: "sh" }, null]];
  for (const [entry, expected] of cases) assert.equal(agentProgram(entry), expected, JSON.stringify(entry));
  const trees = agentTrees([{ pid: 10, ppid: 1, name: "node", argv: ["node", "/x/@openai/codex/bin/codex.js"], start: 1 }, { pid: 11, ppid: 10, name: "codex", argv: ["codex"], start: 2 },
    { pid: 12, ppid: 11, name: "sh", argv: ["sh"], start: 3 }, { pid: 20, ppid: 12, name: "claude", argv: ["claude"], start: 1 }]);
  assert.deepEqual(trees.map(({ pid, members }) => [pid, members.map((entry) => entry.pid)]), [[10, [10, 11, 12]], [20, [20]]], "un padre que empezó después que su hijo es otro con su número");
});

test("AG1: la sesión del propietario y el servicio de Codex se enseñan con su orden y nunca se cierran solos", async (t) => {
  await fixture(t);
  const env = {};
  const list = async () => [{ pid: 2 ** 22 + 10, ppid: 1, name: "claude", argv: ["claude"], env, age_seconds: 90_000, start: 1, memory_mb: 300 },
    { pid: 2 ** 22 + 20, ppid: 1, name: "codex", argv: ["codex", "app-server"], env, age_seconds: 60, start: 1, memory_mb: 80 },
    { pid: 2 ** 22 + 30, ppid: 1, name: "codex", argv: ["codex", "exec"], env: { NILO_EXTERNAL_RUN: "ext-viejo-abc123" }, age_seconds: 60, start: 1, memory_mb: 80 },
    { pid: 2 ** 22 + 40, ppid: 1, name: "claude", argv: ["claude"], env, age_seconds: 60, start: 1, memory_mb: 10 }];
  const found = await agentProcesses({ list, self: 2 ** 22 + 40 });
  assert.ok(found.every((entry) => !entry.closable));
  const [mine, service, old, asking] = found;
  assert.match(mine.why, /no lo lanzó Nilo; quien lo abrió ya no está\. No se puede saber si alguien lo usa/);
  assert.equal(mine.age_minutes, 1500);
  assert.equal(mine.close, `nilo processes:clean --pid ${mine.pid} --apply`);
  assert.equal(service.service, true); assert.match(service.why, /servicio de fondo de Codex/);
  assert.equal(old.launched_by, "nilo"); assert.match(old.why, /no consta quién lo lleva/);
  assert.deepEqual([asking.why, asking.close], ["es el que está preguntando", undefined]);
});

test("AG1: con --pid se cierra el agente que se diga, con lo suyo, y ningún otro", unproven, async (t) => {
  const data = await fixture(t);
  // Un paquete de Codex de mentira: se reconoce por su ruta, y sólo espera.
  const program = join(data.directory, "node_modules", "@openai", "codex", "bin", "codex.js");
  await mkdir(join(program, ".."), { recursive: true });
  await writeFile(program, `require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }).once("spawn", function () { process.stdout.write(this.pid + "\\n"); }); setInterval(() => {}, 1000);`);
  const open = async () => {
    const child = spawn(process.execPath, [program], { stdio: ["ignore", "pipe", "inherit"] });
    const inner = Number(String(await new Promise((resolve) => { child.stdout.once("data", resolve); })).trim());
    t.after(() => { for (const pid of [child.pid, inner]) try { process.kill(pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; } });
    return { pid: child.pid, inner };
  };
  const [one, other] = [await open(), await open()];
  const listed = (await listLeftovers({ run: noDocker })).agents.filter(({ pid }) => [one.pid, other.pid].includes(pid));
  // Si la propia prueba corre dentro de un agente, cuelgan de él y no salen aparte.
  if (!listed.length) { t.skip("esta prueba corre dentro de un agente"); return; }
  assert.equal(listed.length, 2);
  assert.ok(listed.every((entry) => entry.processes === 2 && entry.memory_mb > 0 && entry.tree === undefined));
  await cleanLeftovers({ pids: [one.pid], apply: true, run: noDocker });
  assert.deepEqual([one.pid, one.inner, other.pid, other.inner].map(alive), [false, false, true, true]);
});
