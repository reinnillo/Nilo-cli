import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Outbox } from "#chat/outbox";
import { connectChannel } from "#chat/connect";
import { readChannelState, readConnection } from "#chat/connection";
import { OWNER } from "./support/fake-channels.mjs";
import { TOKEN, telegramChannel } from "./support/fake-telegram.mjs";

/** TG1 (1.7.5): lo que es sólo de Telegram. Conversar, permitir y parar van en la prueba de contrato de todos los canales. */
const never = () => new AbortController().signal;
const to = { chat: OWNER.chat, thread: null };

async function fake(t) {
  const made = await telegramChannel(t);
  made.phone.token = TOKEN;
  return { ...made, data: { token: TOKEN }, heard: async (cursor = null) => made.channel.receive({ data: { token: TOKEN }, cursor, signal: never() }) };
}

test("conectar prueba la clave, rechaza sin tocarlo un bot ajeno y empareja con el enlace", async (t) => {
  const { channel, phone } = await fake(t);
  const directory = await mkdtemp(join(tmpdir(), "nilo-telegram-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = { ...process.env, NILO_HOME: directory };
  const shown = [];
  phone.webhook = "https://otro.programa/aviso";
  const answers = ["nada", `${TOKEN}x`, TOKEN, () => { phone.webhook = ""; return TOKEN; }];
  const ui = { say: (blocks) => shown.push(JSON.stringify(blocks)), print: (text) => shown.push(text), ask: async () => "", secret: async () => { const next = answers.shift(); return typeof next === "function" ? next() : next; } };
  phone.topics = false;
  phone.write("/start ABCD2345");
  const connected = await connectChannel({ channel: "telegram", project: directory, ui, env, channels: [channel], code: "ABCD2345", start: async () => {} });
  assert.deepEqual([connected.account, connected.owner], ["@nilo_prueba_bot", OWNER.name]);
  const text = shown.join("\n");
  for (const said of ["sin espacios", "no acepta esa clave", "ya trabaja para otro programa y no lo he tocado", "https://t.me/nilo_prueba_bot?start=ABCD2345"]) assert.ok(text.includes(said), said);
  assert.ok(!text.includes(TOKEN));
  assert.ok(!phone.calls.some(({ method }) => /Webhook$/.test(method)), "nunca le quita el aviso a nadie");
  assert.equal(phone.topics, true, "activa los temas del bot");
  assert.deepEqual(phone.commands.map(({ command }) => command), ["nueva", "proyecto", "cuenta", "parar", "seguir", "terminal", "estado", "ayuda"]);
  const connection = await readConnection("telegram", env);
  assert.deepEqual([connection.owner.id, connection.owner.chat, connection.capabilities], [OWNER.id, OWNER.chat, undefined]);
  assert.equal((await readChannelState("telegram", env)).cursor, 2, "lo que siga se lee desde el siguiente");
});

test("un bot que no puede tener temas se queda con una conversación activa, y se dice", async (t) => {
  const { channel, phone, data } = await fake(t);
  Object.assign(phone, { topics: false, canSetTopics: false });
  const ready = await channel.ready({ data, commands: [{ name: "/ayuda", text: "esta lista" }] });
  assert.equal(ready.capabilities.threads, false);
  assert.match(ready.notes[0], /@BotFather/);
});

test("cada cosa que manda el propietario llega como lo que es", async (t) => {
  const { phone, heard, channel, data } = await fake(t);
  phone.write("hola", { thread: "7" });
  phone.write("de un grupo", { chat: "99" });
  phone.update({ message: phone.message({ text: "ajeno" }, { foreign: true }) });
  phone.update({ message: phone.message({ text: "esto no", quote: { text: "dos\nlíneas" } }) });
  phone.update({ message: phone.message({ caption: "mira", photo: [{ file_id: "chica", file_size: 10 }, { file_id: "grande", file_size: 1000 }, { file_id: "enorme", file_size: 30 * 1024 * 1024 }] }) });
  phone.update({ message: phone.message({ document: { file_id: "doc", mime_type: "image/webp", file_size: 5 } }) });
  phone.update({ message: phone.message({ voice: { file_id: "v" } }) });
  phone.update({ message: phone.message({ forum_topic_created: { name: "x" } }) });
  phone.stop("7");
  const { events, cursor } = await heard();
  assert.deepEqual(events.map((event) => event.text ?? null), ["hola", "de un grupo", "ajeno", "> dos\n> líneas\n\nesto no", "mira", "", "", "/parar"]);
  assert.deepEqual([events[0].thread, events[0].direct, events[1].direct, events[2].foreign, events[6].unsupported, events[7].thread, events[7].direct], ["7", true, false, true, "notas de voz", "7", true]);
  assert.deepEqual([events[4].images[0].file_id, events[5].images[0].type], ["grande", "image/webp"]);
  assert.deepEqual(await channel.image({ data, image: events[4].images[0] }), { bytes: Buffer.from("imagen"), type: "image/jpeg" });
  await assert.rejects(channel.image({ data, image: { file_id: "x", size: 30 * 1024 * 1024 } }), /20 MB/);
  assert.deepEqual([cursor, (await heard(cursor)).events], [10, []]);
});

test("lo que Telegram no sabe pintar sale igual, en texto y sin perder nada", async (t) => {
  const { channel, phone, data } = await fake(t);
  const long = Array.from({ length: 1000 }, (_, index) => `línea número ${index}`).join("\n");
  assert.ok(long.length > 16_000);
  await channel.send({ data, to, text: long.slice(0, 20_000) });
  assert.equal(phone.seen.length, 1, "20.000 caracteres caben en un mensaje con formato");
  await channel.ask({ data, to, text: `${long}<roto`, options: [{ label: "Permitir", value: "P-1:0" }, { label: "No permitir", value: "P-1:1" }] });
  const parts = phone.seen.slice(1);
  assert.ok(parts.length > 3 && parts.every((part) => part.text.length <= 4096));
  assert.deepEqual(parts.map((part) => Boolean(part.options)), parts.map((_, index) => index === parts.length - 1), "los botones, al final");
  assert.equal(parts.map((part) => part.text).join("\n").match(/línea número \d+/g).length, 1000);
  phone.rich = false;
  await channel.send({ data, to, text: "sin formato" });
  assert.equal(phone.last.text, "sin formato");
});

test("editar lo mismo, un borrador que no se admite y un tema borrado no son un fallo", async (t) => {
  const { channel, phone, data } = await fake(t);
  const { id } = await channel.send({ data, to, text: "Trabajando" });
  await channel.edit({ data, to, id, text: "Trabajando" });
  await channel.edit({ data, to, id, text: "Listo" });
  assert.equal(phone.last.text, "Listo");
  await channel.draft({ data, to, id: "chat-x-turno", text: "Trabajando…" });
  assert.equal(phone.drafts[0].can_stop, true);
  phone.dead.push("9");
  await channel.draft({ data, to: { ...to, thread: "9" }, id: "chat-x-turno", text: "Trabajando…" });
  await assert.rejects(channel.send({ data, to: { ...to, thread: "9" }, text: "hola" }), (error) => error.gone === true);
});

test("respeta el ritmo y lo que Telegram pide esperar", async (t) => {
  const { real, phone, data } = await fake(t);
  const state = { queue: [], asks: [] };
  const outbox = new Outbox({ adapter: real, connection: { data, secret: ["token"], owner: OWNER }, state, save: async () => {} });
  outbox.say(null, "uno"); outbox.say(null, "dos");
  const before = Date.now();
  await outbox.flush();
  assert.ok(Date.now() - before >= 990, "un mensaje por segundo");
  phone.slow = 1;
  outbox.say(null, "tres");
  await assert.rejects(outbox.flush(), (error) => error.retryAfterMs === 50);
  await outbox.flush();
  assert.deepEqual(phone.texts(), ["uno", "dos", "tres"]);
});

test("un bot con otro lector, una clave cambiada o la red caída se dicen sin enseñar la clave", async (t) => {
  const { channel, phone, data, heard, close } = await fake(t);
  phone.conflict = true;
  await assert.rejects(heard(), (error) => error.taken === true && /otro programa está leyendo este mismo bot/.test(error.message));
  await assert.rejects(channel.send({ data: { token: `${TOKEN}z` }, to, text: "x" }), (error) => /ya no acepta la clave/.test(error.message) && !error.permanent && !error.message.includes(TOKEN));
  close();
  await assert.rejects(channel.send({ data, to, text: "x" }), (error) => /sin conexión con Telegram/.test(error.message) && !String(error.stack).includes(TOKEN));
});
