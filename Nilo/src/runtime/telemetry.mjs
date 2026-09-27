import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { readJson, sha256, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { withLock } from "#core/lock";
import { unitFile, unitKey } from "#work/unit-ref";

export const OPERATION_CATEGORIES = Object.freeze([
  "developer", "auditor_analysis", "lint", "typecheck", "unit", "integration", "e2e", "visual",
  "a11y", "build", "coverage", "security", "harness", "debugger", "orchestration", "other",
]);

export function runtimeTiming(startedAt, finishedAt = new Date().toISOString()) {
  const started = new Date(startedAt).toISOString();
  const finished = new Date(finishedAt).toISOString();
  return { started_at: started, finished_at: finished, duration_ms: Math.max(0, Date.parse(finished) - Date.parse(started)) };
}

export async function recordTelemetry(project, event) {
  const root = await resolveProject(project);
  const paths = harnessPaths(root);
  const directory = paths.telemetry;
  return withLock(paths.locks, `telemetry-${unitKey(event.work_item_id)}`, async () => {
    await mkdir(directory, { recursive: true });
    const path = unitFile(directory, event.work_item_id);
    const document = (await exists(path)) ? await readJson(path) : {
      schema_version: "1.3.0", work_item_id: event.work_item_id, events: [],
    };
    const duplicate = document.events.find((entry) => entry.event_id === event.event_id);
    if (duplicate) return { duplicate: true, event: duplicate };
    const next = { ...document, events: [...document.events, event] };
    await writeJsonAtomic(path, next);
    return { duplicate: false, event };
  });
}

export async function readTelemetry(project = ".", id = null) {
  const root = await resolveProject(project);
  const directory = harnessPaths(root).telemetry;
  if (!(await exists(directory))) return [];
  const names = (await readdir(directory)).filter((name) => name.endsWith(".json") && (!id || name === `${unitKey(id)}.json`)).sort();
  const events = [];
  for (const name of names) events.push(...((await readJson(join(directory, name))).events ?? []));
  return events.sort((a, b) => a.started_at.localeCompare(b.started_at) || a.event_id.localeCompare(b.event_id));
}

export function unionIntervalDuration(intervals) {
  if (!intervals.length) return null;
  const sorted = intervals.map((event) => [Date.parse(event.started_at), Date.parse(event.finished_at)]).sort((a, b) => a[0] - b[0]);
  if (sorted.some(([start, end]) => !Number.isFinite(start) || !Number.isFinite(end) || end < start)) throw new Error("invalid observed interval");
  let [start, end] = sorted[0]; let total = 0;
  for (const [nextStart, nextEnd] of sorted.slice(1)) {
    if (nextStart <= end) end = Math.max(end, nextEnd);
    else { total += end - start; start = nextStart; end = nextEnd; }
  }
  return total + end - start;
}

// Explicit instrumentation only: claim duration does not demonstrate cognitive/active work.
export async function recordActivityInterval(project, event) {
  for (const field of ["event_id", "work_item_id", "source"]) if (typeof event[field] !== "string" || !event[field].trim() || event[field].length > 256) throw new Error(`${field} required`);
  if (!["wall", "active", "wait"].includes(event.kind)) throw new Error("activity kind must be wall, active or wait");
  unionIntervalDuration([event]);
  const value = { schema_version: "1.0.0", event_id: event.event_id, work_item_id: event.work_item_id,
    session_id: event.session_id ?? null, agent_id: event.agent_id ?? null, provider: event.provider ?? null,
    model: event.model ?? null, kind: event.kind, source: event.source,
    started_at: new Date(event.started_at).toISOString(), finished_at: new Date(event.finished_at).toISOString() };
  for (const field of ["session_id", "agent_id", "provider", "model"]) if (value[field] !== null && (typeof value[field] !== "string" || !value[field].trim() || value[field].length > 256)) throw new Error(`invalid ${field}`);
  const root = await resolveProject(project); const paths = harnessPaths(root);
  return withLock(paths.locks, "activity", async () => {
    const path = join(paths.runtime, "usage", "activity.json");
    const document = await exists(path) ? await readJson(path) : { schema_version: "1.0.0", events: [] };
    const previous = document.events.find((entry) => entry.event_id === value.event_id);
    if (previous) {
      if (sha256(previous) !== sha256(value)) throw new Error("conflicting activity event id");
      return { duplicate: true, event: previous };
    }
    await writeJsonAtomic(path, { ...document, events: [...document.events, value] });
    return { duplicate: false, event: value };
  });
}

export async function readActivityIntervals(project = ".", id = null) {
  const root = await resolveProject(project); const path = join(harnessPaths(root).runtime, "usage", "activity.json");
  return await exists(path) ? (await readJson(path)).events.filter((event) => !id || event.work_item_id === id) : [];
}

export function summarizeActivity(events) {
  const aggregate = (values) => {
    const wall = unionIntervalDuration(values); const agentIds = [...new Set(values.map((event) => event.agent_id).filter(Boolean))];
    const knownAgentTime = agentIds.length ? agentIds.reduce((sum, agent) => sum + unionIntervalDuration(values.filter((event) => event.agent_id === agent)), 0) : null;
    return { observed_wall_ms: wall, observed_active_ms: unionIntervalDuration(values.filter((event) => event.kind === "active")),
      observed_wait_ms: unionIntervalDuration(values.filter((event) => event.kind === "wait")),
      agent_time_ms: knownAgentTime, agent_time_complete: values.length > 0 && values.every((event) => event.agent_id),
      mean_observed_concurrency: wall > 0 && knownAgentTime !== null && values.every((event) => event.agent_id) ? knownAgentTime / wall : null,
      interval_count: values.length, coverage: values.length ? "instrumented-intervals-only" : "unavailable" };
  };
  const groups = {};
  for (const field of ["work_item_id", "session_id", "agent_id", "provider", "model"]) {
    groups[field] = Object.fromEntries([...new Set(events.map((event) => event[field] ?? "unknown"))].sort().map((key) => [key, aggregate(events.filter((event) => (event[field] ?? "unknown") === key))]));
  }
  return { totals: aggregate(events), groups };
}
