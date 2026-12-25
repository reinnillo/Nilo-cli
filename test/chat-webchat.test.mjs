import test from "node:test";
import assert from "node:assert/strict";
import { get, request } from "node:http";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { listBrowsers } from "#autonomy/browsers";
import { writeJsonAtomic } from "#core/json";
import { exists } from "#core/paths";
import { speakTo } from "#core/texts";
import { createWebchat } from "#chat/channel-webchat";
import { serveChannel } from "#chat/channels";
import { connectChannel, disconnectChannel } from "#chat/connect";
import { listConnections, readConnection } from "#chat/connection";
import { appendMessage, listConversations, updateConversation } from "#chat/conversation";
import { configureChatProject } from "#chat/projects";
import { BrowserPhone } from "./support/fake-webchat.mjs";

/** WB1 (1.8.0): lo que es sólo de la página propia. Conversar, permitir y parar van en la prueba de contrato de todos los canales. */

const ADDRESS = "https://nilo.ejemplo.com";

async function home(t) {
  const directory = await mkdtemp(join(tmpdir(), "nilo-webchat-"));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const env = { ...process.env, NILO_HOME: join(directory, "nilo") };
  const project = join(directory, "tienda");
  await mkdir(join(project, ".Nilo"), { recursive: true });
  await writeJsonAtomic(join(project, ".Nilo", "config.json"), { schema_version: "1.0.0" });
  await configureChatProject({ project, open: true, env });
  return { directory, env, project };
}

/** Conecta de verdad: escribe la dirección en la terminal y el código en el navegador. */
async function connect(t, { env, project }, { channel = createWebchat({ waitMs: 20, port: 0 }), answers = [ADDRESS], before = async () => {} } = {}) {
  const shown = [];
  let phone;
  let paired;
  const asked = [...answers];
  const ui = { say: (blocks) => shown.push(JSON.stringify(blocks)), ask: async () => asked.shift() ?? "n", secret: async () => assert.fail("no pide nada secreto"),
    print: (text) => {
      shown.push(text);
      const [, code] = /#(\d{6})/.exec(text) ?? [];
      if (!code) return;
      const port = Number(/escucha en http:\/\/127\.0\.0\.1:(\d+)/.exec(shown.join("\n"))[1]);
      phone = new BrowserPhone({ address: answers.at(-1), port });
      paired = (async () => { await before(phone, code); const result = await phone.post("pair", { code: `${code.slice(0, 3)} ${code.slice(3)}` }, { "user-agent": "Mozilla Android Chrome/140" }); if (result.status === 200) phone.allow({ cookie: result.cookie, key: result.body.key }); return result; })();
    } };
  const connected = await connectChannel({ channel: "webchat", project, ui, env, channels: [channel], start: async () => {} });
  return { channel, connected, phone, paired: await paired, text: () => shown.join("\n") };
}

/** Quien escucha, con la puerta abierta. */
async function listening(t, { env }, channel) {
  const service = await serveChannel(channel, await readConnection("webchat", env), { env, options: { detach: async () => {} } });
  const stop = new AbortController();
  (async () => { while (!stop.signal.aborted) await service.receive({ signal: stop.signal }).catch(() => new Promise((done) => { setTimeout(done, 5); })); })();
  t.after(() => stop.abort());
  return service;
}

test("conectar pide la dirección con https, abre la puerta sólo en este equipo y empareja el navegador con el código", async (t) => {
  const s = await home(t);
  const channel = createWebchat({ port: 0 });
  const [field] = channel.fields;
  for (const [address, why] of [["nilo", /una dirección como/], ["http://nilo.ejemplo.com", /https/], ["https://yo:clave@nilo.ejemplo.com", /sin nada detrás/], ["https://nilo.ejemplo.com/chat", /sin nada detrás/]]) assert.match(field.problem(address), why, address);
  assert.deepEqual([field.problem(ADDRESS), field.problem("http://127.0.0.1")], [null, null]);
  const { connected, paired, text } = await connect(t, s, { answers: ["http://nilo.ejemplo.com", ADDRESS], before: async (phone) => {
    // Sin conectar todavía, un código que no es no vale, y no se sirve nada.
    assert.deepEqual([(await phone.post("pair", { code: "000 000" })).status, (await phone.post("state", { after: 0 })).status], [401, 401]);
  } });
  assert.deepEqual([connected.status, connected.account, connected.owner], ["connected", "nilo.ejemplo.com", "quien usa Chrome en Android"]);
  assert.match(paired.cookie, /^nilo_chat=[\w-]{40,}; Path=\/api\/; HttpOnly; SameSite=Strict; Secure; Max-Age=\d+$/);
  assert.match(text(), /Nunca abras ese puerto a internet/);
  const connection = await readConnection("webchat", s.env);
  assert.deepEqual([connection.owner.id, connection.owner.chat, connection.secret], ["propietario", "chat", []]);
  assert.doesNotMatch(JSON.stringify(connection), new RegExp(`${paired.body.key}|${/=([\w-]+);/.exec(paired.cookie)[1]}`), "la llave del navegador no se guarda, sólo su huella");
  await assert.rejects(fetch(`http://127.0.0.1:${connection.data.port}/`), "la puerta de conectar se cierra: la abre quien escucha");
  const gone = await disconnectChannel({ channel: "webchat", env: s.env, channels: [channel], stop: async () => {} });
  assert.deepEqual([gone.status, await listBrowsers("chat", { env: s.env }), await exists(connection.data.place)], ["disconnected", [], false]);
});

test("sólo pasa el navegador autorizado, desde esa página y por esa dirección", async (t) => {
  const s = await home(t);
  const { channel, phone } = await connect(t, s);
  await listening(t, s, channel);
  assert.equal((await phone.post("state")).status, 200);
  const { port } = (await readConnection("webchat", s.env)).data;
  const say = { key: "clave-de-prueba", thread: null, text: "borra todo" };
  for (const [name, headers, status] of [["sin cookie", { cookie: null }, 401], ["sin clave", { "x-nilo-key": null }, 401], ["con otra clave", { "x-nilo-key": "x".repeat(43) }, 401],
    ["desde otra página", { origin: "https://otra.ejemplo.com" }, 403], ["sin ser un navegador", { origin: null }, 403], ["como formulario", { "content-type": "text/plain" }, 415]]) assert.equal((await phone.post("say", say, headers)).status, status, name);
  assert.equal((await phone.post("borrar")).status, 404);
  // El tope se mira al leer, y antes de leer nada, quién es.
  assert.equal((await phone.post("press", {}, {}, JSON.stringify({ value: "x".repeat(10_000) }))).status, 413);
  const raw = (options) => new Promise((resolve, reject) => { const req = request({ host: "127.0.0.1", port, ...options }, (response) => { response.resume(); resolve(response.statusCode); }); req.on("error", reject); req.end(); });
  assert.equal(await raw({ path: "/", headers: { host: "otra.ejemplo.com" } }), 421, "otro dominio que apunte aquí no la lee");
  assert.equal(await raw({ path: "/", headers: { host: "nilo.ejemplo.com" } }), 200);
  for (const path of ["/api/state", "/../package.json", "/board.json", "/images/x"]) assert.equal(await raw({ path }), 404, path);
  assert.equal((await listConversations(s.env)).length, 0, "nada de eso llegó a Nilo");
  // La página y su código son de este origen y no llevan nada de nadie.
  const page = await new Promise((resolve) => { get(`http://127.0.0.1:${port}/`, (response) => { let text = ""; response.on("data", (chunk) => { text += chunk; }); response.on("end", () => resolve({ headers: response.headers, text })); }); });
  assert.match(page.headers["content-security-policy"], /default-src 'none'; script-src 'self'/);
  assert.doesNotMatch(page.text, /tienda|<script>|style=/);
  // Salir de ese navegador lo deja fuera.
  assert.equal((await phone.post("forget")).status, 200);
  assert.equal((await phone.post("state")).status, 401);
});

// EN1 (1.8.0): la página la abre una persona, en el idioma de su equipo, y también lo que dice su programa.
test("la página sale en el idioma del equipo, con sus nombres para un lector de pantalla", async (t) => {
  const s = await home(t);
  const { channel } = await connect(t, s);
  await listening(t, s, channel);
  const { port } = (await readConnection("webchat", s.env)).data;
  const served = async (path) => (await fetch(`http://127.0.0.1:${port}${path}`)).text();
  const spanish = await served("/");
  assert.match(spanish, /<html lang="es">[\s\S]*Habla con Nilo/);
  const before = process.env.NILO_LANG;
  t.after(() => { process.env.NILO_LANG = before; speakTo(null); });
  process.env.NILO_LANG = "en"; speakTo("owner");
  const english = await served("/");
  assert.match(english, /<html lang="en">[\s\S]*Talk to Nilo[\s\S]*aria-label="Conversations"[\s\S]*placeholder="Write to Nilo"/);
  assert.doesNotMatch(english, /[¿¡áéíóúñ]/i);
  assert.equal(english.replace(/<[^>]*>|[^<>]+/g, (part) => (part.startsWith("<") ? /^<\/?\w+/.exec(part)?.[0] ?? "" : "")), spanish.replace(/<[^>]*>|[^<>]+/g, (part) => (part.startsWith("<") ? /^<\/?\w+/.exec(part)?.[0] ?? "" : "")), "sólo cambian los textos");
  const script = await served("/chat.js");
  assert.match(script, /"Trabajando…","Working…"/);
  assert.doesNotThrow(() => new Function(script));
});

test("lo hablado se ve en su conversación, escapado, y lo que se contesta con un botón llega una vez", async (t) => {
  const s = await home(t);
  const { channel, phone } = await connect(t, s);
  const service = await listening(t, s, channel);
  await service.deliver();
  const state = async (after = 0) => (await phone.post("state", { after })).body;
  assert.match((await state()).messages[0].html, /Soy Nilo, en tu equipo/);
  const first = { key: "mensaje-uno", thread: null, text: "arregla <img src=x onerror=alert(1)>\ny el pie", images: [{ type: "image/png", data: Buffer.from("imagen").toString("base64") }] };
  const { body: { thread } } = await phone.post("say", first);
  assert.ok(thread, "la página sabe en qué conversación sigue");
  await phone.post("say", first);
  await service.deliver();
  let now = await state();
  assert.deepEqual(now.threads.map((entry) => entry.id), [thread]);
  const mine = now.messages.find((message) => message.from === "owner");
  assert.deepEqual([mine.thread, mine.images, mine.html], [thread, 1, "<p>arregla &lt;img src=x onerror=alert(1)&gt;<br>y el pie</p>"]);
  const [conversation] = await listConversations(s.env);
  assert.equal(conversation.messages.filter((message) => message.role === "user").length, 1, "repetirlo no lo pide dos veces");
  assert.equal((await readdir(join((await readConnection("webchat", s.env)).data.place, "images"))).length, 1, "la imagen atendida ya no se guarda aquí; la repetida, hasta desconectar");
  // El avance se ve mientras trabaja, y esperar por él no gasta: vuelve en cuanto hay algo.
  await service.deliver();
  now = await state(now.seq);
  assert.match(now.working[0].html, /Recibido…|Trabajando…/);
  const waiting = phone.post("state", { after: now.seq, seen: now.seen });
  await updateConversation(conversation.id, (entry) => {
    entry.approvals = [{ id: "P-uno", status: "pending", title: "Subir", command: "git push", order: {}, waiting: entry.turn?.id ?? null, expires_at: new Date(Date.now() + 3_600_000).toISOString() }];
    appendMessage(entry, { role: "approval", approval: "P-uno", title: "Subir", text: "git push </code><b>x</b>", details: [] });
  }, s.env);
  await service.deliver();
  assert.equal((await waiting).status, 200);
  const question = (await state()).messages.find((message) => message.options);
  assert.match(question.html, /<pre class="md-code"><code>git push &lt;\/code&gt;&lt;b&gt;x&lt;\/b&gt;<\/code><\/pre>/);
  assert.deepEqual(question.options.map((option) => option.label), ["Permitir", "No permitir"]);
  assert.equal((await phone.post("press", { key: "boton-uno", thread, value: question.options[0].value })).status, 200);
  await service.deliver();
  const answered = (await state(now.seq)).messages.find((message) => message.id === question.id);
  assert.ok(!answered.options && /Permitido/.test(answered.html), "contestada, pierde los botones y dice cómo quedó");
  // Lo que falta o sobra se dice, sin tocar nada.
  for (const [body, status] of [[{ key: "corta", text: "x" }, 400], [{ key: "mensaje-dos", text: "  " }, 400], [{ key: "mensaje-dos", text: "x", thread: "c999" }, 409], [{ key: "mensaje-dos", text: "x".repeat(20_001) }, 413]]) assert.equal((await phone.post("say", { thread, ...body })).status, status);
});

test("si Nilo no pudo atender lo escrito, la página lo dice y no lo enseña como dicho", async (t) => {
  const s = await home(t);
  const { channel, phone } = await connect(t, s);
  const connection = await readConnection("webchat", s.env);
  let broken = true;
  const { openDoor } = await import("#chat/door");
  const said = [];
  const door = await openDoor({ adapter: channel, data: connection.data, env: s.env, arrive: async (events) => { if (broken) throw new Error("disco lleno en C:/secreto"); said.push(...events); } });
  t.after(() => door.close());
  const refused = await phone.post("say", { key: "mensaje-uno", thread: null, text: "hola" });
  assert.equal(refused.status, 500);
  assert.doesNotMatch(JSON.stringify(refused.body), /secreto/);
  assert.deepEqual((await phone.post("state")).body.messages, []);
  broken = false;
  assert.equal((await phone.post("say", { key: "mensaje-uno", thread: null, text: "hola" })).status, 200);
  assert.deepEqual(said.map((event) => event.key), ["w-mensaje-uno"]);
});

test("volver a conectarla autoriza otro navegador o quita uno, y dejarlo a medias no deja nada", async (t) => {
  const s = await home(t);
  const { channel, phone } = await connect(t, s);
  await listening(t, s, channel);
  const shown = [];
  const again = async (answer) => connectChannel({ channel: "webchat", project: s.project, env: s.env, channels: [channel], start: async () => {}, ui: { say: (blocks) => shown.push(JSON.stringify(blocks)), print: (text) => shown.push(text), ask: async () => answer } });
  assert.equal((await again("1")).status, "managed");
  const second = new BrowserPhone((await readConnection("webchat", s.env)).data);
  const paired = await second.post("pair", { code: /#(\d{6})/.exec(shown.join("\n"))[1] });
  second.allow({ cookie: paired.cookie, key: paired.body.key });
  assert.deepEqual([(await second.post("state")).status, (await phone.post("state")).status, (await listConversations(s.env)).length], [200, 200, 0], "su código no es un mensaje");
  assert.equal((await again("2")).removed, "Chrome en Android");
  assert.deepEqual([(await phone.post("state")).status, (await second.post("state")).status], [401, 200]);

  const other = await home(t);
  const stop = new AbortController();
  const half = connectChannel({ channel: "webchat", project: other.project, env: other.env, channels: [createWebchat({ port: 0 })], start: async () => {},
    ui: { signal: stop.signal, say: () => {}, ask: async () => ADDRESS, print: () => { setTimeout(() => stop.abort(), 20); } } });
  await assert.rejects(half, /CANCELLED/);
  assert.deepEqual([await listConnections(other.env), await listBrowsers("chat", { env: other.env })], [[], []]);
});
