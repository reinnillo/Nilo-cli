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
