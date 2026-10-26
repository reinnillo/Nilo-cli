import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { syncAgentIntegration } from "#agents/hooks";
import { nextAction } from "#work/next";
import { sessionContextPath } from "#agents/session-context";
import { absenceReport, executableStep, relayHook, relayStatus, stopRelay } from "#agents/relay";
import { readHeld } from "#agents/context-gate";
import { technicalFragments } from "#core/plain-language";
import { updateWorkItem } from "#work/work-items";
import { claimWorkItem } from "#work/claims";
import { addQuestions } from "#work/human-gate";
import { RELAY_MARKER, configureAutonomy, readChain, readPresence, recordPresence } from "#agents/relay-state";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

/**
 * Relevo autónomo (A1, 6.0.0).
 *
 * Al 30 % de la ventana real, la sesión sin el propietario se releva sola a una
 * sesión nueva en segundo plano (`claude --bg`) con contexto 0; con el
 * propietario presente, se le pide `/clear`. `claude` se sustituye siempre: las
 * pruebas nunca abren sesiones reales.
 */

const OWNER = "11111111-aaaa-bbbb-cccc-000000000001";
const RELAY_SHORT = "abcd1234";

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

/** Un `claude` falso en proceso: registra las llamadas y lista las sesiones que lanzó. */
function fakeCli({ launch = { code: 0, stdout: `\u001b[36mbackgrounded · ${RELAY_SHORT}\u001b[0m · nilo-relevo-relevo-1\n` }, sessions = [] } = {}) {
  const calls = [];
  const detachedCalls = [];
  return { calls, detachedCalls, sessions,
    run: async (args) => {
      calls.push(args);
      if (args[0] === "--bg") {
        if (launch.code === 0) sessions.push({ sessionId: `${launch.stdout.match(/([0-9a-f]{8})/)[1]}-0000-0000`, kind: "background", status: "busy" });
        return { stderr: "", ...launch };
      }
      if (args[0] === "agents") return { code: 0, stdout: JSON.stringify(sessions), stderr: "" };
      if (args[0] === "stop") return { code: 0, stdout: "", stderr: "" };
      return { code: 1, stdout: "", stderr: "desconocido" };
    },
    detached: (args) => { detachedCalls.push(args); } };
}

const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60_000);
const stop = (root, sessionId, deps, extra = {}) => relayHook({ project: root, deps,
  input: { hook_event_name: "Stop", cwd: root, session_id: sessionId, permission_mode: "default", stop_hook_active: false, background_tasks: [], ...extra } });

test("al 30 % sin el propietario, la sesión se releva a una nueva con el mismo modo y registra la cadena", async (t) => {
  const data = await fixture("ausente"); t.after(data.cleanup);
  await recordPresence(data.root, OWNER, "hola", { now: minutesAgo(25) });
  await measure(data.root, OWNER, 31);
  const cli = fakeCli();
  const response = await stop(data.root, OWNER, { cli });

  const launch = cli.calls.find((args) => args[0] === "--bg");
  assert.ok(launch, "el relevo abre una sesión en segundo plano");
  assert.deepEqual(launch.slice(0, 5), ["--bg", "--permission-mode", "manual", "-n", "nilo-relevo-relevo-1"], "default → manual; nunca un modo más alto");
  assert.equal(launch[launch.indexOf("--model") + 1], "claude-opus-5-5[1m]", "la ventana de 1M se conserva");
  assert.ok(launch.at(-1).startsWith(RELAY_MARKER), "el primer mensaje del relevo no cuenta como presencia");
  assert.match(response.systemMessage, new RegExp(`claude attach ${RELAY_SHORT}`));
  assert.equal(cli.detachedCalls.length, 0, "la sesión del propietario nunca se detiene");

  const [relay] = (await readChain(data.root)).filter((entry) => entry.event === "relay");
  assert.equal(relay.short_id, RELAY_SHORT);
  assert.equal(relay.from_session, OWNER);
  assert.equal(relay.measure.used_pct, 31);
  assert.equal(relay.handoff, "regenerado");
  assert.match(await readFile(join(data.root, ".Nilo", "HANDOFF.md"), "utf8"), /UNIT-RELEVO/);

  // Nunca dos relevos vivos: otra sesión (o la misma) al 30 % no lanza otro.
  const again = await stop(data.root, OWNER, { cli });
  assert.deepEqual(again, {});
  assert.equal(cli.calls.filter((args) => args[0] === "--bg").length, 1);
  assert.equal((await relayStatus({ project: data.root, deps: { cli } })).live.short_id, RELAY_SHORT);
});

test("al 30 % el relevo es inmediato también con el propietario presente: el chat dice dónde sigue y cómo volver (C2, 12.0.0)", async (t) => {
  const data = await fixture("presente"); t.after(data.cleanup);
  await recordPresence(data.root, OWNER, "sigue", { now: minutesAgo(1) });
  await measure(data.root, OWNER, 30);
  const cli = fakeCli();
  const response = await stop(data.root, OWNER, { cli });
  assert.equal(cli.calls.filter((args) => args[0] === "--bg").length, 1, "escribir hace un minuto ya no aplaza el relevo");
  assert.match(response.systemMessage, /nilo-relevo-relevo-1/);
  assert.match(response.systemMessage, new RegExp(`^claude attach ${RELAY_SHORT}$`, "m"));
  assert.match(response.systemMessage, /^\/clear$/m);
  assert.equal(cli.detachedCalls.length, 0, "la sesión del propietario nunca se detiene");
  assert.match(await readFile(join(data.root, ".Nilo", "HANDOFF.md"), "utf8"), /UNIT-RELEVO/, "el estado queda al día");
});

test("un mensaje retenido sin nadie que lleve el trabajo sale ya en un relevo, que lo recibe al arrancar; con un relevo vivo se guarda y no abre otro", async (t) => {
  // Sin units abiertas no hay paso que seguir sin el propietario: sólo su mensaje justifica el relevo.
  const data = await fixture("retenido", { unit: false }); t.after(data.cleanup);
  await measure(data.root, OWNER, 35);
  const cli = fakeCli();
  const prompt = (text) => relayHook({ project: data.root, deps: { cli },
    input: { hook_event_name: "UserPromptSubmit", cwd: data.root, session_id: OWNER, prompt: text, permission_mode: "default" } });

  const first = await prompt("añade el endpoint de saldo");
  assert.equal(first.decision, "block");
  assert.match(first.reason, /Tu mensaje pasó a una sesión nueva llamada nilo-relevo-relevo-1/);
  assert.match(first.reason, new RegExp(`^claude attach ${RELAY_SHORT}$`, "m"));
  const launch = cli.calls.find((args) => args[0] === "--bg");
  assert.match(launch.at(-1), /atiende el mensaje del propietario/);
  const [relay] = (await readChain(data.root)).filter((entry) => entry.event === "relay");
  assert.deepEqual(relay.held, ["añade el endpoint de saldo"]);
  assert.deepEqual(await readHeld(data.root, OWNER), [], "el mensaje viajó: ya no está retenido");
  const start = await relayHook({ project: data.root, deps: { cli },
    input: { hook_event_name: "SessionStart", source: "startup", cwd: data.root, session_id: `${RELAY_SHORT}-0000-0000` } });
  assert.match(start.hookSpecificOutput.additionalContext, /<mensaje-del-propietario>\nañade el endpoint de saldo\n<\/mensaje-del-propietario>/);

  const second = await prompt("y el de movimientos");
  assert.equal(second.decision, "block");
  assert.match(second.reason, /está guardado\. El trabajo sigue en la sesión nilo-relevo-relevo-1/);
  assert.match(second.reason, /^\/clear$/m);
  assert.equal(cli.calls.filter((args) => args[0] === "--bg").length, 1, "con un relevo vivo no se abre otro");
  assert.deepEqual((await readHeld(data.root, OWNER)).map((entry) => entry.text), ["y el de movimientos"]);
});

test("al 30 % sin relevo posible el chat dice por qué y pide /clear: autonomía apagada, sin paso ni mensaje, modo no reproducible o sin CLI", async (t) => {
  const data = await fixture("sin-relevo"); t.after(data.cleanup);
  await measure(data.root, OWNER, 40);
  const asks = (response, why) => {
    assert.match(response.systemMessage, /llegó al límite de memoria \(40 %\)/);
    assert.match(response.systemMessage, why);
    assert.match(response.systemMessage, /^\/clear$/m);
  };
  await configureAutonomy({ project: data.root, enabled: false });
  asks(await stop(data.root, OWNER, { cli: fakeCli() }), /trabajo automático está apagado/);
  await configureAutonomy({ project: data.root, enabled: true });
  asks(await stop(data.root, OWNER, { cli: fakeCli() }, { permission_mode: "otro" }), /mismos permisos/);
  asks(await stop(data.root, OWNER, { cli: fakeCli({ launch: { code: null, stdout: "", stderr: "spawn claude ENOENT" } }) }), /no pudo abrir otra sesión/);
  const idle = await fixture("sin-paso", { unit: false }); t.after(idle.cleanup);
  await measure(idle.root, OWNER, 40);
  asks(await stop(idle.root, OWNER, { cli: fakeCli() }), /No queda trabajo que pueda seguir sin ti/);
});

test("un relevo no adoptado se detiene al relevarse; uno adoptado por el propietario, nunca", async (t) => {
  const data = await fixture("cadena"); t.after(data.cleanup);
  await recordPresence(data.root, OWNER, "hola", { now: minutesAgo(60) });
  await measure(data.root, OWNER, 35);
  const cli = fakeCli();
  await stop(data.root, OWNER, { cli });
  const relaySession = `${RELAY_SHORT}-0000-0000`;

  // El relevo arranca con su identidad y el HANDOFF; su primer mensaje no es presencia.
  const start = await relayHook({ project: data.root, input: { hook_event_name: "SessionStart", source: "startup", cwd: data.root, session_id: relaySession } });
  assert.match(start.hookSpecificOutput.additionalContext, /Eres nilo-relevo-relevo-1/);
  assert.match(start.hookSpecificOutput.additionalContext, /UNIT-RELEVO/);
  await relayHook({ project: data.root, input: { hook_event_name: "UserPromptSubmit", cwd: data.root, session_id: relaySession,
    prompt: `${RELAY_MARKER} Relevo 1 de Nilo: sigue el trabajo` } });
  assert.equal((await readPresence(data.root))[relaySession], undefined);

  // El relevo llega al 30 %: lanza el siguiente y se detiene a sí mismo.
  await measure(data.root, relaySession, 32);
  const second = fakeCli({ launch: { code: 0, stdout: "backgrounded · ef567890 · nilo-relevo-relevo-2" }, sessions: cli.sessions });
  const response = await stop(data.root, relaySession, { cli: second });
  assert.equal(second.calls.find((args) => args[0] === "--bg")[4], "nilo-relevo-relevo-2");
  assert.deepEqual(second.detachedCalls, [["stop", RELAY_SHORT]]);
  assert.match(response.systemMessage, /nilo-relevo-relevo-1 llegó al límite de memoria \(32 %\) y se detuvo\. El trabajo sigue solo en una sesión nueva llamada nilo-relevo-relevo-2/);
  const chain = await readChain(data.root);
  assert.ok(chain.some((entry) => entry.event === "stopped" && entry.short_id === RELAY_SHORT));

  // Adoptado: el propietario escribió en él con `claude attach`. Ya no se detiene solo.
  const adopted = "ef567890-0000-0000";
  await recordPresence(data.root, adopted, "sigo desde aquí", { now: minutesAgo(40) });
  await measure(data.root, adopted, 33);
  const third = fakeCli({ launch: { code: 0, stdout: "backgrounded · 99990000 · nilo-relevo-relevo-3" }, sessions: second.sessions });
  await stop(data.root, adopted, { cli: third });
  assert.equal(third.calls.filter((args) => args[0] === "--bg").length, 1);
  assert.deepEqual(third.detachedCalls, [], "una sesión adoptada es del propietario");
});

test("no releva con trabajo en segundo plano, la autonomía desactivada, otro relevo vivo ni por debajo del 30 %", async (t) => {
  const data = await fixture("guardas"); t.after(data.cleanup);
  await recordPresence(data.root, OWNER, "hola", { now: minutesAgo(60) });
  const cli = fakeCli();
  await measure(data.root, OWNER, 29);
  assert.equal((await stop(data.root, OWNER, { cli })).decision, "block", "por debajo del 30 % sigue en la misma sesión (A2), sin relevar");
  await measure(data.root, OWNER, 40);
  assert.deepEqual(await stop(data.root, OWNER, { cli }, { background_tasks: [{ id: "bash-1" }] }), {});
  assert.deepEqual(await stop(data.root, OWNER, { cli }, { session_crons: [{ id: "cron-1" }] }), {});
  await configureAutonomy({ project: data.root, enabled: false });
  assert.match((await stop(data.root, OWNER, { cli })).systemMessage, /apagado/, "sin autonomía no releva: pide /clear");
  await configureAutonomy({ project: data.root, enabled: true });
  assert.equal(cli.calls.filter((args) => args[0] === "--bg").length, 0);

  // Un relevo que Claude Code ya no lista está cerrado: no impide el siguiente.
  await stop(data.root, OWNER, { cli });
  cli.sessions.length = 0;
  await stop(data.root, OWNER, { cli });
  assert.equal(cli.calls.filter((args) => args[0] === "--bg").length, 2);
  assert.ok((await readChain(data.root)).some((entry) => entry.event === "closed"));
  assert.equal((await stopRelay({ project: data.root, deps: { cli } })).status, "stopped");
  assert.equal((await relayStatus({ project: data.root, deps: { cli } })).live, null, "detenido, la cadena queda cerrada");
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

test("sin `claude --bg` o con un modo que no se puede reproducir, no releva, lo dice y next lo publica", async (t) => {
  const data = await fixture("sin-bg"); t.after(data.cleanup);
  await recordPresence(data.root, OWNER, "hola", { now: minutesAgo(60) });
  await measure(data.root, OWNER, 45);
  const cli = fakeCli({ launch: { code: 1, stdout: "", stderr: "error: unknown option '--bg'" } });
  const response = await stop(data.root, OWNER, { cli });
  assert.match(response.systemMessage, /no pudo abrir otra sesión/, "al propietario, en palabras sencillas");
  assert.doesNotMatch(response.systemMessage, /unknown option/);
  const blocker = (await nextAction({ project: data.root })).blockers.find((entry) => entry.code === "SESSION-RELAY-FAILED");
  assert.match(blocker.detail, /claude --bg no abrió la sesión/);
  assert.equal(blocker.command, "nilo relay:status");

  const unknown = await stop(data.root, OWNER, { cli: fakeCli() }, { permission_mode: "otro" });
  assert.match(unknown.systemMessage, /mismos permisos/);
  assert.match((await nextAction({ project: data.root })).blockers.find((entry) => entry.code === "SESSION-RELAY-FAILED").detail,
    /modo de permisos otro no se puede reproducir/, "el detalle técnico queda para relay:status");
  // Un relevo que sí sale deja atrás el fallo.
  await stop(data.root, OWNER, { cli: fakeCli() });
  assert.equal((await nextAction({ project: data.root })).blockers.some((entry) => entry.code === "SESSION-RELAY-FAILED"), false);
});

test("el hook de relevo, ejecutado como lo ejecuta Claude Code, releva con el claude sustituido", async (t) => {
  const data = await fixture("hook"); t.after(data.cleanup);
  const applied = await syncAgentIntegration({ project: data.root, apply: true });
  assert.ok(applied.events.some((entry) => entry.event === "Stop"));
  const settings = JSON.parse(await readFile(join(data.root, ".claude", "settings.local.json"), "utf8"));
  assert.match(settings.hooks.Stop[0].hooks[0].command, /claude-relay-hook\.mjs/);
  assert.equal(settings.hooks.Stop[0].hooks[0].timeout, 120);

  const log = join(data.parent, "claude-calls.jsonl");
  const fake = join(data.parent, "claude-falso.mjs");
  await writeFile(fake, [
    'import { appendFileSync } from "node:fs";',
    `appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + "\\n");`,
    'const args = process.argv.slice(2);',
    `if (args[0] === "--bg") process.stdout.write("backgrounded · ${RELAY_SHORT} · nilo-relevo-relevo-1\\n");`,
    'else if (args[0] === "agents") process.stdout.write("[]");',
  ].join("\n"), "utf8");
  await recordPresence(data.root, OWNER, "hola", { now: minutesAgo(60) });
  await measure(data.root, OWNER, 50);
  const hook = join(data.root, ".Nilo", "hooks", "claude-relay-hook.mjs");
  const { error, stdout } = await new Promise((resolve) => {
    const child = execFile(process.execPath, [hook], { env: { ...process.env, NILO_CLAUDE_BIN: fake } }, (e, out) => resolve({ error: e, stdout: out }));
    child.stdin.end(JSON.stringify({ hook_event_name: "Stop", cwd: data.root, session_id: OWNER, permission_mode: "acceptEdits", background_tasks: [] }));
  });
  assert.equal(error, null, "un hook que falla bloquearía la sesión del propietario");
  assert.match(JSON.parse(stdout).systemMessage, /claude attach abcd1234/);
  const calls = (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(calls.find((args) => args[0] === "--bg").slice(0, 3), ["--bg", "--permission-mode", "acceptEdits"]);

  // Un fallo del CLI no rompe la sesión: queda en el log del relevo.
  const broken = await new Promise((resolve) => {
    const child = execFile(process.execPath, [hook], (e, out) => resolve({ error: e, stdout: out }));
    child.stdin.end(JSON.stringify({ hook_event_name: "Stop", cwd: join(data.parent, "no-existe") }));
  });
  assert.equal(broken.error, null);
  assert.equal(broken.stdout, "");
});

/**
 * La vuelta del propietario (A3, 6.0.0): un parte de lo que pasó mientras no
 * estaba, retomar en su chat con `/clear` (detiene el relevo vivo) o adoptar la
 * sesión del relevo escribiendo en ella.
 */
async function withGit(root) {
  const git = (args) => execFileSync("git", args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  git(["init"]); git(["config", "user.email", "r@e.invalid"]); git(["config", "user.name", "R"]);
  git(["add", "."]); git(["commit", "-m", "base"]);
  return git;
}

test("el parte de ausencia resume relevos, units, commits, decisiones abiertas y paso actual desde la última presencia", async (t) => {
  const data = await fixture("parte"); t.after(data.cleanup);
  const git = await withGit(data.root);
  await addAuthorizedWorkItem({ project: data.root, id: "UNIT-DECIDIR", goal: "Unit que espera una decision del propietario", risk: "low",
    readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["node --version"] });
  await relayHook({ project: data.root, input: { hook_event_name: "UserPromptSubmit", cwd: data.root, session_id: OWNER, prompt: "me voy a una reunión" } });

  // Mientras no está: un relevo, un commit, una unit que cambia y una decisión que queda abierta.
  await recordPresence(data.root, OWNER, "me voy a una reunión", { now: minutesAgo(30),
    snapshot: (await readPresence(data.root))[OWNER].snapshot });
  await measure(data.root, OWNER, 34);
  await stop(data.root, OWNER, { cli: fakeCli() });
  await writeFile(join(data.root, "nuevo.txt"), "hecho\n", "utf8");
  git(["add", "nuevo.txt"]); git(["commit", "-m", "trabajo del relevo"]);
  await updateWorkItem(data.root, "UNIT-RELEVO", { status: "BLOCKED" });
  await addQuestions(data.root, "fixture", [{ header: "Publicar", question: "¿Publicamos ya?", affects: ["UNIT-DECIDIR"],
    options: [{ label: "Sí", description: "Se publica" }, { label: "No", description: "Se espera" }] }], { source: "planner" });

  const report = await absenceReport({ project: data.root });
  assert.equal(report.relays.length, 1);
  assert.equal(report.relays[0].name, "nilo-relevo-relevo-1");
  assert.deepEqual(report.units, [{ id: "UNIT-RELEVO", from: "READY", to: "BLOCKED" }]);
  assert.equal(report.commits.length, 1);
  assert.match(report.commits[0], /trabajo del relevo/);
  assert.deepEqual(report.human_gate, [{ initiative_id: "fixture", id: "Q-001", question: "¿Publicamos ya?" }]);
  assert.ok(report.next?.command);
});

test("un /clear del propietario detiene el relevo vivo, cierra la cadena y le trae el parte", async (t) => {
  const data = await fixture("retomar"); t.after(data.cleanup);
  await recordPresence(data.root, OWNER, "hola", { now: minutesAgo(60) });
  await measure(data.root, OWNER, 40);
  const cli = fakeCli();
  await stop(data.root, OWNER, { cli });

  // Escribe en el chat viejo sin /clear: pasó el límite, el mensaje no llega al modelo (C1, 12.0.0).
  const prompt = (text, session = OWNER) => relayHook({ project: data.root, deps: { cli },
    input: { hook_event_name: "UserPromptSubmit", cwd: data.root, session_id: session, prompt: text } });
  assert.equal((await prompt("¿qué tal va?")).decision, "block");

  // En otro chat suyo, por debajo del límite: aviso con el parte, una vez por relevo.
  const other = "33333333-aaaa-bbbb-cccc-000000000003";
  const warned = await prompt("¿qué tal va?", other);
  assert.match(warned.hookSpecificOutput.additionalContext, /Otra sesión está trabajando: nilo-relevo-relevo-1/);
  assert.deepEqual(await prompt("vale", other), {}, "el aviso no se repite en cada mensaje");

  // /clear abre una sesión nueva con otro id: retoma aquí.
  const cleared = "22222222-aaaa-bbbb-cccc-000000000002";
  const start = await relayHook({ project: data.root, deps: { cli },
    input: { hook_event_name: "SessionStart", source: "clear", cwd: data.root, session_id: cleared } });
  assert.match(start.hookSpecificOutput.additionalContext, /Retomas aquí: el relevo nilo-relevo-relevo-1 \(abcd1234\) se detuvo/);
  // El parte va desde su último mensaje, que ya fue posterior al relevo.
  assert.match(start.hookSpecificOutput.additionalContext, /Relevos: ninguno/);
  assert.deepEqual(cli.calls.at(-1), ["stop", RELAY_SHORT]);
  assert.ok((await readChain(data.root)).some((entry) => entry.event === "closed" && entry.by_session === cleared));
  assert.equal((await relayStatus({ project: data.root, deps: { cli } })).live, null);
  // Un resume no es volver: no detiene nada.
  assert.deepEqual(await relayHook({ project: data.root, deps: { cli },
    input: { hook_event_name: "SessionStart", source: "resume", cwd: data.root, session_id: cleared } }), {});
});

test("un relevo adoptado por el propietario no lo detiene un /clear en el chat antiguo", async (t) => {
  const data = await fixture("adoptado"); t.after(data.cleanup);
  await recordPresence(data.root, OWNER, "hola", { now: minutesAgo(60) });
  await measure(data.root, OWNER, 40);
  const cli = fakeCli();
  await stop(data.root, OWNER, { cli });
  // `claude attach` y un mensaje: la sesión del relevo pasa a ser suya.
  await relayHook({ project: data.root, deps: { cli },
    input: { hook_event_name: "UserPromptSubmit", cwd: data.root, session_id: `${RELAY_SHORT}-0000-0000`, prompt: "sigo desde aquí" } });
  const start = await relayHook({ project: data.root, deps: { cli },
    input: { hook_event_name: "SessionStart", source: "clear", cwd: data.root, session_id: "33333333-aaaa" } });
  assert.match(start.hookSpecificOutput.additionalContext, /es una sesión tuya/);
  assert.equal(cli.calls.filter((args) => args[0] === "stop").length, 0);
  assert.equal((await relayStatus({ project: data.root, deps: { cli } })).live.short_id, RELAY_SHORT);
});

/**
 * La sesión sigue sin el propietario (A2, 6.0.0): al terminar un turno con un
 * paso ejecutable que no es suyo, Stop la hace seguir con ese paso, mientras el
 * trabajo avance.
 */
/**
 * Lo que el chat relevado dice al propietario (C3, 12.0.0): en palabras
 * sencillas, para quien no está delante; los comandos para retomar van aparte,
 * cada uno solo en su línea, y son lo único técnico.
 */
const RESUME_LINE = /^(?:claude attach [0-9a-f]{8}|\/clear)$/;
const plainLines = (text) => text.split("\n").filter((line) => !RESUME_LINE.test(line)).flatMap(technicalFragments);

test("los avisos del límite al propietario van en palabras sencillas: sólo los comandos para retomar, cada uno en su línea", async (t) => {
  const messages = [];
  const data = await fixture("llano"); t.after(data.cleanup);
  await measure(data.root, OWNER, 40);
  const cli = fakeCli();
  const prompt = (text) => relayHook({ project: data.root, deps: { cli },
    input: { hook_event_name: "UserPromptSubmit", cwd: data.root, session_id: OWNER, prompt: text, permission_mode: "default" } });
  await configureAutonomy({ project: data.root, enabled: false });
  messages.push((await stop(data.root, OWNER, { cli })).systemMessage, (await prompt("¿sigues?")).reason);
  await configureAutonomy({ project: data.root, enabled: true });
  messages.push((await stop(data.root, OWNER, { cli }, { permission_mode: "otro" })).systemMessage);
  messages.push((await stop(data.root, OWNER, { cli: fakeCli({ launch: { code: 1, stdout: "", stderr: "error: unknown option '--bg'" } }) })).systemMessage);
  messages.push((await stop(data.root, OWNER, { cli })).systemMessage, (await prompt("y esto también")).reason);
  const relayed = `${RELAY_SHORT}-0000-0000`;
  await measure(data.root, relayed, 35);
  const next = fakeCli({ launch: { code: 0, stdout: "backgrounded · ef567890 · nilo-relevo-relevo-2" }, sessions: cli.sessions });
  messages.push((await stop(data.root, relayed, { cli: next })).systemMessage);

  const idle = await fixture("llano-sin-paso", { unit: false }); t.after(idle.cleanup);
  await measure(idle.root, OWNER, 40);
  messages.push((await stop(idle.root, OWNER, { cli: fakeCli() })).systemMessage);
  messages.push((await relayHook({ project: idle.root, deps: { cli: fakeCli() },
    input: { hook_event_name: "UserPromptSubmit", cwd: idle.root, session_id: OWNER, prompt: "hazlo", permission_mode: "default" } })).reason);

  assert.equal(messages.length, 9);
  for (const message of messages) {
    assert.ok(message, "cada caso dice algo al propietario");
    assert.deepEqual(plainLines(message), [], message);
    assert.ok(message.split("\n").some((line) => RESUME_LINE.test(line)), `dice cómo retomar: ${message}`);
  }
});

test("con /clear vuelven los mensajes retenidos junto con el parte, una sola vez", async (t) => {
  const data = await fixture("vuelta"); t.after(data.cleanup);
  await measure(data.root, OWNER, 40);
  const cli = fakeCli();
  await stop(data.root, OWNER, { cli });
  await relayHook({ project: data.root, deps: { cli },
    input: { hook_event_name: "UserPromptSubmit", cwd: data.root, session_id: OWNER, prompt: "añade el endpoint de saldo", permission_mode: "default" } });
  assert.deepEqual((await readHeld(data.root, OWNER)).map((entry) => entry.text), ["añade el endpoint de saldo"]);

  const cleared = "44444444-aaaa-bbbb-cccc-000000000004";
  const start = await relayHook({ project: data.root, deps: { cli },
    input: { hook_event_name: "SessionStart", source: "clear", cwd: data.root, session_id: cleared } });
  const context = start.hookSpecificOutput.additionalContext;
  assert.match(context, /Retomas aquí: el relevo nilo-relevo-relevo-1 \(abcd1234\) se detuvo/);
  assert.match(context, /<mensaje-del-propietario>\nañade el endpoint de saldo\n<\/mensaje-del-propietario>/);
  assert.match(start.systemMessage, /tu mensaje guardado llegó a esta conversación/);
  assert.deepEqual(plainLines(start.systemMessage), []);
  assert.deepEqual(await readHeld(data.root, OWNER), []);

  // Sin relevo vivo también vuelven; y no se repiten.
  await measure(data.root, cleared, 45);
  await configureAutonomy({ project: data.root, enabled: false });
  await relayHook({ project: data.root, deps: { cli },
    input: { hook_event_name: "UserPromptSubmit", cwd: data.root, session_id: cleared, prompt: "otra cosa", permission_mode: "default" } });
  const again = await relayHook({ project: data.root, deps: { cli },
    input: { hook_event_name: "SessionStart", source: "clear", cwd: data.root, session_id: "55555555-aaaa-bbbb-cccc-000000000005" } });
  assert.match(again.hookSpecificOutput.additionalContext, /<mensaje-del-propietario>\notra cosa\n/);
  assert.doesNotMatch(again.hookSpecificOutput.additionalContext, /endpoint de saldo/);
  assert.deepEqual(await relayHook({ project: data.root, deps: { cli },
    input: { hook_event_name: "SessionStart", source: "clear", cwd: data.root, session_id: "66666666-aaaa-bbbb-cccc-000000000006" } }), {});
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
  // Sin medida real también sigue: la auto-compactación queda como red de seguridad.
  assert.equal((await stop(data.root, "sin-medida", { cli })).decision, "block");

  // Una decisión del propietario, trabajo en vuelo o la autonomía desactivada: para.
  assert.deepEqual(await stop(data.root, OWNER, { cli }, { background_tasks: [{ id: "agente-1" }] }), {});
  await configureAutonomy({ project: data.root, enabled: false });
  assert.deepEqual(await stop(data.root, OWNER, { cli }), {});
  await configureAutonomy({ project: data.root, enabled: true });
  // Con todo el trabajo retenido por el Human-Gate, el paso es preguntarlo: para.
  await addQuestions(data.root, "fixture", [{ header: "Seguir", question: "¿Seguimos con la unit?",
    options: [{ label: "Sí", description: "Se sigue" }, { label: "No", description: "Se para" }] }], { source: "planner" });
  assert.deepEqual(await stop(data.root, OWNER, { cli }), {});
  assert.equal(cli.calls.filter((args) => args[0] === "--bg").length, 0, "por debajo del 30 % nunca se releva");

  // El sync sube el tope de bloqueos seguidos de Claude Code.
  await syncAgentIntegration({ project: data.root, apply: true });
  const settings = JSON.parse(await readFile(join(data.root, ".claude", "settings.local.json"), "utf8"));
  assert.equal(settings.env.CLAUDE_CODE_STOP_HOOK_BLOCK_CAP, "40");
});

/**
 * El relevo de Codex (X3, 12.0.0): `codex exec --json` desacoplado, con un
 * sandbox que nunca supera los permisos de la sesión relevada, el id leído de
 * `thread.started`, vivo mientras viva su proceso y retomable con `codex resume`.
 * `codex` se sustituye siempre (`NILO_CODEX_BIN`): un script que anota sus
 * argumentos, anuncia su sesión y se queda vivo.
 */
test("un relevo de Codex abre codex exec con permisos que nunca suben, lee su id, da codex resume y se detiene al volver el propietario", async (t) => {
  const data = await fixture("codex"); t.after(data.cleanup);
  const log = join(data.parent, "codex-calls.jsonl");
  const fake = join(data.parent, "codex-falso.mjs");
  await writeFile(fake, [
    'import { appendFileSync, existsSync, readFileSync } from "node:fs";',
    `const log = ${JSON.stringify(log)};`,
    'const n = existsSync(log) ? readFileSync(log, "utf8").split("\\n").filter(Boolean).length : 0;',
    'appendFileSync(log, JSON.stringify(process.argv.slice(2)) + "\\n");',
    'process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: `c0de000${n}-1111-2222-3333-444455556666` }) + "\\n");',
    "setInterval(() => {}, 1000);",
  ].join("\n"), "utf8");
  const saved = process.env.NILO_CODEX_BIN;
  process.env.NILO_CODEX_BIN = fake;
  t.after(() => { if (saved === undefined) delete process.env.NILO_CODEX_BIN; else process.env.NILO_CODEX_BIN = saved; });
  await measure(data.root, OWNER, 40);
  const codexStop = (mode, session = OWNER) => relayHook({ project: data.root, host: "codex",
    input: { hook_event_name: "Stop", cwd: data.root, session_id: session, permission_mode: mode, background_tasks: [] } });
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

  const sandbox = { default: ["-s", "workspace-write"], acceptEdits: ["-s", "workspace-write"], dontAsk: ["-s", "workspace-write"],
    plan: ["-s", "read-only"], bypassPermissions: ["--dangerously-bypass-approvals-and-sandbox"] };
  for (const [mode, flags] of Object.entries(sandbox)) {
    const response = await codexStop(mode);
    const call = (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line)).at(-1);
    assert.deepEqual(call.slice(0, 4), ["exec", "--json", "-C", data.root]);
    assert.deepEqual(call.slice(4, 4 + flags.length), flags, `${mode} → ${flags.join(" ")}: nunca más alto`);
    assert.ok(call.at(-1).startsWith(RELAY_MARKER));
    const relay = (await readChain(data.root)).filter((entry) => entry.event === "relay").at(-1);
    assert.equal(relay.host, "codex");
    assert.match(relay.session_id, /^c0de000\d-1111/);
    assert.equal(relay.short_id, relay.session_id.slice(0, 8));
    assert.ok(alive(relay.pid), "el relevo sigue vivo en su proceso");
    assert.match(response.systemMessage, new RegExp(`^codex resume ${relay.session_id}$`, "m"));
    assert.match(response.systemMessage, /^\/new$/m, "en Codex, una conversación nueva es /new");
    assert.equal((await relayStatus({ project: data.root })).live.attach, `codex resume ${relay.session_id}`);
    assert.equal((await stopRelay({ project: data.root })).status, "stopped");
    for (let waited = 0; alive(relay.pid) && waited < 5_000; waited += 100) await new Promise((resolve) => { setTimeout(resolve, 100); });
    assert.equal(alive(relay.pid), false, "detenerlo termina su proceso");
  }
  assert.match((await codexStop("auto")).systemMessage, /mismos permisos/, "un modo sin traducción no se reproduce");

  // El propietario vuelve con una conversación nueva: el relevo de Codex se detiene.
  await codexStop("default");
  const relay = (await readChain(data.root)).filter((entry) => entry.event === "relay").at(-1);
  const start = await relayHook({ project: data.root, host: "codex",
    input: { hook_event_name: "SessionStart", source: "startup", cwd: data.root, session_id: "77777777-aaaa-bbbb-cccc-000000000007" } });
  assert.match(start.hookSpecificOutput.additionalContext, new RegExp(`Retomas aquí: el relevo ${relay.name} \\(${relay.short_id}\\) se detuvo`));
  for (let waited = 0; alive(relay.pid) && waited < 5_000; waited += 100) await new Promise((resolve) => { setTimeout(resolve, 100); });
  assert.equal(alive(relay.pid), false);
});
