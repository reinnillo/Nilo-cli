import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:https";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createNextcloud, nextcloud } from "#chat/channel-nextcloud";
import { connectChannel, disconnectChannel } from "#chat/connect";
import { readConnection } from "#chat/connection";
import { OWNER } from "./support/fake-channels.mjs";
import { PASSWORD, nextcloudChannel } from "./support/fake-nextcloud.mjs";
import { SELF_SIGNED } from "./support/self-signed.mjs";

/** NC1 (1.7.5): lo que es sólo de Talk. Conversar, permitir y parar van en la prueba de contrato de todos los canales. */
const to = { chat: OWNER.chat, thread: null };
const never = () => new AbortController().signal;

async function terminal(t, answers, asked = () => "") {
  const directory = await mkdtemp(join(tmpdir(), "nilo-nextcloud-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const shown = [];
  const ui = { say: (blocks) => shown.push(JSON.stringify(blocks)), print: (text) => shown.push(text), ask: async (question) => { shown.push(question); return /^Dirección/.test(question) ? answers.shift() : asked(question); }, secret: async () => assert.fail("no pide ninguna contraseña") };
  return { env: { ...process.env, NILO_HOME: directory }, directory, ui, text: () => shown.join("\n") };
}

test("conectar entra sin pedir la contraseña, empareja en la sala directa y desconectar anula el acceso", async (t) => {
  const { channel, phone, address } = await nextcloudChannel(t);
  phone.valid = false;
  const { env, directory, ui, text } = await terminal(t, ["nube", `${address}/index.php/apps/files`]);
  phone.write("ABCD2345", { sender: { id: "otro", name: "Otro" }, chat: "publica", actorType: "guests" });
  phone.write("ABCD2345");
  phone.write("y esto lo escribí enseguida");
  const connected = await connectChannel({ channel: "nextcloud", project: directory, ui, env, channels: [channel], code: "ABCD2345", start: async () => {} });
  assert.deepEqual([connected.owner, connected.account], [OWNER.name, `nilo en ${new URL(address).host}`]);
  assert.ok(text().includes("/login/v2/flow/abc") && text().includes("¿Es el usuario que creaste para él?") && !text().includes(PASSWORD));
  const connection = await readConnection("nextcloud", env);
  assert.deepEqual([connection.owner.id, connection.data.room, connection.data.user, connection.capabilities.threads], [OWNER.id, OWNER.chat, "nilo", true]);
  assert.deepEqual(await disconnectChannel({ env, channels: [channel], stop: async () => {} }).then((result) => [result.status, result.warnings]), ["disconnected", undefined]);
  assert.deepEqual([phone.revoked, phone.valid], [1, false]);
});

test("si entró con su propio usuario se anula y se repite; sin Talk no se conecta y no deja llave", async (t) => {
  const { channel, phone, address } = await nextcloudChannel(t);
  let times = 0;
  const one = await terminal(t, [address, address], (question) => (/¿Es el usuario/.test(question) ? (times += 1) === 1 ? "n" : "s" : ""));
  phone.features = null;
  await assert.rejects(connectChannel({ channel: "nextcloud", project: one.directory, ui: one.ui, env: one.env, channels: [channel], start: async () => {} }), /no puede usar Talk/);
  assert.deepEqual([times, phone.revoked, await readConnection("nextcloud", one.env)], [2, 2, null]);
});

test("sólo con https y con un certificado válido, y la clave de espera no sale de ese servidor", async (t) => {
  const [field] = nextcloud.fields;
  assert.match(field.problem("http://nube.casa"), /https/);
  assert.match(field.problem("https://yo:clave@nube.casa"), /sin usuario/);
  assert.equal(field.problem("https://nube.casa/nextcloud"), null);
  const server = createServer(SELF_SIGNED, (request, response) => response.end("{}"));
  await new Promise((done) => { server.listen(0, "127.0.0.1", done); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  await assert.rejects(nextcloud.connect({ data: { server: `https://127.0.0.1:${server.address().port}` }, ui: {} }), (error) => /certificado de tu Nextcloud no es válido/.test(error.message) && error.again);

  const { channel, phone, address } = await nextcloudChannel(t);
  const ui = { say: () => {}, print: () => {}, ask: async () => "" };
  phone.endpoint = "http://malo.ejemplo/poll";
  await assert.rejects(channel.connect({ data: { server: address }, ui }), /dice que está en malo\.ejemplo/);
  phone.redirect = "https://otra.nube/";
  await assert.rejects(channel.connect({ data: { server: address }, ui }), /lleva a otra \(https:\/\/otra\.nube\/\)/);
});

test("cada cosa que llega por Talk se lee como lo que es", async (t) => {
  const { channel, phone, data } = await nextcloudChannel(t);
  const cursor = phone.next;
  const { id } = await channel.send({ data, to, text: "¿Permites esto?" });
  phone.write("hola {mention-user1}", { messageParameters: { "mention-user1": { type: "user", id: "nilo", name: "Nilo" } } });
  phone.write("{file}", { messageParameters: { file: { type: "file", name: "foto.png", path: "Talk/foto 1.png", mimetype: "image/png", size: "10" } } });
  phone.write("{file}", { messageType: "voice-message", messageParameters: { file: { type: "file", name: "voz.mp3", path: "Talk/voz.mp3", mimetype: "audio/mpeg", size: "10" } } });
  phone.write("esto no", { parent: { id, message: "¿Permites esto?" }, threadId: 1 });
  phone.react("👍🏽", { id });
  phone.react("🎉", { id });
  phone.write("soy otro", { actorType: "federated_users", actorId: OWNER.id });
  const { events, cursor: next } = await channel.receive({ data, cursor, signal: never() });
  assert.deepEqual(events.map((event) => event.text ?? null), ["hola Nilo", "", "", "> ¿Permites esto?\n\nesto no", null, "soy otro"]);
  assert.deepEqual([events[1].images[0].path, events[2].unsupported, events[4].reaction, events[5].direct], ["Talk/foto 1.png", "notas de voz", { message: id, yes: true }, false]);
  assert.notEqual(events[5].sender.id, OWNER.id, "el mismo nombre en otro servidor es otra persona");
  assert.equal((await channel.image({ data, image: events[1].images[0] })).bytes.toString(), "imagen");
  assert.equal(phone.file, "/remote.php/dav/files/nilo/Talk/foto 1.png");
  assert.deepEqual(await channel.receive({ data, cursor: next, signal: never() }), { events: [], cursor: next });
  assert.ok(phone.requests.filter(({ query }) => query.lookIntoFuture === "1").every(({ query }) => query.timeout === "30"));
});

test("sin hilos ni edición se arregla con lo que hay, y el largo es el del servidor", async (t) => {
  const { channel, phone, data } = await nextcloudChannel(t);
  Object.assign(phone, { features: [], maxLength: 1000 });
  const checked = await channel.check({ data });
  assert.deepEqual(checked.capabilities, { threads: false, reactions: false, edit: false, max_text: 1000 });
  assert.match(checked.notes[1], /anterior a los hilos/);
});

test("una contraseña anulada, un mantenimiento, un hilo borrado y un mensaje viejo se dicen o se saltan, sin enseñar la clave", async (t) => {
  const { channel, phone, data, close } = await nextcloudChannel(t);
  const { id } = await channel.send({ data, to, text: "Trabajando", quiet: true });
  assert.equal(phone.last.silent, true);
  phone.old = true;
  await channel.edit({ data, to, id, text: "Terminado" });
  phone.dead.push("9");
  await assert.rejects(channel.send({ data, to: { ...to, thread: "9" }, text: "x" }), (error) => error.gone && error.permanent);
  phone.status = 503;
  await assert.rejects(channel.send({ data, to, text: "x" }), (error) => /mantenimiento/.test(error.message) && error.retryAfterMs === 30_000 && !error.permanent);
  phone.status = null;
  phone.valid = false;
  await assert.rejects(channel.receive({ data, cursor: 1, signal: never() }), (error) => /ya no acepta la contraseña/.test(error.message) && !error.permanent && !String(error.stack).includes(PASSWORD));
  await channel.revoke({ data });
  close();
  await assert.rejects(channel.receive({ data, cursor: 1, signal: never() }), /sin conexión con Nextcloud/);
  assert.ok(createNextcloud().capabilities.reactions);
});
