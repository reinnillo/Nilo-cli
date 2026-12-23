import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { installAutonomy, setInspection } from "#autonomy/autonomy";
import { machinePaths } from "#autonomy/machine";
import { activateAutonomy, deactivateAutonomy } from "#autonomy/activation";
import { runWake } from "#autonomy/wake";
import { projectInspectionStatus } from "#autonomy/inspection-schedule";
import { wakeRuns } from "#autonomy/wake-records";
import { recordPresence } from "#agents/relay-state";
import { recordProviderEnding } from "#agents/external-providers";
import { addAuthorizedWorkItem, asExistingInstallation } from "./support/planning.mjs";
import { initRepository } from "./support/git-repo.mjs";
import { provenInstall } from "./support/autonomy.mjs";
import { writeMemory } from "#knowledge/memory";
import { finishMemoryReview, prepareMemoryReview } from "#knowledge/memory-maintenance";
import { applyMemoryTransaction } from "#knowledge/memory-transaction";
import { sha256 } from "#core/json";

const at = (iso) => new Date(iso);
const NOW = "2026-11-22T12:00:00.000Z";

/**
 * Una máquina con dos proyectos de Nilo, cada uno con una unit que next puede
 * trabajar sin el propietario, y un periodo activo. `launches` registra lo que
 * se lanzó: la CLI del host nunca arranca aquí.
 */
async function machine(t, { type = "server", accounts = ["claude:cuenta-a", "claude:cuenta-b"], units = true } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "nilo wake "));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = { NILO_HOME: join(directory, "nilo-home"), USER: "nilo-test" };
  const projects = [];
  for (const [index, account] of accounts.entries()) {
    const created = join(directory, `proyecto-${index}`);
    await mkdir(created);
    await applyInstallPlan(await buildInstallPlan({ project: created, name: `Wake ${index}` }));
    const root = await resolveProject(created);
    initRepository(root);
    await asExistingInstallation(root);
    // Sin units ejecutables, la lista necesita aun así una initiative abierta: una
    // unit tipada que espera al Human-Gate (una legada marcaría la initiative para
    // reestructurar y next nunca quedaría ocioso).
    const typed = units ? {} : { kind: "general", assignedRole: "orchestrator" };
    const unit = await addAuthorizedWorkItem({ project: root, ...(units ? { id: `UNIT-${index}` } : {}), ...typed, goal: "Documentar la puesta en marcha del servicio", risk: "low",
      readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["ok"], tests: ["node --version"] });
    if (!units) {
      const { addQuestions } = await import("#work/human-gate");
      await addQuestions(root, "fixture", [{ header: "Decisión", question: "¿Qué opción se debe usar?", options: [
        { label: "Una", description: "La primera opción" }, { label: "Otra", description: "La segunda opción" }], affects: [unit.id] }],
      { source: "orchestrator", openedBy: { role: "orchestrator", agent_id: "orchestrator" } });
    }
    await installAutonomy({ prove: provenInstall, project: root, type, account, env, platform: "linux", home: join(directory, "home"), run: () => ({ code: 0, stdout: "", stderr: "" }) });
    projects.push(root);
  }
  const launches = [];
  const launch = async (request) => { launches.push(request); return { session_id: `unattended-${launches.length}` }; };
  const wake = (options = {}) => runWake({ env, now: () => at(options.now ?? NOW), launch, probe: options.probe ?? (() => ({ idle_minutes: 60, on_ac: true })), ...options.extra });
  const activate = async () => {
    for (const root of projects) await activateAutonomy({ project: root, initiatives: ["fixture"], env });
  };
  await mkdir(env.NILO_HOME, { recursive: true });
  return { directory, env, projects, launches, wake, activate };
}

const reasons = (record) => record.projects.map((entry) => entry.reason);

test("wake sólo lanza el proyecto con una lista autorizada", async (t) => {
  const data = await machine(t);
  await activateAutonomy({ project: data.projects[1], initiatives: ["fixture"], env: data.env, now: at(NOW) });
  const result = await data.wake();
  assert.equal(data.launches.length, 1);
  assert.equal(data.launches[0].root, data.projects[1]);
  assert.equal(result.projects.find((entry) => entry.root === data.projects[0]).reason, "autonomy-off");
});

test("wake apaga la lista cuando su última initiative termina", async (t) => {
  const data = await machine(t, { accounts: ["claude:cuenta-a"] });
  const root = data.projects[0];
  await activateAutonomy({ project: root, initiatives: ["fixture"], env: data.env, now: at(NOW) });
  const { updateWorkItem } = await import("#work/work-items");
  await updateWorkItem(root, "UNIT-0", { status: "DONE" });
  const result = await data.wake();
  assert.equal(result.projects[0].reason, "autonomy-completed");
  assert.equal(data.launches.length, 0);
});

test("wake comprueba fuentes sin abrir un agente y sólo lo lanza si detecta un cambio", async (t) => {
  const data = await machine(t, { accounts: ["claude:cuenta-a"], units: false });
  await data.activate();
  const root = data.projects[0];
  await writeFile(join(root, "fuente.txt"), "antes");
  await writeMemory({ project: root, name: "despliegue", description: "Destino del servicio", body: "El servicio se despliega en Fly.", paths: ["fuente.txt"] });
  await writeMemory({ project: root, name: "pruebas", description: "Servicio desplegado", body: "El servicio se despliega en Fly tras las pruebas.", paths: ["fuente.txt"] });
  const review = await prepareMemoryReview({ project: root, now: () => at("2026-11-22T10:00:00.000Z") });
  await finishMemoryReview({ project: root, now: () => at("2026-11-22T10:00:00.000Z"), response: { review_id: review.id,
    reviews: [{ names: review.candidates[0].names, decision: "distinct", reason: "Se conservan como hechos distintos" }] } });
  assert.equal((await data.wake()).outcome, "skipped");
  assert.equal(data.launches.length, 0);
  await writeFile(join(root, "fuente.txt"), "después");
  const changed = await data.wake({ now: "2026-11-22T13:00:00.000Z" });
  assert.equal(changed.outcome, "launched");
  assert.match(data.launches[0].step.command, /^nilo memory:review:finish/);
});

test("wake prepara una revisión sin pares sin gastar una sesión de agente", async (t) => {
  const data = await machine(t, { accounts: ["claude:cuenta-a"], units: false });
  await data.activate();
  await writeMemory({ project: data.projects[0], name: "unica", description: "Destino", body: "Fly" });
  assert.equal((await data.wake()).outcome, "skipped");
  assert.equal(data.launches.length, 0);
});

test("una revisión pendiente no vuelve a abrir una sesión en cada tick", async (t) => {
  const data = await machine(t, { accounts: ["claude:cuenta-a"], units: false });
  await data.activate();
  const root = data.projects[0];
  await writeMemory({ project: root, name: "primero", description: "Destino del servicio", body: "El servicio se despliega en Fly." });
  await writeMemory({ project: root, name: "segundo", description: "Servicio desplegado", body: "El servicio se despliega en Fly tras las pruebas." });
  assert.equal((await data.wake()).outcome, "launched");
  assert.equal((await data.wake({ now: "2026-11-22T12:01:00.000Z" })).outcome, "skipped");
  assert.equal(data.launches.length, 1);
  assert.equal((await data.wake({ now: "2026-11-22T13:00:00.000Z" })).outcome, "launched");
  assert.equal(data.launches.length, 2);
});

test("wake recupera una transacción interrumpida sin abrir un agente", async (t) => {
  const data = await machine(t, { accounts: ["claude:cuenta-a"], units: false });
  await data.activate();
  const root = data.projects[0];
  await writeMemory({ project: root, name: "unica", description: "Destino", body: "Fly" });
  await prepareMemoryReview({ project: root, now: () => at("2026-11-22T10:00:00.000Z") });
  const path = join(root, ".Nilo", "memory", "unica.md");
  const original = await readFile(path, "utf8");
  const plan = { id: "wake-recovery", inputs: [{ file: "unica.md", sha256: sha256(original) }], output: { file: "unica.md", text: original } };
  await assert.rejects(applyMemoryTransaction(root, plan, { afterMove: () => { throw new Error("interrupción"); }, rollbackOnError: false }), /interrupción/);
  assert.equal((await data.wake()).outcome, "skipped");
  assert.equal(data.launches.length, 0);
  assert.equal(await readFile(path, "utf8"), original);
});

test("sin lista o tras off no se lanza nada (W1)", async (t) => {
  const data = await machine(t);
  const none = await data.wake();
  assert.deepEqual([none.outcome, none.reason], ["skipped", "inactive"]);
  await data.activate();
  for (const project of data.projects) await deactivateAutonomy({ project, env: data.env, now: at("2026-11-22T11:00:00.000Z") });
  const closed = await data.wake();
  assert.equal(closed.reason, "inactive");
  assert.match(closed.why, /ningún proyecto/);
  assert.equal(data.launches.length, 0);
});

test("el apagado de administrador y una máquina sin registro no lanzan, y lo dicen (W1)", async (t) => {
  const data = await machine(t);
  await data.activate();
  await writeFile(machinePaths(data.env).environment, "NILO_WAKE_DISABLED=1\n");
  const disabled = await data.wake();
  assert.deepEqual([disabled.outcome, disabled.reason], ["skipped", "disabled"]);
  await rm(machinePaths(data.env).environment);
  await rm(machinePaths(data.env).machine);
  assert.equal((await data.wake()).reason, "not-installed");
  assert.equal(data.launches.length, 0);
});

test("en una PC sólo se trabaja inactiva y enchufada; lo que no se puede leer cuenta como no (W1)", async (t) => {
  const data = await machine(t, { type: "pc" });
  await data.activate();
  assert.equal((await data.wake({ probe: () => ({ idle_minutes: 60, on_ac: false }) })).reason, "on-battery");
  const busy = await data.wake({ probe: () => ({ idle_minutes: 3, on_ac: true }) });
  assert.equal(busy.reason, "pc-busy");
  assert.match(busy.why, /hace 3 min: sólo se trabaja tras 15 min inactiva/);
  assert.equal((await data.wake({ probe: () => ({ idle_minutes: null, on_ac: true }) })).reason, "pc-unknown");
  assert.equal((await data.wake({ probe: () => ({ idle_minutes: 60, on_ac: null }) })).reason, "pc-unknown");
  assert.equal(data.launches.length, 0);
  // Un servidor no pregunta: no tiene escritorio que medir.
  const server = await machine(t);
  await server.activate();
  assert.equal((await server.wake({ probe: () => { throw new Error("un servidor no se sondea"); } })).outcome, "launched");
});

test("un chat del propietario no detiene la autonomía; la cuenta en pausa o nada ejecutable, sí, y el registro dice el motivo (W1, AU4)", async (t) => {
  const data = await machine(t, { accounts: ["claude:cuenta-a", "codex:default"] });
  await data.activate();
  await recordPresence(data.projects[0], "S-owner", { now: at("2026-11-22T11:55:00.000Z") });
  await recordProviderEnding(data.projects[1], { run_id: "ext-a1-abc123", provider: "codex", account: "default", status: "EXHAUSTED", resets_at: "2026-11-22T15:00:00.000Z" },
    { now: at(NOW).getTime() });
  const record = await data.wake();
  assert.deepEqual(reasons(record), ["launched", "account-paused"]);
  assert.match(record.projects[1].why, /codex:default está en pausa: Codex agotó el cupo/);
  assert.equal(data.launches.length, 1);
  // La pausa vence: entonces sí.
  const later = await data.wake({ now: "2026-11-22T15:30:00.000Z" });
  assert.equal(reasons(later)[1], "launched");

  const idle = await machine(t, { accounts: ["claude:cuenta-a"], units: false });
  await idle.activate();
  const nothing = await idle.wake();
  // Todo espera al propietario (WK1, 1.5.0): el motivo lo dice con sus initiatives y preguntas, no el de la inspección apagada.
  assert.deepEqual(reasons(nothing), ["owner-waiting"]);
  assert.deepEqual(nothing.projects[0].owner_waiting.initiatives, ["fixture"]);
  assert.match(nothing.projects[0].why, /espera al propietario: fixture \(1 pregunta\)/);
  assert.match(nothing.projects[0].why, /la inspección de este proyecto está apagada/);
});

test("con todo libre se lanza una sola sesión por proyecto, y dos ticks a la vez no lanzan dos (W1)", async (t) => {
  const data = await machine(t, { accounts: ["claude:cuenta-a"] });
  await data.activate();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const slow = async (request) => { data.launches.push(request); await gate; return { session_id: "unattended-1" }; };
  const first = runWake({ env: data.env, now: () => at(NOW), launch: slow, probe: () => ({ idle_minutes: 60, on_ac: true }) });
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  const second = await runWake({ env: data.env, now: () => at(NOW), launch: slow, probe: () => ({ idle_minutes: 60, on_ac: true }) });
  release();
  const launched = await first;
  assert.deepEqual([second.outcome, second.reason], ["skipped", "locked"]);
  assert.equal(launched.outcome, "launched");
  assert.equal(data.launches.length, 1);
  assert.equal(data.launches[0].root, data.projects[0]);
  assert.equal(data.launches[0].account, "claude:cuenta-a");
  assert.match(data.launches[0].step.command, /^nilo /);
  assert.equal(launched.projects[0].session.session_id, "unattended-1");
  // Cada despertar queda registrado, también los que no hicieron nada.
  const listed = await wakeRuns({ env: data.env });
  assert.deepEqual(listed.wakes.map((wake) => wake.outcome).sort(), ["launched", "skipped"]);
  assert.equal((await wakeRuns({ env: data.env, project: data.projects[0] })).wakes.length, 1, "por proyecto, sólo los que lo evaluaron");
});

test("un lanzamiento que falla queda failed con su motivo, y no impide al resto de proyectos (W1)", async (t) => {
  const data = await machine(t);
  await data.activate();
  let calls = 0;
  const record = await runWake({ env: data.env, now: () => at(NOW), probe: () => ({ idle_minutes: 60, on_ac: true }),
    launch: async () => { calls += 1; if (calls === 1) throw new Error("claude no está instalado"); return { session_id: "unattended-2" }; } });
  assert.deepEqual(reasons(record), ["launch-failed", "launched"]);
  assert.equal(record.outcome, "launched");
  assert.match(record.projects[0].why, /claude no está instalado/);
  await assert.rejects(runWake({ env: data.env }), /WAKE-LAUNCHER-REQUIRED/);
});

test("la sonda de cada sistema se lee igual: minutos inactiva y si está enchufada, null lo que no dice (W1)", async () => {
  const { parseLinuxProbe, parseMacProbe, parseWindowsProbe } = await import("#autonomy/probe");
  assert.deepEqual(parseWindowsProbe('{"idle_ms":1260000,"on_ac":true}'), { idle_minutes: 21, on_ac: true });
  assert.deepEqual(parseWindowsProbe("no es json"), { idle_minutes: null, on_ac: null });
  assert.deepEqual(parseMacProbe('    |   "HIDIdleTime" = 600000000000', "Now drawing from 'Battery Power'"), { idle_minutes: 10, on_ac: false });
  assert.deepEqual(parseLinuxProbe("90000\n", [{ type: "Mains", online: "1" }, { type: "Battery", online: "" }]), { idle_minutes: 1, on_ac: true });
  assert.deepEqual(parseLinuxProbe(null, [{ type: "Battery", online: "" }]), { idle_minutes: null, on_ac: false });
  assert.deepEqual(parseLinuxProbe(null, []), { idle_minutes: null, on_ac: true }, "un sobremesa sin batería está enchufado");
});

test("turno entre proyectos: con la misma cuenta se lanza sólo el trabajo de más prioridad; con cuentas distintas, los dos (P2)", async (t) => {
  const { setInitiativePriority } = await import("#work/work-plan");
  const { nextAction } = await import("#work/next");
  const same = await machine(t, { accounts: ["claude:cuenta-a", "claude:cuenta-a"] });
  await same.activate();
  const initiative = (await nextAction({ project: same.projects[1] })).active.initiative_id;
  await setInitiativePriority({ project: same.projects[1], initiativeId: initiative, priority: "1" });
  const record = await same.wake();
  assert.deepEqual(reasons(record), ["account-busy", "launched"], "el registrado segundo tiene la prioridad 1: va primero");
  assert.equal(record.projects[1].priority, 1);
  assert.match(record.projects[0].why, /claude:cuenta-a ya trabaja: este despertar abrió su sesión en .*, de prioridad 1/);
  assert.equal(same.launches.length, 1);
  assert.equal(same.launches[0].root, same.projects[1]);
  // Sin prioridades, el orden de registro.
  const plain = await machine(t, { accounts: ["claude:cuenta-a", "claude:cuenta-a"] });
  await plain.activate();
  assert.deepEqual(reasons(await plain.wake()), ["launched", "account-busy"]);
  const distinct = await machine(t, { accounts: ["claude:cuenta-a", "claude:cuenta-b"] });
  await distinct.activate();
  assert.deepEqual(reasons(await distinct.wake()), ["launched", "launched"]);
});

test("una sesión desatendida viva de una cuenta, en cualquier proyecto de la máquina, la deja ocupada (P2)", async (t) => {
  const { launchUnattended } = await import("#autonomy/unattended");
  const { readMachine } = await import("#autonomy/machine");
  const data = await machine(t, { accounts: ["claude:cuenta-a", "claude:cuenta-a", "claude:cuenta-b"] });
  // Con el reloj real: la sesión se abre ahora y su latido es de ahora.
  await data.activate(new Date(Date.now() - 60_000).toISOString(), new Date(Date.now() + 3_600_000).toISOString());
  await launchUnattended({ root: data.projects[0], account: "claude:cuenta-a", env: data.env, machine: await readMachine(data.env), now: new Date(),
    detach: async () => {} });
  const record = await data.wake({ now: new Date().toISOString() });
  assert.deepEqual(reasons(record), ["account-busy", "account-busy", "launched"]);
  assert.match(record.projects[1].why, /la sesión desatendida una-.* sigue con ella/);
});

test("lo urgente abre un issue con gh: uno por incidente, su repetición el mismo día no, al día siguiente sí, y uno resuelto que vuelve es otro (A2)", async (t) => {
  const { appendBlockEntry } = await import("#work/block-record");
  const { projectIncidents } = await import("#autonomy/incidents");
  const data = await machine(t, { accounts: ["claude:cuenta-a"] });
  await data.activate("2026-11-22T00:00:00.000Z", "2026-11-25T00:00:00.000Z");
  const root = data.projects[0];
  const calls = [];
  const gh = (args, { cwd }) => { calls.push({ args, cwd }); return { code: 0, stdout: `https://github.com/duena/proyecto/issues/${calls.length}\n`, stderr: "" }; };
  const wake = (now) => runWake({ env: data.env, now: () => at(now), launch: async () => ({ session_id: "unattended-x" }), probe: () => ({ idle_minutes: 60, on_ac: true }), gh });
  // La cuenta se quedó sin sesión y la última auditoría de un bloque rompió el build.
  await recordProviderEnding(root, { run_id: "una-abc123-0a1b2c", provider: "claude", account: "cuenta-a", status: "AUTH" }, { now: at(NOW).getTime() });
  await appendBlockEntry(root, "fixture/B-000", { kind: "audit", at: NOW, verdict: "BLOCKED", culprits: [], units: [], findings: [],
    suite: [{ id: "build", category: "build", command: "npm run build", exit_code: 2 }, { id: "unit", category: "unit", command: "npm test", exit_code: 0 }] });
  const first = await wake(NOW);
  assert.deepEqual(first.projects[0].incidents.map((entry) => [entry.key, entry.status]),
    [["build-broken:fixture/B-000", "opened"], ["account-auth:claude:cuenta-a", "opened"]]);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].args.slice(0, 3), ["issue", "create", "--title"]);
  assert.match(calls[0].args[3], /el build del bloque fixture\/B-000 está roto/);
  assert.match(calls[0].args[5], /`npm run build` salió con 2/);
  assert.equal(calls[0].cwd, root, "en el repo del proyecto");
  assert.equal(first.projects[0].incidents[0].issue, "https://github.com/duena/proyecto/issues/1");
  // El mismo día, no se repite.
  const again = await wake("2026-11-22T18:00:00.000Z");
  assert.deepEqual(again.projects[0].incidents.map((entry) => entry.status), ["already-open", "already-open"]);
  assert.equal(calls.length, 2);
  // Al día siguiente, sin resolver, uno más por cada uno.
  await wake("2026-11-23T12:30:00.000Z");
  assert.equal(calls.length, 4);
  // Resuelto (la sesión vuelve a estar iniciada), sale del registro; si vuelve, es otro incidente.
  const { liftAuthPause } = await import("#agents/external-providers");
  await liftAuthPause(root, "claude", { account: "cuenta-a", now: at("2026-11-23T12:45:00.000Z").getTime() });
  await wake("2026-11-23T13:00:00.000Z");
  await recordProviderEnding(root, { run_id: "una-abc123-0a1b2d", provider: "claude", account: "cuenta-a", status: "AUTH" }, { now: at("2026-11-23T13:10:00.000Z").getTime() });
  const back = await wake("2026-11-23T13:30:00.000Z");
  assert.equal(back.projects[0].incidents.find((entry) => entry.key === "account-auth:claude:cuenta-a").status, "opened");
  // Un gh que falla queda dicho en el registro.
  const failing = await runWake({ env: data.env, now: () => at("2026-11-24T14:00:00.000Z"), launch: async () => ({}), probe: () => ({ idle_minutes: 60, on_ac: true }),
    gh: () => ({ code: 1, stdout: "", stderr: "gh: To get started with GitHub CLI, please run: gh auth login" }) });
  assert.match(failing.projects[0].incidents.find((entry) => entry.status === "failed").error, /gh auth login/);
  // La pregunta crítica: todo lo ejecutable espera al Human-Gate.
  const waiting = await projectIncidents(root, { ownerWaiting: { pending: 2, initiatives: ["fixture"] } });
  assert.match(waiting.find((entry) => entry.key === "human-gate:fixture").body, /espera 2 pregunta\(s\) del Human-Gate/);
});

test("sin trabajo de initiatives wake lanza la inspección sólo encendida y vencida; cada otro caso deja su motivo (I3, 21.7.0; AU2, 1.3.0)", async (t) => {
  const data = await machine(t, { accounts: ["claude:cuenta-a"], units: false });
  const [root] = data.projects;
  await data.activate("2026-11-22T00:00:00.000Z", "2026-12-31T00:00:00.000Z");
  // Su única unit espera al propietario (WK1, 1.5.0): ése es el motivo, y la inspección apagada va en el porqué.
  const off = await data.wake();
  assert.deepEqual(reasons(off), ["owner-waiting"], "activar la autonomía no enciende la inspección");
  assert.match(off.projects[0].why, /la inspección de este proyecto está apagada/);
  assert.equal(data.launches.length, 0);

  await setInspection({ project: root, enabled: true, env: data.env });
  const launched = await data.wake();
  assert.deepEqual(reasons(launched), ["launched"]);
  assert.equal(launched.projects[0].motive, "inspect");
  assert.match(launched.projects[0].why, /inspección vencida/);
  assert.deepEqual([data.launches.length, data.launches[0].motive, data.launches[0].step.command], [1, "inspect", "nilo inspect"]);

  const soon = await data.wake({ now: "2026-11-22T13:00:00.000Z" });
  assert.deepEqual(reasons(soon), ["owner-waiting"]);
  assert.match(soon.projects[0].why, /vence de nuevo el 2026-11-23T12:00:00.000Z/);
  assert.equal(soon.projects[0].next_inspection_at, "2026-11-23T12:00:00.000Z");
  const status = await projectInspectionStatus(root, { env: data.env, now: at("2026-11-22T13:00:00.000Z") });
  assert.deepEqual([status.enabled, status.last_at, status.next_at], [true, "2026-11-22T12:00:00.000Z", "2026-11-23T12:00:00.000Z"], "el parte dice la última y la próxima");

  // Dos días con la máquina apagada: al volver, una inspección, no dos.
  assert.deepEqual(reasons(await data.wake({ now: "2026-11-25T08:00:00.000Z" })), ["launched"]);
  assert.deepEqual(reasons(await data.wake({ now: "2026-11-25T08:15:00.000Z" })), ["owner-waiting"]);
  assert.equal(data.launches.length, 2);

  // La inspección es un vigilante aparte (AU2, 1.3.0): con la autonomía de initiatives apagada sigue con su interruptor, una vez al día.
  await deactivateAutonomy({ project: root, env: data.env });
  const alone = await data.wake({ now: "2026-11-27T10:00:00.000Z" });
  assert.deepEqual(reasons(alone), ["launched"]);
  assert.equal(alone.projects[0].motive, "inspect");
  assert.deepEqual(reasons(await data.wake({ now: "2026-11-27T10:15:00.000Z" })), ["inspect-not-due"]);
  assert.equal(data.launches.length, 3);

  await setInspection({ project: root, enabled: false, env: data.env });
  assert.equal((await data.wake({ now: "2026-12-05T09:00:00.000Z" })).reason, "inactive", "sin autonomía ni inspección no se mira nada");
  await data.activate();
  assert.deepEqual(reasons(await data.wake({ now: "2026-12-05T09:10:00.000Z" })), ["owner-waiting"], "apagada no se lanza nunca");
  assert.equal(data.launches.length, 3);
});

test("con trabajo de initiatives no se inspecciona ese tick: se lanza el trabajo, y la inspección espera a que no haya (I3, 21.7.0)", async (t) => {
  const data = await machine(t, { accounts: ["claude:cuenta-a"] });
  await data.activate();
  await setInspection({ project: data.projects[0], enabled: true, env: data.env });
  const record = await data.wake();
  assert.deepEqual(reasons(record), ["launched"]);
  assert.equal(record.projects[0].motive, "work");
  assert.equal(data.launches[0].motive, "work");
});

test("el motivo de un despertar sale de sus proyectos: uno se nombra, varios se cuentan; nunca el no-work fijo; y un registro antiguo se lee (U5, 22.4.1)", async (t) => {
  const { takeLease } = await import("#agents/relay-state");
  const { readJson, writeJsonAtomic } = await import("#core/json");
  const single = await machine(t, { accounts: ["claude:cuenta-a"] });
  await single.activate();
  const initiative = "fixture";
  await takeLease(single.projects[0], "S-owner", { initiative, now: at("2026-11-22T11:50:00.000Z") });
  const leased = await single.wake();
  assert.deepEqual([leased.outcome, leased.reason, leased.reasons], ["skipped", "held-elsewhere", { "held-elsewhere": 1 }]);
  assert.match(leased.why, new RegExp(`^held-elsewhere: ${initiative} la trabaja la sesión S-owner hasta 2026-11-22T12:20`));

  const both = await machine(t, { accounts: ["claude:cuenta-a", "codex:default"] });
  await both.activate();
  for (const root of both.projects) await takeLease(root, "S-owner", { initiative: "fixture", now: at("2026-11-22T11:55:00.000Z") });
  const present = await both.wake();
  assert.deepEqual([present.reason, present.reasons], ["held-elsewhere", { "held-elsewhere": 2 }]);
  assert.match(present.why, /^held-elsewhere en los 2 proyectos: /);
  await recordProviderEnding(both.projects[1], { run_id: "ext-a1-abc123", provider: "codex", account: "default", status: "EXHAUSTED", resets_at: "2026-11-22T15:00:00.000Z" },
    { now: at(NOW).getTime() });
  const several = await both.wake({ now: "2026-11-22T12:00:00.000Z" });
  assert.deepEqual([several.reason, several.why], ["several", "held-elsewhere (1), account-paused (1)"]);
  const mixed = await both.wake({ now: "2026-11-22T12:30:00.000Z" });
  assert.equal([leased, present, mixed, several].some((record) => record.reason === "no-work"), false);

  // Un registro de 22.4.0 (sin reasons) se lee con sus motivos contados.
  const path = join(machinePaths(single.env).wake, `${leased.wake_id}.json`);
  const { reasons: dropped, ...old } = await readJson(path);
  await writeJsonAtomic(path, { ...old, reason: "no-work", why: "ningún proyecto tenía trabajo que lanzar" });
  const [read] = (await wakeRuns({ env: single.env })).wakes;
  assert.deepEqual(read.reasons, dropped);
});

test("el final de la sesión que lanzó un despertar se lee de su registro: terminada, muerta por una señal o sin supervisor (U5, 22.4.1)", async (t) => {
  const { writeUnattended, unattendedSessionDirectory } = await import("#autonomy/unattended-store");
  const { autonomyStatus } = await import("#autonomy/autonomy");
  const data = await machine(t, { accounts: ["claude:cuenta-a"] });
  await data.activate();
  const sessionId = "una-mf0abc-123456";
  const launch = async () => ({ session_id: sessionId });
  const record = await runWake({ env: data.env, now: () => at(NOW), launch, probe: () => ({ idle_minutes: 60, on_ac: true }) });
  assert.equal(record.outcome, "launched");
  await mkdir(unattendedSessionDirectory(data.projects[0], sessionId), { recursive: true });
  const base = { schema_version: "1.0.0", session_id: sessionId, wake_id: record.wake_id, project: data.projects[0], account: "claude:cuenta-a", provider: "claude", started_at: NOW };
  const ended = async () => (await wakeRuns({ env: data.env })).wakes[0];

  // El caso del #101: el supervisor muere por SIGTERM y sólo llega a escribir su registro.
  await writeUnattended(data.projects[0], { ...base, status: "INTERRUPTED", finished_at: "2026-11-22T12:00:09.000Z", interrupted: { by: "signal", signal: "SIGTERM" } });
  const killed = await ended();
  assert.equal(killed.session_ended, "INTERRUPTED (SIGTERM), a los 9 s");
  assert.deepEqual([killed.projects[0].session.status, killed.projects[0].session.duration_s], ["INTERRUPTED", 9]);

  await writeUnattended(data.projects[0], { ...base, status: "COMPLETED", finished_at: "2026-11-22T12:40:00.000Z" });
  assert.equal((await ended()).session_ended, "COMPLETED, a los 2400 s");
  const status = await autonomyStatus({ env: data.env, platform: "linux", home: join(data.directory, "home"), run: () => ({ code: 0, stdout: "Linger=yes\n", stderr: "" }) });
  assert.deepEqual([status.projects[0].last_unattended.status, status.projects[0].last_unattended.duration_s], ["COMPLETED", 2400]);

  // Sin latido desde hace rato: perdió a su supervisor, y se dice.
  await writeUnattended(data.projects[0], { ...base, status: "RUNNING", heartbeat_at: "2026-11-22T12:00:05.000Z" });
  assert.match((await ended()).session_ended, /^sin supervisor: dejó de latir el 2026-11-22T12:00:05/);
});

test("CO2: con el presupuesto alcanzado el despertar no lanza nada y dice cuánto gastó y cuándo vuelve; sin él, autonomy:on lo recomienda", async (t) => {
  const { recordUsage } = await import("#runtime/usage-ledger");
  const data = await machine(t, { accounts: ["claude:cuenta-a"] });
  const [root] = data.projects;
  const activated = await activateAutonomy({ project: root, initiatives: ["fixture"], env: data.env, now: at(NOW) });
  assert.match(activated.recommendation, /agent_runtime\.budget\.claude\.tokens_per_window/);
  const path = join(root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(path, "utf8"));
  await writeFile(path, `${JSON.stringify({ ...config, agent_runtime: { ...config.agent_runtime, budget: { claude: { tokens_per_window: 1000 } } } }, null, 2)}\n`);
  assert.equal((await activateAutonomy({ project: root, initiatives: ["fixture"], env: data.env, now: at(NOW) })).budget.tokens_per_window, 1000);
  await recordUsage(root, { source: "session", provider: "claude", session_id: "unattended-0", tokens: { input: 800 }, recorded_at: "2026-11-22T10:00:00.000Z" });
  const record = await data.wake();
  assert.deepEqual(reasons(record), ["budget"]);
  assert.equal(data.launches.length, 0);
  assert.deepEqual([record.projects[0].budget.spent, record.projects[0].budget.cutoff, record.projects[0].budget.reopens_at], [800, 700, "2026-11-22T15:00:00.000Z"]);
  assert.match(record.projects[0].why, /vuelve a lanzar desde 2026-11-22T15:00:00.000Z/);
  // Cuando lo gastado sale de la ventana, vuelve a lanzar.
  assert.deepEqual(reasons(await data.wake({ now: "2026-11-22T15:30:00.000Z" })), ["launched"]);
});