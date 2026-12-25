import { appendFileSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { ownerHome } from "#core/paths";
import { VERSION } from "#core/version";

/**
 * Lo que Nilo cuenta para quien acepte ayudar a mejorarlo (TL1, 1.8.0): el código de cada
 * error y la causa de cada trabajo devuelto. Se queda en este equipo hasta que el
 * propietario diga que sí (`#runtime/improve`).
 *
 * `RECEIVER` es quien lo recibe: su dirección y quién es, para decírselo a la persona.
 * Mientras sea null no hay a quién enviar, y Nilo no cuenta, no pregunta y no se conecta.
 */
export const RECEIVER = null;

/** De sobra para meses de errores: pasado esto no se apunta más hasta que se envíe. */
const MAX_BYTES = 262_144;
export const improvePaths = (env = process.env) => { const home = join(ownerHome(env), "improve"); return { home, choice: join(home, "choice.json"), counts: join(home, "counts.jsonl"), taken: join(home, "taken.jsonl"), draft: join(home, "draft.json"), sent: join(home, "sent.json") }; };

/**
 * Apunta un error (`command` y `code`) o las causas de un trabajo devuelto (`causes`).
 * Corre cuando algo acaba de fallar: es una línea al final de un fichero, sin esperar a
 * nadie, y si no se puede escribir se pierde la cuenta y nada más.
 */
export function noteForImprove({ command = null, code = null, causes = [] }, { env = process.env, receiver = RECEIVER } = {}) {
  if (!receiver) return false;
  const paths = improvePaths(env);
  const notes = [...(code ? [{ nilo: VERSION, command: /^[a-z][a-z0-9:-]{0,47}$/.test(command ?? "") ? command : null, code: String(code).slice(0, 64) }] : []), ...(causes ?? []).map((cause) => ({ nilo: VERSION, cause }))];
  try {
    if (!notes.length || answered(paths) === "declined") return false;
    mkdirSync(paths.home, { recursive: true });
    if ((statSync(paths.counts, { throwIfNoEntry: false })?.size ?? 0) > MAX_BYTES) return false;
    appendFileSync(paths.counts, notes.map((note) => `${JSON.stringify(note)}\n`).join(""));
    return true;
  } catch { return false; }
}

const answered = (paths) => { try { return JSON.parse(readFileSync(paths.choice, "utf8")).answer; } catch { return null; } };
