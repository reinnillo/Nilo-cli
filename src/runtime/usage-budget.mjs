import { p, t } from "#core/texts";
import { readHarnessConfig } from "#install/install";
import { readUsage } from "#runtime/usage-ledger";
import { totalTokens } from "#runtime/usage-formats";
import { PROVIDER_IDS } from "#agents/roles";

/**
 * El presupuesto de consumo por ventana (CO2, 1.5.0).
 *
 * Nilo mide lo que gasta cada ejecución (el registro de consumo, L1 22.1.0),
 * pero hasta aquí esa medida no gobernaba nada: el despertar sólo frenaba
 * después de agotar la cuenta, con la pausa que deja `EXHAUSTED`. El cupo de la
 * cuenta no lo publica el proveedor, así que sin un número declarado ninguna
 * regla puede cortar a tiempo. Este módulo es el dueño de ese número y de la
 * decisión: `agent_runtime.budget.<proveedor>` declara cuántos tokens puede
 * gastar el automático en una ventana deslizante (`window_hours`, 5 por defecto)
 * y a qué porcentaje deja de lanzar (`stop_at_pct`, 70).
 *
 * Lo gastado es la suma de `totalTokens` (el mismo sumador que el resto de Nilo;
 * la lectura de caché se da aparte) de las mediciones del proveedor registradas
 * dentro de la ventana. A eso se suma lo que reserva lo que ya corre: cada
 * ejecución viva cuenta lo que gastó de media una ejecución terminada de ese
 * proveedor en este proyecto (sin datos, nada). El presupuesto es de Nilo, no de
 * la cuenta: lo que el propietario gasta fuera de Nilo no está en el registro.
 */

export const DEFAULT_BUDGET = Object.freeze({ window_hours: 5, stop_at_pct: 70 });
const HOUR = 3_600_000;

const positiveInteger = (value) => Number.isInteger(value) && value > 0;

/** Los problemas de `agent_runtime.budget` (vacío si es válido). */
export function budgetProblems(budget) {
  if (budget === undefined) return [];
  if (!budget || typeof budget !== "object" || Array.isArray(budget)) return [t("budget es { <proveedor>: { tokens_per_window, window_hours?, stop_at_pct? } }")];
  const problems = [];
  for (const [provider, entry] of Object.entries(budget)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) { problems.push(t`budget.${provider} es { tokens_per_window, window_hours?, stop_at_pct? }`); continue; }
    for (const key of Object.keys(entry)) {
      if (!["tokens_per_window", "window_hours", "stop_at_pct"].includes(key)) problems.push(t`budget.${provider}.${key}: sólo tokens_per_window, window_hours y stop_at_pct`);
    }
    if (!positiveInteger(entry.tokens_per_window)) problems.push(t`budget.${provider}.tokens_per_window es un entero mayor que 0`);
    if (entry.window_hours !== undefined && !(Number.isFinite(entry.window_hours) && entry.window_hours > 0)) problems.push(t`budget.${provider}.window_hours es un número de horas mayor que 0`);
    if (entry.stop_at_pct !== undefined && !(Number.isFinite(entry.stop_at_pct) && entry.stop_at_pct > 0 && entry.stop_at_pct <= 100)) {
      problems.push(t`budget.${provider}.stop_at_pct es un porcentaje entre 1 y 100`);
    }
  }
  return problems;
}

/** El presupuesto declarado de `provider`, con los valores por defecto, o null si no hay (o no es válido: entonces lo dice validate). */
export async function declaredBudget(root, provider) {
  const config = await readHarnessConfig(root).catch(() => null);
  const budget = config?.agent_runtime?.budget;
  if (!budget || budgetProblems(budget).length || !budget[provider]) return null;
  return { ...DEFAULT_BUDGET, ...budget[provider] };
}

/** Lo que gastó de media una ejecución terminada y medida, o 0 sin datos. */
function meanExecution(entries) {
  const measured = entries.filter((entry) => entry.tokens);
  return measured.length ? Math.round(measured.reduce((sum, entry) => sum + totalTokens(entry.tokens), 0) / measured.length) : 0;
}

/**
 * El estado del presupuesto de `provider` ahora, o null sin presupuesto
 * declarado. `live` es cuántas ejecuciones de ese proveedor siguen corriendo.
 * `reached` dice si lo gastado más lo reservado llega al corte; `reopens_at`,
 * cuándo deja de llegar porque lo más antiguo sale de la ventana (null si lo
 * reservado solo ya llega).
 */
export async function budgetStatus(root, provider, { now = Date.now(), live = 0 } = {}) {
  const budget = await declaredBudget(root, provider);
  if (!budget) return null;
  const windowMs = budget.window_hours * HOUR;
  const since = new Date(now - windowMs).toISOString();
  const all = await readUsage(root, { provider });
  const inWindow = all.filter((entry) => Date.parse(entry.recorded_at) >= Date.parse(since) && Date.parse(entry.recorded_at) <= now)
    .sort((left, right) => Date.parse(left.recorded_at) - Date.parse(right.recorded_at));
  const spentOf = (entries) => entries.reduce((sum, entry) => sum + (entry.tokens ? totalTokens(entry.tokens) : 0), 0);
  const spent = spentOf(inWindow);
  const cacheRead = inWindow.reduce((sum, entry) => sum + (Number.isFinite(entry.tokens?.cache_read) ? entry.tokens.cache_read : 0), 0);
  const reserved = live * meanExecution(all);
  const cutoff = Math.floor(budget.tokens_per_window * budget.stop_at_pct / 100);
  const reached = spent + reserved >= cutoff;
  let reopensAt = null;
  if (reached && reserved < cutoff) {
    let remaining = spent;
    for (const entry of inWindow) {
      remaining -= entry.tokens ? totalTokens(entry.tokens) : 0;
      if (remaining + reserved < cutoff) { reopensAt = new Date(Date.parse(entry.recorded_at) + windowMs).toISOString(); break; }
    }
  }
  return { provider, tokens_per_window: budget.tokens_per_window, window_hours: budget.window_hours, stop_at_pct: budget.stop_at_pct,
    cutoff, spent, cache_read: cacheRead, reserved, live, window_start: since, reached, reopens_at: reopensAt,
    pct: Math.round(((spent + reserved) / budget.tokens_per_window) * 1000) / 10 };
}

/** El porqué de un presupuesto alcanzado, como lo dicen el despertar y la admisión. */
export function describeBudget(status) {
  return t(p`el automático de ${status.provider} gastó ${status.spent} tokens en las últimas ${status.window_hours} h`,
    p`${status.reserved ? t` y lo que corre reserva ${status.reserved}` : ""}: llega al corte de ${status.cutoff} `,
    p`(el ${status.stop_at_pct} % de ${status.tokens_per_window}, agent_runtime.budget.${status.provider})`,
    p`${status.reopens_at ? t`; vuelve a lanzar desde ${status.reopens_at}` : ""}`);
}

/**
 * Lo gastado por ventana de cada proveedor con presupuesto, como lo da el parte
 * (`nilo report`): sin lo que reserva lo que corre, que es de la admisión. Vacío
 * sin presupuesto declarado.
 */
export async function budgetReport(root, { now = Date.now() } = {}) {
  const config = await readHarnessConfig(root).catch(() => null);
  const providers = Object.keys(config?.agent_runtime?.budget ?? {}).filter((provider) => PROVIDER_IDS.includes(provider) || provider === "gemini");
  const report = [];
  for (const provider of providers) {
    const status = await budgetStatus(root, provider, { now });
    if (status) report.push({ provider, spent: status.spent, cache_read: status.cache_read, cutoff: status.cutoff, tokens_per_window: status.tokens_per_window,
      window_hours: status.window_hours, pct: status.pct, reached: status.reached, reopens_at: status.reopens_at,
      note: t("el presupuesto es de Nilo, no de la cuenta: lo que se gasta fuera de Nilo no está aquí") });
  }
  return report;
}