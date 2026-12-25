import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { httpFailure, readBody } from "#core/http";
import { answer, freePort } from "#chat/door";
import { splitMessage } from "#chat/outbox";
import { t, toOwner } from "#core/texts";

/**
 * WhatsApp (WA1, 1.8.0), por la Cloud API de Meta. En pruebas: sólo se ha recorrido con un
 * servidor falso, nunca con un número de verdad, y por eso no se ofrece en ninguna lista.
 *
 * Meta avisa de cada mensaje a una dirección pública del propietario, que la hace llegar a
 * la puerta de este equipo (`#chat/door`). Un aviso sólo cuenta si lo firma el secreto de su
 * aplicación, y repetido no hace nada: su id es la clave del mensaje. Fuera de las 24 horas
 * desde lo último que escribió el propietario Meta no deja escribir: lo pendiente espera.
 */
const API = "https://graph.facebook.com/v26.0";
const PORT = 4791;
const PATH = "/whatsapp";
const NOTICE_BYTES = 3 * 1024 * 1024;
const IMAGE_BYTES = 5 * 1024 * 1024;
const ANSWER_MS = 30_000;
const TEXT_CHARS = 4_096;
const ASK_CHARS = 1_024;
const BUTTON_CHARS = 20;
/** Los servidores de Meta de donde se descarga una imagen: la clave no va a ningún otro. */
const MEDIA_HOST = /(?:^|\.)(?:fbsbx\.com|facebook\.com|whatsapp\.net)$/;

const UNSUPPORTED = toOwner(() => Object.freeze({ audio: t("notas de voz ni audios"), video: t("vídeos"), document: t("ese tipo de archivo"), sticker: t("pegatinas"), location: t("ubicaciones"), contacts: t("contactos") }));

const failure = (message, extra = {}) => Object.assign(new Error(message), extra);

/** Un error de Meta, con lo que dice cómo seguir. Se lee su código: el estado HTTP no está documentado. */
function refusal({ code = 0, message = "", error_data: { details = "" } = {} } = {}, status = 0) {
  if (code === 190) return failure(t("Meta ya no acepta la clave de WhatsApp: caducó o la anularon. Crea otra y vuelve a conectarlo: nilo chat:disconnect y nilo chat:connect whatsapp"), { revoked: true, retryAfterMs: 60_000 });
  if ([4, 80007, 130429, 131048, 131056].includes(code) || status === 429) return failure(t("WhatsApp pide ir más despacio"), { retryAfterMs: 30_000 });
  if (code === 131047) return failure(t("han pasado más de 24 horas desde tu último mensaje, y WhatsApp no deja escribirte hasta que hables"), { retryAfterMs: 5 * 60_000 });
  return failure(t`WhatsApp lo rechazó (${code || status}): ${details || message}`, { permanent: code !== 0 && status < 500, code: String(code) });
}

/**
 * El Markdown de Nilo con las marcas de WhatsApp. Lo que va entre marcas de código no se
 * toca: es la orden exacta que el propietario lee antes de permitirla.
 */
export function whatsappText(text) {
  return String(text).split(/(^`{3,}[^\n]*\n[\s\S]*?^`{3,}[ \t]*$|`[^`\n]+`)/m).map((part, index) => {
    if (index % 2) return part;
    return part.replace(/^#{1,6}\s+(.+?)\s*$/gm, "**$1**").replace(/\*\*(?=\S)([^*\n]+?)\*\*/g, "*$1*").replace(/\[([^\]\n]+)\]\((https?:[^)\s]+)\)/g, "$1 ($2)");
  }).join("");
}

/** Los botones admiten 20 letras y no se pueden repetir: si no caben, van numerados y el texto entero, encima. */
function buttonsFor(options) {
  const fit = options.every(({ label }) => label.length <= BUTTON_CHARS) && new Set(options.map(({ label }) => label)).size === options.length;
  const titles = options.map(({ label }, index) => (fit ? label : `${index + 1}. ${label}`.slice(0, BUTTON_CHARS).trim()));
  return { lines: fit ? "" : options.map(({ label }, index) => `${index + 1}. ${label}`).join("\n"), buttons: options.map(({ value }, index) => ({ type: "reply", reply: { id: value, title: titles[index] } })) };
}

const same = (left, right) => { const [one, other] = [Buffer.from(String(left ?? "")), Buffer.from(String(right ?? ""))]; return one.length === other.length && timingSafeEqual(one, other); };

function eventOf(message, contacts) {
  const id = message.from_user_id ?? message.from;
  if (!message.id || !id) return null;
  const name = contacts.find((contact) => (contact.user_id ?? contact.wa_id) === id || contact.wa_id === message.from)?.profile?.name ?? null;
  // Con su número o, si Meta no lo da, con el identificador que le puso para esta cuenta.
  const event = { key: message.id, at: new Date(Number(message.timestamp) * 1000).toISOString(), sender: { id: String(id), name }, chat: String(message.from ?? id), direct: !message.group_id, thread: null,
    ...(message.context?.forwarded || message.context?.frequently_forwarded ? { foreign: true } : {}) };
  if (message.type === "text") return { ...event, text: message.text?.body ?? "" };
  if (message.type === "interactive") { const chosen = message.interactive?.button_reply ?? message.interactive?.list_reply; return chosen ? { ...event, pressed: String(chosen.id) } : null; }
  if (message.type === "image") return { ...event, text: message.image?.caption ?? "", images: [{ media: message.image?.id, type: message.image?.mime_type }] };
  // Una reacción o un aviso del sistema no piden nada.
  return UNSUPPORTED[message.type] ? { ...event, unsupported: UNSUPPORTED[message.type] } : null;
}

export function createWhatsapp({ base = API, mediaHost = MEDIA_HOST, port: preferred = PORT } = {}) {
  const request = async (url, options = {}) => {
    const late = AbortSignal.timeout(ANSWER_MS);
    try { return await fetch(url, { ...options, redirect: "error", signal: late }); } catch (error) {
      throw failure(late.aborted ? t("WhatsApp no contestó a tiempo") : t`sin conexión con WhatsApp${error.cause?.code ? ` (${error.cause.code})` : ""}`);
    }
  };
  const call = async (data, path, body = null) => {
    const response = await request(`${base}/${path}`, { headers: { authorization: `Bearer ${data.token}`, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { method: "POST", body: JSON.stringify(body) } : {}) });
    const result = await response.json().catch(() => null);
    if (!response.ok || result?.error || !result) throw refusal(result?.error, response.status);
    return result;
  };
  const post = async (data, to, content) => ({ id: (await call(data, `${data.phone}/messages`, { messaging_product: "whatsapp", recipient_type: "individual", ...(/^\d+$/.test(to.chat) ? { to: to.chat } : { recipient: to.chat }), ...content })).messages[0].id });
  const send = async (data, to, text) => {
    let sent;
    for (const part of splitMessage(whatsappText(text), TEXT_CHARS)) sent = await post(data, to, { type: "text", text: { preview_url: false, body: part } });
    return sent;
  };

  return Object.freeze({
    id: "whatsapp",
    name: "WhatsApp",
    trial: true,
    needs: t("necesita una cuenta de empresa de Meta y una dirección pública https tuya que llegue a este equipo"),
    intro: [{ status: "warn", text: t("En pruebas: Nilo aún no se ha probado con un número de WhatsApp de verdad.") },
      { list: [t("En developers.facebook.com, crea una aplicación con WhatsApp y un número sólo para Nilo: nunca el tuyo."),
        t("Ten a mano el identificador de ese número, una clave de acceso permanente y el secreto de la aplicación."),
        t`Nilo sólo escucha dentro de este equipo, en http://127.0.0.1:${preferred}: haz que tu dirección https llegue ahí, sólo con la ruta ${PATH}.`] },
      { text: t("Las condiciones de Meta limitan los asistentes de IA de uso general, y es Meta quien decide si éste cabe: puede cortarlo. Lo que hables pasa por sus servidores."), color: "dim" }],
    fields: [
      { key: "address", label: t("Tu dirección pública"), problem: (value) => (/^https:\/\/[\w.-]+(?::\d+)?\/?$/.test(value) ? null : t("tiene que ser como https://nilo.ejemplo.com, sin nada detrás")) },
      { key: "phone", label: t("Identificador del número (Phone number ID)"), problem: (value) => (/^\d{8,20}$/.test(value) ? null : t("son sólo cifras, y no es el número de teléfono")) },
      { key: "token", label: t("Clave de acceso"), secret: true, problem: (value) => (/^[A-Za-z0-9_-]{40,}$/.test(value) ? null : t("le falta un trozo")) },
      { key: "secret", label: t("Secreto de la aplicación (App secret)"), secret: true, problem: (value) => (/^[a-f0-9]{32}$/.test(value) ? null : t("son 32 cifras y letras de la a a la f")) }],
    capabilities: Object.freeze({ inbound: "push", threads: false, buttons: 3, edit: false, reactions: false, images: true, max_text: 4_000, every_ms: 1_500, window_hours: 24 }),

    async check({ data }) {
      let number;
      try { number = await call(data, `${data.phone}?fields=display_phone_number,verified_name`); } catch (error) {
        throw error.permanent || error.revoked ? failure(t("Meta no acepta esa clave para ese número. Revisa los dos"), { again: true }) : error;
      }
      const port = await freePort(preferred);
      const address = new URL(data.address).origin;
      const verify = randomBytes(18).toString("base64url");
      const digits = String(number.display_phone_number ?? "").replace(/\D/g, "");
      return { identity: number.display_phone_number ?? data.phone, data: { address, port, verify }, secret: ["verify"],
        notes: [{ title: t("Dile a Meta a dónde avisar") }, { list: [t`Haz que ${address} llegue a http://127.0.0.1:${port}.`, t`En tu aplicación, en la configuración de WhatsApp, pon como dirección de avisos ${address}${PATH}`, t`Como palabra de verificación: ${verify}`, t("Guarda, y suscríbete a «messages».")] }],
        ...(digits ? { link: (code) => `https://wa.me/${digits}?text=${code}`, action: t("manda el mensaje que ya sale escrito") } : {}) };
    },

    door({ data, arrive, contact }) {
      return async (request, response, url) => {
        if (url.pathname !== PATH) throw httpFailure(404, "CHAT-NOT-FOUND", t("Aquí no hay nada."));
        if (request.method === "GET") {
          const challenge = url.searchParams.get("hub.challenge") ?? "";
          if (url.searchParams.get("hub.mode") !== "subscribe" || !same(url.searchParams.get("hub.verify_token"), data.verify) || !/^[\w-]{1,128}$/.test(challenge)) throw httpFailure(403, "CHAT-NOT-VERIFIED", t("Esa palabra no es."));
          return answer(response, 200, challenge, { "Content-Type": "text/plain; charset=utf-8" });
        }
        if (request.method !== "POST") throw httpFailure(405, "CHAT-NOT-FOUND", t("Aquí no hay nada."));
        const raw = await readBody(request, NOTICE_BYTES);
        if (!same(request.headers["x-hub-signature-256"], `sha256=${createHmac("sha256", data.secret).update(raw).digest("hex")}`)) throw httpFailure(403, "CHAT-NOT-SIGNED", t("Ese aviso no lo firma Meta."));
        contact();
        let notice;
        try { notice = JSON.parse(raw.toString("utf8")); } catch { throw httpFailure(400, "CHAT-NOT-UNDERSTOOD", t("Ese aviso no se entiende.")); }
        const values = (notice?.entry ?? []).flatMap((entry) => entry.changes ?? []).filter((change) => change.field === "messages" && String(change.value?.metadata?.phone_number_id) === data.phone).map((change) => change.value);
        const events = values.flatMap((value) => (value.messages ?? []).map((message) => eventOf(message, value.contacts ?? []))).filter(Boolean);
        // Si no se pudo guardar, falla: Meta lo repite hasta siete días.
        if (events.length) await arrive(events);
        return answer(response, 200);
      };
    },

    send: ({ data, to, text }) => send(data, to, text),
    async ask({ data, to, text, options }) {
      const { lines, buttons } = buttonsFor(options);
      const whole = [whatsappText(text), lines].filter(Boolean).join("\n\n");
      // Una pregunta larga va entera antes, y los botones detrás.
      const fits = whole.length <= ASK_CHARS;
      if (!fits) await send(data, to, [text, lines].filter(Boolean).join("\n\n"));
      return post(data, to, { type: "interactive", interactive: { type: "button", body: { text: fits ? whole : t("Tu respuesta a lo de arriba:") }, action: { buttons } } });
    },

    async image({ data, image }) {
      const found = await call(data, String(image.media));
      if (found.file_size > IMAGE_BYTES) throw failure(t("WhatsApp sólo me deja abrir imágenes de hasta 5 MB."));
      if (!mediaHost.test(new URL(found.url).hostname)) throw failure(t("WhatsApp dio una dirección que no es suya para esa imagen, y no la he abierto."));
      const response = await request(found.url, { headers: { authorization: `Bearer ${data.token}` } });
      if (!response.ok) throw failure(t("no pude descargar la imagen de WhatsApp; mándala otra vez"));
      return { bytes: Buffer.from(await response.arrayBuffer()), type: String(found.mime_type ?? image.type).split(";")[0] };
    },

    revoke: async () => ({ note: t("En tu aplicación de Meta, quita la dirección de avisos y anula la clave de acceso.") }),
  });
}

export const whatsapp = createWhatsapp();
