import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { issueCode, pairBrowser } from "#autonomy/browsers";
import { createWebchat } from "#chat/channel-webchat";
import { freePort } from "#chat/door";
import { Phone } from "./fake-channels.mjs";

/**
 * El navegador del celular (WB1, 1.8.0): habla con la puerta de verdad por HTTP, con lo que
 * mandaría la página. `post(nombre, datos, cabeceras)` la llama a mano.
 */
export class BrowserPhone extends Phone {
  constructor(data) { super(null); Object.assign(this, { data, base: `http://127.0.0.1:${data.port}`, cookie: null, access: null }); }

  async post(name, body = {}, headers = {}, raw = JSON.stringify(body)) {
    const sent = { origin: this.data.address, "content-type": "application/json", ...(this.cookie ? { cookie: this.cookie } : {}), ...(this.access ? { "x-nilo-key": this.access } : {}), ...headers };
    for (const key of Object.keys(sent)) if (sent[key] === null) delete sent[key];
    for (let tries = 0; ; tries += 1) {
      try {
        const response = await fetch(`${this.base}/api/${name}`, { method: "POST", headers: sent, body: raw });
        return { status: response.status, cookie: response.headers.get("set-cookie"), body: await response.json().catch(() => null) };
      } catch (error) { if (error.cause?.code !== "ECONNREFUSED" || tries > 200) throw error; await new Promise((done) => { setTimeout(done, 5); }); }
    }
  }

  allow({ cookie, key }) { Object.assign(this, { cookie: cookie.includes("=") ? cookie.split(";")[0] : `nilo_chat=${cookie}`, access: key }); }

  write(text, { thread = null } = {}) { this.inbox.push(["say", { key: randomUUID(), text, thread }]); }

  reply(yes, question = this.questions().at(-1)) { this.inbox.push(["press", { key: randomUUID(), thread: question.thread, value: question.options[yes ? 0 : 1].value }]); }

  async flush() {
    for (const [name, body] of this.inbox.splice(0)) {
      const { status, body: said } = await this.post(name, body);
      if (status !== 200) throw new Error(`${name}: ${status} ${JSON.stringify(said)}`);
    }
  }
}

/** El canal de verdad, apuntando lo que manda para verlo como en los demás. */
export function watched(channel, phone) {
  const sent = (send) => async (message) => { const { id } = await send(message); phone.seen.push({ id, thread: message.to.thread, text: message.text, ...(message.options ? { options: message.options } : {}) }); return { id }; };
  return { ...channel, send: sent(channel.send), ask: sent(channel.ask),
    edit: async (message) => { await channel.edit(message); const shown = phone.seen.find((entry) => entry.id === message.id); if (shown) { shown.text = message.text; delete shown.options; } },
    thread: async (message) => { phone.threads.push(message.title); return channel.thread(message); } };
}

export async function webchatChannel(t, { env }) {
  const port = await freePort(0);
  const data = { address: "https://nilo.ejemplo.com", port, place: join(env.NILO_HOME, "chat", "webchat") };
  const phone = new BrowserPhone(data);
  phone.allow(await pairBrowser("chat", { code: (await issueCode("chat", { env })).code, name: "Chrome en Android", env }));
  const channel = watched(createWebchat({ waitMs: 20 }), phone);
  phone.channel = channel;
  return { channel, phone, data, secret: [], owner: { id: "propietario", name: null, chat: "chat" } };
}
