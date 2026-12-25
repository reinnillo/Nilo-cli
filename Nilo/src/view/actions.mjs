import { createHash } from "node:crypto";
import { answerHumanGate } from "#work/human-gate";
import { BROWSER_DAYS, pairBrowser, pairedBrowser, revokeBrowsers } from "#view/browsers";

/**
 * Lo que la página puede hacer, además de enseñar (IW1, 1.8.0). Es una lista
 * cerrada: cada acción valida sus datos y llama a la misma función que su
 * comando, así que no hay una segunda vía de cambiar nada ni forma de mandar una
 * orden libre.
 *
 * Toda escritura entra por aquí y sólo así: `POST` con JSON, desde la propia
 * página (`Origin`), y con un navegador que el propietario autorizó
 * (`#view/browsers`). Lo que falle no cambia ningún fichero y dice por qué en
 * palabras simples.
 */

const PREFIX = "/api/act/";
const MAX_BODY = 64 * 1024;
const KEY_HEADER = "x-nilo-key";

const refused = (status, code, message) => Object.assign(new Error(message), { status, code });
const required = (value, what) => {
  if (typeof value !== "string" || !value.trim()) throw refused(400, "VIEW-ACTION-INVALID", `Falta ${what}.`);
  return value;
};

export const ACTIONS = Object.freeze({
  /** Contestar una pregunta del Human-Gate: una opción, varias o texto propio, como `human-gate:answer` y `nilo top`. */
  "gate:answer": async ({ root, browser }, { initiative, question, choice, other, note }) => {
    if (other === undefined && !(typeof choice === "string" || Array.isArray(choice) && choice.length && choice.every((entry) => typeof entry === "string"))) {
      throw refused(400, "VIEW-ACTION-INVALID", "Elige una opción o escribe tu respuesta.");
    }
    return answerHumanGate({ project: root, initiative: required(initiative, "la initiative"), questionId: required(question, "la pregunta"),
      ...(other === undefined ? { choice } : { other: required(other, "tu respuesta") }), note, via: "view", from: { browser: browser.id } });
  },
});

/** La cookie de la página de un proyecto: cada uno la suya, y sólo viaja a lo que actúa. */
const cookieName = (root) => `nilo_${createHash("sha256").update(root).digest("hex").slice(0, 10)}`;
const cookieHeader = (root, value, days) => `${cookieName(root)}=${value}; Path=${PREFIX}; HttpOnly; SameSite=Strict; Max-Age=${days * 86_400}`;

function cookieOf(request, name) {
  for (const part of String(request.headers.cookie ?? "").split(";")) {
    const [key, value] = part.trim().split("=");
    if (key === name) return value;
  }
  return null;
}

async function jsonBody(request) {
  if (!/^application\/json\b/i.test(request.headers["content-type"] ?? "")) throw refused(415, "VIEW-ACTION-FORMAT", "Una acción se manda como JSON.");
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) throw refused(413, "VIEW-ACTION-TOO-BIG", "Lo que mandas es demasiado largo.");
    chunks.push(chunk);
  }
  let value;
  try { value = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { value = null; }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw refused(400, "VIEW-ACTION-FORMAT", "Una acción se manda como JSON.");
  return value;
}

/** Cómo se llama ese navegador en la lista de autorizados. */
export function browserName(agent = "") {
  const browser = [["Edg/", "Edge"], ["OPR/", "Opera"], ["Firefox/", "Firefox"], ["Chrome/", "Chrome"], ["Safari/", "Safari"]].find(([mark]) => agent.includes(mark))?.[1] ?? "Navegador";
  const system = [["Windows", "Windows"], ["Android", "Android"], ["iPhone", "iPhone"], ["iPad", "iPad"], ["Mac OS", "Mac"], ["Linux", "Linux"]].find(([mark]) => agent.includes(mark))?.[1];
  return system ? `${browser} en ${system}` : browser;
}

/** El motivo, sin el código con que lo guardan los registros. */
const plain = (message) => { const text = String(message).replace(/^[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+: /, ""); return text.charAt(0).toUpperCase() + text.slice(1); };

export const isAction = (url) => url.pathname.startsWith(PREFIX);

/**
 * Atiende lo que se pide bajo `/api/act/`: `status`, `pair` y `forget` son del
 * navegador; lo demás, una acción de la lista. `send(status, valor, cabeceras)`
 * responde y `changed()` avisa de que el estado pudo cambiar.
 */
export function actionHandler(root, { env = process.env, changed = () => {} } = {}) {
  return async (request, url, send) => {
    try {
      if (request.method !== "POST") throw refused(405, "VIEW-ACTION-FORMAT", "Una acción se manda con POST.");
      // Otra página, aunque sea de este equipo, tiene otro origen; quien no es un navegador no lo manda.
      if (request.headers.origin !== `http://${request.headers.host}`) throw refused(403, "VIEW-ORIGIN-REJECTED", "Esa petición no salió de esta página.");
      const input = await jsonBody(request);
      const name = url.pathname.slice(PREFIX.length);
      if (name === "pair") {
        const paired = await pairBrowser(root, { code: input.code, name: browserName(request.headers["user-agent"]), port: request.socket.localPort, env });
        return send(200, { ok: true, key: paired.key }, { "Set-Cookie": cookieHeader(root, paired.cookie, BROWSER_DAYS) });
      }
      const browser = await pairedBrowser(root, { cookie: cookieOf(request, cookieName(root)), key: request.headers[KEY_HEADER] }, { env });
      if (name === "status") return send(200, { ok: true, authorized: Boolean(browser), name: browser?.name ?? null });
      if (!browser) throw refused(401, "VIEW-BROWSER-NOT-ALLOWED", "Este navegador no está autorizado para actuar. Autorízalo con el código que da nilo view:allow en tu terminal.");
      if (name === "forget") {
        await revokeBrowsers(root, browser.id, { env });
        return send(200, { ok: true }, { "Set-Cookie": cookieHeader(root, "", 0) });
      }
      if (!Object.hasOwn(ACTIONS, name)) throw refused(404, "VIEW-ACTION-UNKNOWN", "La página no puede hacer eso.");
      const result = await ACTIONS[name]({ root, browser, env }, input);
      changed();
      return send(200, { ok: true, result });
    } catch (error) {
      const code = error.code ?? /^([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+):/.exec(error.message)?.[1] ?? "VIEW-ACTION-FAILED";
      return send(error.status ?? (code === "VIEW-CODE-INVALID" ? 401 : 409), { error: { code, message: plain(error.message) } });
    }
  };
}
