import { createServer } from "node:http";
import { createNextcloud } from "#chat/channel-nextcloud";
import { OWNER, Phone } from "./fake-channels.mjs";

export const PASSWORD = "clave-secreta-123";
const NILO = "nilo";

/**
 * Un Nextcloud con Talk falso (NC1, 1.7.5): las rutas que usa Nilo, con las formas de Talk 23 (`nextcloud/spreed`,
 * rama stable33). `phone` escribe y ve como los demás canales falsos.
 */
class TalkPhone extends Phone {
  constructor() {
    super(null);
    Object.assign(this, { messages: [], next: 100, requests: [], valid: true, features: ["threads", "reactions", "edit-messages"], login: 0, loginAs: NILO, roomType: 1, dead: [], status: null, maxLength: 32_000 });
  }

  add(change) { this.next += 1; const message = { id: this.next, token: OWNER.chat, actorType: "users", actorId: OWNER.id, actorDisplayName: OWNER.name, timestamp: Math.floor(Date.now() / 1000), message: "", messageParameters: [], systemMessage: "", messageType: "comment", threadId: this.next, ...change }; this.messages.push(message); return message; }

  root(id) { return this.messages.find((message) => message.id === Number(id)); }

  write(text, { at, sender, chat, thread, ...change } = {}) {
    this.add({ message: text, ...(at ? { timestamp: Math.floor(Date.parse(at) / 1000) } : {}), ...(sender ? { actorId: sender.id, actorDisplayName: sender.name } : {}), ...(chat ? { token: chat } : {}),
      ...(thread ? { threadId: Number(thread), isThread: true, parent: { ...this.root(thread) } } : {}), ...change });
  }

  react(emoji, question = this.questions().at(-1), change = {}) { this.add({ message: emoji, systemMessage: "reaction", messageType: "system", parent: { ...this.root(question.id) }, threadId: question.id, ...change }); }

  answer(method, path, query, body) {
    const ocs = (status, data, headers = {}) => ({ status, headers, body: { ocs: { meta: { statuscode: status }, data } } });
    if (this.status) return ocs(this.status, []);
    if (path === "/cloud/user") return ocs(200, { id: this.loginAs, "display-name": "Nilo" });
    if (path === "/cloud/capabilities") return ocs(200, { capabilities: this.features ? { spreed: { features: this.features, config: { chat: { "max-length": this.maxLength } } } } : {} });
    if (path === "/core/apppassword" && method === "DELETE") { this.valid = false; this.revoked += 1; return ocs(200, []); }
    if (path === "/apps/spreed/api/v4/room") return ocs(200, [...new Set(this.messages.map((message) => message.token))].map((token) => ({ token, type: this.roomType, lastMessage: this.messages.findLast((message) => message.token === token) })));
    const [, room, id] = /^\/apps\/spreed\/api\/v1\/chat\/([^/]+)(?:\/(\d+))?$/.exec(path) ?? [];
    if (!room) return ocs(404, []);
    if (method === "GET") {
      const here = this.messages.filter((message) => message.token === room);
      if (query.lookIntoFuture === "0") return ocs(200, here.slice(-Number(query.limit)).reverse());
      if (Number(query.timeout) > 30) return ocs(400, []);
      const fresh = here.filter((message) => message.id > Number(query.lastKnownMessageId));
      return fresh.length ? ocs(200, fresh, { "x-chat-last-given": String(fresh.at(-1).id) }) : { status: 304, headers: {} };
    }
    if (method === "PUT") {
      const message = this.root(id);
      if (this.old) return ocs(400, { error: "age" });
      message.message = body.message;
      const shown = this.seen.find((entry) => entry.id === Number(id));
      if (shown) shown.text = body.message;
      this.add({ actorId: NILO, systemMessage: "message_edited", messageType: "system", message: "{actor} editó un mensaje" });
      return ocs(200, {});
    }
    if (body.message.length > this.maxLength) return ocs(413, { error: "message" });
    if (body.threadId && (this.dead.includes(String(body.threadId)) || !this.root(body.threadId))) return ocs(404, { error: "thread" });
    const sent = this.add({ actorId: NILO, actorDisplayName: "Nilo", message: body.message, ...(body.threadId ? { threadId: body.threadId, isThread: true } : {}) });
    if (body.threadTitle) { this.threads.push(body.threadTitle); Object.assign(sent, { isThread: true, threadTitle: body.threadTitle }); } else this.seen.push({ id: sent.id, thread: body.threadId ? String(body.threadId) : null, text: body.message, silent: body.silent });
    return ocs(201, sent);
  }
}

export async function nextcloudChannel(t) {
  const phone = new TalkPhone();
  const server = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const url = new URL(request.url, "http://x");
    const send = ({ status, headers = {}, body }) => { response.writeHead(status, { "content-type": "application/json", ...headers }); response.end(body === undefined ? undefined : JSON.stringify(body)); };
    const authorized = phone.valid && request.headers.authorization === `Basic ${Buffer.from(`${NILO}@login:${PASSWORD}`).toString("base64")}`;
    phone.requests.push({ method: request.method, path: url.pathname, query: Object.fromEntries(url.searchParams), authorized });
    const base = `http://127.0.0.1:${server.address().port}`;
    if (phone.redirect) { send({ status: 301, headers: { location: phone.redirect } }); return; }
    if (url.pathname === "/index.php/login/v2") { send({ status: 200, body: { poll: { token: "espera", endpoint: phone.endpoint ?? `${base}/login/v2/poll` }, login: `${base}/login/v2/flow/abc` } }); return; }
    if (url.pathname === "/login/v2/poll") { phone.login += 1; phone.valid = true; send(phone.login < 2 || raw !== "token=espera" ? { status: 404, body: [] } : { status: 200, body: { server: base, loginName: `${NILO}@login`, appPassword: PASSWORD } }); return; }
    if (!authorized) { send({ status: 401, body: { ocs: { data: [] } } }); return; }
    if (url.pathname.startsWith("/remote.php/dav/files/")) { phone.file = decodeURIComponent(url.pathname); response.end("imagen"); return; }
    if (!request.headers["ocs-apirequest"]) { send({ status: 412, body: {} }); return; }
    const answer = phone.answer(request.method, url.pathname.replace("/ocs/v2.php", ""), Object.fromEntries(url.searchParams), raw ? JSON.parse(raw) : {});
    // La espera de verdad dura hasta 30 segundos; aquí, lo justo para no dar vueltas sin parar.
    setTimeout(() => send(answer), answer.status === 304 ? 5 : 0);
  });
  await new Promise((done) => { server.listen(0, "127.0.0.1", done); });
  const close = () => { server.closeAllConnections(); server.close(); };
  t.after(close);
  const real = createNextcloud({ secure: false, loginEveryMs: 1, roomsEveryMs: 1 });
  const channel = { ...real, capabilities: { ...real.capabilities, every_ms: 0, progress_ms: 0 } };
  phone.channel = channel;
  const address = `http://127.0.0.1:${server.address().port}`;
  // La sala ya existe, con lo que se habló al emparejar.
  phone.write("código");
  return { channel, phone, close, address, cursor: phone.next, secret: ["password"], data: { server: address, login: `${NILO}@login`, password: PASSWORD, user: NILO, room: OWNER.chat } };
}
