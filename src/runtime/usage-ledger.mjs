import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { writeTextAtomic } from "#core/json";
import { withLock } from "#core/lock";
import { exists, harnessPaths } from "#core/paths";
import { t } from "#core/texts";
import { addTokens, emptyTokens, totalTokens } from "#runtime/usage-formats";

/**
 * El registro de consumo (L1, 22.1.0): el único dueño de lo que gastan los
 * agentes de cualquier proveedor.
 *
 * Hasta 22.0.0 cada medición vivía en el módulo del anfitrión que la producía:
 * los subagentes de Claude en `subagents.jsonl`, la sesión sólo en la
 * statusline, y el uso que traía la salida de un run externo se descartaba. Así
 * nada podía mostrar más que Claude. Aquí cada ejecución medida (un subagente,
 * una sesión, un run externo) deja una línea en `.Nilo/runtime/metrics/usage.jsonl`,
 * que sólo crece y que sólo este módulo abre.
 *
 * Una medición:
 * `{ key, source, provider, model, models, account, role, delegation_id, initiative, unit, block, units, run_id, session_id,
 *    agent_id, agent_type, tokens, unmeasured, cost_usd, duration_ms, turns, ending, started_at, recorded_at, … }`.
 *
 * - `tokens` va en el vocabulario neutral (`#runtime/usage-formats`), o es
 *   null: entonces `unmeasured` dice por qué. Nunca se estima.
 * - `cost_usd` es el que informa el proveedor, o null: Nilo no tiene precios.
 * - `profile`, `effort` y `executor` (M0, 22.5.0) los da la delegación o la
 *   sesión que la ejecutó, nunca se deducen del modelo: una línea sin ellos es
 *   `sin-perfil`/`sin-ejecutor`. `executor` es `<proveedor>:<superficie>`
 *   (`claude:subagent`, `claude:external-cli`, `codex:session`…).
 * - `key` agrupa las mediciones de una misma ejecución (`agent:`, `run:`,
 *   `session:`). Un subagente que se detiene y se reanuda, o una sesión que se
 *   mide tras cada turno, deja varias líneas con lo acumulado: al leer gana la
 *   última de cada clave (la regla de `229a73b`, generalizada aquí). Una línea
 *   sin clave no se puede unir a otra y cuenta sola.
 */

export const USAGE_SOURCES = Object.freeze(["subagent", "session", "external-run"]);

const KEY_FIELD = Object.freeze({ subagent: ["agent", "agent_id"], session: ["session", "session_id"], "external-run": ["run", "run_id"] });

export const usageLedgerPath = (root) => join(harnessPaths(root).runtime, "metrics", "usage.jsonl");

/** La clave de la ejecución que mide, o null si no tiene con qué unirse a otra. */
export function measurementKey(measurement) {
  const [prefix, field] = KEY_FIELD[measurement?.source] ?? [];
  const id = field ? measurement[field] : null;
  return typeof id === "string" && id ? `${prefix}:${id}` : null;
}

/** La medición tal como se guarda: tokens neutrales o null con su motivo, y su clave. */
export function normalizeMeasurement(measurement, now = new Date()) {
  if (!USAGE_SOURCES.includes(measurement?.source)) throw new Error(t`USAGE-SOURCE: ${JSON.stringify(measurement?.source)} no es una fuente de consumo (${USAGE_SOURCES.join(", ")})`);
  if (typeof measurement.provider !== "string" || !measurement.provider) throw new Error(t("USAGE-PROVIDER: una medición nombra su proveedor"));
  const measured = measurement.tokens && typeof measurement.tokens === "object";
  const line = { ...measurement, key: measurementKey(measurement), model: measurement.model ?? null,
    profile: measurement.profile ?? null, effort: measurement.effort ?? null, executor: measurement.executor ?? null,
    tokens: measured ? addTokens(emptyTokens(), measurement.tokens) : null,
    unmeasured: measured ? null : measurement.unmeasured ?? t("el proveedor no informó su uso"),
    cost_usd: Number.isFinite(measurement.cost_usd) ? measurement.cost_usd : null,
    recorded_at: measurement.recorded_at ?? now.toISOString() };
  return line;
}

/** Deja una medición. Se añade bajo el candado del registro: dos hooks a la vez no mezclan sus líneas. */
export async function recordUsage(root, measurement, { now = new Date() } = {}) {
  const line = normalizeMeasurement(measurement, now);
  const paths = harnessPaths(root);
  await mkdir(join(paths.runtime, "metrics"), { recursive: true });
  await withLock(paths.locks, "usage-ledger", () => appendFile(usageLedgerPath(root), `${JSON.stringify(line)}\n`, "utf8"));
  return line;
}

/** Las mediciones tal como quedaron, en orden; una línea que no es JSON se ignora. */
export async function readUsageEvents(root) {
  const path = usageLedgerPath(root);
  if (!(await exists(path))) return [];
  return (await readFile(path, "utf8")).split("\n").filter(Boolean).flatMap((line) => {
    try { const entry = JSON.parse(line); return entry && typeof entry === "object" && !Array.isArray(entry) ? [entry] : []; } catch { return []; }
  });
}

const matches = (value, wanted) => wanted === undefined || wanted === null || value === wanted;

/**
 * Una medición por ejecución, la última de cada clave, filtradas por fuente,
 * rango (`since`/`until` sobre `recorded_at`), proveedor, modelo, rol,
 * initiative o sesión. Se lee una vez por llamada.
 */
/** El perfil de una medición: el suyo, o `sin-perfil` si no lo trae (las de antes de 22.5.0 no se deducen del modelo). */
export const usageProfile = (entry) => entry.profile ?? "sin-perfil";
export const usageExecutor = (entry) => entry.executor ?? "sin-ejecutor";
/** La cuenta de una medición, `claude:trabajo`; `claude:sin-cuenta` si no se supo cuál era (MC5, 1.7.3). */
export const usageAccount = (entry) => `${entry.provider ?? "sin-proveedor"}:${entry.account ?? "sin-cuenta"}`;

export async function readUsage(root, { source, since, until, provider, model, role, initiative, session, profile, executor, account } = {}) {
  for (const [name, value] of [["since", since], ["until", until]]) {
    if (value !== undefined && value !== null && Number.isNaN(Date.parse(value))) throw new Error(t`--${name} debe ser una fecha ISO`);
  }
  const executions = new Map();
  for (const [index, event] of (await readUsageEvents(root)).entries()) {
    const key = typeof event.key === "string" && event.key ? event.key : `line:${index}`;
    executions.delete(key);
    executions.set(key, event);
  }
  return [...executions.values()].filter((entry) => matches(entry.source, source) && matches(entry.provider, provider)
    && matches(entry.model, model) && matches(entry.role, role) && matches(entry.initiative, initiative) && matches(entry.session_id, session)
    && matches(usageAccount(entry), account) && matches(usageProfile(entry), profile) && (executor === undefined || executor === null || usageExecutor(entry) === executor || usageExecutor(entry).split(":")[0] === executor)
    && (since === undefined || since === null || Date.parse(entry.recorded_at) >= Date.parse(since))
    && (until === undefined || until === null || Date.parse(entry.recorded_at) <= Date.parse(until)));
}

function totalsOf(entries) {
  const tokens = emptyTokens();
  let cost = null;
  for (const entry of entries) {
    if (entry.tokens) addTokens(tokens, entry.tokens);
    if (Number.isFinite(entry.cost_usd)) cost = (cost ?? 0) + entry.cost_usd;
  }
  return { executions: entries.length, measured: entries.filter((entry) => entry.tokens).length, unmeasured: entries.filter((entry) => !entry.tokens).length,
    tokens, total: totalTokens(tokens), cost_usd: cost };
}

/** Totales y su reparto por proveedor, modelo, rol y fuente. Lo que no tiene valor va como `sin-<campo>`. */
export function usageTotals(entries) {
  const group = (field, empty) => {
    const groups = new Map();
    for (const entry of entries) {
      const name = entry[field] ?? empty;
      if (groups.has(name)) groups.get(name).push(entry); else groups.set(name, [entry]);
    }
    return Object.fromEntries([...groups.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([name, group]) => [name, totalsOf(group)]));
  };
  return { ...totalsOf(entries), by_provider: group("provider", "sin-proveedor"), by_model: group("model", "sin-modelo"),
    by_role: group("role", "sin-delegacion"), by_source: group("source", "sin-fuente"),
    by_profile: group("profile", "sin-perfil"), by_executor: group("executor", "sin-ejecutor") };
}

/** Donde los subagentes dejaban sus métricas hasta 22.0.0. Sólo lo lee la importación de `upgrade` (U1). */
const LEGACY_SUBAGENTS = ".Nilo/runtime/metrics/subagents.jsonl";

/** Los tokens de una línea de `subagents.jsonl`: el vocabulario de Anthropic de antes de 22.1.0 (`cache_creation`). */
const legacyTokens = (tokens) => (tokens && typeof tokens === "object"
  ? addTokens(emptyTokens(), { input: tokens.input, output: tokens.output, cache_read: tokens.cache_read, cache_write: tokens.cache_creation ?? tokens.cache_write })
  : null);

/**
 * La importación de `subagents.jsonl` al registro (U1, 22.1.0), sin escribirla:
 * el contenido del registro con cada línea antigua como medición de un
 * subagente de Claude, y el fichero que se retira. Las líneas antiguas van
 * delante de las que ya hubiera: si un subagente se midió también después,
 * gana su medición nueva. Sin `subagents.jsonl` no hay nada que hacer, así que
 * un segundo `upgrade` deja el registro igual.
 */
export async function legacySubagentImport(root) {
  const path = join(root, LEGACY_SUBAGENTS);
  if (!(await exists(path))) return { target: null, retirement: null, imported: 0 };
  const legacy = (await readFile(path, "utf8")).split("\n").filter(Boolean).flatMap((line) => {
    try { const entry = JSON.parse(line); return entry && typeof entry === "object" && !Array.isArray(entry) ? [entry] : []; } catch { return []; }
  });
  const imported = legacy.map((entry) => {
    const measurement = { ...entry, source: "subagent", provider: "claude", tokens: legacyTokens(entry.tokens), unmeasured: entry.tokens ? null : t("la línea de subagents.jsonl no tenía tokens") };
    return JSON.stringify(normalizeMeasurement(measurement, new Date(entry.recorded_at ?? Date.now())));
  });
  const current = (await exists(usageLedgerPath(root))) ? await readFile(usageLedgerPath(root), "utf8") : "";
  const content = `${[...imported, ...current.split("\n").filter(Boolean)].join("\n")}${imported.length || current ? "\n" : ""}`;
  return { target: { relative_path: ".Nilo/runtime/metrics/usage.jsonl", content }, retirement: { relative_path: LEGACY_SUBAGENTS, path }, imported: imported.length };
}

/**
 * El registro sin las mediciones que otra posterior de la misma ejecución sustituye
 * (RT2, 1.8.0): `readUsage` ya sólo usaba la última, así que nada cambia al leerlo. Una
 * sesión deja una por turno. Sin `apply` sólo dice cuánto sobra.
 */
export async function compactUsage(root, { apply = false } = {}) {
  const path = usageLedgerPath(root);
  const work = async () => {
    if (!(await exists(path))) return { lines: 0, bytes: 0 };
    const text = await readFile(path, "utf8"); const lines = text.split("\n").filter(Boolean);
    const kept = (await readUsage(root)).map((entry) => `${JSON.stringify(entry)}\n`).join("");
    const result = { lines: lines.length - kept.split("\n").length + 1, bytes: Buffer.byteLength(text) - Buffer.byteLength(kept) };
    if (apply && result.lines) await writeTextAtomic(path, kept);
    return result;
  };
  return apply ? withLock(harnessPaths(root).locks, "usage-ledger", work) : work();
}
