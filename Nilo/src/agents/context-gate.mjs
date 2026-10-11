import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { harnessPaths } from "#core/paths";
import { writeJsonAtomic } from "#core/json";
import { measureSessionContext, measuredVerdict, safeSessionName } from "#agents/session-context";

/**
 * El límite de contexto que se cumple (C1, 12.0.0).
 *
 * El veredicto `HAND-OFF-NOW` existía desde 6.0.0, pero sólo lo leían el texto
 * de `next` y el hook Stop: al 30 % la sesión seguía llamando herramientas y el
 * propietario seguía escribiendo. Aquí vive la única respuesta a «¿esta sesión
 * pasó el límite?», con la medida real y el veredicto, y la usan los tres
 * sitios donde la sesión avanza: un mensaje del propietario (UserPromptSubmit),
 * cada herramienta del hilo principal (PreToolUse) y el fin de turno (Stop).
 *
 * No importa `next` ni el almacén de trabajo: el hook de PreToolUse lo carga en
 * cada herramienta. Sin medida no hay límite que cumplir: nunca se bloquea por
 * un número inventado.
 */
export async function contextGate({ root, input = {}, env = process.env } = {}) {
  const measured = input.session_id || input.transcript_path
    ? await measureSessionContext({ root, sessionId: input.session_id, transcriptPath: input.transcript_path, env }) : null;
  const verdict = measuredVerdict(measured);
  return { over: verdict.measured && verdict.action === "HAND-OFF-NOW", verdict };
}

/**
 * Lo que la sesión principal recibe al intentar una herramienta pasado el
 * límite. Un subagente tiene su propia ventana: termina lo suyo y devuelve.
 */
export function toolDenial(verdict) {
  return `Nilo: esta sesión ya usó el ${verdict.used_pct} % de su contexto y el límite es ${verdict.hand_off_pct} %. `
    + "No ejecutes más herramientas: termina el turno ahora. Nilo deja el estado al día y el trabajo sigue en una sesión nueva.";
}

/** Dónde queda un mensaje del propietario que no llegó al modelo por el límite. */
export function heldPath(root, sessionId) {
  return join(harnessPaths(root).runtime, "relay", `held-${safeSessionName(sessionId) ?? "sin-sesion"}.json`);
}

async function readHeldFile(path) {
  try { return JSON.parse(await readFile(path, "utf8")); } catch { return null; }
}

/** Guarda el mensaje retenido; varios seguidos se conservan en orden. */
export async function holdPrompt(root, sessionId, prompt, now = new Date()) {
  const path = heldPath(root, sessionId);
  const current = await readHeldFile(path);
  const held = { session_id: sessionId, prompts: [...(current?.prompts ?? []), { at: now.toISOString(), text: String(prompt ?? "") }] };
  await mkdir(join(harnessPaths(root).runtime, "relay"), { recursive: true });
  await writeJsonAtomic(path, held);
  return held;
}

export async function readHeld(root, sessionId) {
  return (await readHeldFile(heldPath(root, sessionId)))?.prompts ?? [];
}

export async function clearHeld(root, sessionId) {
  await rm(heldPath(root, sessionId), { force: true });
}
