import { mkdir, open, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { exists, harnessPaths } from "#core/paths";
import { safeSessionName } from "#agents/session-context";
import { TOKEN_KEYS, addTokens, anthropicTokens, emptyTokens, totalTokens } from "#runtime/usage-formats";
import { transcriptScope, transcriptStages } from "#runtime/transcript-timing";
import { recordStages } from "#runtime/timing-ledger";
import { transcriptReads } from "#runtime/transcript-reads";

/**
 * Tokens consumidos según un transcript de Claude Code (SL3, 7.0.0).
 *
 * La statusline pintaba los tokens que ocupan ahora la ventana
 * (`context_window.current_usage`), no los consumidos. Lo consumido está en el
 * transcript: cada respuesta del modelo lleva su `usage`. Claude Code escribe
 * una respuesta en varias líneas (una por bloque) con el mismo `message.id` y
 * el mismo `usage`, así que se cuenta por respuesta, no por línea. Es el único
 * sumador: lo usan las métricas de cada subagente y la sesión principal. Los
 * tokens van en el vocabulario neutral de `#runtime/usage-formats` (R1, 22.1.0).
 */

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
    responses.set(id, anthropicTokens(message.usage));
  }
  return responses;
}

/** El último modelo que respondió en unas líneas de transcript (el sintético de Claude Code no cuenta), o `fallback`. */
export function lastModel(lines, fallback = null) {
  let model = fallback;
  for (const line of lines) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    const name = entry?.type === "assistant" ? entry.message?.model : null;
    if (name && name !== "<synthetic>") model = name;
  }
  return model;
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
  // Un estado en otro vocabulario (anterior a 22.1.0) se vuelve a sumar desde el principio: sus claves no se traducen a mano.
  const fresh = !stored || stored.transcript !== transcriptPath || !Number.isInteger(stored.offset) || stored.offset > size
    || !TOKEN_KEYS.every((key) => Number.isFinite(stored.tokens?.[key]));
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
  const lines = chunk.subarray(0, complete).toString("utf8").split("\n");
  const responses = responseUsage(lines, seen);
  const timing = transcriptStages(lines, { provider: "claude", scope: transcriptScope("claude", sessionId, transcriptPath), state: state.timing });
  await recordStages(root, timing.stages.map((stage) => ({ ...stage, session_id: sessionId })));
  for (const [id, tokens] of responses) { addTokens(state.tokens, tokens); seen.add(id); }
  const now = new Date().toISOString();
  // Qué ficheros lee (X0, 1.8.0): una sesión que ya estaba a medias al actualizar los cuenta desde aquí.
  const reads = transcriptReads(lines, { provider: "claude", root, state: state.reads });
  const next = { ...state, timing: timing.state, reads, offset: state.offset + complete, responses: [...seen], total: totalTokens(state.tokens),
    model: lastModel(lines, state.model ?? null), started_at: state.started_at ?? now, updated_at: now };
  await mkdir(join(path, ".."), { recursive: true });
  // Atómica: la herramienta context la lee mientras la statusline escribe.
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(next), "utf8");
  await rename(temporary, path);
  return next;
}
