import { open, realpath } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { sha256 } from "#core/json";
import { exists, resolveProject } from "#core/paths";
import { processSignals, submitSignal } from "#runtime/storage";

const IDENTIFIER = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/;
export const LOG_LIMITS = Object.freeze({ max_bytes: 262144, timeout_ms: 10000, max_lines: 200, max_window_ms: 3600000, max_pages: 1 });
async function boundedRead(root, path, max = 262144) {
  const absolute = await realpath(join(root, path)); const child = relative(root, absolute);
  if (child.startsWith("..") || isAbsolute(child)) throw new Error("log manifest escapes project");
  const handle = await open(absolute, "r");
  try {
    if (!(await handle.stat()).isFile()) throw new Error("log manifest must be file");
    const buffer = Buffer.alloc(max + 1); let offset = 0;
    while (offset < buffer.length) { const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, null); if (!bytesRead) break; offset += bytesRead; }
    if (offset > max) throw new Error("log manifest too large");
    return buffer.subarray(0, offset).toString("utf8");
  } finally { await handle.close(); }
}
function identifier(value, label) { if (typeof value !== "string" || !IDENTIFIER.test(value)) throw new Error(`invalid ${label}`); return value; }
function targetUrl(value) {
  let target; try { target = new URL(value); } catch { throw new Error("invalid Loki target"); }
  if (!["https:", "http:"].includes(target.protocol) || target.username || target.password || target.search || target.hash || !["/", ""].includes(target.pathname)) throw new Error("Loki target must be inventoried HTTP origin without credentials/path/query");
  return target.origin;
}
function validateSource(source) {
  identifier(source.id, "source id"); identifier(source.service, "service"); identifier(source.environment, "environment"); identifier(source.connector_id, "connector id");
  if (!["pm2", "loki"].includes(source.adapter)) throw new Error("unsupported log adapter");
  if (source.adapter === "pm2" && source.target !== "local") throw new Error("PM2 target must be local");
  if (source.adapter === "loki") targetUrl(source.target);
  return source;
}

export async function discoverLogs({ project = "." } = {}) {
  const root = await resolveProject(project); const signals = []; const warnings = [];
  // Names and manifests only. Never import ecosystem JS or invoke PM2, docker, DNS or a server.
  for (const path of ["ecosystem.config.js", "ecosystem.config.cjs", "ecosystem.config.json", "pm2.config.js"]) if (await exists(join(root, path))) signals.push({ adapter: "pm2", path, evidence: "manifest-present", installed_verified: false });
  if (await exists(join(root, "package.json"))) {
    try {
      const pkg = JSON.parse(await boundedRead(root, "package.json"));
      if (pkg.dependencies?.pm2 || pkg.devDependencies?.pm2) signals.push({ adapter: "pm2", path: "package.json", evidence: "dependency-declared", installed_verified: false });
    } catch { warnings.push("package manifest unavailable or invalid"); }
  }
  for (const path of ["compose.yaml", "compose.yml", "docker-compose.yml", "docker-compose.yaml"]) if (await exists(join(root, path))) {
    try { if (/\bimage\s*:\s*["']?grafana\/loki(?=[:@\s"'])/m.test(await boundedRead(root, path))) signals.push({ adapter: "loki", path, evidence: "image-declared", installed_verified: false }); }
    catch { warnings.push(`${path}: unavailable or too large`); }
  }
  const config = JSON.parse(await boundedRead(root, ".Nilo/config.json"));
  const sources = [];
  for (const source of config.observability?.logs?.sources ?? []) {
    try {
      validateSource(source);
      if (sources.some((entry) => entry.id === source.id)) throw new Error("duplicate source");
      sources.push({ id: source.id, adapter: source.adapter, service: source.service, environment: source.environment,
        connector_id: source.connector_id, target: source.adapter === "loki" ? targetUrl(source.target) : source.target });
    } catch { throw new Error("invalid or duplicate configured log source"); }
  }
  return { schema_version: "1.0.0", mode: "passive-manifests-only", signals, sources, warnings, acquisition_authorized: false };
}

export function buildLogRequest(source, { start, end, maxBytes = LOG_LIMITS.max_bytes, timeoutMs = LOG_LIMITS.timeout_ms, maxLines = LOG_LIMITS.max_lines, grantId } = {}) {
  validateSource(source);
  if (!grantId || typeof grantId !== "string" || grantId.length > 256) throw new Error("log collection requires grantId");
  for (const [name, value, max] of [["maxBytes", maxBytes, 1048576], ["timeoutMs", timeoutMs, 30000], ["maxLines", maxLines, 1000]]) if (!Number.isInteger(value) || value < 1 || value > max) throw new Error(`invalid ${name}`);
  const endMs = end == null ? Date.now() : Date.parse(end); const startMs = start == null ? endMs - LOG_LIMITS.max_window_ms : Date.parse(start);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs >= endMs || endMs - startMs > 86400000 || endMs > Date.now() + 60000) throw new Error("invalid log time window");
  const limits = { max_bytes: maxBytes, timeout_ms: timeoutMs, max_lines: maxLines, max_pages: 1, start: new Date(startMs).toISOString(), end: new Date(endMs).toISOString() };
  const operation = { execution_class: "operational", connector_id: source.connector_id, operation_id: "logs.read",
    adapter: source.adapter, service: source.service, environment: source.environment, target: source.adapter === "loki" ? targetUrl(source.target) : "local",
    grant_id: grantId, limits, shell: false, redirects: "error", environment_allowlist: [] };
  if (source.adapter === "pm2") return { ...operation, executable: "pm2", args: ["logs", source.service, "--nostream", "--raw", "--timestamp", "--lines", String(maxLines)], cwd: ".", network_policy: "deny" };
  const url = new URL("/loki/api/v1/query_range", operation.target);
  url.search = new URLSearchParams({ query: `{service_name=${JSON.stringify(source.service)}}`, start: limits.start, end: limits.end, limit: String(maxLines), direction: "forward" }).toString();
  return { ...operation, method: "GET", url: url.toString(), network_policy: "allowlist", network_allowlist: [operation.target] };
}

export function triageLogs(raw, request) {
  if (typeof raw !== "string" || Buffer.byteLength(raw) > request.limits.max_bytes) throw new Error("log response exceeds byte limit");
  let lines;
  if (request.adapter === "loki") {
    const parsed = JSON.parse(raw);
    if (parsed.status !== "success" || parsed.data?.resultType !== "streams" || !Array.isArray(parsed.data.result)) throw new Error("invalid Loki streams response");
    lines = parsed.data.result.flatMap((stream) => {
      if (!Array.isArray(stream.values)) throw new Error("invalid Loki stream");
      return stream.values.map((pair) => {
        if (!Array.isArray(pair) || !/^\d{10,20}$/.test(pair[0]) || typeof pair[1] !== "string") throw new Error("invalid Loki entry");
        const time = Number(BigInt(pair[0]) / 1000000n);
        if (!Number.isFinite(time) || time < Date.parse(request.limits.start) || time > Date.parse(request.limits.end)) throw new Error("Loki response outside requested window");
        return { time, text: pair[1] };
      });
    });
  } else {
    lines = raw.split(/\r?\n/).filter(Boolean).map((line) => {
      const match = line.match(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})\b/);
      return { time: match ? Date.parse(match[0]) : null, text: line };
    });
    // PM2 CLI cannot filter by time. Exclude undated/out-of-window lines instead of claiming bounded evidence.
    lines = lines.filter((line) => line.time !== null && line.time >= Date.parse(request.limits.start) && line.time <= Date.parse(request.limits.end));
  }
  if (lines.length > request.limits.max_lines) throw new Error("log response exceeds line limit");
  const categories = { error: 0, warning: 0, timeout: 0, authentication: 0, other: 0 };
  for (const line of lines) {
    const category = /\b(timeout|timed out|ETIMEDOUT)\b/i.test(line.text) ? "timeout" : /\b(unauthorized|forbidden|authentication failed|401|403)\b/i.test(line.text) ? "authentication" : /\b(error|exception|fatal)\b/i.test(line.text) ? "error" : /\b(warn|warning)\b/i.test(line.text) ? "warning" : "other";
    categories[category] += 1;
  }
  const times = lines.map((line) => line.time).filter(Number.isFinite);
  return { schema_version: "1.0.0", trust: "UNTRUSTED", lines: lines.length, categories,
    first_event: times.length ? new Date(Math.min(...times)).toISOString() : null,
    last_event: times.length ? new Date(Math.max(...times)).toISOString() : null,
    evidence_sha256: sha256(raw), raw_persisted: false, diagnosis: "lexical-signals-only", confidence: "low",
    probable_impact: "unknown-without-investigation", next_decision: "owner-review-investigate-dismiss-or-create-unit",
    sample_complete: false, truncation_possible: lines.length >= request.limits.max_lines };
}

// Host injects an authenticated broker. A project file or CLI flag cannot supply an executor.
export async function collectLogs({ project = ".", sourceId, service, environment, ...options } = {}, { execute } = {}) {
  if (typeof execute !== "function") throw new Error("LOGS-BROKER-REQUIRED: configure a host-side authorized executor");
  const inventory = await discoverLogs({ project }); const source = inventory.sources.find((entry) => entry.id === sourceId);
  if (!source) throw new Error("log source not inventoried");
  if ((service && service !== source.service) || (environment && environment !== source.environment)) throw new Error("log target scope mismatch");
  const request = buildLogRequest(source, options); const controller = new AbortController(); let timer;
  let result;
  try {
    result = await Promise.race([execute(request, { signal: controller.signal }), new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error("log broker timeout")); }, request.limits.timeout_ms); })]);
  } finally { clearTimeout(timer); }
  if (result?.receipt?.authorized !== true || result.receipt.request_sha256 !== sha256(request) || result.receipt.limits_enforced !== true) throw new Error("LOGS-BROKER-RECEIPT-INVALID");
  const triage = triageLogs(result.stdout, request);
  // Persist a fixed numeric projection, never raw log text. Regex redaction alone cannot protect arbitrary secrets/PII.
  const signal = await submitSignal({ project, type: "log", severity: triage.categories.error || triage.categories.authentication ? "L3" : "L2",
    sourceKind: source.adapter, sourceReference: `logs:${source.id}:${triage.evidence_sha256}`,
    observedAt: triage.last_event ?? request.limits.end,
    summary: JSON.stringify({ service: source.service, environment: source.environment, ...triage }) });
  const intake = await processSignals({ project, signalId: signal.id });
  return { collected: true, source_id: source.id, request_sha256: sha256(request), triage, signal_id: signal.id,
    records: [...intake.local.processed, ...intake.local.duplicates], product_mutated: false, unit_created: false };
}
