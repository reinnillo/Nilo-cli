import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { exists } from "#core/paths";
import { discoverKnowledge } from "#knowledge/knowledge";
import { shortId } from "#agents/relay-state";

/**
 * La cadena de despertares de un ecosistema (W2, 10.1.0):
 * `<autoridad>/.Nilo/requests/wakes.jsonl`. Como la cadena del relevo, pero de
 * todo el ecosistema: cada sesión que Nilo abrió en un servicio para atender una
 * petición (`wake`), las que se cerraron (`closed`) y los intentos que fallaron
 * (`failed`). Vive en la autoridad porque el tope de sesiones despiertas es del
 * ecosistema, no de un servicio. Aquí no se decide nada: lo decide `#agents/wake`.
 */

export const wakesPath = (authority) => join(authority, ".Nilo", "requests", "wakes.jsonl");

/** La autoridad del ecosistema de `root`, o null fuera de un ecosistema. */
export async function wakeAuthority(root) {
  const discovery = await discoverKnowledge(root);
  return discovery.config.mode === "ecosystem" ? discovery.authority : null;
}

export async function readWakes(authority) {
  const path = wakesPath(authority);
  if (!(await exists(path))) return [];
  return (await readFile(path, "utf8")).split("\n").filter(Boolean).flatMap((line) => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
}

export async function appendWake(authority, entry) {
  const path = wakesPath(authority);
  await mkdir(dirname(path), { recursive: true });
  const line = { at: new Date().toISOString(), ...entry };
  await appendFile(path, `${JSON.stringify(line)}\n`, "utf8");
  return line;
}

/** Las sesiones despertadas que nadie cerró, la última por servicio. Si siguen vivas lo dice Claude Code. */
export function openWakes(chain) {
  const open = new Map();
  for (const entry of chain) {
    if (entry.event === "wake") open.set(entry.service, entry);
    else if (entry.event === "closed" && open.get(entry.service)?.short_id === entry.short_id) open.delete(entry.service);
  }
  return open;
}

/** ¿Es esta sesión una que Nilo despertó en `service`? Se reconoce por el id corto que devolvió `claude --bg`. */
export function wakeEntryFor(chain, sessionId, service) {
  const short = shortId(sessionId);
  return short ? chain.filter((entry) => entry.event === "wake" && entry.service === service).findLast((entry) => entry.short_id === short) ?? null : null;
}
