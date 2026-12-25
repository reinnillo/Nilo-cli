import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { exists, resolveProject } from "#core/paths";
import { startAgentSession } from "#agents/agents";
import { killTree, superviseProcess } from "#core/processes";
import { listExternalAgents, runCli as runExternalCli, runExternalAgent, waitExternalRun } from "#agents/external-agents";
import { STALE_AFTER_MS, externalRunPath, markStaleRuns, readExternalRun, undelivered, writeExternalRun } from "#agents/external-runs";
import { AUTHORIZE, answerQuestions, requireExternalConsent } from "#work/human-gate";
import { addWorkItemFromSpec } from "#work/work-items";
import { fakeClis } from "./support/fake-cli.mjs";
import { supervisorsGone } from "./support/supervisors.mjs";

const PACKAGE = fileURLToPath(new URL("..", import.meta.url));
const pause = (ms) => new Promise((done) => setTimeout(done, ms));

async function project(t) {
  const directory = await mkdtemp(join(tmpdir(), "nilo runner "));
  const created = join(directory, "proyecto");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Runner" }));
  const root = await resolveProject(created);
  t.after(async () => { await supervisorsGone(root); await rm(directory, { recursive: true, force: true }); });
  await startAgentSession({ project: root, provider: "claude", sessionId: "S-claude" });
  const unit = (await addWorkItemFromSpec({ project: root, sessionId: "S-claude", spec: {
    goal: "Los recursos visuales de la pantalla de inicio", kind: "general", risk: "low", deliverable: "report", assigned_role: "ui-ux",
    write_set: ["docs/portada.md"], acceptance: ["La portada tiene su imagen"], tests: [],
    needs_external: { capability: "image-generation", required: true, purpose: "La imagen de portada de la pantalla de inicio, en PNG" },
    placement: { initiative: "portada", stream: { id: "portada", title: "Pedido de portada" }, initiative_purpose: "Dar a la pantalla de inicio su imagen", initiative_release: "La pantalla de inicio con su portada",
      phase: { title: "Diseño de la portada", kind: "diseno", deliverable: "La portada diseñada", exit_criteria: "Sus units terminan en DONE" },
      block: { title: "Imagen de portada", scope: ["docs/**"] } } } })).id;
  // El permiso por initiative lo cubre la decisión permanente del propietario (E3, 22.5.0): no hay pregunta que contestar.
  return { root, unit, ...(await fakeClis(directory, ["codex", "claude"])) };
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const killAll = (pid) => (process.platform === "win32" ? spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" }) : (() => { try { process.kill(-pid, "SIGKILL"); } catch {} })());

/**
 * Un proceso de Nilo real que lanza un run de la unit. `inline` hace que el
 * supervisor corra en ese mismo proceso en vez de desacoplado, y `emit` que,
 * en cuanto la CLI arranca, el proceso se mande la señal a sí mismo: en Windows
 * no hay forma de enviar SIGTERM a otro proceso sin matarlo en seco.
 */
function launcher(data, { emit = null, inline = false, sleep = "60000" } = {}) {
  const script = `
    import { runExternalAgent, superviseExternalRun } from "#agents/external-agents";
    import { listExternalRuns } from "#agents/external-runs";
    import { existsSync } from "node:fs";
    const root = ${JSON.stringify(data.root)};
    const watching = ${JSON.stringify(emit)} && (async () => {
      for (;;) {
        await new Promise((done) => setTimeout(done, 100));
        const [run] = await listExternalRuns(root).catch(() => []);
        if (run?.child_pid && existsSync(${JSON.stringify(data.log("codex"))})) { process.emit(${JSON.stringify(emit)}, ${JSON.stringify(emit)}); return; }
      }
    })();
    await runExternalAgent({ project: root, sessionId: "S-claude", id: ${JSON.stringify(data.unit)}, provider: "codex",
      ...(${inline} ? { background: true, supervise: (project, runId, env) => { superviseExternalRun({ project, runId, env }); } } : {}) });
  `;
  return spawn(process.execPath, ["--input-type=module", "-e", script], { cwd: PACKAGE, env: { ...data.env, FAKE_CLI_SLEEP_MS: sleep, FAKE_CLI_WRITE: "portada.png" }, stdio: "ignore" });
}

async function runWithChild(root) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const directory = join(root, ".Nilo", "runtime", "external");
    const [name] = (await exists(directory)) ? (await readdir(directory)).filter((entry) => entry.startsWith("ext-")) : [];
    if (name) {
      const run = await readExternalRun(root, name).catch(() => null);
      if (run?.child_pid) return run;
    }
    await pause(100);
  }
  throw new Error("el run no llegó a arrancar su CLI");
}

/** El pid de la CLI falsa, cuando ya escribió su registro. */
async function fakePid(data) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const logged = await readFile(data.log("codex"), "utf8").catch(() => null);
    if (logged) return JSON.parse(logged).pid;
    await pause(100);
  }
  throw new Error("la CLI falsa no llegó a registrarse");
}

const exited = (child) => new Promise((done) => (child.exitCode !== null ? done(child.exitCode) : child.on("exit", (code, signal) => done(code ?? signal))));

/** Mata en seco a quien lanzó y a todo su árbol, como la herramienta de segundo plano de un host. */
function killLauncherTree(child) {
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  else { try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); } }
}

test("si el supervisor recibe una señal que lo mata, mata antes la CLI y su árbol y el run queda INTERRUPTED", async (t) => {
  const data = await project(t);
  const posix = process.platform !== "win32";
  const nilo = launcher(data, { inline: true, emit: posix ? null : "SIGTERM" });
  const run = await runWithChild(data.root);
  assert.equal(run.status, "RUNNING");
  assert.equal(run.runner.pid, nilo.pid, "el supervisor se nombra en runner");
  assert.ok(run.heartbeat_at);
  const fake = await fakePid(data);
  if (posix) nilo.kill("SIGTERM");
  await exited(nilo);
  const after = await readExternalRun(data.root, run.run_id);
  assert.equal(after.status, "INTERRUPTED");
  assert.equal(after.interrupted.by, "signal");
  assert.equal(after.interrupted.signal, "SIGTERM");
  for (let attempt = 0; attempt < 50 && (alive(run.child_pid) || alive(fake)); attempt += 1) await pause(100);
  assert.equal(alive(run.child_pid), false, "la CLI murió con su supervisor");
  assert.equal(alive(fake), false, "y su descendiente también");
});

test("el run sobrevive a la muerte de quien lo lanzó, aunque se mate su árbol entero: queda con su final real y sin entregar (#99)", async (t) => {
  const data = await project(t);
  const nilo = launcher(data, { sleep: "3000" });
  const run = await runWithChild(data.root);
  assert.notEqual(run.runner.pid, nilo.pid, "el supervisor no es quien lanzó");
  killLauncherTree(nilo);
  await exited(nilo);
  const finished = await waitExternalRun(data.root, run.run_id, { detectedBy: "prueba" });
  assert.equal(finished.status, "COMPLETED", "la CLI terminó bien y su final lo escribió su supervisor");
  assert.equal(finished.delivered_at, null, "nadie recibió su informe");
  assert.equal(undelivered(finished), true);
});

test("con --background devuelve el run al instante y su final se lee del registro, sin ser el run", async (t) => {
  const data = await project(t);
  const started = await runExternalAgent({ project: data.root, sessionId: "S-claude", id: data.unit, provider: "codex", background: true,
    env: { ...data.env, FAKE_CLI_SLEEP_MS: "1500", FAKE_CLI_WRITE: "portada.png" } });
  assert.equal(started.status, "RUNNING");
  assert.equal(started.status_command, `nilo external:status --run ${started.run_id} --wait`);
  assert.match(started.why, /tabla de procesos/);
  const finished = await waitExternalRun(data.root, started.run_id, { detectedBy: "prueba" });
  assert.equal(finished.status, "COMPLETED");
  assert.ok(finished.runner.host);
  assert.equal(undelivered(finished), true);
});

test("si el supervisor muere sin poder registrarlo, el primer lector marca el run INTERRUPTED y cierra a su CLI, que perdió a quien la llevaba", async (t) => {
  const data = await project(t);
  const nilo = launcher(data, { inline: true });
  const run = await runWithChild(data.root);
  const fake = await fakePid(data);
  try {
    // kill -9 o taskkill /F sin /T: el supervisor muere en seco y su CLI sigue.
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(nilo.pid), "/F"], { stdio: "ignore" });
    else nilo.kill("SIGKILL");
    await exited(nilo);
    assert.equal((await readExternalRun(data.root, run.run_id)).status, "RUNNING", "nadie pudo escribir el final");
    // Con el latido reciente, todavía cuenta como vivo.
    assert.deepEqual(await markStaleRuns(data.root, { detectedBy: "prueba" }), []);
    // Sin latido desde hace más del margen, el primer lector lo marca.
    const stale = new Date(Date.now() - STALE_AFTER_MS - 1000).toISOString();
    await writeExternalRun(data.root, { ...(await readExternalRun(data.root, run.run_id)), heartbeat_at: stale });
    const listed = await listExternalAgents({ project: data.root, env: data.env });
    assert.deepEqual(listed.interrupted.map((entry) => [entry.run_id, entry.by, entry.detected_by, entry.orphan_pid]),
      [[run.run_id, "heartbeat", "external:list", undefined]]);
    const after = await readExternalRun(data.root, run.run_id);
    assert.equal(after.status, "INTERRUPTED");
    assert.equal(after.interrupted.last_heartbeat, stale);
    assert.equal(after.interrupted.agent, "closed");
    assert.match(listed.interrupted[0].why, /Nilo cerró su agente/);
    for (let attempt = 0; attempt < 50 && alive(fake); attempt += 1) await pause(100);
    assert.equal(alive(fake), false);
    assert.deepEqual(await markStaleRuns(data.root, { detectedBy: "prueba" }), [], "una vez marcado no se vuelve a marcar");
  } finally {
    // La huérfana tiene su cwd en el run: muere antes de que se borre el proyecto.
    killAll(run.child_pid); killAll(fake);
    for (let attempt = 0; attempt < 50 && (alive(fake) || alive(run.child_pid)); attempt += 1) await pause(100);
  }
});

test("un run de 21.2.x que quedó RUNNING sin latido lo marca el lector por su arranque; uno vivo de la unit impide lanzar otro", async (t) => {
  const data = await project(t);
  const old = { schema_version: "1.0.0", run_id: "ext-old1-abc123", provider: "codex", initiative_id: "portada", status: "RUNNING",
    started_at: "2026-11-01T10:00:00.000Z" };
  await writeExternalRun(data.root, old);
  const [marked] = await markStaleRuns(data.root, { detectedBy: "next" });
  assert.equal(marked.run_id, old.run_id);
  assert.equal(marked.interrupted.last_heartbeat, null);
  assert.equal(Object.hasOwn(marked.interrupted, "orphan_pid"), false, "sin pid guardado no hay huérfano que informar");

  const live = { ...old, run_id: "ext-live1-abc123", work_item_id: data.unit, heartbeat_at: new Date().toISOString() };
  await writeExternalRun(data.root, live);
  await assert.rejects(runExternalAgent({ project: data.root, sessionId: "S-claude", id: data.unit, provider: "codex", env: data.env }),
    /EXTERNAL-RUN-IN-PROGRESS: .*ext-live1-abc123/);
  assert.equal(await exists(data.log("codex")), false, "no se lanzó nada");
  assert.equal(await exists(externalRunPath(data.root, live.run_id)), true);
});

test("un error de taskkill no se informa como árbol detenido", { skip: process.platform !== "win32" }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "nilo-taskkill-error-"));
  const originalPath = process.env.PATH;
  const fake = join(directory, "taskkill.exe");
  await copyFile(join(process.env.SystemRoot, "System32", "whoami.exe"), fake);
  process.env.PATH = `${directory};${originalPath}`;
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const closed = new Promise((resolve) => child.once("close", resolve));
  try {
    await assert.rejects(killTree(child), /taskkill/i);
    assert.equal(alive(child.pid), true, "el proceso aún existe y no se puede dar por detenido");
  } finally {
    process.env.PATH = originalPath;
    if (alive(child.pid)) child.kill();
    await closed;
    await rm(directory, { recursive: true, force: true });
  }
});

// RN1 (1.7.4): taskkill sale con 128 si el proceso ya no existe. Se leía como no haberlo podido terminar, y un agente que
// el propietario cortó quedaba FAILED en vez de INTERRUPTED. La espera es síncrona: Node aún no recibió el cierre.
test("RN1: cortar un proceso que acaba de terminar por su cuenta lo da por detenido e interrumpido", async () => {
  for (let round = 0; round < 3; round += 1) {
    const child = spawn(process.execPath, ["-e", "0"], { stdio: "ignore", detached: process.platform !== "win32" });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
    assert.equal(child.exitCode, null, "Node no sabe todavía que terminó");
    // El corte llega en el mismo turno, antes de que Node procese el cierre.
    const killed = killTree(child);
    killed.catch(() => {});
    let ended;
    const written = new Promise((resolve) => { ended = resolve; });
    const supervisor = superviseProcess({ status: "RUNNING" }, {
      beatMs: 5, onBeat: () => ({ by: "owner" }), terminate: () => killed,
      persist: async (snapshot) => { if (snapshot.status !== "RUNNING" || snapshot.heartbeat_error) ended(); },
    });
    supervisor.attach(child);
    await written;
    const final = await supervisor.stop();
    assert.deepEqual([final.status, final.heartbeat_error, final.interrupted.by], ["INTERRUPTED", undefined, "owner"]);
  }
});

test("si falla la interrupción, el supervisor informa el error y no declara detenido el proceso vivo", async () => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const closed = new Promise((resolve) => child.once("close", resolve));
  let notify;
  const errorRecorded = new Promise((resolve) => { notify = resolve; });
  let attempts = 0;
  const supervisor = superviseProcess({ status: "RUNNING" }, {
    beatMs: 10,
    onBeat: () => ({ by: "window" }),
    terminate: async () => { attempts++; throw new Error("EXTERNAL-STOP-FAILED: prueba"); },
    persist: async (snapshot) => { if (snapshot.heartbeat_error) notify(snapshot); },
  });
  supervisor.attach(child);
  try {
    const snapshot = await errorRecorded;
    assert.equal(snapshot.status, "RUNNING");
    assert.match(snapshot.heartbeat_error, /EXTERNAL-STOP-FAILED/);
    assert.equal(alive(child.pid), true);
    const final = await supervisor.stop();
    assert.equal(final.status, "RUNNING");
    assert.equal(attempts, 1);
  } finally {
    if (alive(child.pid)) child.kill();
    await closed;
  }
});

test("si falla el cierre por timeout, se informa y se espera el final real de la CLI", { skip: process.platform !== "win32" }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "nilo-timeout-error-"));
  const originalPath = process.env.PATH;
  const fake = await fakeClis(directory, ["claude"]);
  await copyFile(join(process.env.SystemRoot, "System32", "whoami.exe"), join(directory, "taskkill.exe"));
  process.env.PATH = `${directory};${originalPath}`;
  try {
    const result = await runExternalCli("claude", [], { cwd: directory, env: { ...fake.env, FAKE_CLI_SLEEP_MS: "2000" }, timeoutMs: 500 });
    assert.equal(result.timedOut, true);
    assert.match(result.error, /EXTERNAL-STOP-FAILED.*taskkill/);
    assert.match(result.stdout, /salida de claude/, "la CLI terminó realmente, no se fingió su cierre");
  } finally {
    process.env.PATH = originalPath;
    await rm(directory, { recursive: true, force: true });
  }
});
