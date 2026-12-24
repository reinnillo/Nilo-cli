import { nextcloud } from "#chat/channel-nextcloud";
import { telegram } from "#chat/channel-telegram";
import { cleanError, listConnections, readChannelState, readConnection, saveChannelState } from "#chat/connection";
import { Desk } from "#chat/commands";
import { Notices } from "#chat/notices";
import { Outbox } from "#chat/outbox";

/**
 * Los canales por los que el propietario habla con Nilo (CH4, 1.7.5).
 *
 * Añadir uno es un fichero `src/chat/channel-NOMBRE.mjs`, su línea aquí y su servidor
 * falso de prueba; `nilo guide chat` lo cuenta entero. Ningún otro módulo nombra un canal.
 * Lo que declara:
 *
 * - `id`, `name`, `intro` (qué hacer antes de conectarlo) y `fields`: lo que se le pide al
 *   propietario, `[{ key, label, secret, problem(valor) }]`. `connect({ data, ui })`, si entra de otra forma.
 * - `capabilities`: `inbound` (`poll`, se le pregunta; `push`, avisa él), `threads`, `buttons` (cuántos),
 *   `edit`, `reactions`, `images`, `max_text`, `every_ms` (entre un envío y otro) y `window_hours`
 *   (las que se puede escribir desde que el propietario habló).
 * - `check({ data })` prueba la conexión: `{ identity, data, secret, capabilities, link(código), notes }`.
 * - `receive({ data, cursor, signal })` espera y devuelve `{ events, cursor }`; con `push`, `receive({ data, request })`.
 *   Un evento: `{ key, at, sender: { id, name }, chat, direct, thread, text, images, foreign, unsupported, pressed, reaction }`.
 * - `send({ data, to: { chat, thread }, text, quiet })` → `{ id }`, con el texto en Markdown (`quiet`, sin avisar en el celular), y `revoke({ data })`.
 * - `ready({ data, owner, commands })`, si hay que preparar algo una vez emparejado: `{ data, capabilities, notes }`.
 * - Si sabe: `edit`, `ask` (con botones, y `quiet` como `send`), `draft`, `thread` y `image`. Lo que falte lo suple la capa común.
 *
 * Un fallo pasajero se reintenta (`retryAfterMs`, si el canal dice cuánto); con `permanent` no, con
 * `gone` es que el hilo ya no existe y con `taken`, que otro programa lee ese mismo canal.
 */
export const CHANNELS = Object.freeze([telegram, nextcloud]);

const INBOUND = Object.freeze(["poll", "push"]);

/** Lo que le falta a un canal para cumplir el contrato. */
export function channelProblems(channel) {
  const { capabilities = {} } = channel;
  const need = (condition, text) => (condition ? [] : [text]);
  return [...need(/^[a-z][a-z0-9-]{1,30}$/.test(channel.id ?? ""), "id"), ...need(channel.name, "name"), ...need(Array.isArray(channel.fields), "fields"),
    ...["check", "receive", "send", "revoke"].flatMap((name) => need(typeof channel[name] === "function", name)),
    ...need(INBOUND.includes(capabilities.inbound), "capabilities.inbound"), ...need(capabilities.max_text > 500, "capabilities.max_text"),
    ...need(!capabilities.edit || channel.edit, "edit"), ...need(!capabilities.buttons || channel.ask, "ask"), ...need(!capabilities.threads || channel.thread, "thread"), ...need(!capabilities.images || channel.image, "image")];
}

/** Lo que se dice de un canal conectado, sin nada secreto. */
async function factsOf(connection, env) {
  const state = await readChannelState(connection.id, env);
  return { account: connection.identity ?? null, owner: connection.owner.name ?? connection.owner.id, connected_at: connection.connected_at, ignored: state.strangers, waiting: state.queue.length,
    ...(state.undelivered ? { undelivered: state.undelivered } : {}), ...(Object.keys(state.notices?.problems ?? {}).length ? { unread: state.notices.problems } : {}) };
}

/** Un canal conectado, como lo usa quien escucha: recibir lo que llega y mandar lo que haya que mandar. */
export async function serveChannel(adapter, connection, { env = process.env, options = {}, now = Date.now } = {}) {
  const notices = new Notices({ env, now, options });
  let opened = null;
  const open = () => { opened ??= (async () => {
    const state = await readChannelState(connection.id, env);
    let saving = Promise.resolve();
    // Recibir y mandar van a la vez y guardan el mismo estado: de uno en uno, y nunca el de una conexión que ya se quitó.
    const save = () => { saving = saving.catch(() => {}).then(async () => { if ((await readConnection(connection.id, env))?.key === connection.key) await saveChannelState(connection.id, state, env); }); return saving; };
    const outbox = new Outbox({ adapter, connection, state, save, env });
    return { state, save, outbox, desk: new Desk({ outbox, options, answers: notices.answers, now }) };
  })(); return opened; };
  const heard = async (request) => {
    const { state, save, desk } = await open();
    let batch;
    try { batch = await adapter.receive({ data: connection.data, cursor: state.cursor, ...request }); } catch (error) { throw cleanError(error, connection); }
    await desk.attend(batch.events);
    if (batch.cursor !== undefined) state.cursor = batch.cursor;
    state.received_at = new Date(now()).toISOString();
    await save();
    return true;
  };
  const push = adapter.capabilities.inbound === "push";
  return { id: connection.id, name: adapter.name, key: connection.key, facts: await factsOf(connection, env),
    receive: ({ signal }) => (push ? new Promise((done) => { signal.addEventListener("abort", () => done(false), { once: true }); }) : heard({ signal })),
    /** Lo que avisa un canal que no espera a que le pregunten. */
    arrive: (request) => heard({ request }),
    deliver: async () => { const { outbox } = await open(); await notices.look(outbox); return outbox.deliver(); } };
}

/** Los canales conectados. Uno de una versión que ya no lo trae no se atiende. */
export async function connectedChannels({ env = process.env, channels = CHANNELS, ...rest } = {}) {
  const served = [];
  for (const connection of await listConnections(env)) {
    const adapter = channels.find((channel) => channel.id === connection.id);
    if (adapter) served.push(await serveChannel(adapter, connection, { env, ...rest }));
  }
  return served;
}
