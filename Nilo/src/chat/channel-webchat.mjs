import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BROWSER_DAYS, issueCode, listBrowsers, pairBrowser, pairedBrowser, revokeBrowsers } from "#autonomy/browsers";
import { choose } from "#core/dialog";
import { browserName, cookieOf, httpFailure, jsonBody } from "#core/http";
import { readJson, writeJsonAtomic } from "#core/json";
import { exists } from "#core/paths";
import { chatPaths } from "#chat/conversation";
import { answer, freePort } from "#chat/door";
import { catalog, locale, t } from "#core/texts";
import { pageTexts } from "#view/bundle";
import { renderMessage } from "#view/markdown";

/**
 * Una página de chat propia (WB1, 1.8.0): se abre en el navegador del celular y no
 * depende de otra app. Es el único canal al que se entra, así que:
 *
 * - escucha sólo en 127.0.0.1; que se llegue desde fuera, y quién llega, lo pone el
 *   propietario delante (un túnel con su acceso, o su red privada);
 * - y ni así basta: cada navegador se autoriza con un código de un solo uso de la
 *   terminal, y desde entonces presenta una cookie que la página no lee y una clave
 *   (`#autonomy/browsers`), como la página de `nilo view`. Sin ellas no se sirve ni un mensaje.
 *
 * Lo que se habla queda en la carpeta del canal, que el agente encerrado no ve. La página
 * la pregunta con espera larga: así presenta su clave en cada petición.
 */
const PORT = 4790;
const PAGE = "chat";
const OWNER = "propietario";
const COOKIE = "nilo_chat";
const API = "/api/";
const ORDER = "nilo chat:connect webchat";
const WAIT_MS = 25_000;
/** Un borrador que nadie renueva es de un turno que ya no está. */
const DRAFT_MS = 45_000;
const MESSAGES_KEPT = 600;
const THREADS_KEPT = 60;
const TITLE_CHARS = 90;
const IMAGE_BYTES = 10 * 1024 * 1024;
const IMAGES = 4;
/** Una imagen viaja como texto y ocupa un tercio más. */
const BODY_BYTES = Math.ceil(IMAGE_BYTES * 1.4) + 64 * 1024;
const TEXT_CHARS = 20_000;
const SMALL_BODY = 4 * 1024;
const LOCAL = /^(?:127\.0\.0\.1|localhost)$/;

const ASSETS = fileURLToPath(new URL("../../assets/chat/", import.meta.url));
const TOKENS = fileURLToPath(new URL("../../assets/view/styles/tokens.css", import.meta.url));
const asset = (file) => readFile(join(ASSETS, file), "utf8");
const AREA = "webchat";
/** Lo que `index.html` trae escrito: sus textos y los nombres que lee un lector de pantalla. */
const WRITTEN = />([^<>]*\p{L}[^<>]*)<|\b(aria-label|title|placeholder)="([^"]+)"/gu;

/** La página, en el idioma del equipo; sin traducción se queda como está escrita. */
async function pageHtml() {
  const html = await asset("index.html");
  const language = locale().slice(0, 2);
  if (language === "es") return html;
  const texts = catalog(language, AREA);
  const said = (text) => text.replace(text.trim(), (spanish) => texts.get(spanish) ?? spanish);
  return html.replace('<html lang="es">', `<html lang="${language}">`)
    .replace(WRITTEN, (_all, inside, name, value) => (name ? `${name}="${said(value)}"` : `>${said(inside)}<`));
}

const FILES = Object.freeze({
  "/": ["text/html; charset=utf-8", pageHtml],
  "/chat.js": ["text/javascript; charset=utf-8", async () => `(() => {\n"use strict";\n${await pageTexts(AREA)}\n${await asset("chat.js")}\n})();\n`],
  "/chat.css": ["text/css; charset=utf-8", async () => await readFile(TOKENS, "utf8") + await asset("chat.css")],
});

const failure = (message, extra = {}) => Object.assign(new Error(message), extra);

/** Por qué no vale una dirección, o null. Sin `https` lo hablado iría a la vista. */
function addressProblem(value) {
  let url;
  try { url = new URL(value); } catch { return t("tiene que ser una dirección como https://nilo.ejemplo.com"); }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOCAL.test(url.hostname))) return t("tiene que empezar por https://: sin eso, lo que hables iría a la vista");
  return url.username || url.pathname !== "/" || url.search || url.hash ? t("escribe sólo la dirección, sin nada detrás") : null;
}

/** Lo hablado en la página, guardado entero en cada cambio. */
class Board {
  constructor(place) { Object.assign(this, { place, path: join(place, "board.json"), seq: 0, threads: [], messages: [], drafts: new Map(), waiting: new Set(), saving: Promise.resolve() }); }

  static async open(place) {
    const board = new Board(place);
    if (await exists(board.path)) { const { seq, threads, messages } = await readJson(board.path); Object.assign(board, { seq, threads, messages }); }
    return board;
  }

  /** Avisa a quien espera y guarda; se espera a que esté guardado, que es lo que dice que un mensaje salió. */
  async changed() {
    for (const wake of this.waiting) wake();
    this.messages = this.messages.slice(-MESSAGES_KEPT);
    if (this.threads.length > THREADS_KEPT) { this.threads = this.threads.slice(-THREADS_KEPT); this.messages = this.messages.filter((entry) => entry.thread === null || this.threads.some((thread) => thread.id === entry.thread)); }
    this.saving = this.saving.catch(() => {}).then(() => writeJsonAtomic(this.path, { schema_version: "1.0.0", seq: this.seq, threads: this.threads, messages: this.messages }));
    await this.saving;
  }

  async add(message) {
    if (message.thread && !this.threads.some((entry) => entry.id === message.thread)) throw failure(t("esa conversación ya no está en la página"), { gone: true, permanent: true });
    this.seq += 1;
    const added = { id: `m${this.seq}`, seq: this.seq, at: new Date().toISOString(), ...message };
    this.messages.push(added);
    if (message.from === "nilo") this.drafts.delete(message.thread);
    await this.changed();
    return added;
  }

  async edit(id, change) {
    const message = this.messages.find((entry) => entry.id === id);
    if (!message) return;
    this.seq += 1;
    Object.assign(message, change, { seq: this.seq });
    await this.changed();
  }

  async drop(id) { this.messages = this.messages.filter((entry) => entry.id !== id); await this.changed(); }

  /** Una conversación nueva se lleva lo último que él escribió fuera de todas: es lo que la abrió. */
  async thread(title) {
    this.seq += 1;
    const thread = { id: `c${this.seq}`, title: title.slice(0, TITLE_CHARS), at: new Date().toISOString(), seq: this.seq };
    this.threads.push(thread);
    const opener = this.messages.at(-1);
    if (opener?.from === "owner" && opener.thread === null) Object.assign(opener, { thread: thread.id, seq: this.seq });
    await this.changed();
    return thread;
  }

  draft(thread, text) { this.drafts.set(thread, { text, until: Date.now() + DRAFT_MS }); for (const wake of this.waiting) wake(); }

  working() {
    for (const [thread, { until }] of this.drafts) if (until < Date.now()) this.drafts.delete(thread);
    return [...this.drafts].map(([thread, { text }]) => ({ thread, html: renderMessage(text) }));
  }

  /** Lo que cambió después de `after`; si no hay nada, espera hasta `waitMs` a que lo haya. */
  async since(after, seen, waitMs, signal) {
    const mark = () => createHash("sha256").update(JSON.stringify(this.working())).digest("hex").slice(0, 12);
    if (this.seq === after && mark() === seen) {
      await new Promise((done) => {
        const end = () => { clearTimeout(timer); this.waiting.delete(end); signal.removeEventListener("abort", end); done(); };
        const timer = setTimeout(end, waitMs);
        this.waiting.add(end);
        signal.addEventListener("abort", end, { once: true });
      });
    }
    // Un número mayor que el de aquí es de otra conexión: se manda todo otra vez.
    const from = after > this.seq ? 0 : after;
    return { seq: this.seq, seen: mark(), all: from === 0, threads: this.threads.map(({ id, title, at }) => ({ id, title, at })), working: this.working(),
      messages: this.messages.filter((message) => message.seq > from).map(({ id, from: who, thread, text, options, images, at }) => ({ id, from: who, thread, at, html: renderMessage(text), ...(options ? { options } : {}), ...(images ? { images } : {}) })) };
  }
}

export function createWebchat({ waitMs = WAIT_MS, port: preferred = PORT } = {}) {
  /** Los dos lados del canal, lo que manda y lo que recibe, corren en quien escucha y comparten lo hablado. */
  const boards = new Map();
  const boardOf = (place) => { if (!boards.has(place)) boards.set(place, Board.open(place)); return boards.get(place); };
  const invite = async (data, env) => {
    const { code } = await issueCode(PAGE, { env });
    const plain = code.replace(/\D/g, "");
    return { code: plain, link: `${data.address}/#${plain}` };
  };

  return Object.freeze({
    id: "webchat",
    get name() { return t("Chat web"); },
    needs: t("necesita un acceso seguro tuyo delante: un túnel o una red privada"),
    intro: [{ list: [t("Es una página que sirve Nilo y se abre en el navegador de tu celular, sin otra app."),
      t`Nilo sólo escucha dentro de este equipo, en http://127.0.0.1:${preferred}. Para llegar desde fuera, pon tú delante algo que compruebe quién entra: por ejemplo, un túnel de Cloudflare con Access, o Tailscale.`,
      t("Nunca abras ese puerto a internet: quien entrara podría hacer cambios en tus proyectos.")] },
    { text: t("Los avisos sólo se ven con la página abierta. Lo que hables se queda en este equipo."), color: "dim" }],
    fields: [{ key: "address", label: t("Dirección con la que entrarás desde el celular"), problem: addressProblem }],
    capabilities: Object.freeze({ inbound: "push", threads: true, buttons: 8, edit: true, reactions: false, images: true, max_text: 30_000, every_ms: 0, progress_ms: 1_000, refresh_ms: 20_000, window_hours: null }),

    async connect({ data, ui, env }) {
      const port = await freePort(preferred);
      const url = new URL(data.address);
      // Sin nada delante, en este mismo equipo, la dirección es la de la puerta.
      if (LOCAL.test(url.hostname) && !url.port) url.port = String(port);
      ui.say([t`Nilo escucha en http://127.0.0.1:${port}. Haz que ${url.origin} llegue ahí antes de seguir.`]);
      return { address: url.origin, port, place: join(chatPaths(env).home, "webchat") };
    },

    async check({ data, env }) {
      const { code } = await invite(data, env);
      return { identity: new URL(data.address).host, code, link: (own) => `${data.address}/#${own}` };
    },

    /** Volver a conectarlo: autorizar otro navegador, o quitar uno. */
    async manage({ data, ui, env }) {
      const browsers = await listBrowsers(PAGE, { env });
      const chosen = browsers.length ? await choose(ui, t("Esta página ya está conectada. ¿Qué hacemos?"), [["add", t("Autorizar otro navegador")], ...browsers.map((entry) => [entry.id, t`Quitar ${entry.name}, autorizado el ${entry.paired_at.slice(0, 10)}`])]) : "add";
      if (chosen !== "add") { await revokeBrowsers(PAGE, chosen, { env }); return { browsers: browsers.length - 1, removed: browsers.find((entry) => entry.id === chosen).name }; }
      return { browsers: browsers.length, ...await invite(data, env) };
    },

    door({ data, env, arrive, contact, pairing }) {
      const secure = data.address.startsWith("https:");
      const origins = new Set([data.address, `http://127.0.0.1:${data.port}`, `http://localhost:${data.port}`]);
      const cookie = (value, days) => ({ "Set-Cookie": `${COOKIE}=${value}; Path=${API}; HttpOnly; SameSite=Strict;${secure ? " Secure;" : ""} Max-Age=${days * 86_400}` });
      const event = (change) => ({ at: new Date().toISOString(), sender: { id: OWNER, name: null }, chat: PAGE, direct: true, thread: null, ...change });
      const threadOf = (board, value) => { if (value === null || value === undefined) return null; if (!board.threads.some((entry) => entry.id === value)) throw httpFailure(409, "CHAT-THREAD-GONE", t("Esa conversación ya no está.")); return value; };
      const keyOf = (value) => { if (!/^[\w-]{8,64}$/.test(value ?? "")) throw httpFailure(400, "CHAT-MESSAGE-INVALID", t("Falta la clave del mensaje.")); return `w-${value}`; };

      const actions = {
        async state({ after, seen }, signal) { contact(); return (await boardOf(data.place)).since(Number.isInteger(after) ? after : 0, typeof seen === "string" ? seen : "", waitMs, signal); },
        async say({ key, thread, text, images = [] }) {
          const said = typeof text === "string" ? text.trim() : "";
          if (said.length > TEXT_CHARS) throw httpFailure(413, "CHAT-MESSAGE-TOO-LONG", t("Es demasiado largo: pártelo en varios."));
          if (!Array.isArray(images) || images.length > IMAGES) throw httpFailure(400, "CHAT-MESSAGE-INVALID", t`Manda ${IMAGES} imágenes como mucho.`);
          if (!said && !images.length) throw httpFailure(400, "CHAT-MESSAGE-INVALID", t("Escribe algo."));
          const board = await boardOf(data.place);
          const own = keyOf(key);
          const where = threadOf(board, thread);
          const files = [];
          for (const image of images) {
            const bytes = Buffer.from(String(image?.data ?? ""), "base64");
            if (!bytes.length || bytes.length > IMAGE_BYTES) throw httpFailure(413, "CHAT-IMAGE-TOO-BIG", t("Cada imagen puede ocupar hasta 10 MB."));
            const file = randomBytes(12).toString("hex");
            await mkdir(join(data.place, "images"), { recursive: true, mode: 0o700 });
            await writeFile(join(data.place, "images", file), bytes, { mode: 0o600 });
            files.push({ file, type: String(image.type ?? "") });
          }
          // Se ve antes de atenderlo, en su sitio; si no se pudo atender, no se dijo.
          const shown = await board.add({ from: "owner", thread: where, text: said, ...(files.length ? { images: files.length } : {}) });
          try { await arrive([event({ key: own, thread: where, text: said, ...(files.length ? { images: files } : {}) })]); } catch (error) { await board.drop(shown.id); throw error; }
          return { thread: board.messages.find((entry) => entry.id === shown.id)?.thread ?? null };
        },
        async press({ key, value, thread }) {
          const board = await boardOf(data.place);
          await arrive([event({ key: keyOf(key), thread: threadOf(board, thread), pressed: String(value ?? "") })]);
          return {};
        },
      };

      return async (request, response, url) => {
        if (request.method === "GET" && FILES[url.pathname]) {
          const [type, content] = FILES[url.pathname];
          return answer(response, 200, Buffer.from(await content()), { "Content-Type": type });
        }
        if (request.method !== "POST" || !url.pathname.startsWith(API)) throw httpFailure(404, "CHAT-NOT-FOUND", t("Aquí no hay nada."));
        if (!origins.has(request.headers.origin)) throw httpFailure(403, "CHAT-ORIGIN-REJECTED", t("Esa petición no salió de esta página."));
        const name = url.pathname.slice(API.length);
        if (name === "pair") {
          const { code } = await jsonBody(request, SMALL_BODY);
          const browser = browserName(request.headers["user-agent"]);
          let paired;
          try { paired = await pairBrowser(PAGE, { code, name: browser, order: ORDER, env }); } catch (error) { throw httpFailure(401, "CHAT-CODE-INVALID", error.message.replace(/^[A-Z-]+: /, "")); }
          if (pairing) await arrive([event({ key: `pair-${paired.id}`, sender: { id: OWNER, name: t`quien usa ${browser}` }, text: String(code) })]);
          return answer(response, 200, { key: paired.key }, cookie(paired.cookie, BROWSER_DAYS));
        }
        // Antes de leer nada de lo que manda: quien no está autorizado no ocupa sitio.
        const browser = await pairedBrowser(PAGE, { cookie: cookieOf(request, COOKIE), key: request.headers["x-nilo-key"] }, { env });
        if (!browser) throw httpFailure(401, "CHAT-BROWSER-NOT-ALLOWED", t`Este navegador no está autorizado. En ese equipo: ${ORDER}`);
        if (name === "forget") { await revokeBrowsers(PAGE, browser.id, { env }); return answer(response, 200, {}, cookie("", 0)); }
        if (!Object.hasOwn(actions, name)) throw httpFailure(404, "CHAT-NOT-FOUND", t("Aquí no hay nada."));
        // Conectando aún no hay nadie que atienda: la página espera.
        if (pairing) return answer(response, 503, { error: { code: "CHAT-STARTING", message: t("Nilo está arrancando.") } });
        const input = await jsonBody(request, name === "say" ? BODY_BYTES : SMALL_BODY);
        const left = new AbortController();
        response.once("close", () => left.abort());
        return answer(response, 200, await actions[name](input, left.signal));
      };
    },

    send: async ({ data, to, text }) => ({ id: (await (await boardOf(data.place)).add({ from: "nilo", thread: to.thread, text })).id }),
    ask: async ({ data, to, text, options }) => ({ id: (await (await boardOf(data.place)).add({ from: "nilo", thread: to.thread, text, options })).id }),
    edit: async ({ data, id, text }) => (await boardOf(data.place)).edit(id, { text, options: null }),
    draft: async ({ data, to, text }) => { (await boardOf(data.place)).draft(to.thread, text); },
    thread: async ({ data, title }) => ({ id: (await (await boardOf(data.place)).thread(title)).id }),

    /** La imagen se copia a la conversación: aquí ya no hace falta. */
    async image({ data, image }) {
      const path = join(data.place, "images", image.file);
      const bytes = await readFile(path);
      await rm(path, { force: true });
      return { bytes, type: image.type };
    },

    async revoke({ data, env }) {
      await revokeBrowsers(PAGE, null, { env });
      if (data?.place) { boards.delete(data.place); await rm(data.place, { recursive: true, force: true }); }
      return { note: t("Quita también lo que pusiste delante, si era sólo para esto.") };
    },
  });
}

export const webchat = createWebchat();
