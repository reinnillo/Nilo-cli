import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { admission, admissionCapacity, limitsProblems } from "#agents/admission";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { heavyTasks, machineMemory, memoryRefusal, minFreeMemoryMb, takeTurn } from "#core/machine-load";
import { RUN_MARK } from "#core/process-table";
import { harnessPaths, resolveProject } from "#core/paths";
import { lightCommand } from "#execution/command-kind";
import { runProjectCommand } from "#execution/execution";
import { doctor } from "#validation/doctor";

/**
 * RC2 (1.8.0): antes de empezar otro agente u otra suite, Nilo mira la memoria de
 * la máquina y lo pesado que ya corre en ella, de cualquier proyecto. La memoria
 * es simulada (`NILO_FREE_MEMORY_MB`); los procesos que se esperan, de verdad.
 */

const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
async function until(check, what, ms = 20_000) {
  for (const end = Date.now() + ms; Date.now() < end; await delay(50)) if (await check()) return;
  assert.fail(`no pasó a tiempo: ${what}`);
}

async function machine(t, freeMb) {
  const directory = await mkdtemp(join(tmpdir(), "nilo-machine-"));
  const previous = { home: process.env.NILO_HOME, free: process.env.NILO_FREE_MEMORY_MB };
  process.env.NILO_HOME = join(directory, "home");
  process.env.NILO_FREE_MEMORY_MB = String(freeMb);
  t.after(async () => {
    process.env.NILO_HOME = previous.home; process.env.NILO_FREE_MEMORY_MB = previous.free;
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const project = async (name) => {
    const created = join(directory, name);
    await (await import("node:fs/promises")).mkdir(created);
    await applyInstallPlan(await buildInstallPlan({ project: created, name, scm: "none" }));
    return resolveProject(created);
  };
  return { directory, project, log: async () => (await readFile(join(process.env.NILO_HOME, "machine-load.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line)) };
}

test("RC2: el mínimo es 1 GB, menos en una máquina pequeña, y con 0 no hay mínimo", () => {
  const GB = 1024 ** 3;
  assert.deepEqual([minFreeMemoryMb(undefined, 16 * GB), minFreeMemoryMb(undefined, 4 * GB), minFreeMemoryMb(300, 16 * GB), minFreeMemoryMb(0, 16 * GB)], [1024, 512, 300, 0]);
  assert.deepEqual(limitsProblems({ min_free_memory_mb: 0, unattended_batch: 1 }), []);
  assert.match(limitsProblems({ min_free_memory_mb: -1 }).join(), /min_free_memory_mb/);
  const memory = { free_mb: 1500, decides: true };
  const now = Date.now();
  const old = { running_at: now - 60_000 }; const fresh = { running_at: now - 1_000 };
  assert.equal(memoryRefusal({ memory, minimum: 1024, running: [old], now }), null, "sobra memoria");
  assert.match(memoryRefusal({ memory, minimum: 1024, running: [fresh], now }), /1 tareas recién empezadas/, "la que acaba de empezar aún no ha ocupado la suya");
  assert.match(memoryRefusal({ memory: { free_mb: 900, decides: true }, minimum: 1024, running: [old], now }), /quedan 900 MB/);
  assert.equal(memoryRefusal({ memory: { free_mb: 10, decides: true }, minimum: 1024, running: [], now }), null, "sin otra en marcha, siempre entra una");
  assert.equal(memoryRefusal({ memory: { free_mb: 10, decides: false }, minimum: 1024, running: [old], now }), null, "donde no se sabe medir, no decide");
  assert.equal(machineMemory({ NILO_FREE_MEMORY_MB: "77" }).free_mb, 77);
  assert.ok(machineMemory({}).free_mb > 0);
});

test("RC2: con poca memoria, la suite de otro proyecto espera su turno, lo dice, y entra cuando la primera acaba", async (t) => {
  const data = await machine(t, 100);
  const [one, two] = [await data.project("uno"), await data.project("dos")];
  const marker = join(data.directory, "suelta");
  await writeFile(join(one, "espera.mjs"), `import { existsSync, writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(join(data.directory, "corriendo"))}, ""); const t = setInterval(() => { if (existsSync(${JSON.stringify(marker)})) { clearInterval(t); } }, 50);`);
  await writeFile(join(two, "corta.mjs"), "console.log('dos')");
  const first = runProjectCommand(one, { id: "uno", command: "node espera.mjs", tree: one });
  await until(() => existsSync(join(data.directory, "corriendo")), "la primera corre");
  const told = [];
  const write = process.stderr.write;
  process.stderr.write = function captured(text, ...rest) { told.push(String(text)); return write.call(this, text, ...rest); };
  t.after(() => { process.stderr.write = write; });
  let finished = false;
  const second = runProjectCommand(two, { id: "dos", command: "node corta.mjs", tree: two }).then((result) => { finished = true; return result; });
  await until(() => told.some((text) => text.startsWith("NILO-WAITING")), "la segunda dice que espera");
  assert.match(told.join(""), /NILO-WAITING: node corta\.mjs espera su turno desde las .*quedan 100 MB.*En marcha: node espera\.mjs de .*uno/);
  await delay(1_500);
  assert.equal(finished, false);
  const { checks } = await doctor(two);
  assert.match(checks.find((check) => check.id === "machine").detail, /quedan 100 de .*En marcha: node espera\.mjs.*1 esperan su turno/);
  await writeFile(marker, "");
  assert.equal((await first).exit_code, 0);
  const result = await second;
  assert.equal(result.stdout.trim(), "dos");
  assert.ok(result.waited_ms >= 1_000, "el resultado dice cuánto esperó, y esperar no cuenta como tardar");
  assert.deepEqual(await heavyTasks(), { running: [], waiting: [] });
  assert.deepEqual((await data.log()).map((entry) => [entry.event, entry.program]), [["start", "node espera.mjs"], ["end", "node espera.mjs"], ["start", "node corta.mjs"], ["end", "node corta.mjs"]]);
});

test("RC2: el turno de un Nilo que murió no se hereda, y la suite que lanza otra suite no se espera a sí misma", async (t) => {
  const data = await machine(t, 100);
  const url = new URL("../src/core/machine-load.mjs", import.meta.url).href;
  const script = join(data.directory, "toma.mjs");
  await writeFile(script, `import { takeTurn } from ${JSON.stringify(url)}; await takeTurn({ program: "muerta", minimum: 1024 }); console.log("mia"); setInterval(() => {}, 1000);`);
  const holder = spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "inherit"], env: process.env });
  await new Promise((resolve) => { holder.stdout.once("data", resolve); });
  let entered = null;
  const waiting = takeTurn({ program: "viva", minimum: 1024, tell: () => {}, pollMs: 50 }).then((turn) => { entered = turn; return turn; });
  await delay(600);
  assert.equal(entered, null, "con la otra viva, espera");
  holder.kill("SIGKILL");
  await until(() => entered, "entra al morir la otra");
  const inner = await takeTurn({ program: "de dentro", minimum: 1024, env: { ...process.env, [RUN_MARK]: `otra,${entered.mark}` }, pollMs: 50, tell: () => assert.fail("no espera a quien la contiene") });
  await inner.release();
  await (await waiting).release();
});

test("RC2: sin memoria no se admite otro agente mientras haya algo de Nilo en marcha, y sin nada entra uno", async (t) => {
  const data = await machine(t, 100);
  const root = await data.project("admision");
  const ask = async (options = {}) => admission(await admissionCapacity(root), { provider: "claude", model: "opus", ...options });
  assert.equal((await ask()).admitted, true, "sin nada en marcha siempre cabe uno");
  assert.deepEqual([(await ask({ reserved: 1 })).cap, (await ask({ kind: "external-run", provider: "codex", reserved: { subagents: 1, heavy: 0, external: 0 } })).cap], ["memory", "memory"], "el segundo del mismo lote ya no");
  const turn = await takeTurn({ program: "codex (developer)", work: "agent", root: "otro", wait: false });
  const refused = await ask();
  assert.equal(refused.cap, "memory");
  assert.match(refused.why, /quedan 100 MB.*min_free_memory_mb.*codex \(developer\) de otro/);
  // Una suite no espera a un agente: puede ser el que la pidió.
  const suite = await takeTurn({ program: "suite", minimum: 1024, tell: () => assert.fail("no espera a un agente") });
  await suite.release(); await turn.release();

  const path = harnessPaths(root).config;
  const config = JSON.parse(await readFile(path, "utf8"));
  await writeFile(path, JSON.stringify({ ...config, agent_runtime: { ...config.agent_runtime, limits: { min_free_memory_mb: 0 } } }));
  assert.equal((await ask({ reserved: 1 })).admitted, true, "con 0 no hay mínimo");
});

test("RC2: un linter y una versión no piden turno; lo que Nilo no reconoce, sí", async () => {
  const cwd = process.cwd();
  assert.equal(await lightCommand(["eslint", "."], cwd), true);
  assert.equal(await lightCommand(["node", "--version"], cwd), true);
  for (const argv of [["vitest", "run"], ["vite", "build"], ["bash", "todo.sh"], ["node", "--test"]]) assert.equal(await lightCommand(argv, cwd), false, argv.join(" "));
});
