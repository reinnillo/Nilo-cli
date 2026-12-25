import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { createWhatsapp } from "#chat/channel-whatsapp";
import { freePort } from "#chat/door";
import { OWNER, Phone } from "./fake-channels.mjs";
import { watched } from "./fake-webchat.mjs";

export const SECRET = "0123456789abcdef0123456789abcdef";
export const TOKEN = `EAA${"x1".repeat(40)}`;
export const NUMBER = "105954558954427";

/**
 * Un WhatsApp falso (WA1, 1.8.0): las llamadas de la Cloud API que usa Nilo, con sus límites y
 * sus errores, y los avisos firmados que manda Meta. Escrito con su documentación; no se ha
 * comparado con el servicio de verdad.
 */
export class WhatsappPhone extends Phone {
  constructor(data) { super(null); Object.assign(this, { data, calls: [], refuse: null, next: 1 }); }

  message(change, { sender, foreign, at } = {}) {
    this.next += 1;
    const from = sender?.id ?? OWNER.chat;
    return { from, id: `wamid.${this.next}`, timestamp: String(Math.floor((at ? Date.parse(at) : Date.now()) / 1000)), ...(foreign ? { context: { forwarded: true } } : {}), ...change };
  }

  /** Lo que manda Meta por cada mensaje. */
  notice(messages, { number = this.data.phone, field = "messages" } = {}) {
    const contacts = messages.map((message) => ({ profile: { name: OWNER.name }, wa_id: message.from }));
    return { object: "whatsapp_business_account", entry: [{ id: "1", changes: [{ field, value: { messaging_product: "whatsapp", metadata: { display_phone_number: "15555555555", phone_number_id: number }, contacts, messages } }] }] };
  }

  write(text, change = {}) { this.inbox.push(this.message({ type: "text", text: { body: text } }, change)); }

  reply(yes, question = this.questions().at(-1)) {
    const { value: id, label: title } = question.options[yes ? 0 : 1];
    this.inbox.push(this.message({ type: "interactive", interactive: { type: "button_reply", button_reply: { id, title } } }));
  }

  /** Un aviso a la puerta de Nilo, firmado como lo firma Meta salvo que se diga otra cosa. */
  async post(notice, { signature, method = "POST", path = "/whatsapp", headers = {} } = {}) {
    const body = typeof notice === "string" ? notice : JSON.stringify(notice);
    const signed = signature === undefined ? `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}` : signature;
    for (let tries = 0; ; tries += 1) {
      try {
        const response = await fetch(`http://127.0.0.1:${this.data.port}${path}`, { method, headers: { "content-type": "application/json", ...(signed ? { "x-hub-signature-256": signed } : {}), ...headers }, ...(method === "GET" ? {} : { body }) });
        return { status: response.status, text: await response.text() };
      } catch (error) { if (error.cause?.code !== "ECONNREFUSED" || tries > 200) throw error; await new Promise((done) => { setTimeout(done, 5); }); }
    }
  }

  async flush() {
    if (!this.inbox.length) return;
    const { status, text } = await this.post(this.notice(this.inbox.splice(0)));
    if (status !== 200) throw new Error(`la puerta contestó ${status}: ${text}`);
  }

  answer(path, body) {
    const no = (code, message, status = 400) => ({ status, body: { error: { message: `(#${code}) ${message}`, type: "OAuthException", code, error_data: { messaging_product: "whatsapp", details: message } } } });
    this.calls.push({ path, body });
    if (this.refuse) return no(...this.refuse);
    if (path === `${NUMBER}?fields=display_phone_number,verified_name`) return { status: 200, body: { display_phone_number: "+1 555-555-5555", verified_name: "Nilo", id: NUMBER } };
    if (path === "imagen-1") return { status: 200, body: { url: `${this.base}/descarga`, mime_type: "image/png", file_size: 6, id: path } };
    if (path === "imagen-ajena") return { status: 200, body: { url: "https://otra.ejemplo.com/x", mime_type: "image/png", file_size: 6, id: path } };
    if (path === "imagen-grande") return { status: 200, body: { url: `${this.base}/descarga`, mime_type: "image/png", file_size: 9e6, id: path } };
    if (path !== `${NUMBER}/messages` || body?.messaging_product !== "whatsapp" || !(body.to || body.recipient)) return no(100, "Invalid parameter");
    if (body.type === "text" && !(body.text.body && body.text.body.length <= 4_096)) return no(100, "text.body");
    if (body.type === "interactive") {
      const { body: { text }, action: { buttons } } = body.interactive;
      const titles = buttons.map((button) => button.reply.title);
      if (!text || text.length > 1_024 || buttons.length > 3 || new Set(titles).size !== titles.length || buttons.some(({ reply: { id, title } }) => !title || title.length > 20 || !id || id.length > 256)) return no(131009, "Parameter value is not valid");
    }
    this.next += 1;
    return { status: 200, body: { messaging_product: "whatsapp", messages: [{ id: `wamid.out.${this.next}` }] } };
  }
}

export async function whatsappServer(t) {
  const data = { address: "https://nilo.ejemplo.com", phone: NUMBER, token: TOKEN, secret: SECRET, verify: "palabra-de-prueba", port: await freePort(0) };
  const phone = new WhatsappPhone(data);
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const allowed = request.headers.authorization === `Bearer ${TOKEN}`;
    if (allowed && request.url === "/descarga") { response.end("imagen"); return; }
    const said = allowed ? phone.answer(request.url.slice(1), body ? JSON.parse(body) : null) : { status: 401, body: { error: { code: 190, message: "Invalid OAuth access token" } } };
    response.writeHead(said.status, { "content-type": "application/json" });
    response.end(JSON.stringify(said.body));
  });
  await new Promise((done) => { server.listen(0, "127.0.0.1", done); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  phone.base = `http://127.0.0.1:${server.address().port}`;
  return { phone, data, real: createWhatsapp({ base: phone.base, mediaHost: /^127\.0\.0\.1$/, port: 0 }) };
}

export async function whatsappChannel(t) {
  const { phone, data, real } = await whatsappServer(t);
  const seen = watched({ ...real, capabilities: { ...real.capabilities, every_ms: 0 } }, phone);
  // No sabe editar ni abrir hilos: lo que `watched` apunta de eso no es suyo.
  const { edit: _, thread: __, ...channel } = seen;
  phone.channel = channel;
  return { channel, phone, real, data, secret: ["token", "secret", "verify"], owner: { id: OWNER.chat, name: OWNER.name, chat: OWNER.chat } };
}
