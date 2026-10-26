import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { readJson } from "#core/json";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { readRunDocuments, routingAggregates } from "#execution/routing-trace";
import { summarizeSubagentMetrics } from "#runtime/subagent-metrics";
import { listWorkItems } from "#work/work-items";
import { unitKey } from "#work/unit-ref";

/**
 * `nilo metrics`: lo que sólo Nilo sabe de su propio flujo (13.0.0, R5). El uso
 * y el coste los da el proveedor (`/cost`, `/usage`), así que aquí quedan las
 * métricas por rol que salen de la historia de cada unit, el enrutamiento y la
 * recuperación de las units de código, y lo que midieron los subagentes.
 */

function sum(values) { return values.reduce((total, value) => total + (Number.isFinite(value) ? value : 0), 0); }

function byRole(events, field) {
  return Object.fromEntries([...new Set(events.map((event) => event.role))].sort()
    .map((role) => [role, sum(events.filter((event) => event.role === role).map((event) => event[field]))])
    .filter(([, value]) => value > 0));
}

export async function collectMetrics(project = ".", { id = null } = {}) {
  const root = await resolveProject(project);
  const paths = harnessPaths(root);
  const histories = [];
  const historyNames = new Set();
  for (const directory of [paths.workHistoryEvents, paths.history]) if (await exists(directory)) {
    for (const name of (await readdir(directory)).filter((name) => name.endsWith(".json") && (!id || name === `${unitKey(id)}.json`)).sort()) {
      if (historyNames.has(name)) continue;
      histories.push(await readJson(join(directory, name))); historyNames.add(name);
    }
  }
  const roleEvents = histories.flatMap((history) => history.events ?? []);
  const audited = histories.map((history) => (history.events ?? []).filter((event) => event.role === "auditor")).filter((events) => events.length);
  const perWorkItem = Object.fromEntries(histories.map((history) => history.work_item_id).sort().map((workItemId) => {
    const events = roleEvents.filter((event) => event.work_item_id === workItemId);
    const starts = events.map((event) => Date.parse(event.started_at)).filter(Number.isFinite);
    const finishes = events.map((event) => Date.parse(event.finished_at)).filter(Number.isFinite);
    return [workItemId, { duration_ms: starts.length && finishes.length ? Math.max(...finishes) - Math.min(...starts) : 0,
      cycles: Math.max(0, ...events.map((event) => event.cycle ?? 0)) }];
  }));
  const units = Object.keys(perWorkItem).length;
  return {
    schema_version: "2.0.0", generated_at: new Date().toISOString(), work_items: units,
    duration_by_role_ms: byRole(roleEvents, "duration_ms"),
    tokens_by_role: byRole(roleEvents, "tokens"),
    cost_by_role: byRole(roleEvents, "cost"),
    first_pass_acceptance_rate: audited.length ? audited.filter((events) => events[0].outcome === "PASS").length / audited.length : null,
    cycles_per_work_item: units ? sum(Object.values(perWorkItem).map((entry) => entry.cycles)) / units : null,
    debugger_escalation_rate: units ? histories.filter((entry) => (entry.counters?.escalations ?? 0) > 0).length / units : null,
    per_work_item: perWorkItem,
    // Enrutamiento y recuperación de las units de código: sólo agregados y clases.
    routing: routingAggregates({ documents: await readRunDocuments(root, { id }),
      items: (await listWorkItems(root)).filter((item) => !id || item.id === id) }),
    // Lo que midió cada subagente al terminar (`nilo metrics:subagents` da el detalle).
    subagents: (({ total, by_role: roles }) => ({ total, by_role: roles }))(await summarizeSubagentMetrics({ project: root })),
  };
}
