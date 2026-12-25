import { randomUUID } from "node:crypto";
import { plainReason } from "#core/dialog";
import { qrRows } from "#core/qr";
import { connectChannel } from "#chat/connect";

/**
 * Conectar un canal sin terminal (CV1, 1.8.0). Es el mismo recorrido,
 * `connectChannel`, con otra cara: cada pregunta se queda esperando hasta que
 * la página la contesta, y la página pinta lo que declara el canal sin saber
 * cuál es. Vive en la memoria de quien la sirve: lo que se contesta no se guarda
 * ni se devuelve, y si nadie la mira en `idleMs` se cancela sin dejar nada.
 */
const IDLE_MS = 3 * 60_000;
const CANCELLED = () => Object.assign(new Error("CANCELLED"), { code: "CANCELLED" });
/** Repetir, en una terminal, es escribir la orden otra vez; aquí hay un botón. */
const reason = (text) => plainReason(text).replace(/\.?\s*(?:Repite nilo chat:connect|Run nilo chat:connect again)\.?$/, ".");

export class ConnectSession {
  #stop = new AbortController();
  #answer = null;
  #timer = null;
  #turn = 0;
  #state = { status: "working", intro: [], said: [], ask: null, pairing: null, result: null, error: null };

  constructor({ channel, project, idleMs = IDLE_MS, connect = connectChannel, ...options }) {
    this.id = randomUUID().slice(0, 8);
    this.idleMs = idleMs;
    this.#touch();
    const wait = (ask) => new Promise((resolve, reject) => {
      if (this.#stop.signal.aborted) { reject(CANCELLED()); return; }
      this.#turn += 1;
      this.#state = { ...this.#state, status: "asking", ask: { turn: this.#turn, ...ask } };
      this.#answer = { resolve, reject };
    });
    const label = (text) => String(text).trim().replace(/:$/, "");
    const say = (blocks) => { const place = this.#state.intro.length ? "said" : "intro"; this.#state = { ...this.#state, [place]: [...this.#state[place], ...blocks] }; };
    const ui = { signal: this.#stop.signal, say, print: (text) => say([String(text).trim()]),
      ask: (text) => wait({ kind: "text", label: label(text) }), secret: (text) => wait({ kind: "secret", label: label(text) }), confirm: (text) => wait({ kind: "confirm", label: text }),
      pairing: async (pairing) => { this.#state = { ...this.#state, pairing: { ...pairing, qr: pairing.link ? await qrRows(pairing.link) : null } }; } };
    this.done = connect({ ...options, channel, project, ui }).then(
      (result) => { this.#state = { ...this.#state, status: "connected", ask: null, pairing: null, result: { name: result.name, account: result.account, projects: result.projects.length } }; },
      (error) => { this.#state = { status: this.#stop.signal.aborted ? "cancelled" : "failed", intro: [], said: [], ask: null, pairing: null, result: null, error: this.#stop.signal.aborted ? null : reason(error.message) }; },
    ).finally(() => clearTimeout(this.#timer));
  }

  get working() { return this.#state.status === "working" || this.#state.status === "asking"; }

  #touch() {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.cancel(), this.idleMs);
    this.#timer.unref();
  }

  /** Cómo va, para pintarlo; mirarla la mantiene viva. */
  state() {
    if (this.working) this.#touch();
    return { session: this.id, ...this.#state };
  }

  /** La respuesta a la pregunta `turn`; la de una que ya pasó no contesta a la siguiente. */
  answer({ turn, value }) {
    if (!this.#answer || this.#state.ask?.turn !== turn) return this.state();
    const { resolve } = this.#answer;
    this.#answer = null;
    this.#state = { ...this.#state, status: "working", ask: null, said: [] };
    resolve(value);
    return this.state();
  }

  async cancel() {
    if (this.working) {
      this.#stop.abort();
      this.#answer?.reject(CANCELLED());
      this.#answer = null;
    }
    await this.done;
  }
}
