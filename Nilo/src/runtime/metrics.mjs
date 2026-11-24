import { resolveProject } from "#core/paths";
import { readRunDocuments, routingAggregates } from "#execution/routing-trace";
import { compareMeasures, firstPassOf, readOutcomes, unitMeasures } from "#runtime/outcomes";
import { readUsage } from "#runtime/usage-ledger";
import { listDelegations } from "#agents/delegation-store";
import { listExternalRuns } from "#agents/external-runs";
import { summarizeSubagentMetrics } from "#runtime/subagent-metrics";
import { listWorkItems } from "#work/work-items";

/**
 * `nilo metrics`: lo que sólo Nilo sabe de su propio flujo (13.0.0, R5): las
 * métricas por rol que salen de la historia de cada unit, el enrutamiento y la
 * recuperación de las units de código, y lo que midieron los subagentes, leído
 * del registro de consumo (`#runtime/usage-ledger`, 22.1.0).
 *
 * Los resultados (rondas, primera auditoría, duración) salen del mismo lector
 * que la matriz del Observatorio (`#runtime/outcomes`, G1, 22.4.1): con el
 * mismo filtro dan la misma cifra, y lo que no se midió es `null`, no 0.
 */

function sum(values) { return values.reduce((total, value) => total + (Number.isFinite(value) ? value : 0), 0); }

function byRole(events, field) {
  return Object.fromEntries([...new Set(events.map((event) => event.role))].sort()
    .map((role) => [role, sum(events.filter((event) => event.role === role).map((event) => event[field]))])
    .filter(([, value]) => value > 0));
}

export async function collectMetrics(project = ".", { id = null } = {}) {
  const root = await resolveProject(project);
  const outcomes = await readOutcomes(root, { id });
  const { histories } = outcomes;
  const roleEvents = histories.flatMap((history) => history.events ?? []);
  const ids = histories.map((history) => history.work_item_id).sort();
  // Las rondas son las de los runs de código de la unit; una unit sin run no tiene rondas medidas.
  // Las medidas por unit y la comparación de perfiles y ejecutores (M1, 22.5.0), del mismo lector que el Observatorio.
  const entries = (await readUsage(root)).filter((entry) => !id || entry.unit === id || (entry.units ?? []).includes(id));
  const measures = unitMeasures(outcomes, entries, { delegations: await listDelegations(root), externalRuns: await listExternalRuns(root) });
  const perWorkItem = Object.fromEntries(ids.map((workItemId) => {
    const rounds = outcomes.rounds.get(workItemId) ?? [];
    return [workItemId, { duration_ms: outcomes.durations.get(workItemId) ?? null, cycles: rounds.length ? Math.max(...rounds) : null,
      ...(measures.has(workItemId) ? { measures: measures.get(workItemId) } : {}) }];
  }));
  const units = ids.length;
  const cycles = Object.values(perWorkItem).map((entry) => entry.cycles).filter(Number.isFinite);
  // Sin unit, todos los bloques con registro; con una, el suyo.
  const firstPass = firstPassOf(outcomes, id ? { units: [id] } : { blocks: [...outcomes.firstAudit.keys()] });
  return {
    schema_version: "2.0.0", generated_at: new Date().toISOString(), work_items: units,
    duration_by_role_ms: byRole(roleEvents, "duration_ms"),
    tokens_by_role: byRole(roleEvents, "tokens"),
    cost_by_role: byRole(roleEvents, "cost"),
    first_pass_acceptance_rate: firstPass.rate,
    first_pass: firstPass,
    cycles_per_work_item: cycles.length ? sum(cycles) / cycles.length : null,
    debugger_escalation_rate: units ? histories.filter((entry) => (entry.counters?.escalations ?? 0) > 0).length / units : null,
    per_work_item: perWorkItem,
    comparison: { by_profile: compareMeasures(measures, "profiles"), by_executor: compareMeasures(measures, "executors") },
    // Enrutamiento y recuperación de las units de código: sólo agregados y clases.
    routing: routingAggregates({ documents: await readRunDocuments(root, { id }),
      items: (await listWorkItems(root)).filter((item) => !id || item.id === id) }),
    // Lo que midió cada subagente al terminar (`nilo metrics:subagents` da el detalle).
    subagents: (({ total, by_role: roles }) => ({ total, by_role: roles }))(await summarizeSubagentMetrics({ project: root })),
  };
}
