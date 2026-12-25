import { randomInt } from "node:crypto";
import { assertAttending } from "#core/dialog";
import { t } from "#core/texts";

/**
 * Saber que quien escribe es el propietario (CH4, 1.7.5). La terminal enseña un código
 * de un solo uso y él lo manda por el canal: se guarda el id que el canal da a su
 * cuenta y el de ese chat, nunca su nombre, que se puede cambiar y copiar.
 */
export const PAIRING_MS = 10 * 60_000;
/** Sin letras que se confundan al copiarlas a mano. */
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

export const createCode = () => Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");

/** El propietario que sale de lo recibido, o null: sólo lo es quien manda el código entero, en un chat a solas con Nilo. */
export function ownerFrom(events, code) {
  const said = events.find((event) => event.direct === true && !event.foreign && String(event.text ?? "").trim().toUpperCase().replace(/^\/START\s+/, "").replaceAll(/[\s-]/g, "") === code);
  return said ? { id: String(said.sender.id), name: said.sender.name ?? null, chat: String(said.chat), at: new Date().toISOString() } : null;
}

/** ¿Es del propietario? Su cuenta y el chat en que se emparejó: en otro habría más gente leyendo. */
export const fromOwner = (event, owner) => Boolean(owner) && event.direct === true && String(event.sender?.id) === owner.id && String(event.chat) === owner.chat;

/**
 * Espera a que llegue el código. `next` da lo siguiente que se recibe: `{ events, cursor }`.
 * Un fallo pasajero se reintenta; pasado el plazo, el código ya no vale y no queda nada guardado.
 * `signal` la corta si quien lo pedía lo dejó a medias.
 */
export async function waitForOwner({ next, code, expiresAt, now = Date.now, retryMs = 2_000, signal = null }) {
  while (now() < expiresAt) {
    assertAttending(signal);
    const timeout = AbortSignal.timeout(Math.max(1, expiresAt - now()));
    const left = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let batch;
    try { batch = await next({ signal: left }); } catch (error) {
      assertAttending(signal);
      if (left.aborted) break;
      if (error.permanent || error.taken) throw error;
      await new Promise((done) => { setTimeout(done, error.retryAfterMs ?? retryMs); });
      continue;
    }
    const owner = now() < expiresAt ? ownerFrom(batch.events, code) : null;
    if (owner) return { owner, cursor: batch.cursor ?? null };
  }
  throw Object.assign(new Error(t("CHAT-CODE-EXPIRED: el código caducó sin que llegara; no se ha guardado nada. Repite nilo chat:connect")), { code: "CHAT-CODE-EXPIRED" });
}
