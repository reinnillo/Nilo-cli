import { stat } from "node:fs/promises";
import { join } from "node:path";
import { exists } from "#core/paths";
import { cleanError, withoutSecrets } from "#chat/connection";
import { chatPaths, messagesSince, readConversation } from "#chat/conversation";
import { codeBlock } from "#chat/readable";
import { either, t } from "#core/texts";

/**
 * Lo que Nilo manda por un canal (CH4, 1.7.5). Todo pasa por aquí: el ritmo, los
 * reintentos, partir lo largo, quitar secretos y suplir lo que el canal no sabe hacer.
 *
 * - Lo que hay que decir espera en `state.queue`, guardada: si el canal falla sigue ahí,
 *   y de un mensaje largo se retoma el trozo que faltaba.
 * - Una pregunta queda en `state.asks` con su id. Con botones, cada uno lo lleva; sin
 *   ellos, sus números, que no se repiten entre preguntas abiertas: contestar a una vieja
 *   no contesta una nueva. Empiezan en 11 para no confundirse con la lista de un agente.
 * - De una conversación se manda lo que hay después de lo último enseñado.
 */

const ASKS_KEPT = 100;
const PROGRESS_MS = 3_000;
const STEPS_SHOWN = 3;
const STEP_CHARS = 120;

/** La línea que abrió el bloque de código en el que acaba el texto, o null: sólo lo cierra una marca igual de larga. */
function openFence(text) {
  let open = null;
  for (const [, marks, rest] of text.matchAll(/^(`{3,30})([^`\n]*)$/gm)) {
    if (!open) open = { marks, line: `${marks}${rest.slice(0, 40)}` };
    else if (marks.length >= open.marks.length && !rest.trim()) open = null;
  }
  return open;
}

/** ¿Se puede escribir ahora? Hay canales que lo cierran si el propietario lleva horas sin hablar. */
export const windowOpen = ({ window_hours: hours }, { last_inbound_at: last }, now = Date.now()) => !hours || (Boolean(last) && now - Date.parse(last) < hours * 60 * 60_000);

/**
 * Parte un texto en trozos de `max` caracteres, por párrafos o líneas si puede. Un bloque
 * de código que queda a medias se cierra y se vuelve a abrir en el trozo siguiente.
 */
export function splitMessage(text, max) {
  const parts = [];
  let rest = String(text);
  while (rest.length > max) {
    const room = max - 31;
    const window = rest.slice(0, room);
    let cut = [window.lastIndexOf("\n\n"), window.lastIndexOf("\n"), window.lastIndexOf(" ")].find((at) => at > room / 2) ?? room;
    // Nunca por la mitad de un emoji.
    if (/[\uD800-\uDBFF]/.test(rest[cut - 1])) cut -= 1;
    const piece = rest.slice(0, cut);
    const open = openFence(piece);
    // Dentro de un bloque las líneas vacías son suyas.
    rest = rest.slice(cut).replace(open ? /^\n/ : /^\n+/, "");
    parts.push(open ? `${piece}\n${open.marks}` : piece);
    if (open) rest = `${open.line}\n${rest}`;
  }
  return rest.trim() || !parts.length ? [...parts, rest] : parts;
}

export class Outbox {
  constructor({ adapter, connection, state, save, env = process.env }) {
    Object.assign(this, { adapter, connection, state, save, env, sent_at: 0, files: new Map(), read: new Map() });
    this.capabilities = { ...adapter.capabilities, ...connection.capabilities };
  }

  /** El chat del propietario, en el hilo dado. */
  to(thread = null) { return { chat: this.connection.owner.chat, thread }; }

  /** Pone algo en la bandeja. */
  say(thread, text) { this.state.queue.push({ thread, text }); }

  /**
   * Pone una pregunta en la bandeja. `options`: `[{ label, description }]`; `yesno`, si la
   * primera es que sí y la segunda que no; `multi`, si valen varias; `other`, si vale algo que
   * no está entre ellas; `quiet`, sin avisar en el celular. El resto es de quien pregunta.
   */
  ask(thread, { id, kind, text, options, yesno = false, quiet = false, ...extra }) {
    const numbers = [];
    const taken = new Set(this.state.asks.filter((ask) => ask.open).flatMap((ask) => ask.numbers));
    while (numbers.length < (yesno ? 1 : options.length)) {
      if (!taken.has(this.state.next_number)) numbers.push(this.state.next_number);
      this.state.next_number = this.state.next_number >= 99 ? 11 : this.state.next_number + 1;
    }
    const asked = { id, kind, thread, text, options, yesno, numbers, message: null, open: true, ...extra };
    this.state.asks = [...this.state.asks.filter((entry) => entry.id !== id), asked].slice(-ASKS_KEPT);
    this.state.queue.push({ thread, ask: id, ...(quiet ? { quiet } : {}) });
    return asked;
  }

  openAsk(match) { return this.state.asks.findLast((ask) => ask.open && match(ask)) ?? null; }

  /** Cierra una pregunta y, si el canal sabe editar, deja escrito en ella cómo quedó. */
  close(ask, outcome) {
    ask.open = false;
    ask.outcome = outcome;
    this.state.queue = this.state.queue.filter((item) => item.ask !== ask.id);
    if (ask.message !== null && this.capabilities.edit) this.state.queue.push({ thread: ask.thread, edit: ask.message, text: `${ask.text}\n\n**${outcome}**` });
  }

  /** Una llamada al canal, a su ritmo. Lo que ya no se podrá mandar nunca se deja dicho y no frena lo demás. */
  async transmit(thread, operation) {
    const wait = this.sent_at + (this.capabilities.every_ms ?? 0) - Date.now();
    if (wait > 0) await new Promise((done) => { setTimeout(done, wait); });
    try { return await operation(this.to(thread)); } catch (error) {
      const clean = cleanError(error, this.connection);
      // El hilo lo borró él: lo que quedaba se dice fuera.
      if (clean.gone && thread !== null) return this.transmit(null, operation);
      if (!clean.permanent) throw clean;
      this.state.undelivered = { why: clean.message, at: new Date().toISOString() };
      return null;
    } finally { this.sent_at = Date.now(); }
  }

  clean(text) { return withoutSecrets(text, this.connection); }

  /** Lo que se lee cuando la pregunta se contesta escribiendo. */
  written(ask) {
    if (ask.yesno) return t`Responde **sí ${ask.numbers[0]}** para «${ask.options[0].label}» o **no ${ask.numbers[0]}** para «${ask.options[1].label}»${either(this.capabilities.reactions, ", o reacciona a este mensaje con 👍 o 👎", "")}.`;
    return [...ask.options.map((option, index) => `**${ask.numbers[index]}** · ${option.label}${option.description ? ` — ${option.description}` : ""}`), ask.multi ? t`Responde con los números que quieras, por ejemplo «${ask.numbers.slice(0, 2).join(", ")}».` : t("Responde con el número.")].join("\n");
  }

  /** Manda lo primero de la bandeja, trozo a trozo. */
  async item(item) {
    const { adapter, connection: { data }, capabilities: { max_text: max } } = this;
    if (item.edit) {
      // Lo que se edita es el último trozo, el que llevaba los botones: ahí queda cómo acabó.
      const text = splitMessage(this.clean(item.text), max).at(-1);
      await this.transmit(item.thread, (to) => adapter.edit({ data, to, id: item.edit, text }));
      return;
    }
    const ask = item.ask ? this.state.asks.find((entry) => entry.id === item.ask) : null;
    if (item.ask && !ask?.open) return;
    const buttons = ask && adapter.ask && !ask.multi && ask.options.length <= (this.capabilities.buttons ?? 0);
    const described = buttons && !ask.yesno ? ask.options.filter((option) => option.description).map((option) => `**${option.label}** — ${option.description}`).join("\n") : "";
    const free = ask?.other ? t`Para otra cosa, escribe «otra ${ask.numbers[0]}: lo que prefieras».` : "";
    const text = this.clean(ask ? [ask.text, buttons ? described : this.written(ask), free].filter(Boolean).join("\n\n") : item.text);
    const quiet = item.quiet === true;
    const parts = splitMessage(text, max);
    for (let index = item.sent ?? 0; index < parts.length; index += 1) {
      const last = index === parts.length - 1;
      const sent = await this.transmit(item.thread, (to) => (last && buttons
        ? adapter.ask({ data, to, text: parts[index], quiet, options: ask.options.map((option, number) => ({ label: option.label, value: `${ask.id}:${number}` })) })
        : adapter.send({ data, to, text: parts[index], quiet })));
      if (last && ask) ask.message = sent?.id ?? null;
      item.sent = index + 1;
      await this.save();
    }
  }

  async flush() {
    while (this.state.queue.length) {
      const [item] = this.state.queue;
      await this.item(item);
      this.state.queue = this.state.queue.filter((entry) => entry !== item);
      await this.save();
    }
  }

  /** Las conversaciones de este canal que cambiaron desde la última vez, y las que están trabajando. */
  async conversations() {
    const { conversations } = chatPaths(this.env);
    if (!(await exists(conversations))) return [];
    const found = [];
    for (const id of Object.keys(this.state.conversations)) {
      const info = await stat(join(conversations, id, "conversation.json")).catch(() => null);
      if (!info) { this.forget(id); continue; }
      const mark = `${info.mtimeMs}-${info.size}`;
      if (this.files.get(id) !== mark) { this.read.set(id, await readConversation(id, this.env)); this.files.set(id, mark); found.push(this.read.get(id)); }
      else if (this.read.get(id)?.turn) found.push(this.read.get(id));
    }
    return found;
  }

  forget(id) {
    const { thread } = this.state.conversations[id] ?? {};
    delete this.state.conversations[id];
    if (thread) delete this.state.threads[thread];
    if (this.state.active === id) this.state.active = null;
  }

  /** Manda lo que haya que mandar. Devuelve si el canal contestó a algo. */
  async deliver() {
    if (!windowOpen(this.capabilities, this.state)) return false;
    const before = this.sent_at;
    await this.flush();
    for (const conversation of await this.conversations()) {
      // Si algo falla a la mitad se vuelve a mirar entera: lo enseñado ya quedó guardado.
      try { await this.show(conversation); } catch (error) { this.files.delete(conversation.id); throw error; }
      await this.flush();
    }
    return this.sent_at !== before;
  }

  /** Lo nuevo de una conversación: lo que dice el agente, sus permisos, los avisos y el avance. */
  async show(conversation) {
    const seen = this.state.conversations[conversation.id];
    const live = Boolean(this.adapter.draft || this.capabilities.edit);
    // Sin hilos, lo que llega de otra que no es la activa dice de cuál es.
    const from = !this.capabilities.threads && this.state.active !== conversation.id && conversation.title ? `_${conversation.title}_\n\n` : "";
    const approvals = new Map((conversation.approvals ?? []).map((approval) => [approval.id, approval]));
    for (const ask of this.state.asks) {
      const status = ask.open && ask.kind === "approval" && ask.conversation === conversation.id ? approvals.get(ask.id)?.status : "pending";
      if (status !== "pending") this.close(ask, { allowed: t("Permitido"), denied: t("No permitido") }[status] ?? t("Ya no espera respuesta"));
    }
    await this.progress(conversation, seen);
    const fresh = messagesSince(conversation, seen.shown);
    // Donde no se puede editar no se cuenta el trabajo a trozos: lo que dijo sale junto al terminar o al pedir algo.
    const asked = fresh.findLastIndex((message) => message.role === "approval") + 1;
    const spoken = fresh.findIndex((message, index) => index >= asked && message.role === "agent");
    const held = !live && conversation.turn && spoken !== -1 ? spoken : fresh.length;
    let text = [];
    const speak = () => { if (text.length) this.say(seen.thread, from + text.join("\n\n")); text = []; };
    for (const message of fresh.slice(0, held)) {
      if (message.role === "agent") { if (live) speak(); text.push(message.text); }
      else if (message.role === "notice") {
        const ask = this.state.asks.find((entry) => entry.id === message.approval);
        if (!(ask && ask.message !== null && this.capabilities.edit)) { speak(); this.say(seen.thread, from + message.text); }
      } else if (message.role === "approval" && approvals.get(message.approval)?.status === "pending") {
        speak();
        this.ask(seen.thread, { id: message.approval, kind: "approval", conversation: conversation.id, yesno: true, options: [{ label: t("Permitir") }, { label: t("No permitir") }],
          text: `${from}**${message.title}**\n${codeBlock(message.text)}\n${(message.details ?? []).join("\n")}${(message.files ?? []).map((file) => `\n\n\`${file.name}\`:\n${codeBlock(file.text)}`).join("")}`.trim() });
      }
      seen.shown = message.seq;
    }
    speak();
    await this.save();
  }

  /** El avance de un turno: un borrador o un mismo mensaje que se edita, o un solo aviso al empezar. */
  async progress(conversation, seen) {
    const { adapter, connection: { data }, capabilities } = this;
    const { turn } = conversation;
    const now = Date.now();
    if (!turn) {
      if (seen.progress?.message && !adapter.draft) {
        const { message, turn: ended } = seen.progress;
        const steps = conversation.messages.filter((entry) => entry.role === "step" && entry.seq > seen.progress.from).length;
        await this.transmit(seen.thread, (to) => adapter.edit({ data, to, id: message, text: `${conversation.last_turn?.id === ended && conversation.last_turn.status !== "COMPLETED" ? t("Detenido") : t("Terminado")} · ${steps} ${steps === 1 ? t("paso") : t("pasos")}` }));
      }
      if (seen.progress) { seen.progress = null; await this.save(); }
      return;
    }
    if (seen.progress?.turn !== turn.id) seen.progress = { turn: turn.id, from: seen.shown, message: null, text: null, at: 0 };
    const { progress } = seen;
    if (!adapter.draft && !capabilities.edit) {
      if (!progress.text) { progress.text = t("Trabajando en ello. Te escribo al terminar; /parar lo detiene."); this.say(seen.thread, progress.text); await this.save(); }
      return;
    }
    if (now - progress.at < (capabilities.progress_ms ?? PROGRESS_MS)) return;
    const steps = conversation.messages.filter((message) => message.role === "step" && message.seq > progress.from);
    const text = this.clean([turn.status === "RUNNING" ? t("Trabajando…") : t("Recibido…"), ...steps.slice(-STEPS_SHOWN).map((step) => `· ${step.text.slice(0, STEP_CHARS)}`), ...(steps.length > STEPS_SHOWN ? [t`${steps.length} pasos`] : [])].join("\n"));
    if (text === progress.text && !(capabilities.refresh_ms && now - progress.at >= capabilities.refresh_ms)) return;
    if (adapter.draft) await this.transmit(seen.thread, (to) => adapter.draft({ data, to, id: turn.id, text }));
    else if (progress.message) await this.transmit(seen.thread, (to) => adapter.edit({ data, to, id: progress.message, text }));
    else progress.message = (await this.transmit(seen.thread, (to) => adapter.send({ data, to, text, quiet: true })))?.id ?? null;
    Object.assign(progress, { text, at: Date.now() });
    await this.save();
  }
}

