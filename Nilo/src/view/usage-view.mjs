import { join } from "node:path";
import { exists } from "#core/paths";
import { agentPaths } from "#agents/delegation-store";
import { activePauses } from "#agents/external-providers";
import { externalRunPath, listExternalRuns } from "#agents/external-runs";
import { t } from "#core/texts";
import { codeRunPath } from "#execution/code-run";
import { usageAccount, usageLedgerPath, readUsage, usageTotals } from "#runtime/usage-ledger";
import { readAccountLimits } from "#runtime/account-limits";
import { addTokens, emptyTokens, totalTokens } from "#runtime/usage-formats";
import { auditsBy, compareMeasures, firstPassOf, readOutcomes, roundsOf, unitMeasures } from "#runtime/outcomes";
import { adviceFrom } from "#runtime/profile-advice";
import { listDelegations } from "#agents/delegation-store";
import { isCodeRole } from "#agents/roles";

/**
 * El consumo que ve el Observatorio (O1 y O2, 22.2.0), de un solo lector.
 *
 * Hasta 22.1.0 la vista sólo llevaba `agents.metrics`: totales por rol de los
 * subagentes de Claude, sin proveedor, modelo, tiempo ni final. Aquí sale del
 * registro de consumo (`#runtime/usage-ledger`, el único dueño) y de las pausas
 * de los proveedores (`activePauses`), y se cruza con lo que dice el resultado
 * del trabajo: los code-runs (rondas), los registros de bloque (auditorías) y
 * el árbol (units terminadas). No abre ningún fichero por su cuenta.
 *
 * - `usageView` da los agregados: la sección `usage` del modelo de la vista.
 * - `usageDetail` añade las ejecuciones con sus fuentes: `/api/usage`.
 *
 * Una ejecución sin medir cuenta aparte (`unmeasured`) y nunca como cero
 * tokens: los totales, las series y la matriz sólo suman lo medido.
 */

export const USAGE_FILTERS = Object.freeze(["since", "until", "provider", "model", "role", "initiative", "profile", "executor", "account"]);

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Por debajo de este rango las series van por hora; por encima, por día. */
export const HOURLY_SPAN_MS = 48 * HOUR;
const DETAIL_LIMIT = 500;
const LEDGER = ".Nilo/runtime/metrics/usage.jsonl";

function filterError(message) {
  return Object.assign(new Error(`VIEW-USAGE-FILTER: ${message}`), { code: "VIEW-USAGE-FILTER" });
}

/**
 * Los filtros de una consulta, validados: fechas ISO en `since` y `until`,
 * texto no vacío en el resto. Un filtro que no existe es un error: callarlo
 * daría cifras sin filtrar como si lo estuvieran.
 */
export function usageFilters(params = {}) {
  const entries = params instanceof URLSearchParams ? [...params.entries()] : Object.entries(params);
  const filters = {};
  for (const [name, raw] of entries) {
    if (name === "limit") continue;
    if (!USAGE_FILTERS.includes(name)) throw filterError(t`${name} no es un filtro (${USAGE_FILTERS.join(", ")})`);
    const value = typeof raw === "string" ? raw.trim() : raw;
    if (value === undefined || value === null || value === "") continue;
    if (typeof value !== "string") throw filterError(t`${name} debe ser texto`);
    if ((name === "since" || name === "until") && Number.isNaN(Date.parse(value))) throw filterError(t`${name} debe ser una fecha ISO, no ${JSON.stringify(value)}`);
    filters[name] = value;
  }
  if (filters.since && filters.until && Date.parse(filters.since) > Date.parse(filters.until)) throw filterError(t("since va después de until"));
  return filters;
}

const timeOf = (entry) => Date.parse(entry.recorded_at);
const average = (values) => (values.length ? Math.round(values.reduce((sum, value) => sum + value, 0) / values.length) : null);
const numbers = (entries, field) => entries.map((entry) => entry[field]).filter((value) => Number.isFinite(value) && value >= 0);

function measuredTotals(entries) {
  const tokens = emptyTokens();
  let cost = null;
  for (const entry of entries) {
    if (entry.tokens) addTokens(tokens, entry.tokens);
    if (Number.isFinite(entry.cost_usd)) cost = (cost ?? 0) + entry.cost_usd;
  }
  return { executions: entries.length, measured: entries.filter((entry) => entry.tokens).length, unmeasured: entries.filter((entry) => !entry.tokens).length,
    tokens, total: totalTokens(tokens), cost_usd: cost };
}

function groupBy(entries, keyOf) {
  const groups = new Map();
  for (const entry of entries) {
    const key = keyOf(entry);
    if (groups.has(key)) groups.get(key).push(entry); else groups.set(key, [entry]);
  }
  return groups;
}

/** Tokens por proveedor y por modelo en el tiempo: por hora en menos de 48 h, por día si no. */
function series(entries) {
  const timed = entries.filter((entry) => Number.isFinite(timeOf(entry)));
  if (!timed.length) return { bucket: null, buckets: [], executions: [], unmeasured: [], by_provider: {}, by_model: {} };
  const times = timed.map(timeOf);
  const [first, last] = [Math.min(...times), Math.max(...times)];
  const size = last - first < HOURLY_SPAN_MS ? HOUR : DAY;
  const floor = (time) => Math.floor(time / size) * size;
  const buckets = [];
  for (let time = floor(first); time <= floor(last); time += size) buckets.push(time);
  const index = (entry) => (floor(timeOf(entry)) - buckets[0]) / size;
  const zeros = () => buckets.map(() => 0);
  const executions = zeros();
  const unmeasured = zeros();
  const dimension = (field, empty) => {
    const out = {};
    for (const entry of timed) {
      if (!entry.tokens) continue;
      const name = entry[field] ?? empty;
      (out[name] ??= zeros())[index(entry)] += totalTokens(entry.tokens);
    }
    return Object.fromEntries(Object.entries(out).sort(([left], [right]) => left.localeCompare(right)));
  };
  for (const entry of timed) {
    executions[index(entry)] += 1;
    if (!entry.tokens) unmeasured[index(entry)] += 1;
  }
  return { bucket: size === HOUR ? "hour" : "day", buckets: buckets.map((time) => new Date(time).toISOString()), executions, unmeasured,
    by_provider: dimension("provider", "sin-proveedor"), by_model: dimension("model", "sin-modelo") };
}

/** Una fila por proveedor y modelo: lo medido, lo sin medir, el coste informado, la duración y los turnos. */
function rows(entries) {
  return [...groupBy(entries, (entry) => JSON.stringify([entry.provider ?? "sin-proveedor", entry.model ?? "sin-modelo"])).entries()]
    .map(([key, group]) => {
      const [provider, model] = JSON.parse(key);
      const durations = numbers(group, "duration_ms");
      const turns = numbers(group, "turns");
      return { provider, model, ...measuredTotals(group), duration: { measured: durations.length, avg_ms: average(durations) },
        turns: { measured: turns.length, avg: average(turns) } };
    })
    .sort((left, right) => right.total - left.total || left.provider.localeCompare(right.provider) || left.model.localeCompare(right.model));
}

/**
 * Una fila por cuenta (MC5, 1.7.3): lo que gastó en este proyecto y lo que le
 * queda, según la última lectura de su proveedor en esta máquina. También salen
 * las que aún no han trabajado aquí, para poder elegir una antes de agotar otra.
 */
function accounts(entries, limits) {
  const groups = groupBy(entries, usageAccount);
  return [...new Set([...groups.keys(), ...limits.keys()])].map((account) => {
    const { executions, measured, unmeasured, total, cost_usd: cost } = measuredTotals(groups.get(account) ?? []);
    return { account, provider: account.split(":")[0], known: !account.endsWith(":sin-cuenta"), executions, measured, unmeasured, total, cost_usd: cost, limits: null, ...limits.get(account) };
  }).sort((left, right) => right.total - left.total || left.account.localeCompare(right.account));
}

/** Cómo terminó cada ejecución que informa su final (los runs externos); las que no lo informan van en `sin-final`. */
function endings(entries) {
  return Object.fromEntries([...groupBy(entries, (entry) => entry.ending ?? "sin-final").entries()].map(([name, group]) => [name, group.length])
    .sort(([left], [right]) => left.localeCompare(right)));
}

function unmeasuredReasons(entries) {
  return Object.fromEntries([...groupBy(entries.filter((entry) => !entry.tokens), (entry) => entry.unmeasured ?? t("sin motivo")).entries()]
    .map(([reason, group]) => [reason, group.length]));
}

/**
 * Lo que la matriz cruza con el consumo: los resultados, del mismo lector que
 * `nilo metrics` (`#runtime/outcomes`, G1, 22.4.1), y los ficheros que
 * sostienen cada ejecución.
 */
export async function usageContext(root) {
  const [outcomes, externalRuns, delegations] = await Promise.all([readOutcomes(root), listExternalRuns(root), listDelegations(root)]);
  // El run de código que se enlaza es el vigente de la unit, si existe: una unit del registro sin run no lleva a ningún fichero.
  const runFiles = new Map();
  for (const unit of outcomes.rounds.keys()) {
    const path = codeRunPath(root, unit);
    if (await exists(path)) runFiles.set(unit, path);
  }
  // Igual con los runs de otro proveedor: sólo se enlaza el que tiene registro.
  const externalFiles = new Map(externalRuns.map((run) => [run.run_id, externalRunPath(root, run.run_id)]));
  return { ...outcomes, runFiles, externalFiles, externalRuns, delegations };
}

/**
 * La matriz rol × modelo: por celda, cuántas ejecuciones la sostienen y los
 * tokens por unit terminada. Cada celda lleva sólo lo que su rol causa (G1,
 * 22.4.1): las rondas y la primera auditoría son de las ejecuciones de
 * implementación (developer, ui-ux) de las units del bloque; la celda del
 * auditor lleva las auditorías que hizo; las demás, ninguna de las dos. Una
 * métrica sin datos es null (la celda se ve vacía), nunca cero.
 */
function matrix(entries, outcomes) {
  const { units } = outcomes;
  const none = { rounds: { runs: 0, avg: null }, first_pass: { audits: 0, passed: 0, rate: null } };
  const cells = [...groupBy(entries, (entry) => JSON.stringify([entry.role ?? "sin-rol", entry.model ?? "sin-modelo"])).entries()].map(([key, group]) => {
    const [role, model] = JSON.parse(key);
    const unitIds = [...new Set(group.flatMap((entry) => [entry.unit, ...(entry.units ?? [])]).filter(Boolean))];
    const results = isCodeRole(role)
      ? { rounds: roundsOf(outcomes, unitIds), first_pass: firstPassOf(outcomes, { units: unitIds, blocks: group.map((entry) => entry.block) }) }
      : { ...none, ...(role === "auditor" ? { audits: auditsBy(outcomes, group.map((entry) => entry.agent_id)) } : {}) };
    const done = group.filter((entry) => entry.tokens && entry.unit && units.get(entry.unit)?.status === "DONE");
    const doneUnits = new Set(done.map((entry) => entry.unit));
    return { role, model, executions: group.length, measured: group.filter((entry) => entry.tokens).length,
      total: totalTokens(measuredTotals(group).tokens), ...results,
      tokens_per_done_unit: { units: doneUnits.size, value: doneUnits.size ? Math.round(done.reduce((sum, entry) => sum + totalTokens(entry.tokens), 0) / doneUnits.size) : null } };
  });
  const roles = [...new Set(cells.map((cell) => cell.role))].sort();
  const models = [...new Set(cells.map((cell) => cell.model))].sort();
  return { roles, models, cells };
}

/** Las mediciones filtradas y sus agregados, de una sola lectura del registro. */
async function collect(root, filters, { now, context, env }) {
  const valid = usageFilters(filters);
  const [entries, pauses, crossed, limits] = await Promise.all([readUsage(root, valid), activePauses(root, { now: now.getTime(), env }), context ?? usageContext(root), readAccountLimits({ env, now })]);
  return { entries, crossed, view: aggregate(entries, { filters: valid, pauses, crossed, limits }) };
}

function aggregate(entries, { filters, pauses, crossed, limits }) {
  const times = entries.map(timeOf).filter(Number.isFinite);
  const totals = usageTotals(entries);
  return { source: LEDGER, filters,
    range: times.length ? { from: new Date(Math.min(...times)).toISOString(), to: new Date(Math.max(...times)).toISOString() } : null,
    totals: { executions: totals.executions, measured: totals.measured, unmeasured: totals.unmeasured, tokens: totals.tokens, total: totals.total, cost_usd: totals.cost_usd,
      by_provider: totals.by_provider, by_model: totals.by_model, by_role: totals.by_role, by_source: totals.by_source,
      by_profile: totals.by_profile, by_executor: totals.by_executor },
    unmeasured_reasons: unmeasuredReasons(entries),
    providers: Object.keys(totals.by_provider), models: Object.keys(totals.by_model), initiatives: [...new Set(entries.map((entry) => entry.initiative).filter(Boolean))].sort(),
    profiles: Object.keys(totals.by_profile), executors: Object.keys(totals.by_executor),
    accounts: accounts(entries, limits),
    series: series(entries), rows: rows(entries), endings: endings(entries), pauses, matrix: matrix(entries, crossed),
    // Perfiles y ejecutores comparados por unit (M1, 22.5.0): el mismo lector que nilo metrics.
    comparison: (() => { const measures = unitMeasures(crossed, entries, { delegations: crossed.delegations ?? [], externalRuns: crossed.externalRuns ?? [] });
      return { by_profile: compareMeasures(measures, "profiles"), by_executor: compareMeasures(measures, "executors") }; })() };
}

/** Los agregados del consumo con los filtros dados: la sección `usage` del modelo, sin filtros. */
export async function usageView(root, filters = {}, { now = new Date(), context = null, env = process.env } = {}) {
  const { view, entries, crossed } = await collect(root, filters, { now, context, env });
  // Qué configuración rinde más (PF2, 1.7.3), del proyecto entero: con un filtro se compararía otra cosa.
  return Object.keys(view.filters).length ? view : { ...view, advice: await adviceFrom(root, { entries, outcomes: crossed, delegations: crossed.delegations ?? [], now }) };
}

/** De dónde sale una ejecución: la línea del registro, y su delegación, su run externo y el run de código de su unit si los tiene. */
function sources(root, entry, { runFiles, externalFiles }) {
  const shown = (path) => path.slice(root.length + 1).replaceAll("\\", "/");
  return { ledger: shown(usageLedgerPath(root)),
    delegation: entry.delegation_id ? shown(join(agentPaths(root).delegations, `${entry.delegation_id}.json`)) : null,
    external_run: externalFiles.has(entry.run_id) ? shown(externalFiles.get(entry.run_id)) : null,
    code_run: runFiles.has(entry.unit) ? shown(runFiles.get(entry.unit)) : null };
}

/**
 * `/api/usage`: los agregados con los filtros y las ejecuciones que los
 * sostienen, las más recientes primero, hasta `limit`.
 */
export async function usageDetail(root, params = {}, { now = new Date(), env = process.env } = {}) {
  const limitRaw = params instanceof URLSearchParams ? params.get("limit") : params.limit;
  const limit = limitRaw === undefined || limitRaw === null || limitRaw === "" ? DETAIL_LIMIT : Number.parseInt(limitRaw, 10);
  if (!Number.isInteger(limit) || limit < 1) throw filterError(t`limit debe ser un entero positivo, no ${JSON.stringify(limitRaw)}`);
  const { entries: found, crossed, view } = await collect(root, params, { now, context: null, env });
  const entries = [...found].sort((left, right) => String(right.recorded_at).localeCompare(String(left.recorded_at)));
  const executions = entries.slice(0, limit).map((entry) => ({ key: entry.key ?? null, source: entry.source, provider: entry.provider, account: usageAccount(entry), model: entry.model ?? null,
    role: entry.role ?? null, initiative: entry.initiative ?? null, unit: entry.unit ?? null, block: entry.block ?? null, delegation_id: entry.delegation_id ?? null,
    run_id: entry.run_id ?? null, session_id: entry.session_id ?? null, tokens: entry.tokens ?? null, total: entry.tokens ? totalTokens(entry.tokens) : null,
    unmeasured: entry.tokens ? null : entry.unmeasured ?? null, cost_usd: entry.cost_usd ?? null, duration_ms: entry.duration_ms ?? null, turns: entry.turns ?? null,
    ending: entry.ending ?? null, started_at: entry.started_at ?? null, recorded_at: entry.recorded_at ?? null, sources: sources(root, entry, crossed) }));
  return { ...view, executions, executions_total: entries.length, limit };
}
