import { createHash } from "node:crypto";
import { assertAttending, confirm } from "#core/dialog";
import { t } from "#core/texts";

/**
 * El chat de Nextcloud, Talk (NC1, 1.7.5). Nilo entra como un usuario más, con una
 * contraseña de aplicación que Nextcloud crea sólo para él, y lee una sola sala: la
 * conversación directa con el propietario. El contrato está en `#chat/channels`.
 *
 * Contrastado con Talk 23 (`nextcloud/spreed`, rama stable33): la espera es de 30
 * segundos como mucho aunque la documentación diga 60, y las reacciones llegan por ella
 * como un mensaje de sistema con aquel al que responden. Talk no dice si un mensaje es
 * reenviado.
 */
const POLL_SECONDS = 30;
const ANSWER_MS = 30_000;
const LOGIN_MS = 15 * 60_000;
const IMAGE_BYTES = 20 * 1024 * 1024;
const QUOTE_CHARS = 500;

const failure = (message, extra = {}) => Object.assign(new Error(message), extra);
const pause = (ms) => new Promise((done) => { setTimeout(done, ms); });

export function createNextcloud({ secure = true, loginEveryMs = 2_000, roomsEveryMs = 3_000 } = {}) {
  /** Por qué no vale una dirección, o null. Sin `https` la contraseña y lo hablado irían a la vista. */
  const addressProblem = (value) => {
    let url;
    try { url = new URL(value); } catch { return t("tiene que ser una dirección como https://nube.ejemplo.com"); }
    if (secure && url.protocol !== "https:") return t("tiene que empezar por https://: sin eso, la contraseña y lo que hables irían a la vista");
    return url.username || url.search || url.hash ? t("escribe sólo la dirección de tu Nextcloud, sin usuario ni nada detrás") : null;
  };
  const clean = (value) => value.replace(/\/(?:index\.php.*)?$/, "").replace(/\/+$/, "");

  const request = async (url, { method = "GET", data = null, body, headers = {}, signal, waitMs = ANSWER_MS } = {}) => {
    const late = AbortSignal.timeout(waitMs);
    try {
      return await fetch(url, { method, redirect: "manual", signal: signal ? AbortSignal.any([signal, late]) : late, ...(body === undefined ? {} : { body }),
        headers: { accept: "application/json", "ocs-apirequest": "true", "user-agent": "Nilo", ...(data ? { authorization: `Basic ${Buffer.from(`${data.login}:${data.password}`).toString("base64")}` } : {}), ...headers } });
    } catch (error) {
      const code = error.cause?.code ?? "";
      if (/CERT|SIGNATURE|TLS/.test(code)) throw failure(t`el certificado de tu Nextcloud no es válido (${code}) y no me conecto así`, { again: true });
      throw failure(late.aborted ? t("Nextcloud no contestó a tiempo") : t`sin conexión con Nextcloud${code ? ` (${code})` : ""}`);
    }
  };
  const refusal = (response, detail) => {
    const { status } = response;
    if (status >= 300 && status < 400) return failure(t`esa dirección lleva a otra (${response.headers.get("location") ?? t("sin decir cuál")}): usa la definitiva`, { again: true });
    if (status === 401) return failure(t("Nextcloud ya no acepta la contraseña de Nilo: alguien la anuló. Vuelve a conectarlo: nilo chat:disconnect y nilo chat:connect"), { revoked: true, retryAfterMs: 60_000 });
    if (status === 429 || status === 503) return failure(status === 429 ? t("Nextcloud pide ir más despacio") : t("Nextcloud está en mantenimiento"), { retryAfterMs: (Number(response.headers.get("retry-after")) || 30) * 1000 });
    if (status === 404 && detail === "thread") return failure(t("ese hilo ya no existe"), { gone: true, permanent: true });
    return failure(t`Nextcloud contestó ${status}${detail ? ` (${detail})` : ""}`, { permanent: status >= 400 && status < 500 && status !== 404 && status !== 403, status });
  };
  /** Una llamada a la API: sus datos y sus cabeceras; `null` si no hay nada nuevo. */
  const call = async (data, method, path, { params, body, signal, waitMs } = {}) => {
    const query = params ? `?${new URLSearchParams(params)}` : "";
    const response = await request(`${data.server}/ocs/v2.php${path}${query}`, { method, data, signal, waitMs, ...(body ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) });
    if (response.status === 304) return { data: null, headers: response.headers };
    const answer = await response.json().catch(() => null);
    if (!response.ok) throw refusal(response, answer?.ocs?.data?.error);
    if (!answer?.ocs) throw failure(t("eso no contesta como un Nextcloud: revisa la dirección"), { again: true });
    return { data: answer.ocs.data, headers: response.headers };
  };
  const chat = (room) => `/apps/spreed/api/v1/chat/${room}`;

  /** Un mensaje de Talk como lo entiende Nilo, o null si no es para él: los suyos y los avisos del sistema. */
  const eventOf = (data, message, direct) => {
    if (message.actorType === "users" && message.actorId === data.user) return null;
    const person = message.actorType === "users";
    const event = { key: `n${message.id}`, at: new Date(message.timestamp * 1000).toISOString(), sender: { id: person ? message.actorId : `${message.actorType}/${message.actorId}`, name: message.actorDisplayName || message.actorId },
      // Un invitado, un bot o alguien de otro servidor no es el propietario aunque se llame igual.
      chat: message.token, direct: direct && person, thread: message.isThread ? String(message.threadId) : null };
    if (message.systemMessage === "reaction") {
      const yes = message.message.startsWith("👍");
      return yes || message.message.startsWith("👎") ? { ...event, reaction: { message: message.parent?.id, yes } } : null;
    }
    if (message.systemMessage || message.messageType === "comment_deleted" || message.messageType === "command") return null;
    const parameters = Array.isArray(message.messageParameters) ? {} : message.messageParameters ?? {};
    const files = Object.values(parameters).filter((parameter) => parameter.type === "file");
    const text = String(message.message).replace(/\{([\w-]+)\}/g, (whole, key) => (parameters[key]?.type === "file" ? "" : parameters[key]?.name ?? whole)).trim();
    const images = files.filter((file) => /^image\//.test(file.mimetype ?? "")).map((file) => ({ path: file.path, type: file.mimetype, size: Number(file.size) || 0 }));
    // Lo que cita al contestar, menos el mensaje que abre el hilo, que va en todos.
    const parent = message.parent && !message.parent.deleted && message.parent.id !== message.threadId ? String(message.parent.message ?? "").slice(0, QUOTE_CHARS) : "";
    return { ...event, text: (parent && text ? `> ${parent.replaceAll("\n", "\n> ")}\n\n` : "") + text, ...(images.length ? { images } : {}),
      ...(files.length > images.length ? { unsupported: message.messageType === "voice-message" ? t("notas de voz") : t("ese tipo de archivo") } : {}) };
  };

  /** Antes de emparejar no se sabe qué sala es: se miran las directas que tengan algo nuevo. */
  const lookAround = async (data, seen, signal) => {
    const { data: rooms } = await call(data, "GET", "/apps/spreed/api/v4/room", { params: { noStatusUpdate: 1 }, signal });
    const direct = rooms.filter((room) => room.type === 1 && room.lastMessage?.id && room.lastMessage.id !== seen[room.token]);
    const events = [];
    for (const room of direct) {
      const { data: messages } = await call(data, "GET", chat(room.token), { params: { lookIntoFuture: 0, limit: 20, setReadMarker: 0, noStatusUpdate: 1 }, signal });
      seen[room.token] = Math.max(room.lastMessage.id, ...(messages ?? []).map((message) => message.id));
      events.push(...(messages ?? []).toReversed().map((message) => eventOf(data, message, true)).filter(Boolean));
    }
    if (!events.length) await pause(roomsEveryMs);
    return { events, cursor: { rooms: seen } };
  };

  return Object.freeze({
    id: "nextcloud",
    name: "Nextcloud",
    intro: [{ list: [t("En tu Nextcloud, crea un usuario para Nilo (Cuentas → Cuenta nueva). No uses el tuyo: no habría quién te escribiera."),
      t("Ese usuario tiene que poder usar Talk, la aplicación de chat."), t("Nilo te dará un enlace: ábrelo y entra con ese usuario, no con el tuyo.")] },
    { text: t("Lo que hables se queda en tu servidor. Mientras escucha, Nilo ocupa uno de sus procesos: en un Nextcloud muy pequeño se puede notar."), color: "dim" }],
    fields: [{ key: "server", label: t("Dirección de tu Nextcloud"), problem: addressProblem }],
    capabilities: Object.freeze({ inbound: "poll", threads: true, buttons: 0, edit: true, reactions: true, images: true, max_text: 30_000, every_ms: 500, progress_ms: 4_000, window_hours: null }),

    /** Entrar sin escribir la contraseña del usuario: Nextcloud crea una sólo para Nilo (Login Flow v2). */
    async connect({ data, ui }) {
      const server = clean(data.server);
      const response = await request(`${server}/index.php/login/v2`, { method: "POST" });
      if (!response.ok) throw response.status < 400 || response.status === 429 ? refusal(response) : failure(t("esa dirección no contesta como un Nextcloud: revísala"), { again: true });
      const flow = await response.json().catch(() => null);
      // La clave de espera sólo se manda al servidor que él escribió, aunque la respuesta diga otro.
      const own = (value) => { const url = new URL(value); const mine = new URL(server); if (url.hostname !== mine.hostname) throw failure(t`tu Nextcloud dice que está en ${url.hostname}: usa esa dirección`, { again: true }); url.protocol = mine.protocol; url.port = mine.port; return url.href; };
      if (!flow?.poll?.token || !flow.login) throw failure(t("esa dirección no contesta como un Nextcloud: revísala"), { again: true });
      const endpoint = own(flow.poll.endpoint);
      ui.say([t("Abre este enlace en un navegador y entra con el usuario de Nilo. Si ya estás dentro con el tuyo, ábrelo en una ventana privada:")]);
      ui.print(`  ${own(flow.login)}`);
      const limit = Date.now() + LOGIN_MS;
      while (Date.now() < limit) {
        await pause(loginEveryMs);
        assertAttending(ui.signal);
        const answer = await request(endpoint, { method: "POST", body: new URLSearchParams({ token: flow.poll.token }) });
        if (answer.status === 404) continue;
        if (!answer.ok) throw refusal(answer);
        const { loginName, appPassword } = await answer.json();
        const entered = { server, login: loginName, password: appPassword };
        const { data: me } = await call(entered, "GET", "/cloud/user");
        const signed = { ...entered, user: me.id };
        // Desde aquí la llave ya existe: si no es ese usuario, o lo deja a medias, se anula.
        const his = await confirm(ui, t`Nilo entrará como «${me["display-name"] ?? me.displayname ?? me.id}». ¿Es el usuario que creaste para él?`).catch(async (error) => { await this.revoke({ data: signed }).catch(() => {}); throw error; });
        if (!his) {
          await this.revoke({ data: signed });
          throw failure(t("Entonces repite: abre el enlace nuevo en una ventana privada y entra con el usuario de Nilo"), { again: true });
        }
        return signed;
      }
      throw failure(t("nadie entró con ese enlace en 15 minutos. Repite nilo chat:connect"));
    },

    async check({ data }) {
      const { data: found } = await call(data, "GET", "/cloud/capabilities");
      const talk = found.capabilities?.spreed;
      if (!talk) throw failure(t("ese usuario no puede usar Talk: actívalo en tu Nextcloud, o dale permiso"));
      const has = (feature) => (talk.features ?? []).includes(feature);
      const threads = has("threads");
      return { identity: t`${data.user} en ${new URL(data.server).host}`, secret: ["password"],
        capabilities: { threads, reactions: has("reactions"), edit: has("edit-messages"), max_text: Math.min(30_000, talk.config?.chat?.["max-length"] ?? 1000) },
        notes: [t("Escríbeselo en Talk, en una conversación directa con ese usuario."), ...(threads ? [] : [t("Tu Talk es anterior a los hilos: tendrás una conversación activa y /nueva para empezar otra.")])] };
    },

    /** La sala que se lee desde ahora: la directa en que se emparejó. */
    ready: async ({ owner }) => ({ data: { room: owner.chat } }),

    async receive({ data, cursor, signal }) {
      if (!data.room) return lookAround(data, { ...cursor?.rooms }, signal);
      const last = typeof cursor === "number" ? cursor : cursor?.rooms?.[data.room];
      if (last === undefined) {
        const { data: newest } = await call(data, "GET", chat(data.room), { params: { lookIntoFuture: 0, limit: 1, setReadMarker: 0, noStatusUpdate: 1 }, signal });
        return { events: [], cursor: newest?.[0]?.id ?? 0 };
      }
      const { data: messages, headers } = await call(data, "GET", chat(data.room), { signal, waitMs: (POLL_SECONDS + 15) * 1000,
        params: { lookIntoFuture: 1, timeout: POLL_SECONDS, lastKnownMessageId: last, limit: 100, setReadMarker: 1, noStatusUpdate: 1 } });
      if (!messages) return { events: [], cursor: last };
      return { events: messages.map((message) => eventOf(data, message, true)).filter(Boolean), cursor: Number(headers.get("x-chat-last-given")) || Math.max(last, ...messages.map((message) => message.id)) };
    },

    async send({ data, to, text, quiet = false }) {
      const { data: sent } = await call(data, "POST", chat(to.chat), { body: { message: text, silent: quiet, ...(to.thread ? { threadId: Number(to.thread) } : {}) } });
      return { id: sent.id };
    },

    /** Talk sólo deja editar durante un día: pasado, el mensaje se queda como estaba. */
    async edit({ data, to, id, text }) {
      try { await call(data, "PUT", `${chat(to.chat)}/${id}`, { body: { message: text } }); } catch (error) { if (!error.permanent && error.status !== 404) throw error; }
    },

    async thread({ data, to, title }) {
      const { data: sent } = await call(data, "POST", chat(to.chat), { body: { message: title, threadTitle: title.slice(0, 200), silent: true, referenceId: createHash("sha256").update(`${title}${Date.now()}`).digest("hex") } });
      return { id: String(sent.id) };
    },

    async image({ data, image }) {
      if (image.size > IMAGE_BYTES) throw failure(t("Sólo abro imágenes de hasta 20 MB."));
      const path = [data.user, ...String(image.path).split("/").filter(Boolean)].map(encodeURIComponent).join("/");
      const response = await request(`${data.server}/remote.php/dav/files/${path}`, { data });
      if (!response.ok) throw failure(t("no pude descargar la imagen de Nextcloud; mándala otra vez"));
      return { bytes: Buffer.from(await response.arrayBuffer()), type: image.type };
    },

    /** Anula en el servidor la contraseña de Nilo. Si ya no valía, es lo que se quería. */
    async revoke({ data }) {
      if (!data.password) return {};
      try { await call(data, "DELETE", "/core/apppassword"); } catch (error) { if (!error.revoked) throw error; }
      return { note: t("La contraseña de Nilo en Nextcloud ya no vale.") };
    },
  });
}

export const nextcloud = createNextcloud();
