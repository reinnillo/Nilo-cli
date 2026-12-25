import { resolveProject } from "#core/paths";
import { modelClass, modelFamily } from "#agents/model-catalog";
import { projectRoleProfile } from "#agents/model-profile";
import { PROFILE_RISKS, PROVIDER_IDS, riskTier } from "#agents/roles";
import { listDelegations } from "#agents/delegation-store";
import { t } from "#core/texts";
import { readOutcomes } from "#runtime/outcomes";
import { totalTokens } from "#runtime/usage-formats";
import { readUsage } from "#runtime/usage-ledger";

/**
 * Qué configuración le rinde más a este proyecto, con sus propias medidas (PF2,
 * 1.7.3). Propone y no cambia nada: el propietario acepta con el comando.
 *
 * - Compara tareas del mismo rol, riesgo y proveedor: los tokens de dos
 *   proveedores no son la misma unidad, y una tarea difícil no se parece a una fácil.
 * - Cuenta todo lo que costó la unit hasta terminar, con sus vueltas y lo que
 *   gastaron los demás roles en ella: un modelo barato que obliga a repetir sale
 *   caro. Lo de un bloque se reparte entre sus units.
 * - Sólo los roles que entregan. Un auditor que deja pasar más parece más barato.
 * - Con pocas units no dice nada, y a un modelo más pesado sólo invita si el
 *   proveedor informó el coste: sus tokens gastan más cupo que los de uno ligero,
 *   y Nilo no se inventa cuánto.
 */

/** Units terminadas que hacen falta de cada configuración para compararla. */
export const MIN_UNITS = 5;
/** Lo que tiene que ahorrar para proponerla: por debajo, es la diferencia entre unas tareas y otras. */
const MIN_SAVING = 0.15;
const WINDOW_DAYS = 90;
const ROLES = Object.freeze(["developer", "ui-ux", "debugger", "hack"]);

const median = (values) => { const sorted = [...values].sort((left, right) => left - right); const middle = sorted.length >> 1; return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2; };
const unitsOf = (entry) => [...new Set([entry.unit, ...(entry.units ?? [])].filter(Boolean))];
const familyOf = (model) => modelFamily(model) ?? model;
const label = ({ model, effort }) => `${model}${effort ? ` ${effort}` : ""}`;

/** Las configuraciones con que se hizo cada grupo comparable, con lo que gastó cada unit hasta terminar. */
function configurations(outcomes, entries, delegations) {
  const byUnit = new Map();
  for (const entry of entries) for (const unit of unitsOf(entry)) (byUnit.get(unit) ?? byUnit.set(unit, []).get(unit)).push(entry);
  const groups = new Map();
  const excluded = { mixed: 0, unmeasured: 0 };
  for (const [unit, spent] of byUnit) {
    const { status, risk } = outcomes.units.get(unit) ?? {};
    if (status !== "DONE" || !riskTier(risk)) continue;
    const share = (value) => spent.reduce((sum, entry) => sum + value(entry) / unitsOf(entry).length, 0);
    for (const role of ROLES) {
      const own = spent.filter((entry) => entry.role === role);
      if (!own.length) continue;
      // Hecha con dos configuraciones no dice nada de ninguna; con una ejecución sin medir, su gasto sería menor que el real.
      const used = new Set(own.map((entry) => JSON.stringify([entry.provider, familyOf(entry.model), entry.effort ?? null])));
      if (used.size > 1) { excluded.mixed += 1; continue; }
      if (spent.some((entry) => !entry.tokens) || !own[0].model) { excluded.unmeasured += 1; continue; }
      const [provider, model, effort] = JSON.parse([...used][0]);
      const key = JSON.stringify([role, riskTier(risk), provider]);
      const group = groups.get(key) ?? groups.set(key, new Map()).get(key);
      const found = group.get(label({ model, effort })) ?? group.set(label({ model, effort }), { model, effort, samples: [] }).get(label({ model, effort }));
      const rounds = outcomes.rounds.get(unit) ?? [];
      const launches = delegations.filter((entry) => entry.to_role === role && (entry.work_item_id === unit || (entry.work_item_ids ?? []).includes(unit))).length;
      found.samples.push({ tokens: share((entry) => totalTokens(entry.tokens)), cost: spent.every((entry) => Number.isFinite(entry.cost_usd)) ? share((entry) => entry.cost_usd) : null,
        returns: Math.max(rounds.length ? Math.max(...rounds) - 1 : 0, launches - 1, 0) });
    }
  }
  return { groups, excluded };
}

/** Lo que se dice de un grupo: sus configuraciones, y si alguna rinde más que la que usa el proyecto. */
function judge({ role, risk, provider }, measured, current) {
  const shown = measured.map(({ model, effort, samples }) => ({ model, effort, units: samples.length, tokens: Math.round(median(samples.map((sample) => sample.tokens))),
    cost_usd: samples.every((sample) => sample.cost !== null) ? median(samples.map((sample) => sample.cost)) : null,
    returns: samples.reduce((sum, sample) => sum + sample.returns, 0) / samples.length, current: model === current.model && (effort === null || effort === current.effort) }))
    .sort((left, right) => left.tokens - right.tokens);
  const row = { role, risk, provider, current, configurations: shown };
  const using = shown.find((entry) => entry.current);
  const enough = shown.filter((entry) => entry.units >= MIN_UNITS);
  if (!using || using.units < MIN_UNITS || enough.length < 2) {
    return { ...row, verdict: "insufficient-data", why: t`hacen falta ${MIN_UNITS} units terminadas con lo que usas ahora (${label(current)}) y otras tantas con otra configuración` };
  }
  // Con coste informado en todas, manda el coste: es la misma unidad para cualquier modelo.
  const unit = enough.every((entry) => entry.cost_usd !== null) ? "cost_usd" : "tokens";
  const best = [...enough].sort((left, right) => left[unit] - right[unit])[0];
  const saving = using[unit] ? 1 - best[unit] / using[unit] : 0;
  if (best === using || saving < MIN_SAVING) return { ...row, verdict: "keep", why: t`${label(current)} es lo que menos gasta hasta terminar, o la diferencia no llega al ${MIN_SAVING * 100} %` };
  const command = `nilo profile:set --role ${role} --risk ${risk} --model ${best.model}${best.effort ? ` --effort ${best.effort}` : ""}`;
  const times = (value) => value.toFixed(1).replace(".", ",");
  const facts = t`${label(best)} gastó un ${Math.round(saving * 100)} % menos hasta terminar que ${label(using)} (${best.units} y ${using.units} units), con ${times(best.returns)} vueltas por unit frente a ${times(using.returns)}`;
  if (unit === "tokens" && modelClass(provider, best.model) === "heavy" && modelClass(provider, using.model) !== "heavy") {
    return { ...row, verdict: "heavier-model", why: t`${facts}; pero es un modelo más pesado, sus tokens gastan más cupo y el proveedor no informó cuánto: no se propone`, command };
  }
  return { ...row, verdict: "propose", saving_percent: Math.round(saving * 100), measured_in: unit, why: facts, command };
}

/** La comparación sobre lo ya leído: la usan `profile:advice` y la vista. */
export async function adviceFrom(root, { entries, outcomes, delegations = [], now = new Date() }) {
  const since = now.getTime() - WINDOW_DAYS * 86_400_000;
  const { groups, excluded } = configurations(outcomes, entries.filter((entry) => Date.parse(entry.recorded_at) >= since), delegations);
  const rows = [];
  for (const [key, configs] of groups) {
    const [role, risk, provider] = JSON.parse(key);
    if (!PROVIDER_IDS.includes(provider)) continue;
    // Lo que el proyecto usa de verdad, sin el ahorro de cupo de ahora mismo.
    const profile = await projectRoleProfile(root, provider, role, { risk, saving: false });
    rows.push(judge({ role, risk, provider }, [...configs.values()], { model: profile.family ?? familyOf(profile.model), effort: profile.thinking }));
  }
  rows.sort((left, right) => ROLES.indexOf(left.role) - ROLES.indexOf(right.role) || PROFILE_RISKS.indexOf(left.risk) - PROFILE_RISKS.indexOf(right.risk) || left.provider.localeCompare(right.provider));
  const proposals = rows.filter((row) => row.verdict === "propose");
  const status = proposals.length ? "proposals" : rows.some((row) => row.verdict !== "insufficient-data") ? "keep" : "insufficient-data";
  return { status, days: WINDOW_DAYS, minimum_units: MIN_UNITS, proposals, compared: rows, excluded,
    why: status === "proposals" ? t("medido en este proyecto, hasta terminar cada tarea; decides tú: nada se cambia solo")
      : status === "keep" ? t("lo que usas es lo que mejor rinde de lo medido en este proyecto")
        : t`todavía no hay datos suficientes: hacen falta ${MIN_UNITS} units terminadas del mismo rol y riesgo con cada configuración` };
}

/** `nilo profile:advice`. */
export async function profileAdvice({ project = ".", now = new Date() } = {}) {
  const root = await resolveProject(project);
  const [entries, outcomes, delegations] = await Promise.all([readUsage(root), readOutcomes(root), listDelegations(root)]);
  return adviceFrom(root, { entries, outcomes, delegations, now });
}
