import { createHash } from "node:crypto";
import { shareAndCheckAccounts } from "#agents/agent-accounts";
import { activateAutonomy, deactivateAutonomy } from "#autonomy/activation";
import { useAccount } from "#autonomy/accounts";
import { setInspection } from "#autonomy/autonomy";
import { UNATTENDED_ENV, parseAccount } from "#autonomy/machine";
import { setResume } from "#autonomy/resume-store";
import { plainReason } from "#core/dialog";
import { disconnectChannel } from "#chat/connect";
import { ConnectSession } from "#chat/connect-session";
import { configureNotices } from "#chat/notices";
import { configureChatProject } from "#chat/projects";
import { answerHumanGate } from "#work/human-gate";
import { pauseStreams, resumeStream } from "#work/stream-pause";
import { BROWSER_DAYS, pairBrowser, pairedBrowser, revokeBrowsers } from "#view/browsers";
import { ownerSettings } from "#view/settings";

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
/** Lo que se espera, al cerrar la página, a que el canal que se estaba conectando anule lo suyo. */
const CLOSE_MS = 3_000;

const refused = (status, code, message) => Object.assign(new Error(message), { status, code });
const required = (value, what) => {
  if (typeof value !== "string" || !value.trim()) throw refused(400, "VIEW-ACTION-INVALID", `Falta ${what}.`);
  return value;
};

const choice = (value, what) => {
  if (typeof value !== "boolean") throw refused(400, "VIEW-ACTION-INVALID", `Falta decir ${what}.`);
  return value;
};
const names = (value, what) => {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || !entry.trim())) throw refused(400, "VIEW-ACTION-INVALID", `Falta ${what}.`);
  return value;
};

/** La conexión que se está haciendo en esta página; otra que ya no es la suya no contesta por ella. */
function connecting(chat, session) {
  if (!chat.session || chat.session.id !== session) throw refused(409, "VIEW-CONNECT-GONE", "Esa conexión se dejó a medias y no se guardó nada: empieza otra vez.");
  return chat.session;
}

/**
 * Cada una con los datos que manda la página, nunca una ruta: actúan en el
 * proyecto que la sirve. `preview` no cambia nada: dice lo que pasaría, para
 * leerlo antes de confirmar. Publicar no está: se empieza por lo que se deshace
 * con otro clic.
 */
export const ACTIONS = Object.freeze({
  /** Cómo está lo que se decide en «Ajustes» (IW4, 1.8.0). No cambia nada; se pide por aquí porque habla de la máquina, no sólo del proyecto. */
  settings: async ({ root, env, chat }) => ({ ...await ownerSettings(root, { env, ...chat.settings }), connecting: chat.session?.working ? chat.session.state() : null }),
  "stream:pause": ({ root, env }, { stream }) => pauseStreams({ project: root, streams: [required(stream, "qué pausar")], env }),
  "stream:resume": ({ root, env }, { stream }) => resumeStream({ project: root, stream: required(stream, "qué retomar"), env }),
  "autonomy:on": ({ root, env }, { initiatives, preview }) => activateAutonomy({ project: root, initiatives: names(initiatives, "elegir en qué trabaja"), dryRun: preview === true, env }),
  "autonomy:off": ({ root, env }) => deactivateAutonomy({ project: root, env }),
  "autonomy:inspect": ({ root, env }, { on }) => setInspection({ project: root, enabled: choice(on, "si se enciende o se apaga"), env }),
  resume: ({ root, env, system }, { on }) => setResume({ project: root, enabled: choice(on, "si se enciende o se apaga"), env, ...system }),
  /**
   * Conectar el chat paso a paso (CV1, 1.8.0): el mismo recorrido que `nilo chat:connect`,
   * que aquí espera a la página. Lo que se contesta va en el cuerpo y no se devuelve.
   */
  "chat:connect": ({ root, env, chat }, { channel }) => {
    required(channel, "por dónde quieres hablar");
    if (chat.session?.working) throw refused(409, "VIEW-CONNECT-BUSY", "Ya estás conectando el chat en esta página: termina o cancela antes.");
    chat.session = new ConnectSession({ ...chat.connect, channel, project: root, env });
    return chat.session.state();
  },
  "chat:connecting": ({ chat }, { session }) => connecting(chat, session).state(),
  "chat:answer": ({ chat }, { session, turn, value }) => {
    if (typeof value !== "boolean" && typeof value !== "string") throw refused(400, "VIEW-ACTION-INVALID", "Falta tu respuesta.");
    return connecting(chat, session).answer({ turn, value });
  },
  "chat:cancel": ({ chat }, { session }) => { connecting(chat, session).cancel(); chat.session = null; return { cancelled: true }; },
  "chat:disconnect": ({ env, chat }, { channel }) => disconnectChannel({ ...chat.disconnect, channel: required(channel, "qué desconectar"), env }),
  "chat:project": ({ root, env }, { open }) => configureChatProject({ project: root, open: choice(open, "si se abre o se cierra"), env }),
  "chat:notify": ({ env }, { only, brief }) => configureNotices({ only: names(only, "elegir los avisos"), brief: choice(brief, "si van resumidos"), env }),
  "account:use": ({ root, env }, { account, everywhere, preview }) => {
    const { provider, name } = parseAccount(required(account, "la cuenta"));
    return useAccount({ name, provider, project: choice(everywhere, "dónde se usa") ? undefined : root, dryRun: preview === true, env });
  },
  "account:share": ({ root, env }, { accounts, preview }) => shareAndCheckAccounts({ names: names(accounts, "elegir las cuentas"), off: accounts.length === 0, project: root, dryRun: preview === true, env }),
  /** Contestar una pregunta del Human-Gate: una opción, varias o texto propio, como `human-gate:answer` y `nilo top`. */
  "gate:answer": async ({ root, browser }, { initiative, question, choice, other, note }) => {
    if (other === undefined && !(typeof choice === "string" || Array.isArray(choice) && choice.length && choice.every((entry) => typeof entry === "string"))) {
      throw refused(400, "VIEW-ACTION-INVALID", "Elige una opción o escribe tu respuesta.");
    }
    return answerHumanGate({ project: root, initiative: required(initiative, "la initiative"), questionId: required(question, "la pregunta"),
      ...(other === undefined ? { choice } : { other: required(other, "tu respuesta") }), note, via: "view", from: { browser: browser.id } });
  },
});
/** Las que sólo miran: el estado no cambió por pedirlas. */
const READ_ONLY = new Set(["settings", "chat:connecting"]);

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

export const isAction = (url) => url.pathname.startsWith(PREFIX);

/**
 * Atiende lo que se pide bajo `/api/act/`: `status`, `pair` y `forget` son del
 * navegador; lo demás, una acción de la lista. `send(status, valor, cabeceras)`
 * responde y `changed()` avisa de que el estado pudo cambiar. `close()`, al cerrar
 * la página, cancela lo que estuviera a medias.
 */
export function actionHandler(root, { env = process.env, changed = () => {}, system = {} } = {}) {
  // Quien decide es el navegador que autorizó una persona, no el programa que dejó la página abierta: su marca no cuenta.
  const { [UNATTENDED_ENV]: _unattended, NILO_EXTERNAL_RUN: _run, ...owner } = env;
  const { chat = {}, ...machine } = system;
  const talking = { ...chat, session: null };
  const handler = async (request, url, send) => {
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
      const result = await ACTIONS[name]({ root, browser, env: owner, system: machine, chat: talking }, input);
      if (!READ_ONLY.has(name) && input.preview !== true) changed();
      return send(200, { ok: true, result });
    } catch (error) {
      const code = error.code ?? /^([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+):/.exec(error.message)?.[1] ?? "VIEW-ACTION-FAILED";
      return send(error.status ?? (code === "VIEW-CODE-INVALID" ? 401 : 409), { error: { code, message: plainReason(error.message) } });
    }
  };
  return Object.assign(handler, { close: async () => { await Promise.race([talking.session?.cancel(), new Promise((done) => { setTimeout(done, CLOSE_MS).unref(); })]); } });
}
