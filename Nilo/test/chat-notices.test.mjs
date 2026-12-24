import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { readJson, writeJsonAtomic } from "#core/json";
import { resolveProject } from "#core/paths";
import { writeExternalRun } from "#agents/external-runs";
import { recordProviderEnding } from "#agents/external-providers";
import { autonomyHook } from "#agents/relay";
import { readPresence, recordPresence, relayPaths, takeLease } from "#agents/relay-state";
import { writeUnattended } from "#autonomy/unattended-store";
import { serveChannel } from "#chat/channels";
import { readChannelState, saveConnection } from "#chat/connection";
import { listConversations, readConversation, updateConversation } from "#chat/conversation";
import { chatStatus } from "#chat/listen";
import { configureNotices } from "#chat/notices";
import { configureChatProject } from "#chat/projects";
import { addQuestions, answerHumanGate, humanGatePath, readHumanGate } from "#work/human-gate";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import { OWNER, bareChannel, fullChannel } from "./support/fake-channels.mjs";

/** CH5 (1.7.5): lo que Nilo cuenta sin que le pregunten, y lo que pasa al contestarle. */
const MINUTE = 60_000;
const INITIATIVE = "fixture";
const option = (label) => ({ label, description: `Lo que pasa si eliges ${label}` });
const question = (header, change = {}) => ({ header, question: `¿Qué hacemos con ${header.toLowerCase()}?`, options: [option("Stripe"), option("PayPal")], recommended: "Stripe", ...change });

async function scene(t, make = fullChannel, { others = [] } = {}) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-avisos-"));
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const env = { ...process.env, NILO_HOME: join(parent, "casa") };
  const created = join(parent, "tienda");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Tienda", scm: "none" }));
  const root = await resolveProject(created);
  await addAuthorizedWorkItem({ project: root, id: "UNIT-PAGOS", goal: "El pago con tarjeta en la tienda", risk: "medium", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["node --version"] });
  await configureChatProject({ project: root, open: true, env });
  const phones = [];
  let clock = 0;
  const now = () => Date.now() + clock;
  for (const kind of [make, ...others]) {
    const { channel, phone } = await kind();
    const connection = await saveConnection({ id: channel.id, identity: "@bot", data: { token: "clave-secreta-123" }, secret: ["token"], owner: { ...OWNER }, connected_at: new Date().toISOString() }, env);
    const serve = () => serveChannel(channel, connection, { env, now, options: { detach: async () => {} } });
    phones.push({ channel, phone, serve, service: await serve(), state: () => readChannelState(channel.id, env) });
  }
  const [first] = phones;
  const s = { env, root, ...first, phones, later: (ms) => { clock += ms; }, at: (ago = 0) => new Date(now() - ago).toISOString(),
    /** Lo que quien escucha hace pasado un rato: atender lo que llegó y volver a mirar. */
    tick: async (ms = MINUTE) => { clock += ms; for (const one of phones) { if (one.phone.inbox.length) await one.service.receive({ signal: new AbortController().signal }); await one.service.deliver(); } },
    restart: async () => { first.service = await first.serve(); },
    gate: () => readHumanGate(root, INITIATIVE),
    add: (list, conversation = null) => addQuestions(root, INITIATIVE, list, { source: "orchestrator", openedBy: { role: "orchestrator", agent_id: "orchestrator" }, env: conversation ? { NILO_CHAT: conversation } : {} }) };
  await s.tick();
  return s;
}

for (const [kind, make] of Object.entries({ "con botones": fullChannel, "sólo texto": bareChannel })) {
  test(`una pregunta llega una vez, se contesta y queda de dónde vino (${kind})`, async (t) => {
    const s = await scene(t, make);
    await s.add([question("Pagos", { affects: ["UNIT-PAGOS"] })]);
    await s.tick();
    const [shown] = s.phone.questions();
    assert.match(shown.text, /tienda · fixture[\s\S]*¿Qué hacemos con pagos\?[\s\S]*Recomendada: \*\*Stripe\*\*[\s\S]*espera UNIT-PAGOS; lo demás sigue[\s\S]*Lo que pasa si eliges PayPal/);
    await s.restart();
    await s.tick();
    assert.equal(s.phone.questions().length, 1, "volver a escuchar no la repite");
    if (shown.options) s.phone.inbox.push(s.phone.event({ key: "m-9", pressed: shown.options[1].value })); else s.phone.write(/\*\*(\d+)\*\* · PayPal/.exec(shown.text)[1], { key: "m-9" });
    await s.tick();
    const { answer } = (await s.gate()).questions[0];
    assert.deepEqual([answer.choice, answer.via, answer.channel, answer.message], ["PayPal", "chat", s.channel.id, "m-9"]);
    assert.match(s.phone.last.text, /Guardado: \*\*PayPal\*\*\. Nadie trabaja en ello desde aquí[\s\S]*«sigue con fixture»/);
  });
}

test("varias opciones, una respuesta propia y una autorización se guardan como en la terminal", async (t) => {
  const s = await scene(t);
  await s.add([question("Tarjetas", { multi_select: true }), question("Moneda"), { kind: "authorization", header: "Publicar", question: "¿Publicamos la versión nueva?" }]);
  await s.tick();
  const [cards, money, publish] = s.phone.questions().map((entry) => entry.text);
  assert.match(cards, /Responde con los números que quieras/);
  const numbers = [...cards.matchAll(/\*\*(\d+)\*\* ·/g)].map((match) => match[1]);
  s.phone.write(`${numbers[0]} y ${numbers[1]}`);
  s.phone.write(`Otra ${/otra (\d+)/.exec(money)[1]}: pesos, y euros más adelante`);
  s.phone.reply(false, s.phone.questions().find((entry) => entry.text === publish));
  await s.tick();
  assert.deepEqual((await s.gate()).questions.map((entry) => entry.answer.choice), [["Stripe", "PayPal"], { other: "pesos, y euros más adelante" }, "No autorizar"]);
});

test("contestada en la terminal se cierra en el chat, y de dos respuestas vale la primera", async (t) => {
  const s = await scene(t, fullChannel, { others: [bareChannel] });
  await s.add([question("Pagos"), question("Moneda")]);
  await s.tick();
  const [pay, money] = s.phone.questions().map((entry) => ({ ...entry }));
  await answerHumanGate({ project: s.root, initiative: INITIATIVE, questionId: "Q-001", choice: "Stripe" });
  // Toca el botón antes de que Nilo se entere.
  s.phone.inbox.push(s.phone.event({ pressed: pay.options[1].value }));
  await s.service.receive({ signal: new AbortController().signal });
  await s.tick();
  assert.equal((await s.gate()).questions[0].answer.choice, "Stripe");
  assert.ok(s.phone.texts().some((text) => text === "Ya estaba contestada: Stripe."));
  // La otra, desde los dos canales a la vez.
  s.phone.inbox.push(s.phone.event({ pressed: money.options[0].value }));
  const [, second] = s.phones;
  second.phone.write(/\*\*(\d+)\*\* · PayPal/.exec(second.phone.questions()[1].text)[1]);
  await Promise.all(s.phones.map((one) => one.service.receive({ signal: new AbortController().signal })));
  await s.tick();
  const { choice, channel } = (await s.gate()).questions[1].answer;
  assert.deepEqual([[choice, channel]].filter(([text, id]) => (text === "Stripe") === (id === "completo")).length, 1);
  assert.equal(s.phones.flatMap((one) => one.phone.texts()).filter((text) => text.startsWith("Guardado")).length, 1);
  for (const one of s.phones) assert.equal((await one.state()).asks.filter((ask) => ask.open).length, 0);
});

test("la que abre un turno de chat llega a su conversación aunque él esté, y al contestarlas todas sigue", async (t) => {
  const s = await scene(t);
  await recordPresence(s.root, "terminal", { now: new Date(s.at()) });
  s.phone.write("cobra con tarjeta");
  await s.tick();
  const [{ id }] = await listConversations(s.env);
  await updateConversation(id, (conversation) => { for (const message of conversation.messages) message.turn = conversation.turn.id; conversation.last_turn = { id: conversation.turn.id, status: "COMPLETED", finished_at: new Date().toISOString() }; conversation.turn = null; }, s.env);
  await s.add([question("Pagos"), question("Moneda")], id);
  await s.add([question("Envíos")]);
  await s.tick();
  const { thread } = (await s.state()).conversations[id];
  assert.deepEqual(s.phone.questions().map((entry) => entry.thread), [thread, thread], "la de la terminal espera a que él deje la terminal");
  s.phone.reply(true, s.phone.questions()[0]);
  await s.tick();
  assert.match(s.phone.last.text, /Falta 1 pregunta/);
  assert.equal((await readConversation(id, s.env)).turn, null);
  s.phone.reply(true, s.phone.questions().at(-1));
  await s.tick();
  const conversation = await readConversation(id, s.env);
  assert.match(conversation.messages.findLast((message) => message.role === "user").text, /Q-001[\s\S]*→ Stripe[\s\S]*Q-002[\s\S]*→ Stripe[\s\S]*Sigue/);
  assert.ok(conversation.turn);
  await s.tick(10 * MINUTE);
  assert.match(s.phone.questions().at(-1).text, /envíos/);
});

test("con el canal caído el aviso espera, y con muchas o con --brief sólo dice que las hay", async (t) => {
  const s = await scene(t);
  s.phone.broken = new Error("sin red");
  await s.add([question("Pagos")]);
  await assert.rejects(s.tick(), /sin red/);
  await s.restart();
  s.phone.broken = null;
  await s.tick();
  assert.equal(s.phone.questions().length, 1);

  await configureNotices({ brief: true, env: s.env });
  await s.add([question("Moneda")]);
  await s.tick();
  assert.equal(s.phone.last.text, "Te espera una pregunta en **tienda**.");
  s.phone.reply(true);
  await s.tick();
  assert.match(s.phone.last.text, /¿Qué hacemos con moneda\?/);

  await configureNotices({ brief: false, env: s.env });
  await s.add(["Uno", "Dos", "Tres", "Cuatro", "Cinco"].map((name) => question(name)));
  await s.tick();
  assert.equal(s.phone.last.text, "Te esperan 5 preguntas en **tienda**.");
  await configureNotices({ only: [], env: s.env });
  await s.add([question("Seis")]);
  const before = s.phone.seen.length;
  await s.tick();
  assert.equal(s.phone.seen.length, before);
  await assert.rejects(configureNotices({ only: ["todo"], env: s.env }), /questions, endings, accounts/);
});

test("lo que dejó en la terminal se cuenta sólo si no estaba al terminar, y una vez", async (t) => {
  const s = await scene(t);
  const hook = (event, extra = {}, env = s.env) => autonomyHook({ project: s.root, env, input: { hook_event_name: event, cwd: s.root, session_id: "S-1", background_tasks: [], ...extra } });
  await hook("UserPromptSubmit", { prompt: "haz el checkout" });
  await hook("Stop", { background_tasks: [{}] });
  assert.equal((await readPresence(s.root))["S-1"].ended_at, undefined, "con trabajo en marcha no ha terminado");
  // Mientras Nilo la hace seguir tampoco ha terminado.
  while ((await hook("Stop", { last_assistant_message: "¿Lo hago con Stripe?" })).decision) assert.equal((await readPresence(s.root))["S-1"].ended_at, undefined);
  const ended = (await readPresence(s.root))["S-1"];
  assert.equal(ended.last_message, "¿Lo hago con Stripe?");
  await s.tick(30 * MINUTE);
  assert.equal(s.phone.seen.length, 0, "terminó en el acto: lo leyó él mismo");

  const write = (change) => writeJsonAtomic(relayPaths(s.root).presence, { sessions: { "S-1": { ...ended, ...change } } });
  await write({ last_prompt_at: s.at(42 * MINUTE), ended_at: s.at(0) });
  await s.tick(2 * MINUTE);
  assert.match(s.phone.last.text, /Lo que dejaste en la terminal en \*\*tienda\*\* terminó, tras 42 min, y te espera\.\n¿Lo hago con Stripe\?/);
  await s.restart();
  await s.tick();
  assert.equal(s.phone.seen.length, 1);
  await write({ last_prompt_at: s.at(42 * MINUTE), ended_at: s.at(5 * MINUTE), last_message: "otra" });
  await recordPresence(s.root, "S-2", { now: new Date(s.at(MINUTE)) });
  await s.tick();
  assert.equal(s.phone.seen.length, 1, "ya volvió a la terminal");

  await hook("UserPromptSubmit", { session_id: "S-chat", prompt: "hola" }, { ...s.env, NILO_CHAT: "chat-x" });
  await hook("Stop", { session_id: "S-chat" }, { ...s.env, NILO_CHAT: "chat-x" });
  const chat = (await readPresence(s.root))["S-chat"];
  assert.deepEqual([chat.chat, chat.ended_at], [true, undefined], "un turno de chat no es la terminal");
});

test("varias sesiones desatendidas seguidas son un aviso, y el trabajo suelto se dice cuando nadie lo recoge", async (t) => {
  const s = await scene(t);
  const session = (id, from, to, change = {}) => writeUnattended(s.root, { session_id: `una-${id}-ab12`, motive: "work", status: "COMPLETED", account: "claude:default", started_at: s.at(from), finished_at: to === null ? null : s.at(to), heartbeat_at: s.at(to ?? 0), last_message: `Hice ${id}.`, ...change });
  await s.tick(200 * MINUTE);
  await session("uno", 90, 60 * MINUTE);
  await writeUnattended(s.root, { ...(await readJson(join(s.root, ".Nilo/runtime/unattended/una-uno-ab12/session.json"))), started_at: s.at(90 * MINUTE) });
  await session("dos", 50 * MINUTE, 20 * MINUTE, { status: "EXHAUSTED" });
  await session("revision", 50 * MINUTE, 30 * MINUTE, { motive: "inspect" });
  await s.tick();
  assert.match(s.phone.last.text, /Nilo trabajó solo en \*\*tienda\*\* 1 h, en 2 sesiones, y ya paró\. La última vez no acabó bien: la cuenta se quedó sin cupo\.\nHice dos\./);
  await s.tick(5 * MINUTE);
  assert.equal(s.phone.seen.length, 1);

  const run = (id, ago, change = {}) => writeExternalRun(s.root, { run_id: id, provider: "codex", account: "default", work_item_id: "fixture/UNIT-PAGOS", initiative_id: INITIATIVE, role_run: { role: "developer", agent_id: "dev" }, status: "COMPLETED", started_at: s.at(ago + 9 * MINUTE), finished_at: s.at(ago), ...change });
  await run("ext-uno-aaaa", 2 * MINUTE);
  await takeLease(s.root, "S-1", { initiative: INITIATIVE, now: new Date(s.at()) });
  await s.tick(5 * MINUTE);
  assert.equal(s.phone.seen.length, 1, "lo trabaja una sesión viva");
  await s.tick(31 * MINUTE);
  assert.match(s.phone.last.text, /Terminó el trabajo que quedaba en marcha[\s\S]*developer en fixture\/UNIT-PAGOS: terminado/);
});

test("una cuenta sin cupo o sin sesión se dice una vez, y lo ilegible de un proyecto se ve en chat:status", async (t) => {
  const s = await scene(t);
  await recordProviderEnding(s.root, { run_id: "ext-1", provider: "claude", account: "default", status: "EXHAUSTED", resets_at: s.at(-300 * MINUTE) }, { env: s.env, now: Date.parse(s.at()) });
  await recordProviderEnding(s.root, { run_id: "ext-2", provider: "codex", account: "default", status: "AUTH" }, { env: s.env, now: Date.parse(s.at()) });
  await s.tick(2 * MINUTE);
  assert.match(s.phone.last.text, /La cuenta Claude[^\n]* se quedó sin cupo; vuelve el [\s\S]*La cuenta Codex[^\n]* perdió la sesión\. En ese equipo: codex login/);
  await s.tick();
  assert.equal(s.phone.seen.length, 1);

  await s.add([question("Pagos")]);
  await writeJsonAtomic(humanGatePath(s.root, INITIATIVE), { roto: true, questions: 7 });
  await s.tick();
  const status = await chatStatus({ env: s.env, repair: false, channels: async () => [await s.serve()], run: async () => ({ code: 0, stdout: "", stderr: "" }) });
  assert.ok(status.channels[0].unread[s.root]);
  assert.deepEqual([status.notify.questions, status.notify.brief], [true, false]);
});
