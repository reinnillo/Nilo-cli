import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { exists, resolveProject } from "#core/paths";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { connectChannel } from "#chat/connect";
import { ConnectSession } from "#chat/connect-session";
import { listConnections, readConnection } from "#chat/connection";
import { openChatProjects } from "#chat/projects";
import { ACTIONS } from "#view/actions";
import { projectView } from "#view/project-view";
import { issueCode } from "#autonomy/browsers";
import { startViewServer } from "#view/server";
import { ownerSettings } from "#view/settings";
import { bareChannel, pushChannel } from "./support/fake-channels.mjs";
import { nextcloudChannel } from "./support/fake-nextcloud.mjs";
import { TOKEN, telegramChannel } from "./support/fake-telegram.mjs";
import { pageView } from "./support/view-page.mjs";

/** Conectar el chat desde la página (CV1, 1.8.0): el mismo recorrido que la terminal, sin guardar nada hasta el final. */

const CODE = "ABCD2345";
const until = async (ready, what) => { for (let tries = 0; tries < 2_000; tries += 1) { const value = await ready(); if (value) return value; await new Promise((done) => { setTimeout(done, 5); }); } assert.fail(`no llegó: ${what}`); };

async function scene(t, name = "tienda") {
  const parent = await mkdtemp(join(tmpdir(), "nilo-conectar-"));
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  await mkdir(join(parent, name));
  const root = await resolveProject(join(parent, name));
  await applyInstallPlan(await buildInstallPlan({ project: root, name, scm: "none" }));
  const env = { ...process.env, NILO_HOME: join(parent, "nilo-home") };
  return { root, env };
}

/** La página delante de esas acciones, con los canales de la prueba. */
function page({ root, env }, channels, { connect = {}, stop = async () => {} } = {}) {
  const chat = { session: null, settings: { channels }, connect: { channels, code: CODE, start: async () => {}, ...connect }, disconnect: { channels, stop } };
  const act = async (name, data = {}) => ACTIONS[name]({ root, env, system: {}, chat, browser: { id: "b" } }, data);
  const state = () => act("chat:connecting", { session: chat.session.id });
  const asked = (kind) => until(async () => { const now = await state(); return now.status === "asking" && now.ask.kind === kind ? now : null; }, kind);
  const answer = async (kind, value) => { const { session, ask } = await asked(kind); return act("chat:answer", { session, turn: ask.turn, value }); };
  return { chat, act, state, asked, answer, ends: async () => { await chat.session.done; return state(); } };
}

const withoutTime = ({ connected_at: _at, key: _key, ...connection }) => ({ ...connection, owner: { ...connection.owner, at: null } });

test("conectar cada canal por la página deja lo mismo que por la terminal", async (t) => {
  const basic = bareChannel();
  const [telegram, nextcloud] = [await telegramChannel(t), await nextcloudChannel(t)];
  telegram.phone.token = TOKEN;
  const cases = [
    { ...basic, ready: () => {}, answers: [["secret", "clave-larga-1"]] },
    { ...telegram, ready: () => {}, answers: [["secret", TOKEN]] },
    { ...nextcloud, ready: () => { nextcloud.phone.valid = false; }, answers: [["text", nextcloud.address], ["confirm", true]] },
  ];
  for (const { channel, phone, ready, answers } of cases) {
    const say = () => { ready(); phone.write(channel.id === "telegram" ? `/start ${CODE}` : CODE); };
    const [byPage, byTerminal] = [await scene(t), await scene(t)];
    const web = page(byPage, [channel]);
    say();
    await web.act("chat:connect", { channel: channel.id });
    for (const [kind, value] of answers) await web.answer(kind, value);
    await web.answer("confirm", true);
    assert.equal((await web.ends()).status, "connected", channel.id);
    say();
    const queue = answers.map(([, value]) => (value === true ? "s" : value));
    const next = async () => queue.shift() ?? "s";
    await connectChannel({ channel: channel.id, project: byTerminal.root, env: byTerminal.env, channels: [channel], code: CODE, start: async () => {}, ui: { say: () => {}, print: () => {}, ask: next, secret: next } });
    const left = async ({ root, env }) => [withoutTime(await readConnection(channel.id, env)), (await openChatProjects(env)).map((open) => open === root)];
    assert.deepEqual(await left(byPage), await left(byTerminal), channel.id);
  }
});

test("un dato que no sirve se vuelve a pedir, una respuesta vieja no contesta a la siguiente, y la clave no vuelve", async (t) => {
  const s = await scene(t);
  const { channel, phone } = bareChannel();
  const web = page(s, [channel]);
  await web.act("chat:connect", { channel: "basico" });
  await assert.rejects(web.act("chat:connect", { channel: "basico" }), /Ya estás conectando/);
  const first = await web.asked("secret");
  await web.answer("secret", "corta");
  assert.match(JSON.stringify((await web.asked("secret")).said), /No sirve: es corta/);
  await web.act("chat:answer", { session: first.session, turn: first.ask.turn, value: "clave-de-otra-pregunta" });
  assert.equal((await web.state()).status, "asking", "la respuesta de la pregunta anterior no cuenta");
  await web.answer("secret", "mala-clave-999");
  const again = JSON.stringify(await web.asked("secret"));
  assert.match(again, /\[REDACTED\] no vale/);
  await web.answer("secret", "buena-clave-999");
  const waiting = await until(async () => { const now = await web.state(); return now.pairing && now; }, "el código");
  assert.deepEqual([waiting.pairing.code, waiting.pairing.identity, waiting.pairing.link], [CODE, "@basico", null]);
  assert.ok(!/(?:mala|buena)-clave/.test(again + JSON.stringify(waiting)));
  assert.equal(await readConnection("basico", s.env), null, "hasta saber quién manda no se guarda nada");
  phone.write(CODE);
  await web.answer("confirm", false);
  assert.deepEqual([(await web.ends()).result, await openChatProjects(s.env)], [{ name: "basico", account: "@basico", projects: 0 }, []]);
  // Desconectar es la otra mitad, y también corta a quien escucha.
  let stopped = 0;
  assert.equal((await page(s, [channel], { stop: async () => { stopped += 1; } }).act("chat:disconnect", { channel: "basico" })).status, "disconnected");
  assert.deepEqual([stopped, phone.revoked, await listConnections(s.env)], [1, 1, []]);
});

test("cancelar, cerrar la página o que caduque el código no dejan nada, en cualquier paso", async (t) => {
  const s = await scene(t);
  const nothing = async () => assert.deepEqual([await listConnections(s.env), await exists(s.env.NILO_HOME) ? (await readdir(s.env.NILO_HOME)).filter((name) => name === "chat") : []], [[], []]);
  const { channel, phone } = bareChannel();
  const upTo = async (web, step) => {
    await web.act("chat:connect", { channel: "basico" });
    await web.asked("secret");
    if (step === "clave") return;
    await web.answer("secret", "buena-clave-999");
    await until(async () => (await web.state()).pairing, "el código");
  };
  for (const step of ["clave", "código"]) {
    const web = page(s, [channel]);
    await upTo(web, step);
    const { session } = web.chat;
    await web.act("chat:cancel", { session: session.id });
    await session.done;
    assert.equal(session.state().status, "cancelled");
    await assert.rejects(web.act("chat:answer", { session: session.id, turn: 1, value: "tarde" }), /empieza otra vez/);
    await nothing();
  }
  const late = page(s, [channel], { connect: { pairingMs: 30 } });
  await upTo(late, "código");
  const ended = await late.ends();
  assert.equal(ended.status, "failed");
  assert.match(ended.error, /^El código caducó sin que llegara; no se ha guardado nada\.$/);
  await nothing();
  // Nadie la mira: se cancela sola. Mirarla la mantiene viva.
  const left = new ConnectSession({ channel: "basico", project: s.root, env: s.env, channels: [channel], idleMs: 20 });
  await left.done;
  assert.equal(left.state().status, "cancelled");
  // Ya emparejado, a falta de decir si abre el proyecto: tampoco queda a medias.
  const last = page(s, [channel]);
  phone.write(CODE);
  await upTo(last, "clave");
  await last.answer("secret", "buena-clave-999");
  await last.asked("confirm");
  await last.chat.session.cancel();
  assert.deepEqual([await listConnections(s.env), await openChatProjects(s.env)], [[], []]);
});

test("entrar por enlace también se puede dejar a medias, y lo que el canal dio se anula", async (t) => {
  const s = await scene(t);
  const { channel, phone, address } = await nextcloudChannel(t);
  phone.valid = false;
  const web = page(s, [channel]);
  await web.act("chat:connect", { channel: "nextcloud" });
  await web.answer("text", address);
  const asked = await web.asked("confirm");
  assert.ok(asked.said.some((line) => /^https?:\/\/\S*login\/v2\/flow\S*$/.test(line)), "el enlace va solo en su línea, para poder abrirlo");
  await web.chat.session.cancel();
  assert.deepEqual([await listConnections(s.env), phone.revoked], [[], 1]);
});

test("un navegador sin autorizar no puede empezar, y cerrar la vista cancela lo que estaba a medias", async (t) => {
  const s = await scene(t);
  const { channel } = bareChannel();
  const server = await startViewServer({ project: s.root, port: 0, live: false, env: s.env, system: { chat: { settings: { channels: [channel] }, connect: { channels: [channel] } } } });
  t.after(() => server.close().catch(() => {}));
  const origin = server.url.replace(/\/$/, "");
  for (const name of ["chat:connect", "chat:connecting", "chat:answer", "chat:cancel", "chat:disconnect"]) {
    const response = await fetch(`${origin}/api/act/${name}`, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify({ channel: "basico" }) });
    assert.deepEqual([response.status, (await response.json()).error.code], [401, "VIEW-BROWSER-NOT-ALLOWED"], name);
  }
  const paired = await fetch(`${origin}/api/act/pair`, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify({ code: (await issueCode(s.root, { env: s.env })).code }) });
  const allowed = { "content-type": "application/json", origin, cookie: paired.headers.get("set-cookie").split(";")[0], "x-nilo-key": (await paired.json()).key };
  assert.equal((await fetch(`${origin}/api/act/chat:connect`, { method: "POST", headers: allowed, body: JSON.stringify({ channel: "basico" }) })).status, 200);
  await server.close();
  assert.deepEqual(await listConnections(s.env), []);
});

test("la página pinta un canal que no conoce, avisa antes de lo que no podrá hacer y no guarda lo escrito", async (t) => {
  const s = await scene(t);
  const { channel, phone } = bareChannel();
  channel.intro = [{ list: ["Haz <esto>"] }, { text: "Una nota", color: "dim" }];
  const check = channel.check;
  channel.check = async (input) => ({ ...await check(input), link: (code) => `https://chat.example/nilo?start=${code}` });
  const other = (await pushChannel()).channel;
  other.needs = "necesita algo tuyo";
  const channels = [channel, other];
  const web = page(s, channels);
  const view = await projectView(s.root);
  const shown = await pageView("settings.js", "SettingsView");
  Object.assign(shown.acting, { live: true, authorized: true });
  const settings = async () => Object.assign(shown.acting.settings, { value: await web.act("settings"), at: Date.now() });
  await settings();
  let html = "";
  const ctx = { view, repaint: () => { html = shown(view, ctx); } };
  const fetched = globalThis.fetch;
  t.after(() => { globalThis.fetch = fetched; clearTimeout(shown.acting.connecting.timer); });
  globalThis.fetch = async (url, { body }) => ({ ok: true, json: async () => ({ ok: true, result: await web.act(url.replace("/api/act/", ""), JSON.parse(body)) }) });
  const press = (kind, key, value = "") => shown.view.act(kind, key, value, ctx);
  ctx.repaint();
  assert.match(html, /Conectar basico/);
  await press("ask", "chat:connect/avisador");
  assert.match(html, /Esto necesita algo tuyo\./);
  await press("back", "chat:connect/avisador");
  shown.acting.settings.value.chat.limit = "desde el chat, en Windows Nilo sólo puede consultar";
  await press("ask", "chat:connect/basico");
  assert.match(html, /Por ahora, desde el chat, en Windows Nilo sólo puede consultar\./);
  await press("send", "chat:connect/basico");
  await until(async () => { await shown.acting.connectingAsk("chat:connecting", {}, ctx); return /type="password"/.test(html); }, "la clave");
  assert.match(html, /Haz &lt;esto&gt;/);
  const { turn } = shown.acting.connecting.value.ask;
  await press("say", String(turn), "buena-clave-999");
  await until(async () => { await shown.acting.connectingAsk("chat:connecting", {}, ctx); return /class="qr"/.test(html); }, "el código QR");
  assert.match(html, /ABCD2345/);
  assert.doesNotMatch(html + JSON.stringify([shown.acting.connecting.value, [...shown.acting.drafts]]), /buena-clave|undefined|\[object/);
  phone.write(CODE);
  await until(async () => { await shown.acting.connectingAsk("chat:connecting", {}, ctx); return /¿Abrir tienda al chat/.test(html); }, "abrir el proyecto");
  await press("say", String(shown.acting.connecting.value.ask.turn), "yes");
  await until(async () => { if (shown.acting.connecting.value) await shown.acting.connectingAsk("chat:connecting", {}, ctx); return !shown.acting.connecting.value; }, "el final");
  await settings();
  ctx.repaint();
  assert.match(html, /Nilo es <b>@basico<\/b>\. Sólo le hace caso a <b>Alex<\/b>/);
  assert.match(html, /Desconectar/);
  assert.deepEqual((await ownerSettings(s.root, { env: s.env, channels })).chat.available.map((entry) => entry.id), ["avisador"]);
});
