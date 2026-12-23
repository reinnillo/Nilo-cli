import test from "node:test";
import assert from "node:assert/strict";
import "./support/codex-home.mjs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { exists, resolveProject } from "#core/paths";
import { readJson } from "#core/json";
import { sessionHook } from "#agents/agents";
import { agentPaths } from "#agents/delegation-store";
import { recordPresence, takeLease } from "#agents/relay-state";
import { sessionFailureHook, sessionLimitNotice } from "#agents/session-limit";
import { autonomyStatus } from "#autonomy/autonomy";
import { machinePaths } from "#autonomy/machine";
import { runResume } from "#autonomy/resume";
import { pendingAppointments, setResume } from "#autonomy/resume-store";
import { resumeTimer } from "#autonomy/timer";
import { launchUnattended, listUnattended, superviseUnattended } from "#autonomy/unattended";
import { readUsage, recordUsage } from "#runtime/usage-ledger";
import { addAuthorizedWorkItem, asExistingInstallation } from "./support/planning.mjs";
import { fakeClis } from "./support/fake-cli.mjs";
import { initRepository } from "./support/git-repo.mjs";

/** MC7 (1.7.3): lo que se cortó por el cupo sigue solo a la hora en que vuelve, y sólo si el propietario lo pidió y no ha vuelto. */
const CHAT = "35cf012a-326f-42c6-9019-409c017f3d2b";
const CUT = new Date("2026-12-22T10:00:00.000Z");
const DUE = new Date("2026-12-22T20:11:00.000Z");

/** Un proyecto con una initiative en marcha en el chat del propietario, su única cuenta y un sistema que sólo anota. */
async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), "nilo reanudar "));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5 }));
  await mkdir(join(directory, "proyecto"));
  const root = await resolveProject(join(directory, "proyecto"));
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Reanudar" }));
  const git = initRepository(root);
  await asExistingInstallation(root);
  await addAuthorizedWorkItem({ project: root, id: "UNIT-A", goal: "Documentar la puesta en marcha del servicio", risk: "low",
    readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["ok"], tests: ["node --version"] });
  const clis = await fakeClis(directory, ["claude", "codex"]);
  const env = { ...clis.env, NILO_HOME: join(directory, "nilo-home") };
  for (const key of ["NILO_ACCOUNT_CLAUDE", "NILO_ACCOUNT_CODEX", "NILO_UNATTENDED", "NILO_EXTERNAL_RUN", "CLAUDE_ENV_FILE"]) delete env[key];
  const previous = process.env.NILO_HOME;
  process.env.NILO_HOME = env.NILO_HOME;
  t.after(() => { if (previous === undefined) delete process.env.NILO_HOME; else process.env.NILO_HOME = previous; });
  const commands = [];
  const system = { platform: "linux", home: join(directory, "home"), run: (command, args) => { commands.push([command, ...args].join(" ")); return { code: 0, stdout: "Linger=yes\n", stderr: "" }; } };
  await sessionHook({ project: root, input: { hook_event_name: "SessionStart", session_id: CHAT, source: "startup" }, env });
  await takeLease(root, CHAT, { initiative: "fixture", now: new Date(CUT.getTime() - 3 * 3_600_000) });
  const cut = (now = CUT) => sessionFailureHook({ project: root, env, now: now.getTime(), ...system,
    input: { hook_event_name: "StopFailure", session_id: CHAT, error: "rate_limit", last_assistant_message: "You've hit your 5-hour limit · resets 8:10pm (UTC)" } });
  const detached = [];
  const launch = (request) => launchUnattended({ ...request, detach: async (args) => { detached.push(args); } });
  const wake = (now = DUE, override = {}) => runResume({ env, now: () => now, launch, ...system, ...override });
  const timer = join(system.home, ".config", "systemd", "user", "nilo-resume.timer");
  return { root, env, git, clis, system, commands, cut, wake, detached, timer, on: () => setResume({ project: root, enabled: true, env, ...system }), off: () => setResume({ project: root, enabled: false, env, ...system }) };
}

test("el corte deja una cita a la hora del proveedor, y al llegar sigue esa conversación y sólo esa initiative, en su rama", async (t) => {
  const data = await setup(t);
  await data.cut();
  assert.deepEqual(await pendingAppointments(data.root, data.env), [], "apagado por defecto: no hay cita");
  assert.equal(await exists(data.timer), false);
  await data.on();
  await data.cut();
  const [appointment] = await pendingAppointments(data.root, data.env);
  assert.deepEqual([appointment.session_id, appointment.initiative, appointment.account, appointment.due_at], [CHAT, "fixture", "default", DUE.toISOString()], "su lease venció a mitad del turno y se sabe igual");
  assert.match(await readFile(data.timer, "utf8"), /OnCalendar=2026-12-22 20:11:00 UTC\nPersistent=true/, "un equipo apagado a esa hora lo corre al encenderse");
  assert.match(await sessionLimitNotice(data.root, { env: data.env, now: CUT.getTime() }), /reanudará la conversación 35cf012a.* el 2026-12-22T20:11.*fixture.*resume:off/);
  assert.deepEqual((await autonomyStatus({ env: data.env, ...data.system })).resume.appointments.map((entry) => entry.due_at), [DUE.toISOString()]);
  // Antes de la hora no pasa nada.
  assert.deepEqual((await data.wake(new Date("2026-12-22T19:00:00Z"))).results, []);
  const { results: [result] } = await data.wake();
  assert.deepEqual([result.outcome, result.branch], ["launched", "nilo/auto/fixture"]);
  const [session] = await listUnattended(data.root);
  assert.deepEqual([session.motive, session.host_session, session.step.initiative], ["quota-reset", CHAT, "fixture"]);
  assert.deepEqual(session.command.slice(0, 8), ["claude", "-p", "--output-format", "json", "--permission-mode", "acceptEdits", "--resume", CHAT]);
  assert.match(session.prompt, /sólo con la initiative fixture/);
  assert.deepEqual([(await pendingAppointments(data.root, data.env)).length, await exists(data.timer)], [0, false], "cumplida, no queda nada puesto");
  // La sesión reanudada se reconoce como desatendida, y vuelve a ser del propietario cuando él la abre.
  const record = () => readJson(join(agentPaths(data.root).sessions, `${CHAT}.json`));
  const open = (env) => sessionHook({ project: data.root, input: { hook_event_name: "SessionStart", session_id: CHAT, source: "resume" }, env });
  await open({ ...data.env, NILO_UNATTENDED: session.session_id });
  assert.equal((await record()).unattended, session.session_id);
  await open(data.env);
  assert.equal((await record()).unattended, undefined);
});

test("no sigue si el propietario volvió, si otra sesión lleva la initiative o si lo apagó", async (t) => {
  const data = await setup(t);
  await data.on();
  await data.cut();
  await recordPresence(data.root, CHAT, { now: new Date("2026-12-22T20:10:30Z") });
  assert.deepEqual((await data.wake()).results.map((entry) => entry.reason), ["owner-back"]);
  await data.cut(new Date("2026-12-22T20:10:40Z"));
  const again = new Date("2026-12-23T20:11:00Z");
  await takeLease(data.root, "otra-sesion", { initiative: "fixture", now: again });
  assert.deepEqual((await data.wake(again)).results.map((entry) => entry.reason), ["held-elsewhere"]);
  await data.cut(again);
  assert.deepEqual(await pendingAppointments(data.root, data.env), [], "la initiative ya no es de esta conversación: no hay nada que seguir");
  await takeLease(data.root, CHAT, { initiative: "fixture", now: new Date("2026-12-23T22:00:00Z") });
  await data.cut(new Date("2026-12-23T22:30:00Z"));
  const { cancelled } = await data.off();
  assert.equal(cancelled.length, 1);
  assert.deepEqual([(await data.wake(new Date("2026-12-25T00:00:00Z"))).results, await exists(data.timer)], [[], false]);
  assert.deepEqual(await listUnattended(data.root), []);
  await assert.rejects(setResume({ project: data.root, enabled: true, env: { ...data.env, NILO_UNATTENDED: "una-x-1" }, ...data.system }), /encender la reanudación/);
});

test("si el cupo se vuelve a agotar deja otra cita, con tope, y no pierde lo que ya había gastado la conversación", async (t) => {
  const data = await setup(t);
  await data.on();
  await data.cut();
  await recordUsage(data.root, { source: "session", provider: "claude", account: "default", session_id: CHAT, tokens: { input: 90_000, output: 0 } });
  const seen = [];
  let now = DUE;
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    const { results } = await data.wake(now);
    if (!results.length) break;
    seen.push(results[0].outcome);
    const session = (await listUnattended(data.root)).at(-1);
    const reset = Math.floor(Date.now() / 1000) + 3600;
    const closed = await superviseUnattended({ project: data.root, sessionId: session.session_id, system: data.system, env: { ...data.env, FAKE_CLI_ERROR: "exhausted", FAKE_CLI_RESET_EPOCH: String(reset) } });
    assert.equal(closed.status, "EXHAUSTED");
    now = new Date((reset + 120) * 1000 + attempt * 60_000);
  }
  assert.deepEqual(seen, ["launched", "launched", "launched", "launched", "launched"], "cinco seguidas y no más");
  assert.deepEqual((await readUsage(data.root, { source: "session" })).map((entry) => entry.tokens.input), [90_000], "su propio hook mide el acumulado: un tramo no lo sustituye");
});

test("apagarlo detiene la que ya se reanudó, y la inspección o una lista autorizada no la autorizan", async (t) => {
  const data = await setup(t);
  await data.on(); await data.cut(); await data.wake();
  const [session] = await listUnattended(data.root);
  await data.off();
  const closed = await superviseUnattended({ project: data.root, sessionId: session.session_id, system: data.system, beatMs: 50, env: { ...data.env, FAKE_CLI_SLEEP_MS: "8000" } });
  assert.deepEqual([closed.status, closed.interrupted?.by], ["INTERRUPTED", "resume-off"]);
});

test("cada sistema recupera la hora perdida con el equipo apagado", () => {
  const options = { home: "/casa", niloHome: "/casa/.nilo", node: "/bin/node", cli: "/nilo/bin/nilo.mjs", path: "/bin", at: DUE };
  const windows = resumeTimer({ ...options, platform: "win32" });
  assert.match(windows.files[0].content, /<StartBoundary>2026-12-22T20:11:00Z<\/StartBoundary>/);
  assert.match(windows.files[0].content, /<StartWhenAvailable>true/);
  assert.match(windows.files[0].content, /<Arguments>&quot;\/nilo\/bin\/nilo\.mjs&quot; resume:run<\/Arguments>|<Arguments>"\/nilo\/bin\/nilo\.mjs" resume:run<\/Arguments>/);
  assert.match(resumeTimer({ ...options, platform: "linux" }).files[1].content, /Persistent=true/);
  assert.match(resumeTimer({ ...options, platform: "darwin" }).files[0].content, /StartInterval<\/key><integer>900/);
  assert.throws(() => resumeTimer({ ...options, platform: "aix" }), /AUTONOMY-PLATFORM-UNSUPPORTED/);
});
