import { createServer } from "node:http";
import { createTelegram } from "#chat/channel-telegram";
import { OWNER, Phone } from "./fake-channels.mjs";

export const TOKEN = "123456789:AAEabcdefghijklmnopqrstuvwxyz0123456";

/**
 * Un Telegram falso (TG1, 1.7.5): las llamadas que usa Nilo, con los límites y los rechazos de la API de verdad (10.5).
 * `phone` escribe y ve como los demás canales falsos.
 */
class TelegramPhone extends Phone {
  constructor() {
    super(null);
    Object.assign(this, { updates: [], next: 1, calls: [], webhook: "", topics: true, canSetTopics: true, rich: true, conflict: false, slow: 0, dead: [], names: [], commands: [], files: new Map() });
  }

  update(change) { this.updates.push({ update_id: this.next, ...change }); this.next += 1; }

  /** Un mensaje como los de la API, con lo que cambie cada prueba. */
  message(change = {}, { at, sender, chat, thread, foreign } = {}) {
    const from = { id: Number(sender?.id ?? OWNER.id), is_bot: false, first_name: sender?.name ?? OWNER.name };
    const where = chat === undefined ? { id: Number(OWNER.chat), type: "private" } : { id: Number(chat), type: "group" };
    return { message_id: this.next + 1000, from, chat: where, date: Math.floor(Date.parse(at ?? new Date().toISOString()) / 1000), ...(thread ? { message_thread_id: Number(thread), is_topic_message: true } : {}),
      ...(foreign ? { forward_origin: { type: "hidden_user", sender_user_name: "Otro" } } : {}), ...change };
  }

  write(text, change = {}) { this.update({ message: this.message({ text }, change) }); }

  reply(yes, question = this.questions().at(-1)) {
    this.update({ callback_query: { id: `c${this.next}`, from: this.message().from, message: { ...this.message(), message_id: question.id, ...(question.thread ? { message_thread_id: Number(question.thread) } : {}) }, data: question.options[yes ? 0 : 1].value } });
  }

  stop(thread) { this.update({ stopped_message_generation: { chat: { id: Number(OWNER.chat), type: "private" }, ...(thread ? { message_thread_id: Number(thread) } : {}), draft_id: 1 } }); }

  answer(method, body) {
    const no = (error_code, description, parameters) => ({ ok: false, error_code, description, ...(parameters ? { parameters } : {}) });
    const ok = (result = true) => ({ ok: true, result });
    this.calls.push({ method, body });
    if (this.slow > 0 && /^(?:send|edit)/.test(method)) { this.slow -= 1; return no(429, "Too Many Requests: retry after 1", { retry_after: 0.05 }); }
    if (body.message_thread_id && this.dead.includes(String(body.message_thread_id))) return no(400, "Bad Request: message thread not found");
    if (method === "getMe") return ok({ id: 1, is_bot: true, first_name: "Nilo", username: "nilo_prueba_bot", has_topics_enabled: this.topics });
    if (method === "getWebhookInfo") return ok({ url: this.webhook, pending_update_count: 0 });
    if (method === "setMySettings") { if (this.canSetTopics) this.topics = body.has_topics_enabled; return this.canSetTopics ? ok() : no(404, "Not Found"); }
    if (method === "setMyCommands") { this.commands = body.commands; return body.commands.every(({ command }) => /^[a-z0-9_]{1,32}$/.test(command)) ? ok() : no(400, "Bad Request: invalid command"); }
    if (method === "getUpdates") {
      if (this.conflict) return no(409, "Conflict: terminated by other getUpdates request");
      this.updates = this.updates.filter((update) => update.update_id >= (body.offset ?? 0));
      return ok(this.updates.slice(0, 100));
    }
    if (method === "sendRichMessage" || method === "sendMessage") {
      const text = body.rich_message?.markdown ?? body.text;
      if (method === "sendRichMessage" && (!this.rich || /<roto/.test(text))) return no(this.rich ? 400 : 404, this.rich ? "Bad Request: can't parse rich message" : "Not Found: method not found");
      if (text.length > (body.rich_message ? 32_768 : 4_096)) return no(400, "Bad Request: message is too long");
      const buttons = body.reply_markup?.inline_keyboard.flat();
      if (buttons?.some((button) => Buffer.byteLength(button.callback_data) > 64)) return no(400, "Bad Request: BUTTON_DATA_INVALID");
      const message = { id: this.seen.length + 1, thread: body.message_thread_id ? String(body.message_thread_id) : null, text, ...(buttons ? { options: buttons.map((button) => ({ label: button.text, value: button.callback_data })) } : {}) };
      this.seen.push(message);
      return ok({ message_id: message.id });
    }
    if (method === "editMessageText") {
      const message = this.seen.find((entry) => entry.id === body.message_id);
      const text = body.rich_message?.markdown ?? body.text;
      if (!message) return no(400, "Bad Request: message to edit not found");
      if (message.text === text) return no(400, "Bad Request: message is not modified");
      message.text = text; delete message.options;
      return ok({ message_id: message.id });
    }
    if (method === "sendMessageDraft") { if (!Number.isInteger(body.draft_id) || !body.draft_id) return no(400, "Bad Request: DRAFT_ID_INVALID"); this.drafts.push(body); return ok(); }
    if (method === "createForumTopic") { if (!this.topics || body.name.length > 128) return no(400, "Bad Request: the chat is not a forum"); this.threads.push(body.name); return ok({ message_thread_id: 100 + this.threads.length, name: body.name }); }
    if (method === "getFile") return ok({ file_id: body.file_id, file_path: `photos/${body.file_id}.png` });
    if (method === "answerCallbackQuery") return ok();
    return no(404, "Not Found");
  }
}

export async function telegramChannel(t) {
  const phone = new TelegramPhone();
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const file = /^\/file\/bot([^/]+)\/(.+)$/.exec(request.url);
    if (file) { response.end("imagen"); return; }
    const [, token, method] = /^\/bot([^/]+)\/(\w+)$/.exec(request.url) ?? [];
    const answer = decodeURIComponent(token) === phone.token ? phone.answer(method, JSON.parse(body || "{}")) : { ok: false, error_code: 401, description: "Unauthorized" };
    response.writeHead(answer.ok ? 200 : answer.error_code, { "content-type": "application/json" });
    response.end(JSON.stringify(answer));
  });
  await new Promise((done) => { server.listen(0, "127.0.0.1", done); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  phone.token = "clave-secreta-123";
  const real = createTelegram({ base: `http://127.0.0.1:${server.address().port}` });
  // El ritmo de verdad —un mensaje por segundo— se prueba aparte.
  const channel = { ...real, capabilities: { ...real.capabilities, every_ms: 0, progress_ms: 0 } };
  phone.channel = channel;
  return { channel, phone, real, close: () => { server.closeAllConnections(); server.close(); } };
}
