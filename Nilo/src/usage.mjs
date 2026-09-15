import { open, realpath } from "node:fs/promises";
import { join } from "node:path";
import { readJson, sha256, writeJsonAtomic } from "./json.mjs";
import { exists, harnessPaths, resolveProject } from "./paths.mjs";
import { withLock } from "./lock.mjs";

export const USAGE_FIELDS = Object.freeze(["input_tokens", "output_tokens", "cached_input_tokens", "cache_write_input_tokens", "reasoning_output_tokens", "total_tokens"]);
const MAX_BYTES = 10 * 1024 * 1024;
const MAX_EVENTS = 10000;
const text = (value) => typeof value === "string" && value.trim() && value.length <= 256 ? value.trim() : null;
function count(value, field) {
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`invalid counter: ${field}`);
  return value;
}
function timestamp(value) {
  if (value == null) return null;
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) throw new Error("invalid timestamp");
  return new Date(value).toISOString();
}
function counters(usage, semantics) {
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) throw new Error("usage object required");
  const result = Object.fromEntries(USAGE_FIELDS.map((key) => [key, count(usage[key], key)]));
  if (semantics === "cache-included" && result.cached_input_tokens != null && result.input_tokens != null && result.cached_input_tokens > result.input_tokens) throw new Error("cache exceeds input");
  if (result.reasoning_output_tokens != null && result.output_tokens != null && result.reasoning_output_tokens > result.output_tokens) throw new Error("reasoning exceeds output");
  return result;
}

// Only numeric usage/identity metadata survives import. Prompts, tool output and result text never persist.
export function normalizeUsageEvent(raw, { provider, sourceId, index = 0, workItemId, sessionId, agentId, delegationId, model } = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("event object required");
  let usage; let semantics; let nativeId; let granularity; let mode = "delta"; let sequence = null; let epoch = null;
  let estimatedCost = null; let streamId;
  if (provider === "claude") {
    if (raw.type !== "result") return null;
    usage = counters({ ...raw.usage, cached_input_tokens: raw.usage?.cache_read_input_tokens,
      cache_write_input_tokens: raw.usage?.cache_creation_input_tokens }, "cache-additional");
    semantics = "cache-additional"; granularity = "invocation"; nativeId = text(raw.uuid);
    sessionId ??= raw.session_id;
    if (raw.total_cost_usd != null) {
      if (!Number.isFinite(raw.total_cost_usd) || raw.total_cost_usd < 0) throw new Error("invalid total_cost_usd");
      estimatedCost = { amount: raw.total_cost_usd, currency: "USD", kind: "provider-client-estimate-not-invoice", tariff: null };
    }
  } else if (provider === "codex") {
    if (raw.type !== "turn.completed") return null;
    usage = counters(raw.usage, "cache-included"); semantics = "cache-included"; granularity = "turn";
    nativeId = text(raw.turn_id);
  } else if (provider === "generic") {
    if (raw.type !== "harness.usage" || raw.schema_version !== "1.0.0") throw new Error("unsupported generic usage schema");
    provider = text(raw.provider);
    if (!provider) throw new Error("generic provider required");
    semantics = raw.input_semantics;
    if (!["cache-included", "cache-additional", "unknown"].includes(semantics)) throw new Error("input_semantics required");
    usage = counters(raw.usage, semantics); nativeId = text(raw.event_id);
    if (!nativeId) throw new Error("generic event_id required");
    mode = raw.mode;
    if (!["delta", "cumulative"].includes(mode)) throw new Error("mode required");
    streamId = text(raw.stream_id); epoch = text(raw.epoch);
    if (!streamId || !epoch) throw new Error("stream_id and epoch required; resets need a new epoch");
    if (mode === "cumulative") { sequence = count(raw.sequence, "sequence"); if (sequence === null) throw new Error("cumulative sequence required"); }
    granularity = text(raw.granularity) ?? "unknown";
    sessionId ??= raw.session_id; model ??= raw.model;
  } else throw new Error("unsupported provider; use an explicit generic adapter");
  const session = text(sessionId); const source = text(sourceId);
  if (!source) throw new Error("sourceId required");
  const sourceEvent = nativeId ?? `record:${index}`;
  const eventId = sha256({ provider, namespace: nativeId && provider === "claude" ? "uuid" : session ?? source, sourceEvent });
  return { schema_version: "1.0.0", event_id: eventId, provider, model: text(model),
    work_item_id: text(workItemId), session_id: session, agent_id: text(agentId), delegation_id: text(delegationId),
    timestamp: timestamp(raw.timestamp), granularity, mode, sequence, epoch: epoch ?? "invocation",
    stream_id: streamId ?? session ?? source, input_semantics: semantics, usage, estimated_cost: estimatedCost,
    source: { adapter: provider === "claude" || provider === "codex" ? `${provider}-cli` : "generic-v1", id: source, record: index,
      event_sha256: sha256(raw), trust: "UNTRUSTED-REPORTED-MEASUREMENT" },
    coverage: usage.input_tokens === null || usage.output_tokens === null ? "partial" : "reported" };
}

function streamKey(event) {
  return sha256([event.provider, event.stream_id, event.epoch, event.model, event.work_item_id, event.agent_id, event.session_id]);
}
export function reconcileUsage(events) {
  const byId = new Map();
  for (const event of events) {
    const previous = byId.get(event.event_id);
    if (previous && sha256({ ...previous, source: undefined }) !== sha256({ ...event, source: undefined })) throw new Error("conflicting usage event id");
    byId.set(event.event_id, event);
  }
  const groups = new Map();
  for (const event of byId.values()) { const key = streamKey(event); if (!groups.has(key)) groups.set(key, []); groups.get(key).push(event); }
  const selected = [];
  for (const group of groups.values()) {
    if (new Set(group.map((event) => event.mode)).size !== 1 || new Set(group.map((event) => event.input_semantics)).size !== 1) throw new Error("mixed stream semantics");
    if (group[0].mode === "delta") { selected.push(...group); continue; }
    group.sort((a, b) => a.sequence - b.sequence);
    for (let i = 1; i < group.length; i += 1) {
      if (group[i].sequence === group[i - 1].sequence) throw new Error("conflicting cumulative sequence");
      for (const field of USAGE_FIELDS) {
        const before = group[i - 1].usage[field]; const after = group[i].usage[field];
        if (before !== null && after !== null && after < before) throw new Error("cumulative reset requires a new epoch");
      }
    }
    selected.push(group.at(-1));
  }
  return selected;
}

export async function importUsage({ project = ".", source, provider, sourceId, ...context } = {}) {
  if (!source) throw new Error("usage import requires explicit source file; no session directory discovery");
  const root = await resolveProject(project); const absolute = await realpath(source);
  const file = await open(absolute, "r"); let bytes;
  try {
    const info = await file.stat(); if (!info.isFile() || info.size > MAX_BYTES) throw new Error("usage source must be a file <=10MiB");
    const buffer = Buffer.alloc(MAX_BYTES + 1); let offset = 0;
    while (offset < buffer.length) { const read = await file.read(buffer, offset, buffer.length - offset, null); if (!read.bytesRead) break; offset += read.bytesRead; }
    if (offset > MAX_BYTES) throw new Error("usage source exceeds 10MiB"); bytes = buffer.subarray(0, offset);
  } finally { await file.close(); }
  const content = bytes.toString("utf8"); let records;
  try { const parsed = JSON.parse(content); records = Array.isArray(parsed) ? parsed : [parsed]; }
  catch { records = content.split(/\r?\n/).filter((line) => line.trim()).map((line) => { try { return JSON.parse(line); } catch { return null; } }); }
  if (records.length > MAX_EVENTS) throw new Error("usage source exceeds 10000 events");
  const accepted = []; const rejected = []; let ignored = 0;
  const identity = sourceId ?? sha256(absolute); let sessionId = context.sessionId;
  for (const [index, raw] of records.entries()) {
    if (provider === "codex" && raw?.type === "thread.started") sessionId ??= text(raw.thread_id);
    try {
      const event = normalizeUsageEvent(raw, { ...context, sessionId, provider, sourceId: identity, index });
      if (event) accepted.push(event); else ignored += 1;
    } catch (error) { rejected.push({ record: index, reason: error.message }); }
  }
  const paths = harnessPaths(root); const destination = join(paths.runtime, "usage", "events.json");
  return withLock(paths.locks, "usage-import", async () => {
    const document = await exists(destination) ? await readJson(destination) : { schema_version: "1.0.0", events: [] };
    const combined = [...document.events]; let duplicate = 0;
    for (const event of accepted) {
      const previous = combined.find((item) => item.event_id === event.event_id);
      if (previous) {
        const withoutSource = ({ source: _source, ...value }) => value;
        if (sha256(withoutSource(previous)) !== sha256(withoutSource(event))) rejected.push({ record: event.source.record, reason: "conflicting usage event id" });
        else duplicate += 1;
        continue;
      }
      try { reconcileUsage([...combined, event]); combined.push(event); }
      catch (error) { rejected.push({ record: event.source.record, reason: error.message }); }
    }
    const report = { schema_version: "1.0.0", source_sha256: sha256(bytes), adapter: provider,
      imported: combined.length - document.events.length, duplicate, ignored, rejected, measured_at: new Date().toISOString() };
    await writeJsonAtomic(destination, { ...document, events: combined });
    await writeJsonAtomic(join(paths.runtime, "usage", "imports", `${sha256({ identity, digest: sha256(bytes) })}.json`), report);
    return report;
  });
}

function aggregate(events) {
  const usage = {}; const coverage = {};
  for (const field of USAGE_FIELDS) {
    const known = events.map((event) => event.usage[field]).filter((value) => value !== null);
    usage[field] = known.length ? known.reduce((a, b) => a + b, 0) : null;
    coverage[field] = { reported_events: known.length, total_events: events.length, complete: events.length > 0 && known.length === events.length };
  }
  const inclusive = events.map((event) => {
    const u = event.usage;
    if (event.input_semantics === "cache-included") return u.input_tokens;
    if (event.input_semantics === "cache-additional" && [u.input_tokens, u.cached_input_tokens, u.cache_write_input_tokens].every((v) => v !== null)) return u.input_tokens + u.cached_input_tokens + u.cache_write_input_tokens;
    return null;
  });
  const completeInput = inclusive.length > 0 && inclusive.every((v) => v !== null);
  return { events: events.length, usage, coverage, input_semantics: [...new Set(events.map((event) => event.input_semantics))],
    inclusive_input_tokens: completeInput ? inclusive.reduce((a, b) => a + b, 0) : null,
    cost: null, estimated_cost_usd: events.some((e) => e.estimated_cost) ? events.reduce((sum, e) => sum + (e.estimated_cost?.amount ?? 0), 0) : null,
    estimated_cost_kind: "provider-client-estimate-not-invoice", estimated_cost_complete: events.length > 0 && events.every((e) => e.estimated_cost !== null) };
}
export async function usageReport(project = ".", { id = null } = {}) {
  const root = await resolveProject(project); const path = join(harnessPaths(root).runtime, "usage", "events.json");
  const all = await exists(path) ? (await readJson(path)).events : [];
  const events = reconcileUsage(all.filter((event) => !id || event.work_item_id === id));
  const groups = {};
  for (const dimension of ["work_item_id", "session_id", "agent_id", "delegation_id", "provider", "model"]) {
    groups[dimension] = Object.fromEntries([...new Set(events.map((event) => event[dimension] ?? "unknown"))].sort().map((value) => [value, aggregate(events.filter((event) => (event[dimension] ?? "unknown") === value))]));
  }
  return { schema_version: "1.0.0", status: events.length ? "reported-partial-coverage" : "unavailable", totals: aggregate(events), groups };
}
