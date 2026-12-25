import { createHash } from "node:crypto";
import { splitMessage } from "#chat/outbox";
import { t, toOwner } from "#core/texts";

/**
 * Telegram (TG1, 1.7.5): un bot del propietario, que Nilo consulta con espera larga
 * (`getUpdates`), así que no hace falta dirección pública. El contrato está en
 * `#chat/channels`.
 *
 * La clave va en la dirección de cada llamada: ningún error lleva la dirección. Un bot
 * tiene un solo lector: si ya avisa a otro programa se rechaza sin tocarlo.
 */
const API = "https://api.telegram.org";
const POLL_SECONDS = 50;
const ANSWER_MS = 30_000;
const PLAIN_CHARS = 4_096;
const IMAGE_BYTES = 20 * 1024 * 1024;
const TOPIC_CHARS = 128;

/** Lo que no se puede abrir, dicho para el propietario. */
const UNSUPPORTED = toOwner(() => Object.freeze({ voice: t("notas de voz"), audio: t("audios"), video: t("vídeos"), video_note: t("vídeos"), animation: t("animaciones"), sticker: t("pegatinas"), document: t("ese tipo de archivo"), location: t("ubicaciones"), contact: "contactos", poll: "encuestas" }));

const failure = (message, extra = {}) => Object.assign(new Error(message), extra);

/** Un error de Telegram, con lo que dice cómo seguir. */
function refusal(method, { error_code: code, description = "", parameters = {} }) {
  if (code === 429) return failure(t("Telegram pide ir más despacio"), { retryAfterMs: (parameters.retry_after ?? 5) * 1000 });
  if (code === 401) return failure(t("Telegram ya no acepta la clave de este bot. Si la cambiaste en @BotFather, vuelve a conectarlo: nilo chat:disconnect y nilo chat:connect"));
  if (code === 409) return failure(t("otro programa está leyendo este mismo bot, y un bot sólo tiene un lector. Crea uno nuevo en @BotFather sólo para este equipo"), { taken: true, retryAfterMs: 60_000 });
  if (code === 403) return failure(t("Telegram no me deja escribirte: ¿bloqueaste el bot?"), { retryAfterMs: 60_000 });
  if (code === 400 && /thread|topic/i.test(description)) return failure(t("ese tema ya no existe"), { gone: true, permanent: true });
  return failure(t`Telegram rechazó ${method} (${code}): ${description}`, { permanent: code >= 400 && code < 500, description });
}

const markup = (options) => ({ inline_keyboard: (options.length === 2 ? [options] : options.map((option) => [option])).map((row) => row.map(({ label, value }) => ({ text: label.slice(0, 60), callback_data: value }))) });

export function createTelegram({ base = API } = {}) {
  const request = async (url, options, waitMs, signal) => {
    const late = AbortSignal.timeout(waitMs);
    try { return await fetch(url, { ...options, signal: signal ? AbortSignal.any([signal, late]) : late }); } catch (error) {
      throw failure(late.aborted ? t("Telegram no contestó a tiempo") : t`sin conexión con Telegram${error.cause?.code ? ` (${error.cause.code})` : ""}`, { cause: undefined, unreachable: true });
    }
  };
  const call = async (data, method, body = {}, { signal, waitMs = ANSWER_MS } = {}) => {
    const response = await request(`${base}/bot${data.token}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, waitMs, signal);
    const answer = await response.json().catch(() => null);
    if (!answer) throw failure(t`Telegram contestó algo que no se entiende (${response.status})`, { unreachable: true });
    if (!answer.ok) throw refusal(method, answer);
    return answer.result;
  };
  const target = (to) => ({ chat_id: Number(to.chat), ...(to.thread ? { message_thread_id: Number(to.thread) } : {}) });
  /** Con formato; si Telegram no lo entiende, el mismo texto sin él, en trozos. */
  const silent = (quiet) => (quiet ? { disable_notification: true } : {});
  const post = async (data, to, text, extra = {}) => {
    try { return await call(data, "sendRichMessage", { ...target(to), rich_message: { markdown: text }, ...extra }); } catch (error) {
      if (!error.permanent || error.gone) throw error;
      const parts = splitMessage(text, PLAIN_CHARS);
      let sent;
      for (const [index, part] of parts.entries()) sent = await call(data, "sendMessage", { ...target(to), text: part, ...(index === parts.length - 1 ? extra : {}) });
      return sent;
    }
  };

  const eventOf = async (data, update) => {
    const pressed = update.callback_query;
    const stopped = update.stopped_message_generation;
    const message = pressed?.message ?? stopped ?? update.message;
    if (!message?.chat) return null;
    const from = pressed?.from ?? message.from ?? (stopped ? { id: message.chat.id } : null);
    if (!from || from.is_bot) return null;
    const event = { key: `u${update.update_id}`, sender: { id: String(from.id), name: [from.first_name, from.last_name].filter(Boolean).join(" ") || from.username || null }, chat: String(message.chat.id),
      // En un chat privado el id del chat es el de la persona.
      direct: message.chat.type === "private", thread: message.message_thread_id ? String(message.message_thread_id) : null };
    // El botón se queda girando hasta que se contesta; que falle no cambia nada.
    if (pressed) { await call(data, "answerCallbackQuery", { callback_query_id: pressed.id }).catch(() => {}); return { ...event, pressed: pressed.data ?? "" }; }
    if (stopped) return { ...event, text: "/parar" };
    const text = message.text ?? message.caption ?? "";
    const photo = (message.photo ?? []).filter((size) => (size.file_size ?? 0) <= IMAGE_BYTES).at(-1);
    const picture = photo ? { file_id: photo.file_id, type: "image/jpeg" } : /^image\//.test(message.document?.mime_type ?? "") ? { file_id: message.document.file_id, type: message.document.mime_type, size: message.document.file_size } : null;
    const other = picture ? null : Object.keys(UNSUPPORTED).find((kind) => message[kind]);
    // Lo que no es de nadie —un tema creado, un mensaje fijado— no es para Nilo.
    if (!text && !picture && !other) return null;
    const quote = message.quote?.text && !message.external_reply ? `> ${message.quote.text.replaceAll("\n", "\n> ")}\n\n` : "";
    return { ...event, at: new Date(message.date * 1000).toISOString(), text: quote + text, ...(picture ? { images: [picture] } : {}), ...(other ? { unsupported: UNSUPPORTED[other] } : {}), ...(message.forward_origin ? { foreign: true } : {}) };
  };

  return Object.freeze({
    id: "telegram",
    name: "Telegram",
    intro: [{ list: [t("En Telegram, abre @BotFather y mándale /newbot. Elige un nombre y un usuario acabado en bot."),
      t("Te dará una clave como 123456789:AA… Cópiala entera."),
      t("Usa un bot nuevo para cada equipo: si ya atiende a otro programa, éste dejaría de recibir sus mensajes.")] },
    { text: t("Lo que hables pasa por los servidores de Telegram, y los chats con bots no van cifrados de extremo a extremo."), color: "dim" }],
    fields: [{ key: "token", label: t("Clave del bot"), secret: true, problem: (value) => (/^\d{6,12}:[A-Za-z0-9_-]{30,}$/.test(value) ? null : t("la clave tiene un número, dos puntos y unas 35 letras, sin espacios")) }],
    capabilities: Object.freeze({ inbound: "poll", threads: true, buttons: 8, edit: true, reactions: false, images: true, max_text: 30_000, every_ms: 1_000, progress_ms: 2_000, refresh_ms: 20_000, window_hours: null }),

    async check({ data }) {
      let me;
      try { me = await call(data, "getMe"); } catch (error) { throw error.retryAfterMs || error.unreachable ? error : failure(t("Telegram no acepta esa clave. Comprueba que la copiaste entera"), { again: true }); }
      const { url } = await call(data, "getWebhookInfo");
      if (url) throw failure(t`@${me.username} ya trabaja para otro programa y no lo he tocado. Crea uno nuevo en @BotFather y pega su clave`, { again: true });
      return { identity: `@${me.username}`, link: (code) => `https://t.me/${me.username}?start=${code}` };
    },

    /** Con el bot ya emparejado: los temas, para tener una conversación en cada uno, y las órdenes en su menú. */
    async ready({ data, commands }) {
      await call(data, "setMyCommands", { commands: commands.map(({ name, text }) => ({ command: name.slice(1), description: text.replaceAll("`", "").slice(0, 256) })) }).catch(() => {});
      const topics = async () => (await call(data, "getMe").catch(() => ({}))).has_topics_enabled === true;
      if (await topics()) return {};
      await call(data, "setMySettings", { has_topics_enabled: true, allows_users_to_create_topics: true }).catch(() => {});
      if (await topics()) return {};
      return { capabilities: { threads: false }, notes: [t("Este bot no tiene temas: tendrás una conversación activa y /nueva para empezar otra. Para tener una en cada tema, actívalos en @BotFather y vuelve a conectarlo.")] };
    },

    async receive({ data, cursor, signal }) {
      const updates = await call(data, "getUpdates", { timeout: POLL_SECONDS, allowed_updates: ["message", "callback_query", "stopped_message_generation"], ...(cursor === null || cursor === undefined ? {} : { offset: cursor }) }, { signal, waitMs: (POLL_SECONDS + 15) * 1000 });
      const events = [];
      for (const update of updates) { const event = await eventOf(data, update); if (event) events.push(event); }
      return { events, ...(updates.length ? { cursor: updates.at(-1).update_id + 1 } : {}) };
    },

    send: async ({ data, to, text, quiet = false }) => ({ id: (await post(data, to, text, silent(quiet))).message_id }),
    ask: async ({ data, to, text, options, quiet = false }) => ({ id: (await post(data, to, text, { ...silent(quiet), reply_markup: markup(options) })).message_id }),

    /** Sin botones: al editarlo, Telegram los quita. */
    async edit({ data, to, id, text }) {
      const change = { chat_id: Number(to.chat), message_id: id };
      try { await call(data, "editMessageText", { ...change, rich_message: { markdown: text } }); } catch (error) {
        if (!error.permanent || /not modified/i.test(error.description ?? "")) { if (error.permanent) return; throw error; }
        await call(data, "editMessageText", { ...change, text: text.slice(0, PLAIN_CHARS) }).catch((plain) => { if (!/not modified/i.test(plain.description ?? "")) throw plain; });
      }
    },

    /** Un borrador dura 30 segundos y trae el botón de parar. Es sólo compañía: si Telegram no lo admite, la respuesta llega igual. */
    async draft({ data, to, id, text }) {
      const draft = { ...target(to), draft_id: (createHash("sha256").update(id).digest().readUInt32BE(0) % 2_000_000_000) + 1, can_stop: true };
      try { await call(data, "sendMessageDraft", { ...draft, text: text.slice(0, PLAIN_CHARS) }); } catch (error) { if (!error.permanent) throw error; }
    },

    thread: async ({ data, to, title }) => ({ id: String((await call(data, "createForumTopic", { chat_id: Number(to.chat), name: title.slice(0, TOPIC_CHARS) })).message_thread_id) }),

    async image({ data, image }) {
      if (image.size > IMAGE_BYTES) throw failure(t("Telegram sólo me deja abrir imágenes de hasta 20 MB."));
      const { file_path: path } = await call(data, "getFile", { file_id: image.file_id });
      const response = await request(`${base}/file/bot${data.token}/${path}`, {}, ANSWER_MS);
      if (!response.ok) throw failure(t("no pude descargar la imagen de Telegram; mándala otra vez"));
      return { bytes: Buffer.from(await response.arrayBuffer()), type: image.type };
    },

    revoke: async () => ({ note: t("El bot sigue en tu Telegram: bórralo en @BotFather con /deletebot si ya no lo quieres.") }),
  });
}

export const telegram = createTelegram();
