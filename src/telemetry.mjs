import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { readJson, writeJsonAtomic } from "./json.mjs";
import { exists, harnessPaths, resolveProject } from "./paths.mjs";
import { withLock } from "./lock.mjs";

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
  return withLock(paths.locks, `telemetry-${event.work_item_id}`, async () => {
    await mkdir(directory, { recursive: true });
    const path = join(directory, `${event.work_item_id}.json`);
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
  const names = (await readdir(directory)).filter((name) => name.endsWith(".json") && (!id || name === `${id}.json`)).sort();
  const events = [];
  for (const name of names) events.push(...((await readJson(join(directory, name))).events ?? []));
  return events.sort((a, b) => a.started_at.localeCompare(b.started_at) || a.event_id.localeCompare(b.event_id));
}
