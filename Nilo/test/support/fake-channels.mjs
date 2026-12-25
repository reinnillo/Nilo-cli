/**
 * Canales de chat falsos (CH4, 1.7.5): el mismo contrato que los de verdad, con lo que sabe hacer cada uno. `phone` es
 * el celular del propietario: lo que escribe o toca, y lo que ve.
 */
import { readBody } from "#core/http";
import { answer, freePort } from "#chat/door";

export const OWNER = Object.freeze({ id: "77", name: "Alex", chat: "500" });

export class Phone {
  /** Lo que escribió llega por la puerta del canal, si es de los que reciben. */
  async flush() {
    if (!this.inbox.length) return;
    const events = JSON.stringify(this.inbox.splice(0));
    for (let tries = 0; ; tries += 1) {
      try { const response = await fetch(`http://127.0.0.1:${this.port}/`, { method: "POST", body: events }); if (!response.ok) throw new Error(`la puerta contestó ${response.status}`); return; } catch (error) {
        if (error.cause?.code !== "ECONNREFUSED" || tries > 200) throw error;
        await new Promise((done) => { setTimeout(done, 5); });
      }
    }
  }

  constructor(channel) { Object.assign(this, { channel, inbox: [], seen: [], drafts: [], threads: [], revoked: 0, broken: null, count: 0 }); }

  event(change = {}) {
    this.count += 1;
    return { key: `k${this.count}`, at: new Date().toISOString(), sender: { id: OWNER.id, name: OWNER.name }, chat: OWNER.chat, direct: true, thread: null, ...change };
  }

  write(text, change = {}) { this.inbox.push(this.event({ text, ...change })); }

  /** Contesta a la última pregunta que ve, como lo haría una persona: con el botón o escribiendo su número. */
  press(question, index) { this.inbox.push(this.event({ pressed: question.options[index].value })); }

  reply(yes, question = this.questions().at(-1), change = {}) {
    if (question.options) this.inbox.push(this.event({ pressed: question.options[yes ? 0 : 1].value, ...change }));
    else this.write(`${yes ? "sí" : "no"} ${/sí (\d+)/.exec(question.text)[1]}`, change);
  }

  questions() { return this.seen.filter((message) => message.options || /Responde/.test(message.text)); }

  texts() { return this.seen.map((message) => message.text); }

  get last() { return this.seen.at(-1); }
}

function base(id, capabilities, extra = () => ({})) {
  const channel = { id, name: id, fields: [{ key: "token", label: "Clave", secret: true, problem: (value) => (value.length > 8 ? null : "es corta") }], capabilities: { reactions: false, images: false, max_text: 1000, ...capabilities } };
  const phone = new Phone(channel);
  const fail = () => { if (phone.broken) throw phone.broken; };
  const post = ({ to, text, options }) => {
    fail();
    if (text.length > channel.capabilities.max_text) throw Object.assign(new Error("demasiado largo"), { permanent: true });
    const message = { id: `m${phone.seen.length + 1}`, thread: to.thread, text, ...(options ? { options } : {}) };
    phone.seen.push(message);
    return { id: message.id };
  };
  Object.assign(channel, {
    check: async ({ data }) => { if (data.token.startsWith("mala")) throw Object.assign(new Error(`la clave ${data.token} no vale`), { again: true }); return { identity: `@${id}` }; },
    receive: async ({ request }) => {
      fail();
      if (request) return { events: request };
      if (!phone.inbox.length) await new Promise((done) => { setTimeout(done, 5); });
      return { events: phone.inbox.splice(0), cursor: phone.count };
    },
    send: async (message) => post(message),
    revoke: async () => { phone.revoked += 1; },
    ...extra(phone, post, fail),
  });
  return { channel, phone };
}

/** Uno que lo sabe hacer todo. */
export const fullChannel = () => base("completo", { inbound: "poll", threads: true, buttons: 8, edit: true, progress_ms: 0, images: true }, (phone, post, fail) => ({
  ask: async (message) => post(message),
  edit: async ({ id, text }) => { fail(); const message = phone.seen.find((entry) => entry.id === id); message.text = text; delete message.options; },
  thread: async ({ title }) => { fail(); phone.threads.push(title); return { id: `t${phone.threads.length}` }; },
  image: async ({ image }) => ({ bytes: Buffer.from("imagen"), type: image.type }),
}));

/** Uno que sólo manda y recibe texto. */
export const bareChannel = () => base("basico", { inbound: "poll", threads: false, buttons: 0, edit: false });

/** Uno que avisa él, con tres botones, sin editar, y que se cierra a las 24 horas de lo último que escribió el propietario. */
export async function pushChannel() {
  const port = await freePort(0);
  const made = base("avisador", { inbound: "push", threads: false, buttons: 3, edit: false, window_hours: 24 }, (phone, post) => ({ ask: async (message) => post(message),
    door: ({ arrive }) => async (request, response) => { await arrive(JSON.parse(await readBody(request, 1_000_000))); answer(response, 200); } }));
  made.phone.port = port;
  return { ...made, data: { token: "clave-secreta-123", port } };
}
