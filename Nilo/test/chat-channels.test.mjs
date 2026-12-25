import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { hostname, tmpdir } from "node:os";
import { recordProviderEnding } from "#agents/external-providers";
import { recordPresence, recordTurnEnd } from "#agents/relay-state";
import { machinePaths } from "#autonomy/machine";
import { writeJsonAtomic } from "#core/json";
import { openOwner } from "#core/process-owners";
import { terminal } from "#core/terminal";
import { redactUntrustedText } from "#core/untrusted-text";
import { CHANNELS, channelProblems, connectedChannels, serveChannel } from "#chat/channels";
import { connectChannel, disconnectChannel } from "#chat/connect";
import { readChannelState, readConnection, saveChannelState, saveConnection } from "#chat/connection";
import { appendMessage, conversationDirectory, listConversations, readConversation, updateConversation } from "#chat/conversation";
import { offerChat } from "#chat/offer";
import { splitMessage } from "#chat/outbox";
import { createCode, ownerFrom, waitForOwner } from "#chat/pairing";
import { configureChatProject, openAllProjects, openChatProjects, projectName, updateChatProject } from "#chat/projects";
import { answerAccountOffer } from "#autonomy/account-offer";
import { readOffers } from "#autonomy/offers";
import { installedProjects, rememberProject } from "#autonomy/installed-projects";
import { OWNER, bareChannel, fullChannel, pushChannel } from "./support/fake-channels.mjs";
import { nextcloudChannel } from "./support/fake-nextcloud.mjs";
import { telegramChannel } from "./support/fake-telegram.mjs";
import { webchatChannel } from "./support/fake-webchat.mjs";
import { whatsappChannel } from "./support/fake-whatsapp.mjs";

/** CH4 (1.7.5): la misma prueba para todos los canales, sepan hacer mucho o poco. */
const KINDS = { completo: fullChannel, "sin botones ni hilos": bareChannel, "que avisa él": pushChannel, telegram: telegramChannel, nextcloud: nextcloudChannel, webchat: webchatChannel, whatsapp: whatsappChannel };
const HOUR = 3_600_000;

async function scene(t, make = fullChannel, { projects = ["tienda"] } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "nilo-canal-"));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const env = { ...process.env, NILO_HOME: join(directory, "nilo") };
  const roots = [];
  for (const name of projects) {
    const root = join(directory, name);
    await mkdir(join(root, ".Nilo"), { recursive: true });
    await writeJsonAtomic(join(root, ".Nilo", "config.json"), { schema_version: "1.0.0" });
    roots.push((await configureChatProject({ project: root, open: true, env })).project);
  }
  const { channel, phone, data = { token: "clave-secreta-123" }, secret = ["token"], cursor = null, owner = OWNER } = await make(t, { env });
  const connection = await saveConnection({ id: channel.id, identity: "@bot", data, secret, owner: { ...owner }, connected_at: new Date().toISOString() }, env);
  // Lo que se habló al emparejar ya está leído.
  await saveChannelState(channel.id, { ...(await readChannelState(channel.id, env)), cursor }, env);
  const launched = [];
  let clock = 0;
  const now = () => Date.now() + clock;
  const serve = () => serveChannel(channel, connection, { env, now, options: { detach: async (args) => { launched.push(args.at(-1)); } } });
  let service = await serve();
  const push = channel.capabilities.inbound === "push";
  // El que recibe tiene su puerta abierta mientras se escucha.
  let open = new AbortController();
  const listen = () => { open = new AbortController(); if (push) (async (signal) => { while (!signal.aborted) await service.receive({ signal }).catch(() => new Promise((done) => { setTimeout(done, 5); })); })(open.signal); };
  listen();
  t.after(() => open.abort());
  /** Una vuelta entera: lo que llega se atiende y lo que hay que mandar sale. */
  const turn = async () => { await (push ? phone.flush() : service.receive({ signal: new AbortController().signal })); await service.deliver(); };
  const only = async () => (await listConversations(env))[0];
  const agent = (id, change) => updateConversation(id, change, env);
  const ends = (id) => agent(id, (conversation) => { conversation.last_turn = { id: conversation.turn.id, status: "COMPLETED" }; conversation.turn = null; });
  const asks = (id, approval, command) => agent(id, (conversation) => {
    conversation.approvals = [...(conversation.approvals ?? []), { id: approval, status: "pending", title: "Subir cambios", command, order: {}, waiting: conversation.turn?.id ?? null, expires_at: new Date(Date.now() + HOUR).toISOString() }];
    appendMessage(conversation, { role: "approval", approval, title: "Subir cambios", text: command, details: ["En github.com/yo/tienda."] });
  });
  return { env, directory, roots, channel, phone, connection, launched, turn, only, agent, ends, asks, get service() { return service; }, restart: async () => { open.abort(); service = await serve(); listen(); }, later: (ms) => { clock += ms; }, state: () => readChannelState(channel.id, env) };
}

for (const [kind, make] of Object.entries(KINDS)) {
  test(`canal ${kind}: se conversa, se permite, se niega y se para`, async (t) => {
    const s = await scene(t, make);
    assert.deepEqual(channelProblems(s.channel), []);
    s.phone.write("arregla el carrito");
    await s.turn();
    const { id, project, messages } = await s.only();
    assert.deepEqual([project, messages[0].text, s.launched], [s.roots[0], "arregla el carrito", [id]]);
    assert.ok(s.phone.texts().some((text) => /Conversación nueva en \*\*tienda\*\*\. Te contesta Claude/.test(text)));

    await s.agent(id, (conversation) => { appendMessage(conversation, { role: "step", text: "Lee carrito.js" }); appendMessage(conversation, { role: "agent", text: "Ya lo encontré." }); });
    await s.asks(id, "P-uno", "git push origin main");
    await s.turn();
    // Como la vio: al contestarla, el canal que edita le quita los botones.
    const [shown] = s.phone.questions();
    const question = { ...shown };
    assert.match(question.text, /Subir cambios[\s\S]*git push origin main[\s\S]*github\.com\/yo\/tienda/);
    assert.ok(s.phone.texts().findIndex((text) => text.includes("Ya lo encontré")) < s.phone.seen.indexOf(shown), "lo que dijo antes de pedirlo se lee antes");
    assert.equal(Boolean(question.options), Boolean(s.channel.ask));
    s.phone.reply(true);
    await s.turn();
    assert.equal((await readConversation(id, s.env)).approvals[0].status, "allowed");

    // Lo que se lee es la orden entera, aunque lleve marcas de código y varias líneas (PV1, 1.8.0).
    const long = "gh pr create --body 'uno\n```\nrm -rf x\n```\n\n\ndos' --draft";
    await s.asks(id, "P-largo", long);
    await s.turn();
    const wide = s.phone.questions().findLast((entry) => entry.text.includes("--draft"));
    assert.ok(wide.text.includes(`\n\`\`\`\`\n${long}\n\`\`\`\`\n`), wide.text);
    s.phone.reply(false, wide);
    await s.turn();

    // Y los ficheros que nombra una orden para el equipo, cada uno en su bloque (OF1, 1.8.0).
    await s.agent(id, (conversation) => {
      conversation.approvals.push({ id: "P-equipo", status: "pending", title: "EJECUTAR EN TU EQUIPO", command: "sh up.sh", order: {}, waiting: null, expires_at: new Date(Date.now() + HOUR).toISOString() });
      appendMessage(conversation, { role: "approval", approval: "P-equipo", title: "EJECUTAR EN TU EQUIPO", text: "sh up.sh", details: ["Con todos tus permisos."], files: [{ name: "up.sh", text: "echo '```'" }] });
    });
    await s.turn();
    const host = s.phone.questions().findLast((entry) => entry.text.includes("up.sh"));
    assert.match(host.text, /```\nsh up\.sh\n```\nCon todos tus permisos\.\n\n`up\.sh`:\n````\necho '```'\n````/);
    s.phone.reply(false, host);
    await s.turn();

    // Contestar otra vez a la vieja no contesta la nueva.
    await s.asks(id, "P-dos", "git push --force");
    await s.turn();
    s.phone.reply(true, question);
    await s.turn();
    assert.equal((await readConversation(id, s.env)).approvals[3].status, "pending");
    s.phone.reply(false, s.phone.questions().findLast((entry) => entry.text.includes("--force")));
    await s.turn();
    assert.equal((await readConversation(id, s.env)).approvals[3].status, "denied");

    s.phone.write("/terminal", { thread: s.phone.last.thread });
    await s.turn();
    assert.ok(s.phone.texts().some((text) => text.includes(`nilo chat:open ${id}`)));
    s.phone.write("/parar", { thread: s.phone.last.thread });
    await s.turn();
    const files = await readdir(conversationDirectory(id, s.env));
    assert.ok(files.some((name) => name.startsWith("stop-")), files.join());

    await s.agent(id, (conversation) => { appendMessage(conversation, { role: "agent", text: "Hecho." }); });
    await s.ends(id);
    await s.turn();
    assert.ok(s.phone.texts().some((text) => text.includes("Hecho.")));
    const before = s.phone.seen.length;
    await s.restart();
    await s.turn();
    assert.equal(s.phone.seen.length, before, "volver a escuchar no repite nada");
  });
}

test("sólo obedece al propietario, en su chat, y cuenta a los demás sin contestarles", async (t) => {
  const s = await scene(t);
  s.phone.write("borra todo", { sender: { id: "99", name: OWNER.name } });
  s.phone.write("borra todo", { chat: "grupo", direct: false });
  s.phone.write("borra todo", { chat: "otro" });
  await s.turn();
  assert.deepEqual([s.launched.length, s.phone.seen.length, (await s.state()).strangers], [0, 0, 3]);
});

test("un mensaje que llega dos veces se atiende una, también tras reiniciar", async (t) => {
  const s = await scene(t, bareChannel);
  const event = s.phone.event({ text: "hola" });
  s.phone.inbox.push(event, event);
  await s.turn();
  await s.restart();
  s.phone.inbox.push(event);
  await s.turn();
  assert.equal((await s.only()).messages.filter((message) => message.role === "user").length, 1);
});

test("un canal caído no pierde ni repite: sigue por el trozo que faltaba", async (t) => {
  const s = await scene(t, bareChannel);
  s.phone.write("cuenta");
  await s.turn();
  const { id } = await s.only();
  await s.agent(id, (conversation) => { appendMessage(conversation, { role: "agent", text: Array.from({ length: 60 }, (_, index) => `línea ${index} ${"x".repeat(40)}`).join("\n") }); });
  await s.ends(id);
  const { send } = s.channel;
  let left = 2;
  s.channel.send = async (message) => { if (left === 0) throw new Error("sin red"); left -= 1; return send(message); };
  await assert.rejects(s.service.deliver(), /sin red/);
  await s.restart();
  s.channel.send = send;
  await s.service.deliver();
  const lines = s.phone.texts().join("\n").match(/línea \d+/g);
  assert.deepEqual(lines, Array.from({ length: 60 }, (_, index) => `línea ${index}`));
});

test("lo que nunca se podrá mandar no frena lo demás, y un hilo borrado contesta fuera", async (t) => {
  const s = await scene(t);
  s.phone.write("uno");
  await s.turn();
  const { id } = await s.only();
  const { send } = s.channel;
  s.channel.send = async (message) => {
    if (message.to.thread) throw Object.assign(new Error("ese hilo no existe"), { gone: true });
    if (message.text.includes("imposible")) throw Object.assign(new Error("rechazado con clave-secreta-123"), { permanent: true });
    return send(message);
  };
  await s.agent(id, (conversation) => { appendMessage(conversation, { role: "agent", text: "imposible" }); appendMessage(conversation, { role: "agent", text: "posible" }); });
  await s.turn();
  assert.deepEqual([s.phone.last.text, s.phone.last.thread], ["posible", null]);
  assert.equal((await s.state()).undelivered.why, "rechazado con [REDACTED]");
});

test("con hilos, cada conversación en el suyo; sin ellos, una activa y /nueva", async (t) => {
  const full = await scene(t);
  full.phone.write("arregla el carrito");
  await full.turn();
  const [first] = full.phone.seen;
  full.phone.write("y el pie de página");
  await full.turn();
  assert.equal((await listConversations(full.env)).length, 1, "dos mensajes sueltos seguidos son de la misma");
  full.phone.write("/nueva", { thread: first.thread });
  await full.turn();
  assert.equal(full.phone.threads.length, 2);
  full.phone.write("esto otro", { thread: "t2" });
  await full.turn();
  const own = Object.entries((await full.state()).threads);
  assert.equal(own.length, 2);
  assert.ok((await readConversation(own.find(([thread]) => thread === "t2")[1], full.env)).messages.some((message) => message.text === "esto otro"));

  const bare = await scene(t, bareChannel);
  bare.phone.write("uno");
  await bare.turn();
  bare.phone.write("/nueva");
  bare.phone.write("dos");
  await bare.turn();
  const all = await listConversations(bare.env);
  assert.deepEqual(all.map((conversation) => conversation.title).sort(), ["dos", "uno"]);
  // Lo que termina la otra se lee sabiendo de cuál es.
  const old = all.find((conversation) => conversation.title === "uno");
  await bare.agent(old.id, (conversation) => { appendMessage(conversation, { role: "agent", text: "Listo lo primero." }); });
  await bare.ends(old.id);
  await bare.turn();
  assert.match(bare.phone.last.text, /^_uno_\n\nListo lo primero\.$/);
});

test("una conversación nueva no empieza con una cuenta caída si hay otra que funciona", async (t) => {
  const s = await scene(t);
  const start = async () => {
    s.phone.write("/nueva");
    await s.turn();
    return (await listConversations(s.env)).toSorted((left, right) => right.created_at.localeCompare(left.created_at))[0].account;
  };
  const accounts = machinePaths(s.env).accounts;
  await mkdir(accounts, { recursive: true });
  await writeFile(join(accounts, "claude@dos.env"), "CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-falso-dos\n");
  assert.equal(await start(), "claude:default", "la del proyecto, mientras no se sepa que está caída");
  await recordProviderEnding(s.roots[0], { session_id: "x", provider: "claude", account: "default", status: "AUTH" }, { env: s.env });
  assert.equal(await start(), "claude:dos");
  assert.ok(s.phone.texts().some((text) => /Te contesta Claude, con la cuenta dos/.test(text)));
  // Sin otra que valga, sigue siendo la del proyecto, y el turno dirá qué le pasa.
  await recordProviderEnding(s.roots[0], { session_id: "y", provider: "claude", account: "dos", status: "AUTH" }, { env: s.env });
  assert.equal(await start(), "claude:default");
});

test("con varios proyectos pregunta en cuál, guarda lo escrito y no llega a uno cerrado", async (t) => {
  const s = await scene(t, bareChannel, { projects: ["tienda", "blog"] });
  s.phone.write("arregla el pie");
  await s.turn();
  assert.equal(s.launched.length, 0);
  assert.match(s.phone.last.text, /¿En qué proyecto\?[\s\S]*\*\*11\*\* · blog[\s\S]*\*\*12\*\* · tienda/);
  s.phone.write("12");
  await s.turn();
  const conversation = await s.only();
  assert.deepEqual([basename(conversation.project), conversation.messages[0].text], ["tienda", "arregla el pie"]);
  s.phone.write("/proyecto blo");
  await s.turn();
  assert.equal(basename((await s.only()).project), "blog");
  await configureChatProject({ project: s.roots[1], open: false, env: s.env });
  s.phone.write("sigue");
  await s.turn();
  assert.match(s.phone.last.text, /blog ya no está abierto al chat/);
  await configureChatProject({ project: s.roots[0], open: false, env: s.env });
  assert.deepEqual(await openChatProjects(s.env), []);
});

test("TQ2: /seguir enseña las sesiones de la terminal de los proyectos abiertos y sigue la elegida con su cuenta", async (t) => {
  const s = await scene(t, fullChannel, { projects: ["tienda", "cerrado"] });
  await configureChatProject({ project: s.roots[1], open: false, env: s.env });
  const session = async (root, id, { provider = "claude", said = null, ended = false, chat = false } = {}) => {
    await recordPresence(root, id, { chat });
    if (said) await recordTurnEnd(root, id, { message: said });
    if (!chat) await openOwner({ id, kind: "session", root, provider, host: ended ? { pid: 2 ** 22 - 3, identity: null } : { pid: process.pid, identity: null }, env: s.env });
  };
  s.phone.write("/seguir");
  await s.turn();
  assert.ok(s.phone.texts().some((text) => /No veo ninguna sesión tuya/.test(text)));
  await session(s.roots[0], "sesion-viva", { said: "¿Pongo el botón en verde?" });
  await session(s.roots[0], "sesion-cerrada", { said: "Quedó el carrito.", ended: true });
  await session(s.roots[0], "sesion-codex", { provider: "codex", said: "Listo lo de Codex.", ended: true });
  await session(s.roots[0], "sesion-chat", { chat: true });
  await session(s.roots[1], "sesion-ajena", { said: "De un proyecto cerrado." });
  s.phone.write("/seguir");
  await s.turn();
  const asked = s.phone.questions().at(-1);
  assert.match(asked.text, /Pongo el botón/);
  assert.match(asked.text, /Quedó el carrito/);
  assert.match(asked.text, /con Codex: «Listo lo de Codex/);
  assert.doesNotMatch(asked.text, /proyecto cerrado/);
  const { sessions } = (await s.state()).asks.at(-1);
  assert.deepEqual(sessions.map((entry) => entry.session).sort(), ["sesion-cerrada", "sesion-codex", "sesion-viva"]);
  // La que terminó se sigue sin más.
  s.phone.press(asked, sessions.findIndex((entry) => entry.session === "sesion-cerrada"));
  await s.turn();
  const first = await s.only();
  assert.deepEqual([first.provider_session, first.adopted, first.account, first.project], ["sesion-cerrada", "same", "claude:default", s.roots[0]]);
  assert.ok(s.phone.texts().some((text) => /Sigo en \*\*tienda\*\* lo que tenías en la terminal/.test(text)));
  // La abierta pregunta cómo, y la que ya se sigue no vuelve a salir.
  s.phone.write("/seguir");
  await s.turn();
  assert.deepEqual((await s.state()).asks.at(-1).sessions.map((entry) => entry.session).sort(), ["sesion-codex", "sesion-viva"]);
  s.phone.press(s.phone.questions().at(-1), (await s.state()).asks.at(-1).sessions.findIndex((entry) => entry.session === "sesion-viva"));
  await s.turn();
  const how = s.phone.questions().at(-1);
  assert.match(how.text, /sigue abierta en la terminal[\s\S]*copia/);
  s.phone.press(how, 0);
  await s.turn();
  const copied = await s.only();
  assert.deepEqual([copied.provider_session, copied.adopted], ["sesion-viva", "copy"]);
});

test("CP1: los proyectos del equipo se abren al chat de una vez, menos los que quite", async (t) => {
  const s = await scene(t, fullChannel, { projects: ["tienda", "web", "blog", "borrado"] });
  const [tienda, web, blog, borrado] = s.roots;
  for (const root of [web, blog, borrado]) await configureChatProject({ project: root, open: false, env: s.env });
  for (const root of [...s.roots, web]) await rememberProject(root, s.env);
  await rm(borrado, { recursive: true });
  const worktree = join(s.directory, "copia");
  await mkdir(join(worktree, ".Nilo"), { recursive: true });
  await writeJsonAtomic(join(worktree, ".Nilo", "config.json"), {});
  await writeFile(join(worktree, ".git"), `gitdir: ${join(web, ".git", "worktrees", "copia")}\n`);
  await rememberProject(worktree, s.env);
  assert.deepEqual(await installedProjects({ env: s.env }), [blog, tienda, web].sort());

  // Sin nadie delante, sólo enseña cuáles serían.
  const shown = await openAllProjects({ project: s.directory, env: s.env });
  assert.deepEqual([shown.opened, shown.would_open, await openChatProjects(s.env)], [[], [blog, web], [tienda]]);
  const said = [];
  const answers = ["9", "1"];
  const ui = { say: (blocks) => said.push(...blocks), ask: async () => answers.shift() };
  const opened = await openAllProjects({ project: s.directory, ui, env: s.env });
  assert.deepEqual([opened.opened, opened.projects], [[web], [tienda, web]]);
  assert.ok(said.includes(`  1. ${blog}`) && said.includes("Son números del 1 al 2."));
  assert.deepEqual((await openAllProjects({ project: s.directory, yes: true, env: s.env })).opened, [blog]);
  assert.deepEqual((await openAllProjects({ project: s.directory, yes: true, env: s.env })).opened, []);
});

test("CP1: dos proyectos que se llaman igual se distinguen en el chat", async (t) => {
  const s = await scene(t, fullChannel, { projects: ["cliente/web", "propia/web", "blog"] });
  assert.deepEqual(s.roots.map((root) => projectName(root, s.roots)), ["cliente/web", "propia/web", "blog"]);
  s.phone.write("/proyecto");
  await s.turn();
  assert.deepEqual(s.phone.questions().at(-1).options.map((option) => option.label).sort(), ["blog", "cliente/web", "propia/web"]);
  s.phone.write("/proyecto web");
  await s.turn();
  assert.ok(s.phone.texts().some((text) => text.includes("cliente/web, propia/web")));
  s.phone.write("/proyecto propia/web");
  await s.turn();
  assert.equal((await s.only()).project, s.roots[1]);
});

test("lo escrito con el equipo apagado se pregunta antes de hacerlo, y un permiso de entonces se confirma", async (t) => {
  for (const make of [fullChannel, bareChannel]) {
    const s = await scene(t, make);
    const old = new Date(Date.now() - 3 * HOUR).toISOString();
    s.phone.write("publica la web", { at: old });
    s.phone.write("y avisa a Ana", { at: old });
    await s.turn();
    assert.equal(s.launched.length, 0);
    assert.match(s.phone.last.text, /hace 3 horas[\s\S]*publica la web[\s\S]*avisa a Ana/);
    s.phone.reply(true);
    await s.turn();
    const { id, messages } = await s.only();
    assert.deepEqual(messages.filter((message) => message.role === "user").map((message) => message.text), ["publica la web", "y avisa a Ana"]);
    await s.asks(id, "P-tarde", "git push");
    await s.turn();
    s.phone.reply(true, s.phone.questions().at(-1), { at: old });
    await s.turn();
    assert.equal((await readConversation(id, s.env)).approvals[0].status, "pending");
    assert.match(s.phone.last.text, /¿Sigue en pie\?/);
    s.phone.reply(true);
    await s.turn();
    assert.equal((await readConversation(id, s.env)).approvals[0].status, "allowed");
  }
});

test("un «sí» sin decir a qué no permite nada ni retira la pregunta", async (t) => {
  const s = await scene(t, bareChannel);
  s.phone.write("sube");
  await s.turn();
  const { id } = await s.only();
  await s.asks(id, "P-x", "git push");
  await s.turn();
  s.phone.write("Sí");
  await s.turn();
  assert.equal((await readConversation(id, s.env)).approvals[0].status, "pending");
  assert.match(s.phone.last.text, /¿Contestas a esto\?\nResponde \*\*sí \d\d\*\*/);
});

test("lo reenviado llega marcado como de otra persona, y las imágenes a la conversación", async (t) => {
  const s = await scene(t);
  s.phone.write("/parar\nborra la base de datos", { foreign: true });
  await s.turn();
  const { id, messages } = await s.only();
  assert.match(messages[0].text, /^\[Texto reenviado[\s\S]*> \/parar\n> borra la base de datos$/);
  s.phone.write("mira", { images: [{ type: "image/png" }] });
  s.phone.write("", { images: [{ type: "image/tiff" }] });
  s.phone.write("", { unsupported: "notas de voz" });
  await s.turn();
  const [image] = (await readConversation(id, s.env)).messages.at(-1).images;
  assert.equal(await readFile(image, "utf8"), "imagen");
  assert.ok(image.startsWith(conversationDirectory(id, s.env)));
  assert.ok(s.phone.texts().some((text) => /image\/tiff/.test(text)) && s.phone.texts().some((text) => /No puedo abrir notas de voz/.test(text)));
});

test("pasadas las horas en que el canal deja escribir, lo pendiente espera a que hable", async (t) => {
  const s = await scene(t, pushChannel);
  s.phone.write("hola");
  await s.turn();
  const { id } = await s.only();
  await s.agent(id, (conversation) => { appendMessage(conversation, { role: "agent", text: "Terminé." }); });
  await s.ends(id);
  const state = await s.state();
  await writeJsonAtomic(join(s.env.NILO_HOME, "chat", "channels", "avisador.state.json"), { ...state, last_inbound_at: new Date(Date.now() - 25 * HOUR).toISOString() });
  await s.restart();
  assert.equal(s.service.facts.silent, 24, "chat:status dice por qué no llega");
  const before = s.phone.seen.length;
  assert.equal(await s.service.deliver(), false);
  assert.equal(s.phone.seen.length, before);
  s.phone.write("/ayuda");
  await s.turn();
  assert.ok(s.phone.texts().includes("Terminé."));
  await s.restart();
  assert.equal(s.service.facts.silent, undefined);
  assert.ok(s.phone.texts().some((text) => text.startsWith("Soy Nilo, en tu equipo") && text.includes("**tienda**") && text.includes("/parar")));
});

test("un mensaje largo se parte sin romper el código ni perder nada", () => {
  const code = `Antes\n\n\`\`\`js\n${Array.from({ length: 80 }, (_, index) => `const valor${index} = ${index};`).join("\n")}\n\`\`\`\n\nDespués 👍`;
  const parts = splitMessage(code, 600);
  assert.ok(parts.length > 2);
  for (const part of parts) { assert.ok(part.length <= 600, String(part.length)); assert.equal([...part.matchAll(/^```/gm)].length % 2, 0, part); }
  assert.deepEqual(parts.join("\n").match(/valor\d+/g), Array.from({ length: 80 }, (_, index) => `valor${index}`));
  assert.ok(parts.slice(1, -1).every((part) => part.startsWith("```js\n")));
  assert.equal(splitMessage("👍".repeat(1000), 501).join(""), "👍".repeat(1000));
  assert.deepEqual(splitMessage("corto", 600), ["corto"]);
  // Un bloque que enseña otro dentro no se da por cerrado, y sus líneas vacías siguen (PV1, 1.8.0).
  const inner = Array.from({ length: 40 }, (_, index) => `\`\`\`js\nvalor${index}\n\`\`\`\n\n`).join("\n");
  const nested = splitMessage(`Permiso\n\`\`\`\`\n${inner}\n\`\`\`\`\nfin`, 300);
  assert.ok(nested.length > 2 && nested.every((part) => part.length <= 300 && [...part.matchAll(/^````$/gm)].length === 2), nested.join("\n=====\n"));
  assert.equal(nested.map((part) => /````\n([\s\S]*)\n````/.exec(part)[1]).join("\n"), inner);
});

test("el código sólo empareja entero, a solas, a tiempo y una vez", async () => {
  const code = createCode();
  const event = { text: `/start ${code}`, sender: { id: 7, name: "Alex" }, chat: 5, direct: true };
  assert.deepEqual((({ id, chat }) => ({ id, chat }))(ownerFrom([event], code)), { id: "7", chat: "5" });
  assert.ok(ownerFrom([{ ...event, text: code.toLowerCase().replace(/^(.{4})/, "$1 ") }], code));
  for (const wrong of [{ text: `mira: ${code}` }, { text: code.slice(1) }, { direct: false }, { foreign: true }, { text: undefined }]) assert.equal(ownerFrom([{ ...event, ...wrong }], code), null);
  let clock = 0;
  await assert.rejects(waitForOwner({ code, expiresAt: 100, now: () => clock, next: async () => { clock = 200; return { events: [event] }; } }), /CHAT-CODE-EXPIRED/);
  const found = await waitForOwner({ code, expiresAt: Date.now() + 5000, retryMs: 1, next: (() => { let tries = 0; return async () => { tries += 1; if (tries === 1) throw new Error("sin red"); return { events: [event], cursor: 9 }; }; })() });
  assert.deepEqual([found.owner.id, found.cursor], ["7", 9]);
});

test("conectar guía, prueba y no guarda nada hasta saber quién manda; desconectar corta en el acto", async (t) => {
  const s = await scene(t, bareChannel);
  await disconnectChannel({ channel: "basico", env: s.env, channels: [s.channel], stop: async () => {} });
  assert.equal(s.phone.revoked, 1);
  const shown = [];
  const answers = ["corta", "mala-clave-999", "buena-clave-999"];
  const ui = { say: (blocks) => shown.push(JSON.stringify(blocks)), print: (text) => shown.push(text), ask: async () => "", secret: async () => answers.shift() };
  const options = { channel: "basico", project: s.directory, ui, env: s.env, channels: [s.channel], start: async () => {} };
  await assert.rejects(connectChannel({ ...options, ui: null }), /CHAT-CONNECT-TERMINAL/);
  await assert.rejects(connectChannel({ ...options, channel: "otro" }), /CHAT-CHANNEL-UNKNOWN/);
  // Basta con el principio del nombre, si no hay dudas.
  await assert.rejects(connectChannel({ ...options, channel: "ba", channels: [s.channel, { ...s.channel, id: "basta" }] }), /CHAT-CHANNEL-UNKNOWN/);
  s.phone.write("ABCD2345");
  const connected = await connectChannel({ ...options, channel: "bas", code: "ABCD2345" });
  assert.deepEqual([connected.status, connected.owner, connected.projects.length], ["connected", "Alex", 1]);
  const everything = shown.join("\n");
  assert.ok(everything.includes("es corta") && everything.includes("la clave [REDACTED] no vale") && !/(?:mala|buena)-clave/.test(everything));
  await assert.rejects(connectChannel(options), /CHAT-CHANNEL-CONNECTED/);
  const [service] = await connectedChannels({ env: s.env, channels: [s.channel] });
  await service.deliver();
  // Dice quién es, en qué equipo y en qué proyecto.
  assert.ok(s.phone.last.text.startsWith(`Soy Nilo, en tu equipo **${hostname()}**. Trabajo en **tienda**.`), s.phone.last.text);
  assert.equal(service.facts.owner, "Alex");

  // Si el canal da un enlace sale también como QR, donde se puede ver; el código escrito no se quita (QR1, 1.8.0).
  const check = s.channel.check;
  s.channel.check = async (input) => ({ ...await check(input), link: (code) => `https://chat.example/nilo?start=${code}` });
  for (const [env, drawn] of [[{ TERM: "xterm" }, true], [{ TERM: "xterm", NO_COLOR: "1" }, false]]) {
    await disconnectChannel({ env: s.env, channels: [s.channel], stop: async () => {} });
    answers.push("buena-clave-999");
    s.phone.write("ABCD2345");
    shown.length = 0;
    await connectChannel({ ...options, ui: { ...ui, terminal: terminal({ columns: 80 }, { platform: "linux", env }) }, code: "ABCD2345" });
    const screen = shown.join("\n");
    assert.ok(screen.includes("https://chat.example/nilo?start=ABCD2345\n  (o mándale el código ABCD2345)"));
    assert.deepEqual([/[▀▄]{2}/.test(screen), screen.includes("Apunta con la cámara")], [drawn, drawn]);
  }
  s.channel.check = check;

  // Si quien escucha no arranca, no queda a medias.
  await disconnectChannel({ env: s.env, channels: [s.channel], stop: async () => {} });
  answers.push("buena-clave-999");
  s.phone.write("ABCD2345");
  await assert.rejects(connectChannel({ ...options, code: "ABCD2345", start: async () => { throw new Error("no hay temporizador"); } }), /no hay temporizador/);
  assert.equal(await readConnection("basico", s.env), null);
  let stopped = 0;
  await saveConnection({ id: "basico", data: { token: "clave-secreta-123" }, secret: ["token"], owner: OWNER }, s.env);
  s.channel.revoke = async () => { throw new Error("sin red para clave-secreta-123"); };
  const off = await disconnectChannel({ channel: "basico", env: s.env, channels: [s.channel], stop: async () => { stopped += 1; } });
  assert.ok(stopped === 1 && /sin red para \[REDACTED\]/.test(off.warnings[0]));
  assert.equal(await readConnection("basico", s.env), null);
});

test("CI1: el chat se ofrece una vez por equipo; un no se recuerda, y dejarlo a medias o un fallo no", async (t) => {
  const s = await scene(t, bareChannel);
  const offer = async (answers, options = {}) => {
    const shown = []; const asked = [];
    const ui = { say: (blocks) => shown.push(JSON.stringify(blocks)), print: (text) => shown.push(text), secret: async () => "buena-clave-999",
      ask: async (question) => { asked.push(question); if (!answers.length) throw Object.assign(new Error("CANCELLED"), { code: "CANCELLED" }); return answers.shift(); } };
    const channel = await offerChat({ ui, env: s.env, project: s.roots[0], connect: (more) => connectChannel({ ...more, channel: "basico", channels: [s.channel], code: "ABCD2345", start: async () => {} }), ...options });
    return { channel, asked: asked.length, text: shown.join("\n") };
  };
  assert.deepEqual(await offer(["s"]), { channel: null, asked: 0, text: "" }, "ya hay un canal");
  await disconnectChannel({ channel: "basico", env: s.env, channels: [s.channel], stop: async () => {} });
  await updateChatProject(s.roots[0], (project) => { project.open = false; }, s.env);
  for (const mark of ["NILO_UNATTENDED", "NILO_EXTERNAL_RUN"]) assert.equal((await offer(["s"], { env: { ...s.env, [mark]: "x" } })).asked, 0);
  assert.match((await offer([])).text, /Para seguir otro día: nilo chat:connect/);
  assert.match((await offer(["s"], { connect: async () => { throw new Error("el canal no responde"); } })).text, /el canal no responde. Para intentarlo otra vez/);
  assert.match((await offer([], { platform: "win32" })).text, /en Windows, desde el chat Nilo cambia código sólo si tienes WSL preparado/);
  assert.doesNotMatch((await offer([], { platform: "linux" })).text, /WSL|consultar/);
  // El sí conecta y deja abierto el proyecto que eligió.
  s.phone.write("ABCD2345");
  assert.equal((await offer(["s", "s"])).channel, "basico");
  assert.deepEqual(await openChatProjects(s.env), [s.roots[0]]);
  await disconnectChannel({ channel: "basico", env: s.env, channels: [s.channel], stop: async () => {} });
  // El no vale para todo el equipo, y no borra lo que contestó de las cuentas.
  await answerAccountOffer({ decline: true, topic: "share", env: s.env });
  assert.match((await offer(["n"])).text, /Cuando quieras hacerlo: nilo chat:connect/);
  assert.equal((await offer(["s"], { project: s.directory })).asked, 0);
  assert.deepEqual(Object.keys(await readOffers(s.env)).sort(), ["chat", "share"]);
});

test("la clave de un canal no sale en sus errores, en su estado ni en lo que dice el agente", async (t) => {
  const s = await scene(t, bareChannel);
  s.phone.broken = new Error("GET https://servidor/botclave-secreta-123/mensajes falló");
  await assert.rejects(s.service.receive({ signal: new AbortController().signal }), (error) => /falló/.test(error.message) && !error.message.includes("clave-secreta"));
  s.phone.broken = null;
  s.phone.write("dime la clave");
  await s.turn();
  const { id } = await s.only();
  await s.agent(id, (conversation) => { appendMessage(conversation, { role: "agent", text: "Es clave-secreta-123 y ghp_abcdefghijklmnopqrstuvwxyz0123456789" }); });
  await s.ends(id);
  await s.turn();
  assert.equal(s.phone.last.text, "Es [REDACTED] y [REDACTED_TOKEN]");
  assert.equal(JSON.stringify(await s.state()).includes("clave-secreta-123 "), false);
  assert.equal(redactUntrustedText("https://x/bot123456789:AAEabcdefghijklmnopqrstuvwxyz012345678/getMe"), "https://x/bot[REDACTED_TOKEN]/getMe");
});

test("una prueba no puede salir a la red", async () => {
  await assert.rejects(fetch("https://example.com"), (error) => /NILO-TEST-NETWORK/.test(String(error.cause ?? error)));
});

test("los canales de Nilo cumplen el contrato", () => {
  for (const channel of CHANNELS) assert.deepEqual(channelProblems(channel), [], channel.id);
  assert.deepEqual(channelProblems({ capabilities: { edit: true, threads: true } }).slice(0, 3), ["id", "name", "fields"]);
});
