import { mkdir, open, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { exists, harnessPaths } from "#core/paths";
import { safeSessionName } from "#agents/session-context";

/**
 * Tokens consumidos según un transcript de Claude Code (SL3, 7.0.0).
 *
 * La statusline pintaba los tokens que ocupan ahora la ventana
 * (`context_window.current_usage`), no los consumidos. Lo consumido está en el
 * transcript: cada respuesta del modelo lleva su `usage`. Claude Code escribe
 * una respuesta en varias líneas (una por bloque) con el mismo `message.id` y
 * el mismo `usage`, así que se cuenta por respuesta, no por línea. Es el único
 * sumador: lo usan las métricas de cada subagente y la sesión principal.
 */

export const TOKEN_KEYS = Object.freeze(["input", "output", "cache_creation", "cache_read"]);

export function usageTokens(usage = {}) {
  const value = (key) => (Number.isFinite(usage[key]) ? usage[key] : 0);
  return { input: value("input_tokens"), output: value("output_tokens"),
    cache_creation: value("cache_creation_input_tokens"), cache_read: value("cache_read_input_tokens") };
}

export const emptyTokens = () => Object.fromEntries(TOKEN_KEYS.map((key) => [key, 0]));

/** «tok»: todo lo que pasó por el modelo, entrada (también la de caché) y salida. */
export function totalTokens(tokens) {
  return TOKEN_KEYS.reduce((sum, key) => sum + (Number.isFinite(tokens?.[key]) ? tokens[key] : 0), 0);
}

export function addTokens(target, tokens) {
  for (const key of TOKEN_KEYS) target[key] += Number.isFinite(tokens?.[key]) ? tokens[key] : 0;
  return target;
}

/**
 * Las respuestas nuevas de unas líneas de transcript: `message.id → usage`,
 * saltando las que ya están en `seen`. Una línea que no es JSON se ignora.
 */
export function responseUsage(lines, seen = new Set()) {
  const responses = new Map();
  for (const line of lines) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    const message = entry?.type === "assistant" ? entry.message : null;
    if (!message?.usage) continue;
    const id = message.id ?? `linea-${seen.size + responses.size}`;
    if (seen.has(id) || responses.has(id)) continue;
    responses.set(id, usageTokens(message.usage));
  }
  return responses;
}

function usagePath(root, sessionId) {
  const safe = safeSessionName(sessionId);
  return safe ? join(harnessPaths(root).runtime, "context", `usage-${safe}.json`) : null;
}

export async function readSessionUsage(root, sessionId) {
  const path = usagePath(root, sessionId);
  if (!path || !(await exists(path))) return null;
  try { return JSON.parse(await readFile(path, "utf8")); } catch { return null; }
}

/**
 * Los tokens consumidos por la sesión principal, sumados de forma incremental:
 * la statusline se pinta tras cada respuesta, así que sólo se lee lo que el
 * transcript creció desde la última vez (el byte leído va en
 * `usage-<session>.json`). Una línea a medio escribir no se consume: se lee
 * entera en la pasada siguiente. Un transcript más corto que lo leído es otro
 * fichero (o se truncó) y se vuelve a sumar desde el principio.
 */
export async function updateSessionUsage(root, sessionId, transcriptPath) {
  const path = usagePath(root, sessionId);
  if (!path || typeof transcriptPath !== "string" || !transcriptPath || !(await exists(transcriptPath))) return readSessionUsage(root, sessionId);
  const stored = await readSessionUsage(root, sessionId);
  const size = (await stat(transcriptPath)).size;
  const fresh = !stored || stored.transcript !== transcriptPath || !Number.isInteger(stored.offset) || stored.offset > size;
  const state = fresh ? { transcript: transcriptPath, offset: 0, tokens: emptyTokens(), responses: [] } : stored;
  if (state.offset === size) return state;
  const handle = await open(transcriptPath, "r");
  let chunk;
  try {
    const buffer = Buffer.alloc(size - state.offset);
    await handle.read(buffer, 0, buffer.length, state.offset);
    chunk = buffer;
  } finally { await handle.close(); }
  const complete = chunk.lastIndexOf(0x0a) + 1;
  if (!complete) return state;
  const seen = new Set(state.responses);
  const responses = responseUsage(chunk.subarray(0, complete).toString("utf8").split("\n"), seen);
  for (const [id, tokens] of responses) { addTokens(state.tokens, tokens); seen.add(id); }
  const next = { ...state, offset: state.offset + complete, responses: [...seen], total: totalTokens(state.tokens), updated_at: new Date().toISOString() };
  await mkdir(join(path, ".."), { recursive: true });
  // Atómica: la herramienta context la lee mientras la statusline escribe.
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(next), "utf8");
  await rename(temporary, path);
  return next;
}
