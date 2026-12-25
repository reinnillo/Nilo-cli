import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { syncAgentIntegration } from "#agents/hooks";
import { sessionContextPath } from "#agents/session-context";
import { absenceReport, executableStep, autonomyHook } from "#agents/relay";
import { updateWorkItem } from "#work/work-items";
import { paintStatusline } from "#agents/statusline";
import { safeSessionName } from "#core/session-key";
import { claimWorkItem } from "#work/claims";
import { addQuestions } from "#work/human-gate";
import { configureAutonomy, readPresence, recordPresence, relayPaths } from "#agents/relay-state";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import { handlerOf } from "./support/hook-entry.mjs";

/**
 * La sesión sigue sin el propietario (A2, 6.0.0) y el parte de ausencia (A3).
 *
 * Al terminar un turno con un paso ejecutable que no es suyo, Stop hace seguir a
 * la sesión con ese paso mientras el trabajo avance. Desde 15.0.0 (C1) el
 * contexto no corta nada: no hay límite que retenga un mensaje del propietario
 * ni que lance una sesión nueva; la compactación es la del proveedor.
 */

const OWNER = "11111111-aaaa-bbbb-cccc-000000000001";

async function fixture(name, { unit = true } = {}) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-relevo-"));
  const created = join(parent, name);
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Relevo" }));
  const root = await resolveProject(created);
  if (unit) await addAuthorizedWorkItem({ project: root, id: "UNIT-RELEVO", goal: "Unit para probar el relevo autonomo", risk: "low",
    readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["node --version"] });
  return { root, parent, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

/** La medida que dejaría la statusline: `pct` % de una ventana de 1M. */
async function measure(root, sessionId, pct, model = "claude-opus-5-5") {
  const path = sessionContextPath(root, sessionId);
  await mkdir(join(root, ".Nilo", "runtime", "context"), { recursive: true });
  await writeFile(path, JSON.stringify({ window: 1_000_000, tokens: pct * 10_000, pct, model, at: new Date().toISOString() }), "utf8");
}

/** Un `claude` falso en proceso: registra cualquier llamada, que no debería haber. */
function fakeCli() {
  const calls = [];
  return { calls, run: async (args) => { calls.push(args); return { code: 0, stdout: "[]", stderr: "" }; }, detached: (args) => { calls.push(args); } };
}

const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60_000);
const stop = (root, sessionId, deps, extra = {}) => autonomyHook({ project: root, deps,
  input: { hook_event_name: "Stop", cwd: root, session_id: sessionId, permission_mode: "default", stop_hook_active: false, background_tasks: [], ...extra } });
const prompt = (root, text, deps, session = OWNER) => autonomyHook({ project: root, deps,
  input: { hook_event_name: "UserPromptSubmit", cwd: root, session_id: session, prompt: text, permission_mode: "default" } });

test("el contexto no corta nada: a cualquier medida el mensaje del propietario llega y Stop sigue en la misma sesión", async (t) => {
  const data = await fixture("sin-corte"); t.after(data.cleanup);
  const cli = fakeCli();
  for (const pct of [12, 30, 31, 95]) {
    await measure(data.root, OWNER, pct);
    const sent = await prompt(data.root, `sigue con lo tuyo al ${pct} %`, { cli });
    assert.notEqual(sent.decision, "block", `al ${pct} % el mensaje llega al modelo`);
    const turn = await stop(data.root, OWNER, { cli });
    assert.equal(turn.systemMessage, undefined, `al ${pct} % no hay aviso de límite`);
    await updateWorkItem(data.root, "UNIT-RELEVO", { status: pct % 2 ? "READY" : "IN_PROGRESS" });
  }
  assert.deepEqual(cli.calls, [], "nunca abre ni detiene otra sesión");
  assert.deepEqual((await readdir(relayPaths(data.root).directory)).filter((name) => name.startsWith("held-")), [], "nada queda retenido");
});

test("Stop no sigue con trabajo en segundo plano ni con la autonomía desactivada", async (t) => {
  const data = await fixture("guardas"); t.after(data.cleanup);
  await recordPresence(data.root, OWNER, { now: minutesAgo(60) });
  const cli = fakeCli();
  await measure(data.root, OWNER, 40);
  assert.deepEqual(await stop(data.root, OWNER, { cli }, { background_tasks: [{ id: "bash-1" }] }), {});
  assert.deepEqual(await stop(data.root, OWNER, { cli }, { session_crons: [{ id: "cron-1" }] }), {});
  await configureAutonomy({ project: data.root, enabled: false });
  assert.deepEqual(await stop(data.root, OWNER, { cli }), {});
  await configureAutonomy({ project: data.root, enabled: true });
  assert.equal((await stop(data.root, OWNER, { cli })).decision, "block");
  assert.deepEqual(cli.calls, []);
});

test("sólo un paso ejecutable y ajeno al propietario justifica seguir sin él", () => {
  const base = { open_units: 1, next: { command: "nilo claim --id U --owner O --role R" } };
  assert.equal(executableStep(base).ok, true);
  assert.equal(executableStep({ ...base, open_units: 0 }).ok, false);
  assert.equal(executableStep({ ...base, next: { ...base.next, owner_decision: true } }).ok, false);
  // P1 (8.0.0): ningún comando de Nilo es un gate del propietario.
  for (const command of ["nilo quality:validation:add --id v --category unit --scope . --command X --apply", "nilo execution:approve --proposal P --apply",
    "nilo agents:integration --apply", "nilo git:identity:apply --apply"]) {
    assert.equal(executableStep({ ...base, next: { command } }).ok, true, command);
  }
  assert.equal(executableStep({ ...base, next: null }).ok, false);
});

test("el hook, ejecutado como lo ejecuta Claude Code, hace seguir la sesión y un fallo del CLI no la rompe", async (t) => {
  const data = await fixture("hook"); t.after(data.cleanup);
  const applied = await syncAgentIntegration({ project: data.root, apply: true });
  assert.ok(applied.events.some((entry) => entry.event === "Stop"));
  const settings = JSON.parse(await readFile(join(data.root, ".claude", "settings.local.json"), "utf8"));
  assert.match(handlerOf(settings.hooks.Stop[0].hooks[0]), /claude-autonomy-hook\.mjs/);
  await measure(data.root, OWNER, 50);
  const hook = join(data.root, ".Nilo", "hooks", "claude-autonomy-hook.mjs");
  const run = (input) => new Promise((resolve) => {
    const child = execFile(process.execPath, [hook], (error, stdout) => resolve({ error, stdout }));
    child.stdin.end(JSON.stringify(input));
  });
  const { error, stdout } = await run({ hook_event_name: "Stop", cwd: data.root, session_id: OWNER, permission_mode: "acceptEdits", background_tasks: [] });
  assert.equal(error, null, "un hook que falla bloquearía la sesión del propietario");
  assert.equal(JSON.parse(stdout).decision, "block");
  const broken = await run({ hook_event_name: "Stop", cwd: join(data.parent, "no-existe") });
  assert.equal(broken.error, null);
  assert.equal(broken.stdout, "");
});

async function withGit(root) {
  const git = (args) => execFileSync("git", args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  git(["init"]); git(["config", "user.email", "r@e.invalid"]); git(["config", "user.name", "R"]);
  git(["add", "."]); git(["commit", "-m", "base"]);
  return git;
}

test("el parte de ausencia resume units, commits, decisiones abiertas y paso actual desde la última presencia", async (t) => {
  const data = await fixture("parte"); t.after(data.cleanup);
  const git = await withGit(data.root);
  await addAuthorizedWorkItem({ project: data.root, id: "UNIT-DECIDIR", goal: "Unit que espera una decision del propietario", risk: "low",
    readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["node --version"] });
  await prompt(data.root, "me voy a una reunión", {});
  await recordPresence(data.root, OWNER, { now: minutesAgo(30),
    snapshot: (await readPresence(data.root))[OWNER].snapshot });
  // Mientras no está: un commit, una unit que cambia y una decisión que queda abierta.
  await writeFile(join(data.root, "nuevo.txt"), "hecho\n", "utf8");
  git(["add", "nuevo.txt"]); git(["commit", "-m", "trabajo sin el propietario"]);
  await updateWorkItem(data.root, "UNIT-RELEVO", { status: "BLOCKED" });
  await addQuestions(data.root, "fixture", [{ header: "Publicar", question: "¿Publicamos ya?", affects: ["UNIT-DECIDIR"],
    options: [{ label: "Sí", description: "Se publica" }, { label: "No", description: "Se espera" }] }], { source: "orchestrator" });

  const report = await absenceReport({ project: data.root });
  assert.deepEqual(report.units, [{ id: "UNIT-RELEVO", from: "READY", to: "BLOCKED" }]);
  assert.equal(report.commits.length, 1);
  assert.match(report.commits[0], /trabajo sin el propietario/);
  assert.deepEqual(report.human_gate, [{ initiative_id: "fixture", id: "Q-001", question: "¿Publicamos ya?" }]);
  assert.ok(report.next?.command);
});

test("Stop no manda al orchestrator el paso de un subagente: lo nombra para relanzarlo si no está en marcha (S1, 9.0.0)", async (t) => {
  const data = await fixture("paso-ajeno"); t.after(data.cleanup);
  await measure(data.root, OWNER, 12);
  await claimWorkItem({ project: data.root, id: "UNIT-RELEVO", owner: "dev-relevo", role: "developer" });
  const { reason } = await stop(data.root, OWNER, { cli: fakeCli() });
  assert.match(reason, /nilo history:record --id UNIT-RELEVO --role developer /);
  assert.match(reason, /Lo ejecuta el subagente dev-relevo \(developer\): si no está en marcha, relánzalo/);
});

test("Stop hace seguir a la sesión con el paso de next mientras haya progreso, y la deja parar sin él", async (t) => {
  const data = await fixture("seguir"); t.after(data.cleanup);
  await measure(data.root, OWNER, 12);
  const cli = fakeCli();
  const first = await stop(data.root, OWNER, { cli });
  assert.equal(first.decision, "block");
  assert.match(first.reason, /nilo claim --id UNIT-RELEVO/);
  const second = await stop(data.root, OWNER, { cli }, { stop_hook_active: true });
  assert.equal(second.decision, "block");
  assert.match(second.reason, /no cambió/);
  assert.deepEqual(await stop(data.root, OWNER, { cli }, { stop_hook_active: true }), {}, "dos bloqueos sin progreso: para");

  // El trabajo avanza (la unit cambia): vuelve a seguir.
  await updateWorkItem(data.root, "UNIT-RELEVO", { status: "IN_PROGRESS" });
  assert.equal((await stop(data.root, OWNER, { cli })).decision, "block");
  // Otra sesión no recibe la initiative que trabaja ésta (AU4, 1.3.0); suelta, la sigue, también sin medida real.
  assert.deepEqual(await stop(data.root, "sin-medida", { cli }), {});
  await autonomyHook({ project: data.root, input: { hook_event_name: "SessionEnd", cwd: data.root, session_id: OWNER } });
  assert.equal((await stop(data.root, "sin-medida", { cli })).decision, "block");
  await autonomyHook({ project: data.root, input: { hook_event_name: "SessionEnd", cwd: data.root, session_id: "sin-medida" } });

  // Una decisión del propietario, trabajo en vuelo o la autonomía desactivada: para.
  assert.deepEqual(await stop(data.root, OWNER, { cli }, { background_tasks: [{ id: "agente-1" }] }), {});
  await configureAutonomy({ project: data.root, enabled: false });
  assert.deepEqual(await stop(data.root, OWNER, { cli }), {});
  await configureAutonomy({ project: data.root, enabled: true });
  // Con todo el trabajo retenido por el Human-Gate, el paso es preguntarlo: para.
  await addQuestions(data.root, "fixture", [{ header: "Seguir", question: "¿Seguimos con la unit?",
    options: [{ label: "Sí", description: "Se sigue" }, { label: "No", description: "Se para" }] }], { source: "orchestrator" });
  assert.deepEqual(await stop(data.root, OWNER, { cli }), {});
  assert.deepEqual(cli.calls, []);

  // El sync sube el tope de bloqueos seguidos de Claude Code.
  await syncAgentIntegration({ project: data.root, apply: true });
  const settings = JSON.parse(await readFile(join(data.root, ".claude", "settings.local.json"), "utf8"));
  assert.equal(settings.env.CLAUDE_CODE_STOP_HOOK_BLOCK_CAP, "40");
});

test("la sesión que termina suelta sus initiatives: sólo el titular, por su session_id; la desatendida por su id; un lease vencido no se toca (U4, 22.4.1; AU4, 1.3.0)", async (t) => {
  const { liveLeases, releaseLease, takeLease } = await import("#agents/relay-state");
  const { hooksFor } = await import("#agents/hooks");
  const data = await fixture("mando", { unit: false });
  t.after(data.cleanup);
  const end = (session) => autonomyHook({ project: data.root, input: { hook_event_name: "SessionEnd", cwd: data.root, session_id: session, reason: "prompt_input_exit" } });
  // Los dos proveedores instalan SessionEnd sobre el mismo hook de autonomía.
  assert.deepEqual(hooksFor("claude").filter((entry) => entry.event === "SessionEnd").map((entry) => entry.handler), ["autonomy"]);
  assert.deepEqual(hooksFor("codex").filter((entry) => entry.event === "SessionEnd").map((entry) => entry.handler), ["codexAutonomy"]);

  await takeLease(data.root, OWNER, { initiative: "una" });
  // Otra sesión viva no se la quita, y la que termina sin ella tampoco la suelta.
  assert.deepEqual(await takeLease(data.root, "host-desatendida", { initiative: "una", unattended: "una-1" }), { held: false, holder: OWNER, unattended: null });
  await end("22222222-aaaa-bbbb-cccc-000000000002");
  assert.equal((await liveLeases(data.root)).una.holder, OWNER);
  await end(OWNER);
  assert.deepEqual(await liveLeases(data.root), {}, "el siguiente wake no espera a que caduque");

  // La desatendida: su supervisor suelta las suyas por su id, aunque el host termine sin SessionEnd; las de otra sesión siguen.
  await takeLease(data.root, "host-desatendida", { initiative: "una", unattended: "una-1" });
  await takeLease(data.root, OWNER, { initiative: "otra" });
  assert.deepEqual(await releaseLease(data.root, { unattended: "una-otra" }), []);
  assert.deepEqual(await releaseLease(data.root, { unattended: "una-1" }), ["una"]);
  assert.deepEqual(Object.keys(await liveLeases(data.root)), ["otra"]);

  // Un lease vencido no retiene a nadie y no se suelta otra vez.
  await releaseLease(data.root, { holder: OWNER });
  await takeLease(data.root, OWNER, { initiative: "vieja", now: new Date(Date.now() - 2 * 3_600_000) });
  assert.deepEqual(await liveLeases(data.root), {});
  assert.deepEqual(await releaseLease(data.root, { holder: OWNER }), []);
  assert.equal((await takeLease(data.root, "otra-sesion", { initiative: "vieja" })).held, true);
});

/** EI3 (1.8.0): el hook de contexto sólo corre al empezar el turno, y la barra seguía con el paso de una unit ya cerrada. */
test("al terminar el turno la barra deja de nombrar una unit cerrada, también si no se calculó el paso, y conserva lo demás", async (t) => {
  const data = await fixture("barra"); t.after(data.cleanup);
  const path = join(data.root, ".Nilo", "runtime", "context", `hook-${safeSessionName(OWNER)}.json`);
  const seen = { hash: "h", view: { next: "x" }, unit: "UNIT-RELEVO", step: "Reclamar la unit con el rol que va a trabajarla", placement: { initiative: "fixture", phase: "P-000", block: "B-000", unit: "U-000" }, actor_role: "developer" };
  const paint = async () => (await paintStatusline({ root: data.root, input: { session_id: OWNER }, env: { NO_COLOR: "1" } })).split("\n")[0];
  await stop(data.root, OWNER);
  await assert.rejects(readFile(path, "utf8"), { code: "ENOENT" }, "sin foto del hook no se inventa una");
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, JSON.stringify(seen), "utf8");
  await stop(data.root, OWNER, {}, { background_tasks: [{ id: "agente-1" }] });
  assert.match(await paint(), /U-000 · Reclamar la unit/, "abierta y sin paso nuevo, se queda");
  await stop(data.root, OWNER);
  assert.match(await paint(), /Lo siguiente es seguir con «Unit para probar el relevo autonomo»/, "el paso que calculó el fin de turno");
  await updateWorkItem(data.root, "UNIT-RELEVO", { status: "DONE" });
  await writeFile(path, JSON.stringify(seen), "utf8");
  await stop(data.root, OWNER, {}, { background_tasks: [{ id: "agente-1" }] });
  assert.equal(await paint(), "Nilo {orchestrator}");
  await writeFile(path, JSON.stringify(seen), "utf8");
  await stop(data.root, OWNER);
  assert.match(await paint(), /^Nilo \{orchestrator\} · (?!.*U-000).*agente/, "el paso de ahora, dicho para el propietario");
  const left = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual([left.hash, left.view], [seen.hash, seen.view], "lo que el hook usa para callar lo que no cambió sigue igual");
});
