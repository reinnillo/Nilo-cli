/**
 * Lo común de las páginas que Nilo sirve en este equipo (IW1 y WB1, 1.8.0): sus
 * cabeceras, leer una petición con un tope y saber quién la hace. Cada
 * servidor decide qué atiende y a quién.
 */

import { t } from "#core/texts";
export const SECURITY_HEADERS = Object.freeze({
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; "
    + "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
});

/** Un fallo con lo que contesta el servidor. */
export const httpFailure = (status, code, message) => Object.assign(new Error(message), { status, code });

/** El cuerpo entero, o un fallo 413 si pasa de `max` bytes: no se lee lo que sobra. */
export async function readBody(request, max) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > max) throw httpFailure(413, "VIEW-ACTION-TOO-BIG", t("Lo que mandas es demasiado largo."));
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** El objeto JSON que manda una página. */
export async function jsonBody(request, max) {
  if (!/^application\/json\b/i.test(request.headers["content-type"] ?? "")) throw httpFailure(415, "VIEW-ACTION-FORMAT", t("Una acción se manda como JSON."));
  let value;
  const raw = await readBody(request, max);
  try { value = JSON.parse(raw.toString("utf8")); } catch { value = null; }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw httpFailure(400, "VIEW-ACTION-FORMAT", t("Una acción se manda como JSON."));
  return value;
}

export function cookieOf(request, name) {
  for (const part of String(request.headers.cookie ?? "").split(";")) {
    const [key, value] = part.trim().split("=");
    if (key === name) return value;
  }
  return null;
}

/** Cómo se llama ese navegador en la lista de autorizados. */
export function browserName(agent = "") {
  const browser = [["Edg/", "Edge"], ["OPR/", "Opera"], ["Firefox/", "Firefox"], ["Chrome/", "Chrome"], ["Safari/", "Safari"]].find(([mark]) => agent.includes(mark))?.[1] ?? t("Navegador");
  const system = [["Windows", "Windows"], ["Android", "Android"], ["iPhone", "iPhone"], ["iPad", "iPad"], ["Mac OS", "Mac"], ["Linux", "Linux"]].find(([mark]) => agent.includes(mark))?.[1];
  return system ? t`${browser} en ${system}` : browser;
}
