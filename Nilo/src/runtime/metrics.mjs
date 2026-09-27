import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { readJson } from "#core/json";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { readActivityIntervals, readTelemetry, summarizeActivity } from "#runtime/telemetry";
import { usageReport } from "#runtime/usage";
import { readRunDocuments, routingAggregates } from "#execution/routing-trace";
import { listWorkItems } from "#work/work-items";
import { unitKey } from "#work/unit-ref";

function sum(values) { return values.reduce((total, value) => total + (Number.isFinite(value) ? value : 0), 0); }
function percentiles(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  const at = (ratio) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1)] : null;
  return { p50_ms: at(0.5), p90_ms: at(0.9), p95_ms: at(0.95) };
}
function counts(values) {
  const result = {};
  for (const value of values) result[value] = (result[value] ?? 0) + 1;
  return Object.fromEntries(Object.entries(result).sort(([a], [b]) => a.localeCompare(b)));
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
  const validationEvents = await readTelemetry(root, id);
  const workItemIds = [...new Set([...histories.map((entry) => entry.work_item_id), ...validationEvents.map((entry) => entry.work_item_id)])];
  const audits = histories.map((history) => (history.events ?? []).filter((event) => event.role === "auditor"));
  const audited = audits.filter((events) => events.length);
  const totalValidations = validationEvents.length;
  const required = validationEvents.filter((event) => event.whether_required).length;
  const cacheKnown = validationEvents.filter((event) => ["hit", "miss"].includes(event.cache));
  const resultCounts = counts(validationEvents.map((event) => event.result_status ?? (event.exit_code === 0 ? "PASS" : "FAIL")));
  const roleDuration = (role) => sum(roleEvents.filter((event) => event.role === role).map((event) => event.duration_ms));
  const perWorkItem = {};
  for (const workItemId of workItemIds.sort()) {
    const operations = [...roleEvents.filter((event) => event.work_item_id === workItemId), ...validationEvents.filter((event) => event.work_item_id === workItemId)];
    const starts = operations.map((event) => Date.parse(event.started_at)).filter(Number.isFinite);
    const finishes = operations.map((event) => Date.parse(event.finished_at)).filter(Number.isFinite);
    perWorkItem[workItemId] = {
      duration_ms: starts.length && finishes.length ? Math.max(...finishes) - Math.min(...starts) : 0,
      operation_duration_ms: sum(operations.map((event) => event.duration_ms)),
      cycles: Math.max(0, ...roleEvents.filter((event) => event.work_item_id === workItemId).map((event) => event.cycle ?? 0)),
      validations: validationEvents.filter((event) => event.work_item_id === workItemId).length,
    };
  }
  return {
    schema_version: "1.5.0", generated_at: new Date().toISOString(), work_items: workItemIds.length,
    measured_usage: await usageReport(root, { id }),
    observed_timing: summarizeActivity(await readActivityIntervals(root, id)),
    legacy_duration_semantics: "claim-and-operation-elapsed-not-instrumented-agent-activity",
    duration_total_ms: sum(Object.values(perWorkItem).map((entry) => entry.duration_ms)),
    developer_duration_ms: roleDuration("developer"), auditor_duration_ms: roleDuration("auditor"),
    validation_duration_ms: sum(validationEvents.map((event) => event.duration_ms)),
    validation_latency: percentiles(validationEvents.map((event) => event.execution_duration_ms ?? event.duration_ms)),
    queue_latency: percentiles(validationEvents.map((event) => event.queue_duration_ms)),
    cycle_latency: percentiles(Object.values(perWorkItem).map((entry) => entry.duration_ms)),
    orchestration_duration_ms: roleDuration("orchestrator"), debugger_duration_ms: roleDuration("debugger"),
    first_pass_acceptance_rate: audited.length ? audited.filter((events) => events[0].outcome === "PASS").length / audited.length : null,
    cycles_per_work_item: workItemIds.length ? sum(Object.values(perWorkItem).map((entry) => entry.cycles)) / workItemIds.length : null,
    debugger_escalation_rate: workItemIds.length ? histories.filter((entry) => (entry.counters?.escalations ?? 0) > 0).length / workItemIds.length : null,
    tests_executed_per_risk_class: counts(validationEvents.map((event) => event.risk ?? "unknown")),
    validation_categories_selected: counts(validationEvents.map((event) => event.category)),
    validation_categories_added_manually: counts(validationEvents.filter((event) => !event.whether_required).map((event) => event.category)),
    required_percentage: totalValidations ? required / totalValidations : null,
    additional_percentage: totalValidations ? (totalValidations - required) / totalValidations : null,
    cache_hit_rate: cacheKnown.length ? cacheKnown.filter((event) => event.cache === "hit").length / cacheKnown.length : null,
    result_statuses: resultCounts,
    flaky_suspected_rate: totalValidations ? (resultCounts["FLAKY-SUSPECTED"] ?? 0) / totalValidations : null,
    infrastructure_failure_rate: totalValidations ? (resultCounts["INFRA-FAIL"] ?? 0) / totalValidations : null,
    build_reuse_rate: validationEvents.filter((event) => event.category === "build").length
      ? validationEvents.filter((event) => event.category === "build" && event.evidence_reused).length / validationEvents.filter((event) => event.category === "build").length : null,
    slo: {
      telemetry_complete: validationEvents.every((event) => Number.isFinite(event.duration_ms) && typeof event.validation_id === "string"),
      invalid_evidence_reuse_count: validationEvents.filter((event) => event.evidence_reused && event.exit_code !== 0).length,
      independent_auditor_evidence: validationEvents.filter((event) => event.role === "auditor").every((event) => !event.evidence_reused || event.cache_source === "harness-evidence"),
    },
    build_count: sum(validationEvents.map((event) => event.build_count)),
    duplicated_validation_count: validationEvents.filter((event) => event.evidence_reused).length,
    e2e_count: sum(validationEvents.map((event) => event.e2e_count)),
    tokens_by_role: Object.fromEntries([...new Set(roleEvents.map((event) => event.role))].sort().map((role) => [role, sum(roleEvents.filter((event) => event.role === role).map((event) => event.tokens))]).filter(([, value]) => value > 0)),
    cost_by_role: Object.fromEntries([...new Set(roleEvents.map((event) => event.role))].sort().map((role) => [role, sum(roleEvents.filter((event) => event.role === role).map((event) => event.cost))]).filter(([, value]) => value > 0)),
    per_work_item: perWorkItem,
    // Enrutamiento y recuperación de las units de código: sólo agregados y clases.
    routing: routingAggregates({ documents: await readRunDocuments(root, { id }),
      items: (await listWorkItems(root)).filter((item) => !id || item.id === id) }),
  };
}
