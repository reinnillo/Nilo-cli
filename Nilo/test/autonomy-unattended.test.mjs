import test from "node:test";
import assert from "node:assert/strict";
import "./support/codex-home.mjs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { readJson } from "#core/json";
import { installAutonomy, setInspection } from "#autonomy/autonomy";
import { machinePaths, readMachine } from "#autonomy/machine";
import { activateAutonomy, deactivateAutonomy } from "#autonomy/activation";
import { runWake } from "#autonomy/wake";
import { wakeRuns } from "#autonomy/wake-records";
import { INSPECT_PROMPT, WAKE_PROMPT, launchUnattended, listUnattended, readUnattended, superviseUnattended } from "#autonomy/unattended";
import { autonomyHook, evaluateTurnEnd } from "#agents/relay";
import { liveLeases, readPresence, takeLease } from "#agents/relay-state";
import { sessionHook } from "#agents/agents";
import { agentPaths } from "#agents/delegation-store";
import { addAuthorizedWorkItem, asExistingInstallation } from "./support/planning.mjs";
import { fakeClis } from "./support/fake-cli.mjs";
import { readUsage } from "#runtime/usage-ledger";
import { initRepository } from "./support/git-repo.mjs";
import { provenInstall } from "./support/autonomy.mjs";

/** Un proyecto registrado con una cuenta de Claude, el token de esa cuenta y la CLI falsa del host. */
async function setup(t, { account = "claude:cuenta-a" } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "nilo unattended "));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const created = join(directory, "proyecto");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Desatendida" }));
  const root = await resolveProject(created);
  const git = initRepository(root);
  await asExistingInstallation(root);
  await addAuthorizedWorkItem({ project: root, id: "UNIT-A", goal: "Documentar la puesta en marcha del servicio", risk: "low",
    readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["ok"], tests: ["node --version"] });
  const clis = await fakeClis(directory, ["claude", "codex"]);
  const env = { ...clis.env, USER: "nilo-test", NILO_HOME: join(directory, "nilo-home") };
  await installAutonomy({ prove: provenInstall, project: root, type: "server", account, env, platform: "linux", home: join(directory, "home"), run: () => ({ code: 0, stdout: "", stderr: "" }) });
  await mkdir(machinePaths(env).accounts, { recursive: true });
  await writeFile(join(machinePaths(env).accounts, "claude@cuenta-a.env"), "CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-falso\n");
  await activateAutonomy({ project: root, initiatives: ["fixture"], env });
  const detached = [];
  const detach = async (args) => { detached.push(args); };
  const launch = (request) => launchUnattended({ ...request, detach });
  return { directory, root, env, clis, detached, launch, git, machine: await readMachine(env) };
}

test("wake lanza la sesión desatendida con la cuenta del proyecto; su supervisor la corre, late, la cierra y deja su final en el registro del despertar (W2)", async (t) => {
  const data = await setup(t);
  const wake = await runWake({ env: data.env, launch: data.launch, probe: () => ({ idle_minutes: 60, on_ac: true }) });
  assert.equal(wake.outcome, "launched");
  const { session_id: sessionId } = wake.projects[0].session;
  assert.deepEqual(data.detached, [["unattended:supervise", "--run", sessionId, "--project", data.root]], "el supervisor va desacoplado");
  const launched = await readUnattended(data.root, sessionId);
  assert.equal(launched.status, "RUNNING");
  assert.equal(launched.wake_id, wake.wake_id);
  assert.equal(launched.timeout_ms, data.machine.max_session_minutes * 60_000);
  assert.deepEqual(launched.command.slice(0, 6), ["claude", "-p", "--output-format", "json", "--permission-mode", "acceptEdits"]);

  const finished = await superviseUnattended({ project: data.root, sessionId, env: data.env, beatMs: 50 });
  assert.equal(finished.status, "COMPLETED");
  assert.equal(finished.runner.pid, process.pid);
  const call = await readJson(data.clis.log("claude"));
  assert.equal(call.unattended, sessionId, "la sesión lleva su id en el entorno: sus hooks la reconocen");
  assert.equal(call.token, "set", "con el token de la cuenta del proyecto, leído de su fichero");
  assert.equal(call.stdin, WAKE_PROMPT);
  assert.equal(call.args[call.args.indexOf("--session-id") + 1], launched.host_session);
  assert.equal((await readFile(join(data.root, ".Nilo", "runtime", "unattended", sessionId, "stdout.log"), "utf8")).includes("\"result\""), true);
  const [record] = (await wakeRuns({ env: data.env })).wakes;
  assert.deepEqual([record.projects[0].session.session_id, record.projects[0].session.status], [sessionId, "COMPLETED"]);
  await assert.rejects(superviseUnattended({ project: data.root, sessionId, env: data.env }), /UNATTENDED-SESSION-SUPERVISED/);
  // Su uso va al registro con la clave de la sesión del host (F2, 22.1.0): la misma que mediría su hook Stop.
  const [usage, ...others] = await readUsage(data.root, { source: "session" });
  assert.equal(others.length, 0);
  assert.deepEqual([usage.key, usage.provider, usage.account, usage.unattended_session, usage.model, usage.ending, usage.cost_usd],
    [`session:${launched.host_session}`, "claude", "cuenta-a", sessionId, "claude-opus-5-5", "COMPLETED", 0.05]);
});

test("con autonomy:off la sesión termina en el siguiente latido (W2)", async (t) => {
  const data = await setup(t);
  const slow = { ...data.env, FAKE_CLI_SLEEP_MS: "20000" };
  const second = await data.launch({ root: data.root, account: "claude:cuenta-a", env: data.env, machine: data.machine });
  const running = superviseUnattended({ project: data.root, sessionId: second.session_id, env: slow, beatMs: 100 });
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  await deactivateAutonomy({ project: data.root, env: data.env });
  const closed = await running;
  assert.equal(closed.status, "INTERRUPTED", JSON.stringify(closed));
  assert.equal(closed.interrupted.by, "autonomy");
  assert.match(closed.interrupted.why, /apagada/);
  await assert.rejects(data.launch({ root: data.root, account: "claude:cuenta-a", env: data.env, machine: data.machine }), /UNATTENDED-NOT-AUTHORIZED/);
});

test("su final sale de la taxonomía de K1: un cupo agotado queda EXHAUSTED con su reinicio (W2)", async (t) => {
  const data = await setup(t);
  const session = await data.launch({ root: data.root, account: "claude:cuenta-a", env: data.env, machine: data.machine });
  const ended = await superviseUnattended({ project: data.root, sessionId: session.session_id, env: { ...data.env, FAKE_CLI_ERROR: "exhausted" }, beatMs: 50 });
  assert.equal(ended.status, "EXHAUSTED");
  assert.ok(ended.resets_at);
  assert.deepEqual((await listUnattended(data.root)).map((entry) => entry.status), ["EXHAUSTED"]);
});

test("sus hooks la reconocen: su prompt no es presencia del propietario, la sesión se registra unattended y su Stop no empuja fuera del periodo (W2)", async (t) => {
  const data = await setup(t);
  const env = { ...data.env, NILO_UNATTENDED: "una-abc123-0a1b2c" };
  await autonomyHook({ project: data.root, input: { hook_event_name: "UserPromptSubmit", session_id: "S-auto" }, env });
  assert.deepEqual(await readPresence(data.root), {}, "la prompt de wake no cuenta como el propietario");
  await sessionHook({ project: data.root, host: "claude", input: { hook_event_name: "SessionStart", session_id: "S-auto" }, env });
  const session = await readJson(join(agentPaths(data.root).sessions, "S-auto.json"));
  assert.equal(session.unattended, "una-abc123-0a1b2c");
  assert.equal(session.default_role, "orchestrator");
  const pushing = await evaluateTurnEnd({ root: data.root, input: { session_id: "S-auto" }, env });
  assert.equal(pushing.decision, "block", "dentro del periodo, sigue con el paso de next");
  await deactivateAutonomy({ project: data.root, env: data.env });
  assert.deepEqual(await evaluateTurnEnd({ root: data.root, input: { session_id: "S-auto" }, env }), {}, "fuera del periodo, deja parar");
});

test("por la CLI: el supervisor desacoplado (unattended:supervise --run) corre la sesión y la cierra aunque quien la lanzó ya no esté (W2)", async (t) => {
  const data = await setup(t);
  const session = await launchUnattended({ root: data.root, account: "claude:cuenta-a", env: data.env, machine: data.machine });
  let current = await readUnattended(data.root, session.session_id);
  for (let waited = 0; current.status === "RUNNING" && waited < 60_000; waited += 250) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    current = await readUnattended(data.root, session.session_id);
  }
  assert.equal(current.status, "COMPLETED");
  assert.notEqual(current.runner.pid, process.pid, "lo cerró su propio supervisor, no este proceso");
});

test("el chat del propietario no detiene la autonomía: wake lanza con él escribiendo, y deja fuera sólo la initiative que trabaja su sesión (AU4, 1.3.0)", async (t) => {
  const data = await setup(t);
  await addAuthorizedWorkItem({ project: data.root, id: "UNIT-B", initiativeId: "otra", goal: "Documentar el despliegue del servicio", risk: "low",
    readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["ok"], tests: ["node --version"] });
  await activateAutonomy({ project: data.root, initiatives: ["fixture", "otra"], env: data.env });
  const wake = () => runWake({ env: data.env, launch: async (request) => ({ session_id: "u-falsa", step: request.step }), probe: () => ({ idle_minutes: 60, on_ac: true }) });
  await sessionHook({ project: data.root, host: "claude", input: { hook_event_name: "SessionStart", session_id: "S-owner" }, env: data.env });
  await autonomyHook({ project: data.root, input: { hook_event_name: "UserPromptSubmit", session_id: "S-owner" }, env: data.env });
  assert.ok((await readPresence(data.root))["S-owner"], "la presencia se sigue registrando para el parte");
  const open = await wake();
  assert.deepEqual(open.projects.map((entry) => entry.reason), ["launched"], "con el chat abierto y escribiendo");
  assert.equal(open.projects[0].step.initiative, "fixture");

  // Su sesión trabaja fixture: la autonomía no la toca y sigue con la siguiente de la lista.
  assert.equal((await takeLease(data.root, "S-owner", { initiative: "fixture" })).held, true);
  const aside = await wake();
  assert.deepEqual(aside.projects.map((entry) => entry.reason), ["launched"]);
  assert.equal(aside.projects[0].step.initiative, "otra");
  // Un lease caducado no retiene.
  await writeFile(join(data.root, ".Nilo", "runtime", "relay", "leases.json"), JSON.stringify({ schema_version: "2.0.0", initiatives: {
    fixture: { ...(await liveLeases(data.root)).fixture, expires_at: new Date(Date.now() - 1_000).toISOString() } } }));
  assert.equal((await wake()).projects[0].step.initiative, "fixture");
});

test("escribir no interrumpe a la desatendida ni la deja de empujar; el chat no recibe su initiative y el relevo se la pasa con el paso donde quedó (AU4, 1.3.0)", async (t) => {
  const { takeoverUnattended } = await import("#autonomy/unattended");
  const { nextAction } = await import("#work/next");
  const data = await setup(t);
  const session = await data.launch({ root: data.root, account: "claude:cuenta-a", step: { initiative: "fixture" }, env: data.env, machine: data.machine });
  const unattendedEnv = { ...data.env, NILO_UNATTENDED: session.session_id };
  await sessionHook({ project: data.root, host: "claude", input: { hook_event_name: "SessionStart", session_id: "S-auto" }, env: unattendedEnv });
  assert.deepEqual([(await liveLeases(data.root)).fixture.holder, (await liveLeases(data.root)).fixture.unattended], ["S-auto", session.session_id],
    "la desatendida toma su initiative al abrirse");
  const running = superviseUnattended({ project: data.root, sessionId: session.session_id, env: { ...data.env, FAKE_CLI_SLEEP_MS: "300000" }, beatMs: 100 });
  await sessionHook({ project: data.root, host: "claude", input: { hook_event_name: "SessionStart", session_id: "S-owner" }, env: data.env });
  // El propietario viene a trabajar la cola (SES1, 1.4.0): lo que trabaja la desatendida sigue sin ser suyo.
  const { setSessionPurpose } = await import("#agents/session-purpose");
  await setSessionPurpose({ project: data.root, sessionId: "S-owner", purpose: "work", env: data.env });
  await autonomyHook({ project: data.root, input: { hook_event_name: "UserPromptSubmit", session_id: "S-owner" }, env: data.env });
  assert.equal((await liveLeases(data.root)).fixture.holder, "S-auto", "escribir no le quita su initiative");
  assert.equal((await evaluateTurnEnd({ root: data.root, input: { session_id: "S-auto" }, env: unattendedEnv })).decision, "block", "y sigue empujando");
  const chat = await nextAction({ project: data.root, sessionId: "S-owner" });
  assert.notEqual(chat.active?.initiative_id, "fixture", "el chat no recibe pasos de su initiative");
  assert.deepEqual(chat.held_elsewhere.map((entry) => [entry.initiative, entry.unattended]), [["fixture", session.session_id]]);
  assert.match(chat.held_elsewhere[0].takeover, /nilo autonomy:takeover --session-id S-owner/);

  await assert.rejects(takeoverUnattended({ project: data.root, sessionId: "S-auto", env: unattendedEnv }), /AUTONOMY-UNATTENDED-FORBIDDEN/);
  const taken = await takeoverUnattended({ project: data.root, sessionId: "S-owner", env: data.env });
  assert.deepEqual([taken.session, taken.initiatives], [session.session_id, ["fixture"]]);
  assert.equal(taken.active.unit_id, "UNIT-A", "next le dice dónde quedó");
  assert.equal((await liveLeases(data.root)).fixture.holder, "S-owner");
  const ended = await running;
  assert.equal(ended.status, "INTERRUPTED");
  assert.equal(ended.interrupted.by, "takeover");
  assert.equal((await liveLeases(data.root)).fixture.holder, "S-owner", "cerrarla no suelta lo que ya es del chat");
  assert.equal((await nextAction({ project: data.root, sessionId: "S-owner" })).active?.unit_id, "UNIT-A");
  await assert.rejects(takeoverUnattended({ project: data.root, sessionId: "S-owner", env: data.env }), /AUTONOMY-TAKEOVER-NONE/);
});

test("un latido que escribe después del relevo no lo borra: la sesión se detiene igual (TK1)", async (t) => {
  const { takeoverUnattended } = await import("#autonomy/unattended");
  const { readUnattended, writeUnattended } = await import("#autonomy/unattended-store");
  const data = await setup(t);
  const session = await data.launch({ root: data.root, account: "claude:cuenta-a", step: { initiative: "fixture" }, env: data.env, machine: data.machine });
  await sessionHook({ project: data.root, host: "claude", input: { hook_event_name: "SessionStart", session_id: "S-owner" }, env: data.env });
  // El supervisor reescribe el registro entero desde su copia, que leyó antes del relevo.
  const beat = await readUnattended(data.root, session.session_id);
  await takeoverUnattended({ project: data.root, sessionId: "S-owner", env: data.env });
  await writeUnattended(data.root, { ...beat, heartbeat_at: new Date().toISOString() });
  const ended = await superviseUnattended({ project: data.root, sessionId: session.session_id, env: { ...data.env, FAKE_CLI_SLEEP_MS: "8000" }, beatMs: 50 });
  assert.deepEqual([ended.status, ended.interrupted?.by], ["INTERRUPTED", "takeover"]);
});

test("la desatendida que termina suelta su initiative: el siguiente despertar no espera a que caduque (W3)", async (t) => {
  const data = await setup(t);
  const session = await data.launch({ root: data.root, account: "claude:cuenta-a", step: { initiative: "fixture" }, env: data.env, machine: data.machine });
  await sessionHook({ project: data.root, host: "claude", input: { hook_event_name: "SessionStart", session_id: "S-auto" }, env: { ...data.env, NILO_UNATTENDED: session.session_id } });
  assert.ok((await liveLeases(data.root)).fixture);
  await superviseUnattended({ project: data.root, sessionId: session.session_id, env: data.env, beatMs: 50 });
  assert.deepEqual(await liveLeases(data.root), {});
  const next = await runWake({ env: data.env, launch: data.launch, probe: () => ({ idle_minutes: 60, on_ac: true }) });
  assert.deepEqual(next.projects.map((entry) => entry.reason), ["launched"]);
});

test("una sesión desatendida que agota el cupo pausa su cuenta hasta el reinicio: wake no la relanza, y otra cuenta de la máquina sí trabaja (Q1)", async (t) => {
  const { providerPause } = await import("#agents/external-providers");
  const data = await setup(t);
  // Un segundo proyecto en la misma máquina, con otra cuenta.
  const other = join(data.directory, "otro");
  await mkdir(other);
  await applyInstallPlan(await buildInstallPlan({ project: other, name: "Otro" }));
  const otherRoot = await resolveProject(other);
  initRepository(otherRoot);
  await asExistingInstallation(otherRoot);
  await addAuthorizedWorkItem({ project: otherRoot, id: "UNIT-B", goal: "Documentar el despliegue del servicio", risk: "low",
    readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["ok"], tests: ["node --version"] });
  await installAutonomy({ prove: provenInstall, project: otherRoot, type: "server", account: "claude:cuenta-b", env: data.env, platform: "linux", home: join(data.directory, "home"), run: () => ({ code: 0, stdout: "", stderr: "" }) });
  await writeFile(join(machinePaths(data.env).accounts, "claude@cuenta-b.env"), "CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-otro\n");
  const machine = await readMachine(data.env);
  await activateAutonomy({ project: otherRoot, initiatives: ["fixture"], env: data.env });
  const session = await data.launch({ root: data.root, account: "claude:cuenta-a", env: data.env, machine });
  const resets = Math.floor(Date.now() / 1000) + 2 * 3600;
  const ended = await superviseUnattended({ project: data.root, sessionId: session.session_id, env: { ...data.env, FAKE_CLI_ERROR: "exhausted", FAKE_CLI_RESET_EPOCH: String(resets) }, beatMs: 50 });
  assert.equal(ended.status, "EXHAUSTED");
  assert.equal(ended.account_paused.reason, "EXHAUSTED");
  const pause = await providerPause(data.root, "claude", { account: "cuenta-a" });
  assert.equal(pause.until, new Date(resets * 1000).toISOString());
  assert.equal(await providerPause(data.root, "claude", { account: "cuenta-b" }), null);
  const wake = await runWake({ env: data.env, launch: data.launch, probe: () => ({ idle_minutes: 60, on_ac: true }) });
  assert.deepEqual(wake.projects.map((entry) => [entry.account, entry.reason]), [["claude:cuenta-a", "account-paused"], ["claude:cuenta-b", "launched"]]);
  // Pasado el reinicio, la cuenta vuelve a trabajar.
  const after = await runWake({ env: data.env, launch: data.launch, now: () => new Date((resets + 60) * 1000), probe: () => ({ idle_minutes: 60, on_ac: true }) });
  assert.equal(after.projects[0].reason, "launched");

  // Una sesión caída (AUTH) no vence por tiempo: espera al propietario.
  const auth = await data.launch({ root: otherRoot, account: "claude:cuenta-b", env: data.env, machine });
  const closed = await superviseUnattended({ project: otherRoot, sessionId: auth.session_id, env: { ...data.env, FAKE_CLI_ERROR: "auth" }, beatMs: 50 });
  assert.equal(closed.status, "AUTH");
  assert.equal((await providerPause(otherRoot, "claude", { account: "cuenta-b", now: Date.now() + 30 * 86_400_000 })).reason, "AUTH");
});

test("lo desatendido es reversible: trabaja en nilo/auto/<initiative> y se lanza con las reglas de denegación del proveedor (L1)", async (t) => {
  const { UNATTENDED_DENY } = await import("#autonomy/unattended");
  const data = await setup(t);
  const wake = await runWake({ env: data.env, launch: data.launch, probe: () => ({ idle_minutes: 60, on_ac: true }) });
  const { session_id: sessionId, branch } = wake.projects[0].session;
  const initiative = wake.projects[0].step.initiative;
  assert.equal(branch, `nilo/auto/${initiative}`);
  assert.equal(data.git("rev-parse", "--abbrev-ref", "HEAD"), branch, "el repo quedó en la rama de lo desatendido");
  const session = await readUnattended(data.root, sessionId);
  assert.deepEqual(session.branch, { name: branch, from: "main" });
  const settings = session.command[session.command.indexOf("--settings") + 1];
  assert.equal(settings, `.Nilo/runtime/unattended/${sessionId}/settings.json`, "relativa: ninguna ruta del proyecto llega a la línea de comandos");
  const deny = JSON.parse(await readFile(join(data.root, settings), "utf8")).permissions.deny;
  for (const rule of ["Bash(git push:*)", "Bash(nilo deploy:*)", "Bash(nilo autonomy:*)", "Bash(systemctl:*)", "Bash(docker:*)", "Bash(npx prisma migrate:*)"]) assert.ok(deny.includes(rule), rule);
  assert.deepEqual(deny, [...UNATTENDED_DENY]);
  // Un segundo despertar en la misma initiative vuelve a su rama sin crearla otra vez.
  data.git("switch", "-q", "main");
  await rm(join(data.root, ".Nilo", "runtime", "unattended"), { recursive: true, force: true });
  const again = await runWake({ env: data.env, launch: data.launch, probe: () => ({ idle_minutes: 60, on_ac: true }) });
  assert.equal(again.projects[0].session.branch, branch);
  assert.equal(data.git("rev-parse", "--abbrev-ref", "HEAD"), branch);
  // Codex: su sandbox de escritura sin red deja fuera el push, el despliegue y las migraciones remotas.
  const codex = await setup(t, { account: "codex:default" });
  const launched = await codex.launch({ root: codex.root, account: "codex:default", env: codex.env, machine: codex.machine, step: { initiative } });
  const command = (await readUnattended(codex.root, launched.session_id)).command;
  assert.deepEqual(command.slice(command.indexOf("--sandbox"), command.indexOf("--sandbox") + 4), ["--sandbox", "workspace-write", "-c", "sandbox_workspace_write.network_access=false"]);
});

test("cada comando de Nilo que publica se niega en una sesión desatendida y no con el propietario (L1)", async (t) => {
  const { runDeploy } = await import("#execution/deploy");
  const { guardGitIdentity } = await import("#install/git-identity");
  const data = await setup(t);
  const unattended = { ...data.env, NILO_UNATTENDED: "una-abc123-0a1b2c" };
  await assert.rejects(runDeploy({ project: data.root, env: unattended }), /UNATTENDED-PUBLISH-FORBIDDEN: desplegar publica fuera de la máquina/);
  const push = await guardGitIdentity({ project: data.root, hook: "claude", command: "git push origin main", env: unattended });
  assert.deepEqual([push.ok, push.status, push.code], [false, "unattended", "UNATTENDED-PUBLISH-FORBIDDEN"]);
  assert.equal((await guardGitIdentity({ project: data.root, hook: "pre-push", stdin: "", env: unattended })).status, "unattended", "también desde el hook de git");
  // Con el propietario: el mismo comando sigue su camino de siempre (aquí, sin despliegue configurado).
  await assert.rejects(runDeploy({ project: data.root, env: data.env }), /DEPLOY-NOT-CONFIGURED/);
  assert.notEqual((await guardGitIdentity({ project: data.root, hook: "claude", command: "git push origin main", env: data.env })).status, "unattended");
  assert.equal((await guardGitIdentity({ project: data.root, hook: "claude", command: "git status", env: unattended })).status !== "unattended", true, "sólo lo que publica");
  // Quitar la variable del entorno no libra: mientras haya una sesión desatendida viva en el proyecto, se niega igual.
  await data.launch({ root: data.root, account: "claude:cuenta-a", env: data.env, machine: data.machine });
  await assert.rejects(runDeploy({ project: data.root, env: data.env }), /UNATTENDED-PUBLISH-FORBIDDEN/);
  assert.equal((await guardGitIdentity({ project: data.root, hook: "claude", command: "git push", env: data.env })).status, "unattended");
  // Con el propietario escribiendo en su chat (AU4, 1.3.0), lo que publica su sesión es suyo; la desatendida sigue negada por su entorno.
  await autonomyHook({ project: data.root, input: { hook_event_name: "UserPromptSubmit", session_id: "S-owner" }, env: data.env });
  await assert.rejects(runDeploy({ project: data.root, env: data.env }), /DEPLOY-NOT-CONFIGURED/);
  await assert.rejects(runDeploy({ project: data.root, env: unattended }), /UNATTENDED-PUBLISH-FORBIDDEN/);
});

test("el parte dice los despertares con su motivo y resultado, lo que hizo cada sesión desatendida y el estado del periodo; next lo nombra una vez al propietario (A1)", async (t) => {
  const { absenceReport } = await import("#agents/relay");
  const { applyNextEffects, nextAction, nextDecision } = await import("#work/next");
  // Lo que hace nilo next (V1, 22.4.1): entrega la decisión y después aplica sus efectos.
  const deliver = async (options, consumer = {}) => { const { payload, effects } = await nextDecision(options); await applyNextEffects(options.project, effects, consumer); return payload; };
  const { startAgentSession } = await import("#agents/agents");
  const data = await setup(t);
  const previous = process.env.NILO_HOME;
  process.env.NILO_HOME = data.env.NILO_HOME;
  t.after(() => { if (previous === undefined) delete process.env.NILO_HOME; else process.env.NILO_HOME = previous; });
  // Un despertar que lanza y cuya sesión termina, y otro fuera del periodo.
  const wake = await runWake({ env: data.env, launch: data.launch, probe: () => ({ idle_minutes: 60, on_ac: true }) });
  const sessionId = wake.projects[0].session.session_id;
  await superviseUnattended({ project: data.root, sessionId, env: data.env, beatMs: 50 });
  await deactivateAutonomy({ project: data.root, env: data.env });
  await runWake({ env: data.env, launch: data.launch, now: () => new Date(Date.now() + 2 * 3_600_000), probe: () => ({ idle_minutes: 60, on_ac: true }) });
  const report = await absenceReport({ project: data.root });
  assert.equal(report.autonomy.autonomy.state, "off");
  assert.equal(report.autonomy.wakes.launched.length, 1);
  assert.deepEqual([report.autonomy.wakes.launched[0].session, report.autonomy.wakes.launched[0].status], [sessionId, "COMPLETED"]);
  assert.deepEqual(report.autonomy.wakes.skipped, { inactive: 1 });
  assert.equal(report.autonomy.wakes.total, 2);
  const [done] = report.autonomy.unattended;
  assert.deepEqual([done.session_id, done.status, done.branch], [sessionId, "COMPLETED", wake.projects[0].session.branch]);
  assert.equal(done.last_message, "salida de claude");
  // El contexto de la sesión del propietario lo nombra una vez; una sesión desatendida no lo consume.
  await sessionHook({ project: data.root, host: "claude", input: { hook_event_name: "SessionStart", session_id: "S-auto" }, env: { ...data.env, NILO_UNATTENDED: "una-abc123-0a1b2c" } });
  assert.equal(Object.hasOwn(await deliver({ project: data.root, sessionId: "S-auto" }, { unattended: true }), "unattended_finished"), false);
  await startAgentSession({ project: data.root, provider: "claude", sessionId: "S-owner" });
  // Leer la decisión (la vista, wake) no lo consume: llega a quien lo entrega.
  assert.equal((await nextAction({ project: data.root, sessionId: "S-owner" })).unattended_finished.sessions.length, 1);
  const first = await deliver({ project: data.root, sessionId: "S-owner" });
  assert.deepEqual(first.unattended_finished.sessions.map((entry) => [entry.session_id, entry.status]), [[sessionId, "COMPLETED"]]);
  assert.equal(first.unattended_finished.autonomy.state, "off");
  assert.equal(first.unattended_finished.command, "nilo report");
  assert.equal(Object.hasOwn(await deliver({ project: data.root, sessionId: "S-owner" }), "unattended_finished"), false, "una vez");
  // Apagada, el parte lo dice.
  assert.equal((await absenceReport({ project: data.root })).autonomy.autonomy.state, "off");
});

test("la sesión de inspección vigila sin escribir código: sin autonomía de initiatives, sin cambiar de rama y sin editar ni commitear (AU2, 1.3.0)", async (t) => {
  const { INSPECT_DENY, UNATTENDED_DENY } = await import("#autonomy/unattended");
  const data = await setup(t);
  await deactivateAutonomy({ project: data.root, env: data.env });
  await assert.rejects(data.launch({ root: data.root, account: "claude:cuenta-a", env: data.env, machine: data.machine }), /UNATTENDED-NOT-AUTHORIZED/,
    "sin la lista no se abre una sesión de trabajo");
  await assert.rejects(data.launch({ root: data.root, account: "claude:cuenta-a", motive: "inspect", env: data.env, machine: data.machine }), /UNATTENDED-NOT-AUTHORIZED/,
    "ni una de inspección con la inspección apagada");
  await setInspection({ project: data.root, enabled: true, env: data.env });
  const inspection = await data.launch({ root: data.root, account: "claude:cuenta-a", motive: "inspect", env: data.env, machine: data.machine });
  const session = await readUnattended(data.root, inspection.session_id);
  assert.equal(session.branch, null);
  assert.equal(data.git("rev-parse", "--abbrev-ref", "HEAD"), "main", "la rama del propietario no cambia");
  const deny = JSON.parse(await readFile(join(data.root, session.command[session.command.indexOf("--settings") + 1]), "utf8")).permissions.deny;
  assert.deepEqual(deny, [...UNATTENDED_DENY, ...INSPECT_DENY]);
  for (const rule of ["Edit", "Write", "Bash(git commit:*)"]) assert.ok(deny.includes(rule), rule);
  assert.match(session.prompt, /no edites ni crees ficheros del proyecto, no hagas commits/);
  assert.doesNotMatch(session.prompt, /mantenimiento/);
});

test("apagar la inspección termina la sesión de inspección en el siguiente latido y no toca una de trabajo de initiatives (I3, 21.7.0)", async (t) => {
  const data = await setup(t);
  await setInspection({ project: data.root, enabled: true, env: data.env });
  const inspection = await data.launch({ root: data.root, account: "claude:cuenta-a", motive: "inspect", env: data.env, machine: data.machine });
  const launched = await readUnattended(data.root, inspection.session_id);
  assert.equal(launched.motive, "inspect");
  assert.equal(launched.prompt, INSPECT_PROMPT);
  const running = superviseUnattended({ project: data.root, sessionId: inspection.session_id, env: { ...data.env, FAKE_CLI_SLEEP_MS: "20000" }, beatMs: 100 });
  await new Promise((resolve) => setTimeout(resolve, 600));
  await setInspection({ project: data.root, enabled: false, env: data.env });
  const ended = await running;
  assert.equal(ended.status, "INTERRUPTED");
  assert.equal(ended.interrupted.by, "inspect-off");

  const work = await data.launch({ root: data.root, account: "claude:cuenta-a", env: data.env, machine: data.machine });
  assert.equal((await readUnattended(data.root, work.session_id)).prompt, WAKE_PROMPT);
  const finished = await superviseUnattended({ project: data.root, sessionId: work.session_id, env: data.env, beatMs: 50 });
  assert.notEqual(finished.status, "INTERRUPTED", "con la inspección apagada, el trabajo de initiatives sigue");
});

test("la sesión desatendida vive en su unidad nilo-unattended-<id>; si systemd-run falla queda FAILED con su motivo, sin otro camino (U1, 22.4.1)", async (t) => {
  const { detachNilo } = await import("#agents/external-agents");
  const data = await setup(t);
  const calls = [];
  const run = (command, args) => { calls.push([command, ...args]); return command === "systemctl" ? { code: 0, stdout: "", stderr: "" } : { code: 1, stdout: "", stderr: "Failed to start transient service unit" }; };
  const launch = (request) => launchUnattended({ ...request, detach: (args, log, env, options) => detachNilo(args, log, env, { ...options, platform: "linux", run }) });
  const wake = await runWake({ env: data.env, launch, probe: () => ({ idle_minutes: 60, on_ac: true }) });
  assert.equal(wake.projects[0].outcome, "failed");
  assert.match(wake.projects[0].why, /UNATTENDED-SUPERVISOR-FAILED.*systemd-run --user no arrancó la unidad nilo-unattended-una-/);
  const [session] = await listUnattended(data.root);
  assert.equal(session.status, "FAILED");
  assert.match(session.error, /Failed to start transient service unit/);
  assert.deepEqual(calls.map(([command]) => command), ["systemctl", "systemd-run"]);
  assert.ok(calls[1].includes(`--unit=nilo-unattended-${session.session_id}`));
});

test("la sesión desatendida corre con el modelo y el esfuerzo del perfil del proyecto; si la CLI rechaza el modelo termina clasificada y sin éxito (P2, 22.5.0)", async (t) => {
  const { setModelProfile } = await import("#agents/model-profile");
  const data = await setup(t);
  await setModelProfile({ project: data.root, profile: "economico" });
  const session = await data.launch({ root: data.root, account: "claude:cuenta-a", env: data.env, machine: data.machine });
  const record = await readUnattended(data.root, session.session_id);
  assert.deepEqual(record.command.slice(record.command.indexOf("--model"), record.command.indexOf("--model") + 2), ["--model", "sonnet"]);
  assert.deepEqual(record.profile, { name: "economico", model: "sonnet", effort: "high", applied: { model: "args", effort: "settings" } });
  const settings = JSON.parse(await readFile(join(data.root, record.command[record.command.indexOf("--settings") + 1]), "utf8"));
  assert.equal(settings.effortLevel, "high", "el esfuerzo de Claude va en effortLevel de sus settings");
  assert.ok(settings.permissions.deny.length);
  const rejected = await superviseUnattended({ project: data.root, sessionId: session.session_id, beatMs: 50,
    env: { ...data.env, FAKE_CLI_ERROR: "unknown", FAKE_CLI_STDERR: "model sonnet is not available for this account" } });
  assert.notEqual(rejected.status, "COMPLETED");
  assert.equal(rejected.status, "FAILED");

  const codex = await setup(t, { account: "codex:default" });
  await setModelProfile({ project: codex.root, profile: "maxima-calidad" });
  const launched = await codex.launch({ root: codex.root, account: "codex:default", env: codex.env, machine: codex.machine });
  const command = (await readUnattended(codex.root, launched.session_id)).command;
  assert.deepEqual(command.slice(-5), ["-m", "gpt-6.3-astra", "-c", "model_reasoning_effort=xhigh", "-"], "Codex: -m y -c model_reasoning_effort antes de la entrada");
});

test("la sesión desatendida que muere suelta los claims y las delegaciones de sus subagentes, y la siguiente retoma la misma unit (AU3, 1.3.0)", async (t) => {
  const { closeUnattended } = await import("#autonomy/unattended");
  const { openOrchestratorSession } = await import("#agents/agents");
  const { bindClaim, claimWorkItem } = await import("#work/claims");
  const { getWorkItem } = await import("#work/work-items");
  const { writeJsonAtomic } = await import("#core/json");
  const { nextAction } = await import("#work/next");
  const data = await setup(t);
  const launched = await data.launch({ root: data.root, account: "claude:cuenta-a", env: data.env, machine: data.machine });
  await openOrchestratorSession({ project: data.root, provider: "claude", sessionId: "host-muerta", unattended: launched.session_id });
  await openOrchestratorSession({ project: data.root, provider: "claude", sessionId: "host-propietario" });
  const { item } = await getWorkItem(data.root, "UNIT-A");
  const claim = await claimWorkItem({ project: data.root, id: "UNIT-A", owner: "dev-a", role: item.assigned_role ?? "developer", ttlSeconds: 3600 });
  await bindClaim({ project: data.root, claimId: claim.claim_id, agentId: "ag-a" });
  const delegation = (id, session) => writeJsonAtomic(join(agentPaths(data.root).delegations, `${id}.json`), { schema_version: "1.0.0", delegation_id: id,
    session_id: session, status: "DISPATCHED", agent_id: id === "D-muerta" ? "dev-a" : "otro", runtime_agent_id: id === "D-muerta" ? "ag-a" : "ag-otro",
    to_role: "developer", work_item_id: "UNIT-A", dispatched_at: new Date().toISOString() });
  await delegation("D-muerta", "host-muerta");
  await delegation("D-ajena", "host-propietario");
  assert.notEqual((await getWorkItem(data.root, "UNIT-A")).item.status, "READY", "la unit quedó tomada");

  // El host entero muere por cupo: su SubagentStop nunca corre.
  const session = await readUnattended(data.root, launched.session_id);
  const finished = await closeUnattended(data.root, session, { code: 1, stdout: "", stderr: "You've hit your 5-hour limit · resets 11:40am (UTC)" });
  assert.deepEqual(finished.released, { units: ["UNIT-A"], delegations: ["D-muerta"] });
  assert.deepEqual((await readUnattended(data.root, launched.session_id)).released, finished.released, "queda en su registro");
  await assert.rejects(readFile(join(data.root, ".Nilo", "runtime", "claims", "UNIT-A.json"), "utf8"), /ENOENT/, "ningún claim suyo queda vivo");
  assert.equal((await getWorkItem(data.root, "UNIT-A")).item.status, "READY", "la unit vuelve a su estado");
  const read = (id) => readJson(join(agentPaths(data.root).delegations, `${id}.json`));
  assert.equal((await read("D-muerta")).status, "DISPATCHED", "CL1 conserva la delegación para las rondas siguientes");
  assert.ok((await read("D-muerta")).agent_ended_at, "el subagente quedó parado");
  assert.equal((await read("D-ajena")).status, "DISPATCHED", "lo que no nació de ella no se toca");

  // La siguiente sesión desatendida retoma la misma initiative y la misma unit.
  const resumed = await nextAction({ project: data.root, scope: ["fixture"] });
  assert.equal(resumed.active?.unit_id, "UNIT-A");
  assert.equal(resumed.active?.initiative_id, "fixture");
});
