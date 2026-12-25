/**
 * El vocabulario de tokens de Nilo y un adaptador por formato de proveedor
 * (R1, 22.1.0).
 *
 * Hasta 22.0.0 las claves eran las de Anthropic (`cache_creation`), y el uso de
 * otro proveedor (la entrada en caché de Codex, su razonamiento) no tenía dónde
 * caer. Aquí el vocabulario es neutral:
 *
 * - `input`: la entrada que no salió de la caché;
 * - `output`: la salida, razonamiento incluido;
 * - `cache_read`: la entrada leída de la caché;
 * - `cache_write`: la entrada escrita en la caché;
 * - `reasoning`: de la salida, lo que fue razonamiento. Es un desglose de
 *   `output`, no se suma otra vez al total.
 *
 * Cada formato tiene su adaptador, y ninguna rama por proveedor vive fuera de
 * este módulo: quien mide pasa la salida por `FORMAT_ADAPTERS[formato]`.
 */

import { t } from "#core/texts";
export const TOKEN_KEYS = Object.freeze(["input", "output", "cache_read", "cache_write", "reasoning"]);

/** Las claves que suman al total: `reasoning` ya está dentro de `output`. */
const TOTAL_KEYS = Object.freeze(["input", "output", "cache_read", "cache_write"]);

const count = (value) => (Number.isFinite(value) && value > 0 ? value : 0);

export const emptyTokens = () => Object.fromEntries(TOKEN_KEYS.map((key) => [key, 0]));

/** «tok»: todo lo que pasó por el modelo, entrada (también la de caché) y salida. */
export function totalTokens(tokens) {
  return TOTAL_KEYS.reduce((sum, key) => sum + count(tokens?.[key]), 0);
}

export function addTokens(target, tokens) {
  for (const key of TOKEN_KEYS) target[key] += count(tokens?.[key]);
  return target;
}

/** El contexto que ocupó una respuesta: toda su entrada, de la caché o no. */
export const contextTokens = (tokens) => count(tokens?.input) + count(tokens?.cache_read) + count(tokens?.cache_write);

/** Un `usage` de la API de Anthropic (transcript de Claude Code, resultado de `claude -p`). */
export function anthropicTokens(usage = {}) {
  return { input: count(usage.input_tokens), output: count(usage.output_tokens), cache_read: count(usage.cache_read_input_tokens),
    cache_write: count(usage.cache_creation_input_tokens), reasoning: count(usage.output_tokens_details?.thinking_tokens) };
}

/**
 * Un `usage` de Codex (eventos de `codex exec --json`, `token_count` de su
 * transcript), contrastado con Codex 0.159.0: `input_tokens` incluye la entrada
 * en caché (su `total_tokens` es `input_tokens + output_tokens`), así que la
 * entrada sin caché es la diferencia.
 */
export function codexTokens(usage = {}) {
  const cached = count(usage.cached_input_tokens);
  return { input: Math.max(0, count(usage.input_tokens) - cached), output: count(usage.output_tokens), cache_read: cached,
    cache_write: count(usage.cache_write_input_tokens), reasoning: count(usage.reasoning_output_tokens) };
}

const parseJson = (text) => { try { return JSON.parse(text); } catch { return null; } };
const finite = (value) => (Number.isFinite(value) ? value : null);

/** El reparto por modelo de `claude -p`: `modelUsage` usa claves camelCase. */
const claudeModelTokens = (usage = {}) => ({ input: count(usage.inputTokens), output: count(usage.outputTokens), cache_read: count(usage.cacheReadInputTokens),
  cache_write: count(usage.cacheCreationInputTokens), reasoning: count(usage.thinkingTokens) });

/**
 * Lo que mide cada formato de salida estructurada, desde el stdout entero de
 * la CLI. Devuelve `{ tokens, model, models, cost_usd, duration_ms, turns }`
 * o null si la salida no trae su uso. Nunca lanza: una salida que no casa es
 * «sin medir», no un run roto.
 */
export const OUTPUT_USAGE = Object.freeze({
  /**
   * `claude -p --output-format json` (contrastado con 2.1.327): `modelUsage`
   * reparte por modelo (también el auxiliar), `usage` es sólo el principal; el
   * total es la suma de `modelUsage`. El modelo de la medición es el que más
   * tokens movió; `models` guarda el reparto tal como lo informa.
   */
  "claude-json": (stdout) => {
    const result = parseJson(String(stdout ?? "").trim());
    if (!result || result.type !== "result") return null;
    const byModel = result.modelUsage && typeof result.modelUsage === "object" ? Object.entries(result.modelUsage) : [];
    if (!byModel.length && !result.usage) return null;
    const models = Object.fromEntries(byModel.map(([name, usage]) => [name, { tokens: claudeModelTokens(usage), cost_usd: finite(usage?.costUSD) }]));
    const tokens = byModel.length ? Object.values(models).reduce((sum, entry) => addTokens(sum, entry.tokens), emptyTokens()) : anthropicTokens(result.usage);
    const model = byModel.length ? Object.entries(models).sort(([, left], [, right]) => totalTokens(right.tokens) - totalTokens(left.tokens))[0][0] : null;
    return { tokens, model, models: byModel.length ? models : null, cost_usd: finite(result.total_cost_usd), duration_ms: finite(result.duration_ms), turns: finite(result.num_turns) };
  },
  /**
   * `codex exec --json` (contrastado con 0.159.0): cada `turn.completed` trae el
   * `usage` de su turno. No nombra el modelo ni el coste.
   */
  "codex-jsonl": (stdout) => {
    const turns = String(stdout ?? "").split(/\r?\n/).map((line) => line.trim()).filter((line) => line.startsWith("{")).map(parseJson)
      .filter((event) => event?.type === "turn.completed" && event.usage && typeof event.usage === "object");
    if (!turns.length) return null;
    return { tokens: turns.reduce((sum, event) => addTokens(sum, codexTokens(event.usage)), emptyTokens()), model: null, models: null, cost_usd: null,
      duration_ms: null, turns: turns.length };
  },
});

/**
 * La medición de una salida según la entrada `output` del catálogo de un
 * proveedor (`EXTERNAL_AGENTS[p].output`): sus tokens, o null con el motivo.
 */
export function outputUsage(output, providerName, stdout) {
  const adapter = output?.format ? OUTPUT_USAGE[output.format] : null;
  if (!adapter) return { tokens: null, unmeasured: t`${providerName} no tiene un formato de salida contrastado: su uso no se mide` };
  const measured = adapter(stdout);
  return measured ?? { tokens: null, unmeasured: t`la salida de ${providerName} (${output.format}) no trajo su uso` };
}

/** Dos mediciones de la misma ejecución, una tras otra (FE2, 1.7.4): se suman; la que no se midió no borra a la otra. */
export function joinUsage(first, second) {
  if (!first?.tokens || !second?.tokens) return second?.tokens ? second : first?.tokens ? first : second;
  const sum = (key) => (Number.isFinite(first[key]) || Number.isFinite(second[key]) ? (first[key] ?? 0) + (second[key] ?? 0) : null);
  const models = first.models && second.models ? { ...first.models } : first.models ?? second.models ?? null;
  if (first.models && second.models) for (const [name, entry] of Object.entries(second.models)) {
    const before = models[name];
    models[name] = before ? { tokens: addTokens(addTokens(emptyTokens(), before.tokens), entry.tokens),
      cost_usd: Number.isFinite(before.cost_usd) || Number.isFinite(entry.cost_usd) ? (before.cost_usd ?? 0) + (entry.cost_usd ?? 0) : null } : entry;
  }
  return { tokens: addTokens(addTokens(emptyTokens(), first.tokens), second.tokens), model: first.model ?? second.model, models,
    cost_usd: sum("cost_usd"), duration_ms: sum("duration_ms"), turns: sum("turns") };
}

/**
 * El transcript de una sesión de Codex (el rollout que su hook `Stop` nombra en
 * `transcript_path`), contrastado con Codex 0.159.0: cada evento `token_count`
 * lleva en `info.total_token_usage` lo acumulado de la sesión, con las claves de
 * `codex exec`; gana el último. El modelo sale del último `turn_context`.
 * Devuelve null si no hay ningún `token_count`.
 */
export function codexRolloutUsage(text) {
  let total = null;
  let model = null;
  let turns = 0;
  for (const line of String(text ?? "").split(/\r?\n/)) {
    if (!line.startsWith("{")) continue;
    const entry = parseJson(line);
    const payload = entry?.payload;
    if (entry?.type === "turn_context" && typeof payload?.model === "string") model = payload.model;
    if (entry?.type === "event_msg" && payload?.type === "token_count" && payload.info?.total_token_usage) total = payload.info.total_token_usage;
    if (entry?.type === "event_msg" && payload?.type === "task_complete") turns += 1;
  }
  return total ? { tokens: codexTokens(total), model, turns: turns || null } : null;
}

/**
 * El cupo que Codex anota en su registro de sesión (MC1, 1.7.3; contrastado con
 * 0.178.0): cada `token_count` lleva en `rate_limits` sus ventanas (la de 5
 * horas y la semanal) con lo usado y el instante exacto en que vuelven. Gana la
 * última que trae alguna: al agotarse, Codex añade detrás la de otro límite con
 * las dos a null. Devuelve null si el registro no trae ninguna.
 */
export function codexRateLimits(text) {
  let last = null;
  for (const line of String(text ?? "").split(/\r?\n/)) {
    if (!line.startsWith("{") || !line.includes('"rate_limits"')) continue;
    const entry = parseJson(line);
    const windows = [entry?.payload?.rate_limits?.primary, entry?.payload?.rate_limits?.secondary]
      .filter((window) => window && Number.isFinite(window.used_percent) && Number.isFinite(window.resets_at))
      .map((window) => ({ minutes: finite(window.window_minutes), used_percent: window.used_percent, resets_at: new Date(window.resets_at * 1000).toISOString() }));
    if (windows.length) last = { windows, observed_at: entry.timestamp ?? null };
  }
  return last;
}

/**
 * El cupo que Claude Code da a la barra de estado (MC5, 1.7.3): `rate_limits` con
 * `five_hour` y `seven_day`, cada una con `used_percentage` y `resets_at` en
 * segundos. No llega con todos los planes ni antes de la primera respuesta: sin
 * ninguna ventana, null. Las mismas ventanas que `codexRateLimits`.
 */
export function claudeRateLimits(limits) {
  const windows = [[300, limits?.five_hour], [10_080, limits?.seven_day]].filter(([, window]) => Number.isFinite(window?.used_percentage))
    .map(([minutes, window]) => ({ minutes, used_percent: window.used_percentage, resets_at: Number.isFinite(window.resets_at) ? new Date(window.resets_at * 1000).toISOString() : null }));
  return windows.length ? { windows } : null;
}

/** Las ventanas que nombra `/usage` y cuánto duran: la sesión son las 5 horas; la semanal, la de todos los modelos. */
const REPORT_WINDOWS = Object.freeze({ session: 300, weekly_all: 10_080 });

/**
 * El cupo que da `claude -p "/usage" --output-format stream-json` (CU1, 1.7.4; contrastado con 2.1.355): la CLI la
 * contesta sola, sin modelo, y el `usage_report` de su mensaje trae las ventanas. Devuelve `{ windows }` o `{ problem }`
 * con el motivo. Una respuesta que gastó es que la orden llegó al modelo: no vale, y `spent` dice que no se repita.
 */
export function claudeUsageReport(stdout) {
  const events = String(stdout ?? "").split(/\r?\n/).filter((line) => line.startsWith("{")).map(parseJson).filter(Boolean);
  const result = events.find((event) => event.type === "result");
  if (!result) return { problem: t("Claude no contestó") };
  if (count(result.num_turns) || count(result.total_cost_usd) || totalTokens(anthropicTokens(result.usage)) || Object.keys(result.modelUsage ?? {}).length) {
    return { problem: t("esta versión de Claude mandó la pregunta al modelo en vez de contestarla ella"), spent: true };
  }
  const windows = (events.find((event) => event.usage_report)?.usage_report.rate_limits?.limits ?? [])
    .filter((limit) => REPORT_WINDOWS[limit.kind] && Number.isFinite(limit.percent))
    .map((limit) => ({ minutes: REPORT_WINDOWS[limit.kind], used_percent: limit.percent, resets_at: Number.isFinite(Date.parse(limit.resets_at)) ? new Date(limit.resets_at).toISOString() : null }));
  return windows.length ? { windows } : { problem: t("Claude no da el cupo con esta forma de entrar: su sesión no está iniciada, o su credencial no tiene permiso para verlo") };
}

/** Hasta cuándo no hay cupo según sus ventanas: la agotada que vuelve más tarde, o null si ninguna lo está. */
export function exhaustedUntil(limits, now = Date.now()) {
  const spent = (limits?.windows ?? []).filter((window) => window.used_percent >= 100 && Date.parse(window.resets_at) > now).map((window) => Date.parse(window.resets_at));
  return spent.length ? new Date(Math.max(...spent)).toISOString() : null;
}
