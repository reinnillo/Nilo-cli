import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { agentPaths } from "#agents/delegation-store";
import { terminal, visible } from "#core/terminal";
import { INITIAL, frame, homeBlocks, keysOf, lasting, press, readTop, runTop } from "#cli/top";
import { addQuestions, answerHumanGate, humanGatePath } from "#work/human-gate";
import { liveNow, livePlan } from "#view/project-view";
import { getWorkItem, listWorkItems } from "#work/work-items";
import { trackSubagent } from "#runtime/live-subagents";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

/** TR4 (1.7.3): el proyecto en vivo en la terminal, contestar desde ahí y dejar la terminal como estaba. */
const CLI = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
const NOW = new Date(2026, 11, 23, 14, 32);
const ago = (minutes) => new Date(NOW.getTime() - minutes * 60_000).toISOString();
const ui = (env = { WT_SESSION: "1", NO_COLOR: "1" }) => terminal({ columns: 80 }, { env, platform: "win32" });
const option = (label) => ({ label, description: `Lo que pasa si eliges ${label}` });
const question = (id, extra = {}) => ({ id, header: `Tema ${id}`, question: `¿Qué hacemos con ${id}?`, options: [option("Stripe"), option("PayPal, y tarjeta")], recommended: "Stripe", multi_select: false, affects: ["pagos/U-001"], needed_before: "work", ...extra });
const modelOf = (questions = [question("Q-001"), question("Q-002")], extra = {}) => ({ project: "Tienda", root: "/x", progress: { done: 3, closed: 3, total: 9 }, active: null, blockers: [],
  next: { do: "Implementar el checkout", command: "nilo guide delegation-launch" }, gate: { pending: questions.length, initiatives: questions.length ? [{ initiative_id: "pagos", questions }] : [] },
  agents: [{ role: "developer", target: "pagos/U-003", objective: "El formulario de pago", provider: "claude", account: "claude:trabajo", model: "sonnet", since: ago(125), stale: false }],
  accounts: [{ account: "claude:personal", principal: true, credential: "token", limits: { at: ago(1), windows: [{ minutes: 300, used_percent: 92, resets_at: ago(-60), renewed: false }, { minutes: 10_080, used_percent: 20, resets_at: ago(-6000), renewed: false }] } }], ...extra });
const type = (state, text, model) => keysOf(text).reduce((step, key) => (step.quit || step.answer ? step : press(step.state, key, model)), { state });

test("la pantalla cabe en cualquier tamaño, sin color si no se quiere, y ningún texto del proyecto maneja la terminal", () => {
  const many = Array.from({ length: 30 }, (_, index) => question(`Q-${String(index).padStart(3, "0")}`, { question: `¿Y \x1b[2J\x1b]0;hola\x07 esto?\n${"largo ".repeat(40)}` }));
  for (const [columns, rows] of [[80, 24], [40, 10], [200, 60], [20, 6]]) for (const model of [modelOf(), modelOf([], { agents: [], accounts: [], next: null }), modelOf(many)])
    for (const mode of ["list", "question", "text", "confirm"]) {
      const lines = frame(model, { ...INITIAL, mode, selected: `pagos#${model.gate.initiatives[0]?.questions.at(-1).id}`, option: 2, answer: { other: "x".repeat(300) }, text: "y".repeat(300) }, ui(), { columns, rows, now: NOW });
      assert.ok(lines.length <= rows, `${lines.length} filas en ${rows} (${mode})`);
      for (const line of lines) { assert.ok(visible(line) <= columns, `${columns}: ${line}`); assert.doesNotMatch(line, /[\u0000-\u001f\u007f]/); }
    }
  const color = frame(modelOf(), INITIAL, ui({ WT_SESSION: "1" }), { now: NOW }).join("\n");
  assert.match(color, /\x1b\[/);
  const text = frame(modelOf(), INITIAL, ui(), { now: NOW }).join("\n");
  assert.match(text, /Tienda .*3\/9 units · 14:32/);
  assert.match(text, /Te esperan 2 preguntas\n› Tema Q-001 +¿Qué hacemos con Q-001\?/);
  assert.match(text, /developer +claude:trabajo +pagos\/U-003 · El formulario de pago +2 h 05/);
  // De qué cuenta gasta cada agente no se recorta en ningún ancho; si no se sabe, se dice (CU3, 1.7.4).
  const three = ["claude:trabajo", "claude:una-cuenta-larga", null].map((account) => ({ role: "developer", target: "pagos/U-003", objective: "El formulario de pago", provider: "claude", account, model: null, since: ago(5), stale: false }));
  for (const columns of [40, 60, 80, 120]) {
    const shown = frame(modelOf([], { agents: three }), INITIAL, ui(), { columns, now: NOW }).join("\n");
    for (const account of ["claude:trabajo", "claude:una-cuenta-larga", "sin identificar"]) assert.ok(shown.includes(account), `${columns}: ${account}`);
  }
  assert.match(text, /claude:personal +5 h ███████░ +92 % +semana ██░{6} +20 % +vuelve 15:32/);
  // La elegida se ve siempre, y lo que no cabe se cuenta.
  const last = frame(modelOf(many), { ...INITIAL, selected: "pagos#Q-029" }, ui(), { rows: 12, now: NOW }).join("\n");
  // Cuando sólo cabe una fila es la elegida; sin elegir, la primera.
  assert.match(frame(modelOf(many), INITIAL, ui(), { rows: 14, now: NOW }).join("\n"), /Te esperan 30 preguntas  y \d+ más\n› Tema Q-000/);
  assert.match(last, /› Tema Q-029/); assert.match(last, /y \d+ más/);
  // Sin símbolos, la elegida se distingue igual.
  assert.match(frame(modelOf(), INITIAL, terminal({ columns: 80 }, { env: { TERM: "linux", NO_COLOR: "1" }, platform: "linux" }), { now: NOW }).join("\n"), /\n> Tema Q-001/);
  assert.deepEqual([lasting(ago(0.5), NOW), lasting(ago(12), NOW), lasting(ago(125), NOW)], ["30 s", "12 min", "2 h 05"]);
});

test("el teclado elige, contesta y confirma; nada se guarda sin confirmarlo", () => {
  const model = modelOf();
  // Bajar, abrir la segunda, elegir la segunda opción, seguir y guardar.
  assert.deepEqual(type(INITIAL, "\x1b[B\r2\rs", model).answer, { initiative: "pagos", questionId: "Q-002", choice: "PayPal, y tarjeta" });
  assert.equal(type(INITIAL, "\r\r", model).state.mode, "confirm");
  for (const dudar of ["n", "\x1b", "x", "\r", " "]) assert.equal(type(INITIAL, `\r\r${dudar}`, model).answer, undefined, JSON.stringify(dudar));
  // Con palabras propias, con sus tildes y corregidas.
  assert.deepEqual(type(INITIAL, "\r3\rAúm\x7fn no, qué va\rs", model).answer, { initiative: "pagos", questionId: "Q-001", other: "Aún no, qué va" });
  assert.equal(type(INITIAL, "\r3\r   \r", model).state.mode, "text", "una respuesta en blanco no sigue");
  // Varias, en el orden de la pregunta.
  const several = modelOf([question("Q-001", { multi_select: true })]);
  assert.deepEqual(type(INITIAL, "\rj k \rs", several).answer.choice, ["Stripe", "PayPal, y tarjeta"]);
  for (const salir of ["q", "\x03", "\x1b"]) assert.equal(type(INITIAL, salir, model).quit, true);
  assert.equal(type(INITIAL, "\rq", model).quit, undefined, "dentro de una pregunta, q vuelve");
  assert.equal(type(INITIAL, "\r3\rq", model).state.text, "q", "al escribir, q es una letra");
  // Si la lista cambia por debajo, se sigue contestando la misma, no la de su puesto.
  const opened = type(INITIAL, "\x1b[B\r", model).state;
  assert.equal(type(opened, "\rs", modelOf([question("Q-000"), question("Q-001"), question("Q-002")])).answer.questionId, "Q-002");
  assert.equal(type(opened, "\rs", modelOf([question("Q-001")])).answer, undefined);
});

/* La terminal de mentira: guarda lo que se le escribe y si quedó en modo directo. */
function fakeTerminal() {
  const output = Object.assign(new EventEmitter(), { isTTY: true, columns: 80, rows: 24, written: [], write(text) { this.written.push(text); return true; } });
  const input = Object.assign(new EventEmitter(), { isTTY: true, raw: false, setRawMode(value) { this.raw = value; }, setEncoding() {}, resume() {}, pause() {} });
  return { input, output, host: new EventEmitter(), screen: () => output.written.join("") };
}
async function until(check, ms = 5000) {
  const started = Date.now();
  while (!check()) { if (Date.now() - started > ms) assert.fail(`no llegó en ${ms} ms: ${check}`); await new Promise((resolve) => { setTimeout(resolve, 15); }); }
  return Date.now() - started;
}

const QUESTIONS = [{ header: "Pagos", question: "¿Qué proveedor usa el checkout?", options: [option("Stripe"), option("PayPal")], recommended: "Stripe", affects: ["UNIT-PAGOS"] },
  { header: "Moneda", question: "¿En qué moneda se cobra?", options: [option("Euro"), option("Peso")], affects: ["UNIT-PAGOS"] }];
const OPENED = { source: "orchestrator", openedBy: { role: "orchestrator", agent_id: "orchestrator" } };

async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-top-"));
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const created = join(parent, "tienda"); await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Tienda", scm: "none" }));
  const root = await resolveProject(created);
  await addAuthorizedWorkItem({ project: root, id: "UNIT-PAGOS", goal: "El pago con tarjeta en la tienda", risk: "medium", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["node --version"] });
  return { root, env: { NILO_HOME: join(parent, "casa"), HOME: parent, USERPROFILE: parent } };
}

test("en vivo: una pregunta nueva aparece en menos de un segundo, contestarla deja lo mismo que human-gate:answer, y al salir la terminal vuelve", async (t) => {
  const { root, env } = await fixture(t);
  const fake = fakeTerminal();
  const running = runTop(root, { ui: ui(), env, ...fake, tickMs: 60_000 });
  // El plan llega detrás de lo demás: hasta entonces la pantalla no está quieta.
  await until(() => /Ninguna pregunta espera/.test(fake.screen()) && /Lo siguiente/.test(fake.screen()));
  assert.equal(fake.input.raw, true);
  // Sin cambios no se escribe nada.
  const quiet = fake.output.written.length;
  await new Promise((resolve) => { setTimeout(resolve, 400); });
  assert.equal(fake.output.written.length, quiet);

  await addQuestions(root, "fixture", QUESTIONS, OPENED);
  const took = await until(() => /¿Qué proveedor usa el checkout\?/.test(fake.screen()));
  t.diagnostic(`la pregunta tardó ${took} ms en verse`);
  assert.ok(took < 1000, `${took} ms`);

  // Una respuesta y su confirmación pegadas de una vez no se guardan solas.
  fake.input.emit("data", "\r\rs");
  await until(() => /Vas a contestar/.test(fake.screen()));
  const stored = async () => JSON.parse(await readFile(humanGatePath(root, "fixture"), "utf8")).questions;
  assert.equal((await stored())[0].answer, null);
  fake.input.emit("data", "s");
  await until(() => /Respuesta guardada: Q-001/.test(fake.screen()));
  await answerHumanGate({ project: root, initiative: "fixture", questionId: "Q-002", choice: "Euro" });
  const [first, second] = (await stored()).map(({ answer: { answered_at: _, ...answer } }) => answer);
  assert.deepEqual({ ...first, choice: null }, { ...second, choice: null });
  assert.equal(first.choice, "Stripe");

  fake.input.emit("data", "q");
  await running;
  assert.equal(fake.input.raw, false);
  assert.match(fake.output.written.at(-1), /\x1b\[\?25h\x1b\[\?1049l$/);
  for (const emitter of [fake.input, fake.output, fake.host]) assert.deepEqual(emitter.eventNames(), []);
});

test("la terminal queda como estaba también con Ctrl+C, con una señal, si se corta la entrada o si algo falla", async (t) => {
  const { root, env } = await fixture(t);
  const cases = { "Ctrl+C": (fake) => fake.input.emit("data", "\x03"), "una señal": (fake) => fake.host.emit("SIGTERM"), "la entrada cortada": (fake) => fake.input.emit("end"), "el cierre del proceso": (fake) => { fake.host.emit("exit"); fake.input.emit("end"); },
    "un fallo al pintar": (fake) => { Object.defineProperty(fake.output, "columns", { get() { throw new Error("terminal rota"); } }); fake.output.emit("resize"); } };
  await Promise.all(Object.entries(cases).map(async ([name, act]) => {
    const fake = fakeTerminal();
    const running = runTop(root, { ui: ui(), env, ...fake, tickMs: 60_000 }).then(() => null, (error) => error.message);
    await until(() => /Lo siguiente/.test(fake.screen()));
    fake.output.columns = 60; fake.output.emit("resize");
    act(fake);
    assert.equal(await running, name === "un fallo al pintar" ? "terminal rota" : null, name);
    assert.equal(fake.input.raw, false, name);
    assert.equal(fake.output.written.filter((text) => text.includes("\x1b[?1049l")).length, 1, name);
    assert.ok(fake.output.written.at(-1).endsWith("\x1b[?1049l"), name);
  }));
  // Un fallo del observador se dice y no cierra la pantalla.
  const watched = fakeTerminal(); const watchers = [];
  const observe = () => { const watcher = Object.assign(new EventEmitter(), { close() {} }); watchers.push(watcher); return watcher; };
  const open = runTop(root, { ui: ui(), env, ...watched, tickMs: 60_000, observe });
  await until(() => /Lo siguiente/.test(watched.screen()));
  watchers[0].emit("error", Object.assign(new Error("ENOSPC: sin vigilantes"), { code: "ENOSPC" }));
  await until(() => /los cambios se ven cada 5 segundos/.test(watched.screen()));
  watched.input.emit("data", "q"); await open;
  // Un proyecto que no se puede leer dice por qué, en la terminal de siempre.
  const fake = fakeTerminal();
  await assert.rejects(runTop(join(root, "no-esta"), { ui: ui(), env, ...fake }));
  assert.equal(fake.input.raw, false);
});

test("quién trabaja sale de los registros, sin contar dos veces a nadie y sin escribir nada; sin terminal, top no arranca", async (t) => {
  const { root, env } = await fixture(t);
  await trackSubagent({ project: root, input: { hook_event_name: "SubagentStart", session_id: "s-1", agent_id: "a-1", agent_type: "nilo-explore" }, env: { ...env, NILO_ACCOUNT_CLAUDE: "trabajo" } });
  await mkdir(agentPaths(root).delegations, { recursive: true });
  const delegation = (id, extra) => writeFile(join(agentPaths(root).delegations, `${id}.json`), JSON.stringify({ delegation_id: id, to_role: "developer", work_item_id: "fixture/U-000", objective: "El pago", status: "DISPATCHED", dispatched_at: new Date().toISOString(), ...extra }));
  await delegation("d-1", { runtime_agent_id: "a-9" });
  await delegation("d-2", { status: "PREPARED" });
  await delegation("d-3", { agent_ended_at: ago(1) });
  await trackSubagent({ project: root, input: { hook_event_name: "SubagentStart", session_id: "s-1", agent_id: "a-9", agent_type: "nilo-developer" }, env });
  const view = { ...await liveNow(root), ...await livePlan(root) };
  assert.deepEqual(view.agents.map((agent) => agent.role).sort(), ["developer", "explore"]);
  // Cada uno con la cuenta de la que gasta; sin cuentas conectadas ni marca no puede ser otra que la de su CLI (CU3, 1.7.4).
  assert.deepEqual(view.agents.map((agent) => [agent.role, agent.account]).sort(), [["developer", "claude:default"], ["explore", "claude:trabajo"]]);
  await delegation("d-4", { to_role: "auditor", executor: { provider: "claude", account: "personal", surface: "external-cli" } });
  await delegation("d-5", { to_role: "architect", executor: { provider: "codex", surface: "subagent" }, runtime_agent_id: "c-1" });
  const accounts = Object.fromEntries((await liveNow(root)).agents.map((agent) => [agent.role, agent.account]));
  assert.equal(accounts.auditor, "claude:personal", "la de la delegación");
  assert.equal(accounts.architect, null, "un subagente que nadie anunció no se da por la principal");
  // Sólo constan lanzados: se enseñan «sin señal», y con su trabajo cerrado, ni eso (VA1, 1.8.2).
  const signals = async () => (await liveNow(root)).agents.map((agent) => `${agent.role}${agent.stale ? " sin señal" : ""}`).sort();
  assert.deepEqual(await signals(), ["architect sin señal", "auditor sin señal", "developer", "explore"]);
  const [{ id: unit }] = await listWorkItems(root);
  for (const id of ["d-4", "d-5"]) await delegation(id, { to_role: "auditor", work_item_id: unit, runtime_agent_id: `c-${id}` });
  assert.deepEqual(await signals(), ["auditor sin señal", "auditor sin señal", "developer", "explore"]);
  const { path, item } = await getWorkItem(root, unit);
  await writeFile(path, JSON.stringify({ ...item, status: "DONE" }));
  assert.deepEqual(await signals(), ["developer", "explore"]);
  await writeFile(path, JSON.stringify(item));
  for (const id of ["d-4", "d-5"]) await delegation(id, { status: "FAILED" });
  assert.equal(view.progress.total, 1);
  const home = homeBlocks(await readTop(root, { env }));
  assert.match(JSON.stringify(home), /0 de 1 units/);

  const run = (args, more = {}) => spawnSync(process.execPath, [CLI, ...args], { cwd: root, encoding: "utf8", env: { ...process.env, ...env, ...more } });
  const refused = run(["top"]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /TOP-NEEDS-TERMINAL/);
  assert.match(run([]).stdout, /Uso: nilo COMANDO/, "sin una persona delante, nilo a solas da la ayuda corta");
});
