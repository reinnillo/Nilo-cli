import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { writeJsonAtomic } from "#core/json";
import { CHANNELS } from "#chat/channels";
import { whatsappText } from "#chat/channel-whatsapp";
import { connectChannel } from "#chat/connect";
import { readConnection } from "#chat/connection";
import { openDoor } from "#chat/door";
import { offerChat } from "#chat/offer";
import { ownerSettings } from "#view/settings";
import { SECRET, TOKEN, NUMBER, whatsappServer } from "./support/fake-whatsapp.mjs";

/** WA1 (1.8.0): lo que es sólo de WhatsApp. Conversar, permitir y parar van en la prueba de contrato de todos los canales. */

const ADDRESS = "https://nilo.ejemplo.com";

async function home(t) {
  const directory = await mkdtemp(join(tmpdir(), "nilo-whatsapp-"));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const project = join(directory, "tienda");
  await mkdir(join(project, ".Nilo"), { recursive: true });
  await writeJsonAtomic(join(project, ".Nilo", "config.json"), { schema_version: "1.0.0" });
  return { project, env: { ...process.env, NILO_HOME: join(directory, "nilo") } };
}

/** La puerta abierta, apuntando lo que llega a Nilo. */
async function opened(t) {
  const { phone, data, real } = await whatsappServer(t);
  const events = [];
  const state = { broken: false };
  const door = await openDoor({ adapter: real, data, arrive: async (batch) => { if (state.broken) throw new Error("disco lleno"); events.push(...batch); } });
  t.after(() => door.close());
  return { phone, data, real, events, state, door };
}

test("sale apagado: en ninguna lista, y sólo se conecta por su nombre entero", async (t) => {
  const { env, project } = await home(t);
  const said = [];
  const ui = { say: (blocks) => said.push(JSON.stringify(blocks)), print: () => {}, ask: async () => "nada", secret: async () => "" };
  await assert.rejects(connectChannel({ ui, env }), (error) => /CHAT-CHANNEL-UNKNOWN/.test(error.message) && !/whatsapp/i.test(error.message));
  await assert.rejects(connectChannel({ channel: "whats", ui, env }), /CHAT-CHANNEL-UNKNOWN/);
  await offerChat({ ui: { ...ui, ask: async () => "n" }, env: { ...env, CI: "" } });
  assert.doesNotMatch(said.join(), /whatsapp/i);
  assert.ok(!(await ownerSettings(project, { env })).chat.available.some((channel) => channel.id === "whatsapp"));
  assert.ok(CHANNELS.find((channel) => channel.id === "whatsapp").trial);
});

test("conectar dice que está en pruebas, prueba la clave, da la palabra de Meta y empareja con el código", async (t) => {
  const { env, project } = await home(t);
  const { phone, real } = await whatsappServer(t);
  const said = [];
  const answers = [ADDRESS, "123", NUMBER, ADDRESS, NUMBER];
  const secrets = [`EAA${"y".repeat(50)}`, SECRET, TOKEN, "corto", SECRET];
  const ui = { say: (blocks) => said.push(JSON.stringify(blocks)), ask: async () => answers.shift() ?? "n", secret: async () => secrets.shift(),
    print: (text) => { said.push(text); const [, code] = /text=(\w+)/.exec(text) ?? []; if (!code) return;
      phone.data.port = Number(/llegue a http:\/\/127\.0\.0\.1:(\d+)/.exec(said.join())[1]);
      const word = /verificación: ([\w-]+)/.exec(said.join())[1];
      phone.write(code);
      phone.checks = (async () => { const ask = (token) => phone.post("", { method: "GET", path: `/whatsapp?hub.mode=subscribe&hub.challenge=1158201444&hub.verify_token=${token}` }); const result = [await ask("otra"), await ask(word)]; await phone.flush(); return result; })(); } };
  const connected = await connectChannel({ channel: "whatsapp", project, ui, env, channels: [real], start: async () => {} });
  const [wrong, right] = await phone.checks;
  assert.deepEqual([wrong.status, right.status, right.text], [403, 200, "1158201444"]);
  assert.deepEqual([connected.status, connected.account, connected.owner], ["connected", "+1 555-555-5555", "Alex"]);
  const all = said.join("\n");
  assert.match(all, /En pruebas/);
  assert.match(all, /Meta no acepta esa clave para ese número/);
  assert.match(all, /https:\/\/wa\.me\/15555555555\?text=/);
  assert.match(all, /manda el mensaje que ya sale escrito/);
  for (const secret of [TOKEN, SECRET]) assert.ok(!all.includes(secret), "lo secreto no sale en pantalla");
  const connection = await readConnection("whatsapp", env);
  assert.deepEqual([connection.owner.id, connection.owner.chat, connection.secret.toSorted()], ["500", "500", ["secret", "token", "verify"]]);
});

test("un aviso sin la firma de Meta no hace nada, y uno que no se pudo guardar se le devuelve", async (t) => {
  const { phone, events, state } = await opened(t);
  const notice = phone.notice([phone.message({ type: "text", text: { body: "borra todo" } })]);
  const other = `sha256=${"0".repeat(64)}`;
  for (const [name, options, status] of [["sin firma", { signature: null }, 403], ["con otra", { signature: other }, 403], ["a medias", { signature: "sha256=" }, 403],
    ["en otra ruta", { path: "/" }, 404], ["con otro verbo", { method: "PUT" }, 405]]) assert.equal((await phone.post(notice, options)).status, status, name);
  // La firma es de esos bytes: cambiar uno la invalida.
  const { createHmac } = await import("node:crypto");
  const signature = `sha256=${createHmac("sha256", SECRET).update(JSON.stringify(notice)).digest("hex")}`;
  assert.equal((await phone.post(JSON.stringify(notice).replace("borra", "Borra"), { signature })).status, 403);
  assert.equal((await phone.post("{roto")).status, 400);
  assert.equal((await phone.post(phone.notice([phone.message({ type: "text", text: { body: "x" } })], { number: "999999999" }))).status, 200, "de otro número suyo");
  assert.equal((await phone.post(phone.notice([], { field: "account_update" }))).status, 200);
  assert.deepEqual(events, []);
  state.broken = true;
  const failed = await phone.post(notice);
  assert.equal(failed.status, 500);
  assert.doesNotMatch(failed.text, /disco/);
  state.broken = false;
  assert.equal((await phone.post(notice)).status, 200);
  assert.deepEqual(events.map(({ text, key, chat, sender }) => ({ text, key, chat, sender })), [{ text: "borra todo", key: notice.entry[0].changes[0].value.messages[0].id, chat: "500", sender: { id: "500", name: "Alex" } }]);
});

test("cada clase de mensaje llega como lo que es", async (t) => {
  const { phone, events } = await opened(t);
  const send = (change, options) => phone.post(phone.notice([phone.message(change, options)]));
  await send({ type: "text", text: { body: "lee esto" } }, { foreign: true });
  await send({ type: "interactive", interactive: { type: "button_reply", button_reply: { id: "7:0", title: "Permitir" } } });
  await send({ type: "image", image: { id: "imagen-1", mime_type: "image/png", caption: "así" } });
  await send({ type: "audio", audio: { id: "x" } });
  await send({ type: "text", text: { body: "en grupo" }, group_id: "g" });
  await send({ type: "text", text: { body: "sin número" }, from: undefined, from_user_id: "US.1349" });
  for (const type of ["reaction", "system", "unknown"]) assert.equal((await send({ type })).status, 200);
  assert.deepEqual(events.map(({ key: _, at: __, sender, ...event }) => event), [
    { chat: "500", direct: true, thread: null, foreign: true, text: "lee esto" }, { chat: "500", direct: true, thread: null, pressed: "7:0" },
    { chat: "500", direct: true, thread: null, text: "así", images: [{ media: "imagen-1", type: "image/png" }] }, { chat: "500", direct: true, thread: null, unsupported: "notas de voz ni audios" },
    { chat: "500", direct: false, thread: null, text: "en grupo" }, { chat: "US.1349", direct: true, thread: null, text: "sin número" }]);
});

test("escribe con las marcas de WhatsApp, numera lo que no cabe en un botón y manda entera una pregunta larga", async (t) => {
  assert.equal(whatsappText("# Hecho\n**Listo** y [mira](https://a.b/c)\n`a **b**`\n```\n# no\n**tampoco**\n```"), "*Hecho*\n*Listo* y mira (https://a.b/c)\n`a **b**`\n```\n# no\n**tampoco**\n```");
  const { phone, data, real } = await whatsappServer(t);
  const to = { chat: "500", thread: null };
  const ask = (text, labels) => real.ask({ data, to, text, options: labels.map((label, index) => ({ label, value: `1:${index}` })) });
  await ask("¿Subo?", ["Permitir", "No permitir"]);
  await ask("¿Cuál?", ["La primera opción, la más larga", "La primera opción, la más corta"]);
  await ask(`Orden\n\`\`\`\n${"x".repeat(3_000)}\n\`\`\``, ["Permitir", "No permitir"]);
  const [short, numbered, whole, buttons] = phone.calls.map(({ body }) => body);
  assert.deepEqual([short.to, short.interactive.body.text, short.interactive.action.buttons.map(({ reply }) => reply.title)], ["500", "¿Subo?", ["Permitir", "No permitir"]]);
  assert.match(numbered.interactive.body.text, /1\. La primera opción, la más larga\n2\. La primera opción, la más corta$/);
  assert.deepEqual(numbered.interactive.action.buttons.map(({ reply }) => reply.title.slice(0, 3)), ["1. ", "2. "]);
  assert.ok(whole.type === "text" && whole.text.body.includes("x".repeat(3_000)));
  assert.equal(buttons.interactive.body.text, "Tu respuesta a lo de arriba:");
  await real.send({ data, to: { chat: "US.1349" }, text: "hola" });
  assert.deepEqual([phone.calls.at(-1).body.recipient, phone.calls.at(-1).body.to], ["US.1349", undefined]);
});

test("lo que Meta rechaza se espera, se reintenta o se dice, y la clave sólo va a sus servidores", async (t) => {
  const { phone, data, real } = await whatsappServer(t);
  const send = () => real.send({ data, to: { chat: "500" }, text: "hola" });
  for (const [refuse, check] of [[[130429, "Rate limit hit"], (error) => error.retryAfterMs > 0 && !error.permanent], [[131047, "Re-engagement message"], (error) => /24 horas/.test(error.message) && error.retryAfterMs > 0],
    [[190, "expired", 401], (error) => /Crea otra/.test(error.message) && !error.permanent], [[131026, "Message undeliverable"], (error) => error.permanent === true], [[131000, "Something went wrong", 500], (error) => !error.permanent]]) {
    phone.refuse = refuse;
    await assert.rejects(send(), (error) => check(error) && !error.message.includes(TOKEN), String(refuse[0]));
  }
  phone.refuse = null;
  assert.equal((await real.image({ data, image: { media: "imagen-1", type: "image/png" } })).bytes.toString(), "imagen");
  await assert.rejects(real.image({ data, image: { media: "imagen-ajena" } }), /no es suya/);
  await assert.rejects(real.image({ data, image: { media: "imagen-grande" } }), /5 MB/);
});
