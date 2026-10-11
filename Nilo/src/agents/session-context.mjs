import { open, readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { harnessPaths } from "#core/paths";

/**
 * Medida real del contexto de una sesión del proveedor.
 *
 * Nilo estimaba los tokens como bytes del transcript / 4 sobre un límite fijo de
 * 200k. El transcript es JSONL con metadatos y no se reduce al compactar, así
 * que la estimación duplicaba la medida real y no conocía ventanas de 1M: un
 * medidor que decía 128 % en una sesión a medias. Aquí sólo cuentan datos que
 * el proveedor calculó:
 *
 * 1. la statusline, que recibe la ventana y el uso del último turno (documentado
 *    por Claude Code) y los deja en `.Nilo/runtime/context/session-<id>.json`;
 * 2. si la statusline no escribió o se quedó atrás, el `usage` del último turno
 *    principal del transcript, con la ventana conocida de la sesión o
 *    `NILO_CONTEXT_LIMIT`; el rollout de Codex trae además la ventana del
 *    modelo en cada turno (X1, 12.0.0).
 *
 * Sin ninguna de las dos, la sesión queda «no medida»: nunca un número inventado.
 */

// Umbrales de contexto del propietario sobre la ventana real: preparar el relevo
// al 20 % y relevar al 30 %. Una sesión nueva empieza en 0 con el estado de Nilo
// cargado; seguir en la vieja sólo acumula contexto que degrada el trabajo, y
// compactar arrastra resúmenes de resúmenes. Viven aquí, con la medida, para que
// `next` y la statusline los importen sin cargarse el uno al otro.
export const CONTEXT_BUDGET = Object.freeze({ prepare_handoff_pct: 20, hand_off_pct: 30 });

/**
 * Presupuesto de contexto de la sesión.
 *
 * Nilo no ve el contexto del agente: la medida llega de los datos reales de la
 * sesión (`measureSessionContext`) o de quien pasa los tokens explícitos. El
 * veredicto dice de dónde sale (`source`: statusline, transcript o explicit) y
 * sobre qué ventana; sin medida no inventa un porcentaje. Vive con el umbral y
 * la medida para que quien sólo necesita el veredicto no cargue `next`.
 */
export function contextVerdict({ contextTokens, contextLimit, source = "explicit", windowSource = source } = {}) {
  if (!Number.isFinite(contextTokens) || !Number.isFinite(contextLimit) || contextLimit <= 0) {
    return { measured: false, ...CONTEXT_BUDGET,
      policy: "Sin medida real del contexto: instala la integración de agente (`nilo agents:integration --apply`) o pasa --context-tokens y --context-limit." };
  }
  const pct = Math.round((contextTokens / contextLimit) * 100);
  const action = pct >= CONTEXT_BUDGET.hand_off_pct
    ? "HAND-OFF-NOW"
    : pct >= CONTEXT_BUDGET.prepare_handoff_pct ? "PREPARE-HANDOFF" : "CONTINUE";
  const advice = {
    "HAND-OFF-NOW": "Releva la sesión: deja el trabajo en un punto recuperable y HANDOFF.md al día; la sesión nueva empieza en 0 con el estado de Nilo. No sigas hasta la compactación.",
    "PREPARE-HANDOFF": "Delega el trabajo pesado a subagentes y mantén tu propio contexto corto; el relevo se acerca.",
    CONTINUE: "Sigue; delega lecturas grandes a subagentes para no gastar contexto propio.",
  };
  return { measured: true, used_pct: pct, used_tokens: contextTokens, window: contextLimit, source,
    ...(windowSource === source ? {} : { window_source: windowSource }), action, advice: advice[action], ...CONTEXT_BUDGET };
}

/** El veredicto de una medida de `measureSessionContext`, o el de «sin medida» si es `null`. */
export const measuredVerdict = (measured) => contextVerdict(measured
  ? { contextTokens: measured.tokens, contextLimit: measured.window, source: measured.source, windowSource: measured.window_source } : {});

/** Hasta dónde se lee el final del transcript buscando el último turno. */
const TRANSCRIPT_TAIL_BYTES = 512 * 1024;
const TRANSCRIPT_MAX_BYTES = 16 * 1024 * 1024;

/** Un session_id es texto del proveedor: se reduce a un nombre de fichero seguro. */
export function safeSessionName(sessionId) {
  const safe = String(sessionId ?? "").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 100);
  return safe && !/^\.+$/.test(safe) ? safe : null;
}

export function sessionContextPath(root, sessionId) {
  const safe = safeSessionName(sessionId);
  return safe ? join(harnessPaths(root).runtime, "context", `session-${safe}.json`) : null;
}

const positive = (value) => (Number.isFinite(value) && value > 0 ? value : null);

/** Lo que ocupa la ventana un turno: su entrada, también la de caché. La salida no ocupa contexto hasta el turno siguiente. */
export function occupiedTokens(usage) {
  if (!usage || typeof usage !== "object") return null;
  const total = ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"]
    .reduce((sum, key) => sum + (Number.isFinite(usage[key]) ? usage[key] : 0), 0);
  return positive(total);
}

async function readRecord(path) {
  if (!path) return null;
  try {
    const record = JSON.parse(await readFile(path, "utf8"));
    return positive(record.window) && positive(record.tokens) && !Number.isNaN(Date.parse(record.at)) ? record : null;
  } catch { return null; }
}

/**
 * Lo que ocupa el último turno según una línea del transcript, o `null` si la
 * línea no es un turno medido. Claude Code: un `assistant` principal con su
 * `usage` (los subagentes, `isSidechain`, tienen su propia ventana). Codex
 * (X1, 12.0.0): un `token_count` con el uso del último turno y la ventana del
 * modelo, que el rollout trae en el propio evento.
 */
function turnUsage(entry) {
  if (entry?.isSidechain) return null;
  if (entry?.type === "assistant") {
    const tokens = occupiedTokens(entry.message?.usage);
    return tokens ? { tokens, model: entry.message?.model ?? null, at: entry.timestamp ?? null } : null;
  }
  if (entry?.type === "event_msg" && entry.payload?.type === "token_count") {
    // En la API de Codex la entrada ya incluye la parte servida de caché.
    const tokens = positive(entry.payload.info?.last_token_usage?.input_tokens);
    return tokens ? { tokens, window: positive(entry.payload.info?.model_context_window), model: null, at: entry.timestamp ?? null } : null;
  }
  return null;
}

/** Una compactación: el contexto medido antes ya no es el de la sesión. */
const isCompaction = (entry) => (entry?.type === "system" && entry.subtype === "compact_boundary") || entry?.type === "compacted";

/**
 * Último turno principal medido del transcript. Una compactación posterior lo
 * deja obsoleto (el contexto ya no es ese), así que entonces no hay medida. En
 * Codex el modelo sale del `turn_context` anterior al turno.
 */
export async function lastTranscriptUsage(transcriptPath) {
  if (!transcriptPath) return null;
  let handle;
  try {
    const { size } = await stat(transcriptPath);
    handle = await open(transcriptPath, "r");
    for (let span = Math.min(size, TRANSCRIPT_TAIL_BYTES); span > 0; span = Math.min(size, span * 4)) {
      const buffer = Buffer.alloc(span);
      await handle.read(buffer, 0, span, size - span);
      const lines = buffer.toString("utf8").split("\n");
      // Si no se leyó desde el principio, la primera línea puede estar cortada.
      if (span < size) lines.shift();
      let turn = null;
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        let entry;
        try { entry = JSON.parse(lines[index]); } catch { continue; }
        if (turn) {
          if (entry?.type === "turn_context" && entry.payload?.model) return { ...turn, model: entry.payload.model };
          continue;
        }
        if (isCompaction(entry)) return null;
        turn = turnUsage(entry);
        if (turn?.model || (turn && !turn.window)) return turn;
      }
      if (turn) return turn;
      if (span >= size || span >= TRANSCRIPT_MAX_BYTES) return null;
    }
    return null;
  } catch { return null; } finally { await handle?.close().catch(() => {}); }
}

/**
 * La sesión cuya statusline escribió la última: la que el propietario tiene
 * delante. Para quien no recibe el session_id (el servidor MCP tras un
 * `/clear`, que cambia de sesión sin reiniciarlo).
 */
export async function latestSessionId(root) {
  const directory = join(harnessPaths(root).runtime, "context");
  let names;
  try { names = (await readdir(directory)).filter((name) => /^session-.+\.json$/.test(name)); } catch { return null; }
  const records = await Promise.all(names.map(async (name) => ({ id: name.slice("session-".length, -".json".length),
    record: await readRecord(join(directory, name)) })));
  return records.filter((entry) => entry.record).sort((left, right) => Date.parse(right.record.at) - Date.parse(left.record.at))[0]?.id ?? null;
}

/**
 * Medida de la sesión, con la fuente de los tokens (`statusline` o
 * `transcript`) y la de la ventana (`statusline` o `env`), o `null` si no hay
 * datos reales.
 */
export async function measureSessionContext({ root, sessionId, transcriptPath, env = process.env } = {}) {
  const record = await readRecord(sessionContextPath(root, sessionId));
  const turn = await lastTranscriptUsage(transcriptPath);
  // La statusline se pinta tras cada respuesta: si el transcript tiene un turno
  // posterior a su última escritura, se quedó atrás y manda el transcript.
  const recordCurrent = record && (!turn?.at || Date.parse(record.at) >= Date.parse(turn.at));
  if (recordCurrent) {
    return { tokens: record.tokens, window: record.window, source: "statusline", window_source: "statusline", model: record.model ?? null };
  }
  if (!turn) return null;
  // La ventana del propio turno (Codex) manda; si no, la de la sesión o la del entorno.
  const window = positive(turn.window) ?? positive(record?.window) ?? positive(Number(env.NILO_CONTEXT_LIMIT));
  if (!window) return null;
  const windowSource = turn.window ? "transcript" : record ? "statusline" : "env";
  return { tokens: turn.tokens, window, source: "transcript", window_source: windowSource, model: turn.model };
}
