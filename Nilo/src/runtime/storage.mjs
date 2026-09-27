import { access, chmod, copyFile, mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { discoverKnowledge } from "#knowledge/knowledge";
import { sha256, writeJsonAtomic } from "#core/json";
import { writeManagedJson } from "#core/paths";
import { applyUpgrade } from "#install/migrations";

const TYPES = new Set(["error", "finding", "investigation", "log", "incident", "idea", "observation"]);
const SEVERITIES = new Set(["L1", "L2", "L3", "L4", "L5"]);
const STATUSES = new Set(["NEW", "REVIEWING", "ACTIONABLE", "LINKED", "RESOLVED", "DISMISSED", "ARCHIVED"]);
const SKIP = new Set([".git", ".Nilo", ".claude", ".codex", "node_modules", "vendor", "dist", "build", "coverage"]);
const SENSITIVE = /(^|[._-])(env|secret|credential|private|token|password|key)([._-]|$)/i;
const MAX_SIGNAL_BYTES = 1024 * 1024;
const MAX_SCAN_FILES = 2000;
const MAX_SUMMARY_CHARS = 16 * 1024;
const UNTRUSTED = "UNTRUSTED";
const DEFAULT_RUN_LIMITS = Object.freeze({ max_records_per_run: 100, max_projects_per_run: 100,
  max_directories_per_run: 5000, max_queue_entries_per_run: 1000, max_bytes_per_run: 10 * 1024 * 1024, deadline_ms: 30_000 });

async function exists(path) {
  try { await access(path, constants.F_OK); return true; } catch { return false; }
}

function json(value) { return `${JSON.stringify(value, null, 2)}\n`; }
function safeId(value) { return value.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80); }

export function redactStorageText(value) {
  return String(value)
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/gi, "[REDACTED_PRIVATE_KEY]")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+\/-]+=*/gi, "$1[REDACTED]")
    .replace(/\b(api[_-]?key|token|secret|password|passwd|authorization|cookie|set-cookie)\s*["']?\s*[:=]\s*["']?([^\r\n,;]+)/gi, "$1=[REDACTED]")
    .replace(/\b(?:eyJ[A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[REDACTED_JWT]")
    // Tokens con formato conocido aunque vayan sueltos, sin "token:" delante: el
    // feedback se publica tal cual en un tracker público.
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|AKIA[0-9A-Z]{16}|xox[abprs]-[A-Za-z0-9-]{10,}|sk-(?:ant-)?[A-Za-z0-9_-]{20,})\b/g, "[REDACTED_TOKEN]")
    .replace(/(https?:\/\/|postgres(?:ql)?:\/\/|mysql:\/\/|mongodb(?:\+srv)?:\/\/)[^\s/@]+:[^\s/@]+@/gi, "$1[REDACTED]@");
}
const redact = redactStorageText;

function normalizeUntrustedText(value, field = "contenido") {
  const text = redact(value).normalize("NFC").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
  if (!text.trim()) throw new Error(`${field} vacío`);
  if (text.length > MAX_SUMMARY_CHARS) throw new Error(`${field} excede ${MAX_SUMMARY_CHARS} caracteres`);
  return text;
}

function untrustedProvenance(source = {}) {
  return {
    classification: UNTRUSTED,
    origin: safeId(source.kind || "unknown") || "unknown",
    reviewed_by: null,
    reviewed_at: null,
  };
}

function storagePaths(root) {
  const storage = join(root, ".Nilo", "storage");
  return {
    root: storage,
    config: join(storage, "config.json"),
    inbox: join(storage, "inbox"),
    records: join(storage, "records"),
    evidence: join(storage, "evidence"),
    index: join(storage, "index"),
    archive: join(storage, "archive"),
    quarantine: join(storage, "quarantine"),
    receipts: join(storage, "automation", "receipts"),
  };
}

async function ensureStorageRoot(root, scope) {
  const paths = storagePaths(root);
  for (const path of [paths.inbox, paths.records, paths.evidence, paths.index, paths.archive, paths.quarantine, paths.receipts]) {
    await mkdir(path, { recursive: true });
  }
  if (!(await exists(paths.config))) {
    await writeManagedJson(paths.config, {
      schema_version: "2.0.1",
      scope,
      intake: { enabled: true, max_signal_bytes: MAX_SIGNAL_BYTES, deduplication: "stable-fingerprint" },
      investigation: { mode: "preliminary-read-only-then-agent", max_scan_files: MAX_SCAN_FILES },
      limits: { ...DEFAULT_RUN_LIMITS },
      automation: { enabled: false, interval_seconds: 60 },
      retention: { resolved_days: 90, raw_evidence_days: 30 },
    });
  }
  const indexPath = join(paths.index, "records.json");
  if (!(await exists(indexPath))) await writeManagedJson(indexPath, { schema_version: "2.0.0", updated_at: null, records: [] });
  return paths;
}

export async function initializeStorage({ project = "." } = {}) {
  const discovery = await discoverKnowledge(project);
  const local = await ensureStorageRoot(discovery.project, "PROJECT");
  let ecosystem = null;
  if (discovery.config.mode === "ecosystem") ecosystem = await ensureStorageRoot(discovery.authority, "ECOSYSTEM");
  return { schema_version: "2.0.0", project: local.root, ecosystem: ecosystem?.root ?? null };
}

export async function upgradeStorage({ project = ".", apply = false } = {}) {
  return applyUpgrade({ project, apply });
}

async function destinationFor(discovery, scope) {
  const normalized = (scope ?? "PROJECT").toUpperCase();
  if (normalized === "ECOSYSTEM") {
    if (discovery.config.mode !== "ecosystem") throw new Error("scope ECOSYSTEM requiere un Harness ecosystem");
    return { scope: normalized, paths: await ensureStorageRoot(discovery.authority, normalized) };
  }
  if (normalized !== "PROJECT") throw new Error("--scope debe ser PROJECT o ECOSYSTEM");
  return { scope: normalized, paths: await ensureStorageRoot(discovery.project, normalized) };
}

async function captureEvidence(path) {
  const absolute = resolve(path);
  const info = await stat(absolute);
  if (!info.isFile()) throw new Error(`evidencia no es archivo: ${absolute}`);
  if (info.size > MAX_SIGNAL_BYTES) throw new Error(`evidencia excede ${MAX_SIGNAL_BYTES} bytes: ${absolute}`);
  const buffer = await readFile(absolute);
  return { name: basename(absolute), source_path: absolute, sha256: sha256(buffer), content: redact(buffer.toString("utf8")) };
}

export async function submitSignal({ project = ".", scope = "PROJECT", type = "observation", severity = "L2", summary, sourceKind = "human", sourceReference = "manual", evidence = [], observedAt } = {}) {
  if (!summary?.trim()) throw new Error("storage:submit requiere --summary");
  if (!TYPES.has(type)) throw new Error(`tipo inválido: ${type}`);
  const normalizedSeverity = severity.toUpperCase();
  if (!SEVERITIES.has(normalizedSeverity)) throw new Error(`severidad inválida: ${severity}`);
  const discovery = await discoverKnowledge(project);
  const destination = await destinationFor(discovery, scope);
  const id = `SIG-${new Date().toISOString().slice(0, 10).replaceAll("-", "")}-${randomUUID().slice(0, 8)}`;
  const envelope = {
    schema_version: "2.0.0",
    id,
    type,
    scope: destination.scope,
    project: discovery.config.id,
    status: "RECEIVED",
    severity: normalizedSeverity,
    summary: normalizeUntrustedText(summary.trim(), "summary"),
    source: { kind: safeId(sourceKind || "unknown"), reference: redact(sourceReference || "unknown") },
    trust: untrustedProvenance({ kind: sourceKind }),
    observed_at: observedAt ?? new Date().toISOString(),
    received_at: new Date().toISOString(),
    evidence: await Promise.all(evidence.map(captureEvidence)),
  };
  const path = join(destination.paths.inbox, `${id}.json`);
  await writeJsonAtomic(path, envelope);
  await chmod(path, 0o600).catch(() => {});
  return { queued: true, id, scope: destination.scope, path };
}

function meaningfulTokens(summary) {
  return [...new Set(summary.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .split(/[^a-z0-9_-]+/).filter((token) => token.length >= 4 && !new Set(["para", "como", "desde", "error", "log", "finding", "with", "that", "this"]).has(token)))].slice(0, 12);
}

function runBudget(config = {}, overrides = {}) {
  const limits = { ...DEFAULT_RUN_LIMITS, ...(config.limits ?? {}), ...overrides };
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isInteger(value) || value < 1) throw new Error(`storage limit inválido ${name}: ${value}`);
  }
  const usage = { records: 0, projects: 0, directories: 0, queue_entries: 0, bytes: 0, elapsed_ms: 0 };
  const reasons = new Set();
  const started = Date.now();
  const limitFor = { records: "max_records_per_run", projects: "max_projects_per_run", directories: "max_directories_per_run",
    queue_entries: "max_queue_entries_per_run", bytes: "max_bytes_per_run" };
  const mark = (reason) => { reasons.add(reason); return false; };
  return {
    limits, usage, reasons, started,
    deadline() {
      usage.elapsed_ms = Date.now() - started;
      return usage.elapsed_ms >= limits.deadline_ms ? mark("deadline_ms") : true;
    },
    take(kind, amount = 1) {
      if (!this.deadline()) return false;
      const field = limitFor[kind];
      if (usage[kind] + amount > limits[field]) return mark(field);
      usage[kind] += amount; return true;
    },
    finish() { usage.elapsed_ms = Date.now() - started; return { limits, usage: { ...usage }, truncation_reasons: [...reasons].sort() }; },
  };
}

async function readStorageConfig(paths) {
  const value = JSON.parse(await readFile(paths.config, "utf8"));
  return value;
}

async function relatedPaths(root, summary, maxFiles = MAX_SCAN_FILES, budget = null) {
  const tokens = meaningfulTokens(summary);
  if (!tokens.length) return [];
  const queue = [root];
  const matches = [];
  let scanned = 0;
  while (queue.length && scanned < maxFiles && matches.length < 12) {
    if (budget && !budget.take("directories")) break;
    const directory = queue.shift();
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      if (entry.isSymbolicLink() || SKIP.has(entry.name)) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) { queue.push(path); continue; }
      scanned += 1;
      if (SENSITIVE.test(entry.name)) continue;
      const relativePath = relative(root, path).replaceAll("\\", "/");
      let score = tokens.filter((token) => relativePath.toLowerCase().includes(token)).length * 3;
      if (!score && [".md", ".js", ".mjs", ".ts", ".tsx", ".json", ".yaml", ".yml", ".py", ".php", ".go", ".sql"].includes(extname(entry.name).toLowerCase())) {
        const info = await stat(path).catch(() => null);
        if (info && info.size <= 128 * 1024) {
          if (budget && !budget.take("bytes", info.size)) break;
          const text = (await readFile(path, "utf8").catch(() => "")).toLowerCase();
          score += tokens.filter((token) => text.includes(token)).length;
        }
      }
      if (score) matches.push({ path: relativePath, score });
    }
  }
  return matches.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path)).slice(0, 10);
}

function fingerprint(envelope) {
  const normalized = envelope.summary.toLowerCase().replace(/\b\d+\b/g, "#").replace(/\s+/g, " ").trim();
  return sha256({ type: envelope.type, scope: envelope.scope, project: envelope.project, source: envelope.source, summary: normalized });
}

async function readIndex(paths) {
  return JSON.parse(await readFile(join(paths.index, "records.json"), "utf8"));
}

async function quarantine(paths, input, reason) {
  const destination = join(paths.quarantine, `${Date.now()}-${basename(input)}`);
  await rename(input, destination).catch(async () => copyFile(input, destination));
  await writeFile(`${destination}.reason.txt`, `${reason}\n`, "utf8");
  return destination;
}

async function processInboxRoot(paths, projectRoot, budget, signalId = null) {
  const index = await readIndex(paths);
  const files = (await readdir(paths.inbox)).filter((name) => name.endsWith(".json") && (!signalId || name === `${signalId}.json`)).sort();
  const result = { processed: [], duplicates: [], quarantined: [], pending: 0 };
  for (const name of files) {
    if (!budget.take("queue_entries")) break;
    const input = join(paths.inbox, name);
    let envelope;
    try {
      const info = await stat(input);
      if (!budget.take("bytes", info.size)) break;
      if (info.size > MAX_SIGNAL_BYTES) throw new Error("signal demasiado grande");
      envelope = JSON.parse(await readFile(input, "utf8"));
      if (!envelope.id || !envelope.summary || !TYPES.has(envelope.type)) throw new Error("envelope incompleto");
      envelope.summary = normalizeUntrustedText(envelope.summary, "summary");
      envelope.source = {
        kind: safeId(envelope.source?.kind || "unknown") || "unknown",
        reference: redact(envelope.source?.reference || "unknown"),
      };
      // Trust is assigned by Harness. An external envelope can never self-promote.
      envelope.trust = untrustedProvenance(envelope.source);
    } catch (error) {
      result.quarantined.push({ path: await quarantine(paths, input, error.message), reason: error.message });
      continue;
    }
    const digest = fingerprint(envelope);
    const duplicate = index.records.find((entry) => entry.fingerprint === digest && entry.status !== "ARCHIVED");
    if (duplicate) {
      if (!budget.take("records")) break;
      const recordPath = join(paths.records, `${duplicate.id}.json`);
      const record = JSON.parse(await readFile(recordPath, "utf8"));
      record.occurrences = (record.occurrences ?? 1) + 1;
      record.last_seen_at = envelope.observed_at;
      record.updated_at = new Date().toISOString();
      await writeJsonAtomic(recordPath, record);
      await rename(input, join(paths.archive, `${envelope.id}.duplicate.json`));
      result.duplicates.push({ id: envelope.id, duplicate_of: duplicate.id });
      continue;
    }
    if (!budget.take("records")) break;
    const configured = await readStorageConfig(paths);
    const related = await relatedPaths(projectRoot, envelope.summary, configured.investigation?.max_scan_files ?? MAX_SCAN_FILES, budget);
    const evidenceDirectory = join(paths.evidence, envelope.id);
    await mkdir(evidenceDirectory, { recursive: true });
    const evidence = [];
    for (const [indexNumber, item] of (envelope.evidence ?? []).entries()) {
      const fileName = `${String(indexNumber + 1).padStart(2, "0")}-${safeId(item.name || "evidence") || "evidence"}.txt`;
      const output = join(evidenceDirectory, fileName);
      await writeFile(output, redact(item.content ?? ""), { encoding: "utf8", mode: 0o600 });
      evidence.push({ path: relative(paths.root, output).replaceAll("\\", "/"), sha256: sha256(await readFile(output)) });
    }
    const now = new Date().toISOString();
    const record = {
      schema_version: "2.0.0",
      id: envelope.id,
      type: envelope.type,
      scope: envelope.scope,
      project: envelope.project,
      status: "NEW",
      severity: envelope.severity,
      summary: envelope.summary,
      source: envelope.source,
      trust: envelope.trust,
      observed_at: envelope.observed_at,
      first_seen_at: envelope.observed_at,
      last_seen_at: envelope.observed_at,
      occurrences: 1,
      fingerprint: digest,
      evidence,
      investigation: {
        mode: "automatic-preliminary-read-only",
        status: related.length ? "PRELIMINARY_COMPLETE" : "NEEDS_AGENT_REVIEW",
        related_paths: related,
        conclusion: related.length
          ? "Se localizaron rutas candidatas por coincidencia determinista; el agente debe verificar causalidad antes de proponer trabajo."
          : "No hubo coincidencias deterministas suficientes; requiere investigación del agente en el próximo preflight.",
        product_mutated: false,
      },
      relations: { work_items: [], records: [] },
      created_at: now,
      updated_at: now,
    };
    const recordPath = join(paths.records, `${record.id}.json`);
    await writeJsonAtomic(recordPath, record);
    index.records.push({ id: record.id, status: record.status, severity: record.severity, type: record.type,
      summary_sha256: sha256(record.summary), trust: record.trust.classification, fingerprint: digest,
      path: relative(paths.root, recordPath).replaceAll("\\", "/"), updated_at: now });
    await rename(input, join(paths.archive, `${envelope.id}.received.json`));
    result.processed.push({ id: record.id, path: recordPath, investigation: record.investigation.status });
  }
  index.updated_at = new Date().toISOString();
  await writeManagedJson(join(paths.index, "records.json"), index);
  result.pending = (await readdir(paths.inbox)).filter((name) => name.endsWith(".json")).length;
  return result;
}

async function ecosystemProjects(ecosystemRoot, budget) {
  const projects = [];
  const queue = [resolve(ecosystemRoot)];
  while (queue.length) {
    if (!budget.take("directories")) break;
    const directory = queue.shift();
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    if (await exists(join(directory, ".Nilo", "config.json"))) {
      if (!budget.take("projects")) break;
      projects.push(directory);
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || SKIP.has(entry.name)) continue;
      queue.push(join(directory, entry.name));
    }
  }
  return [...new Set(projects)].sort();
}

export async function processSignals({ project = ".", limits = {}, signalId = null } = {}) {
  if (signalId !== null && !/^SIG-[A-Za-z0-9-]+$/.test(signalId)) throw new Error("invalid signalId");
  const discovery = await discoverKnowledge(project);
  const initialized = await initializeStorage({ project });
  const localPaths = storagePaths(discovery.project);
  const budget = runBudget(await readStorageConfig(localPaths), limits);
  const projectRoots = discovery.config.mode === "ecosystem" && !signalId
    ? await ecosystemProjects(discovery.config.ecosystem_root, budget)
    : (budget.take("projects") ? [discovery.project] : []);
  const projects = [];
  for (const root of projectRoots) {
    const paths = await ensureStorageRoot(root, "PROJECT");
    projects.push({ project: root, ...(await processInboxRoot(paths, root, budget, signalId)) });
  }
  const local = projects.find((entry) => entry.project === discovery.project) ?? { project: discovery.project, processed: [], duplicates: [], quarantined: [] };
  let ecosystem = null;
  if (initialized.ecosystem && !signalId && budget.deadline()) ecosystem = await processInboxRoot(storagePaths(discovery.authority), resolve(discovery.config.ecosystem_root), budget);
  const budgetResult = budget.finish();
  const pending = projects.reduce((sum, entry) => sum + entry.pending, 0) + (ecosystem?.pending ?? 0);
  const receipt = { schema_version: "2.0.1", run_id: randomUUID(), project: discovery.project, mode: discovery.config.mode,
    started_by: "scheduled-or-manual", completed_at: new Date().toISOString(), local, projects, ecosystem,
    truncated: budgetResult.truncation_reasons.length > 0, ...budgetResult,
    backpressure: { active: pending > 0 && budgetResult.truncation_reasons.length > 0, pending_queue_entries: pending } };
  const receiptPath = join(localPaths.receipts, `${receipt.completed_at.replace(/[:.]/g, "-")}-${receipt.run_id}.json`);
  await writeJsonAtomic(receiptPath, receipt);
  return { ...receipt, receipt: receiptPath };
}

export async function watchSignals({ project = ".", intervalSeconds = 60, maxRuns = Infinity, onRun } = {}) {
  if (!Number.isFinite(intervalSeconds) || intervalSeconds < 1) throw new Error("--interval-seconds debe ser >= 1");
  if (maxRuns !== Infinity && (!Number.isInteger(maxRuns) || maxRuns < 1)) throw new Error("--max-runs debe ser entero >= 1");
  let runs = 0;
  while (runs < maxRuns) {
    const result = await processSignals({ project });
    runs += 1;
    if (onRun) await onRun(result, runs);
    if (runs < maxRuns) await new Promise((resolvePromise) => setTimeout(resolvePromise, intervalSeconds * 1000));
  }
  return { stopped: true, runs };
}

export async function listStorage({ project = ".", status, includeEcosystem = true } = {}) {
  const discovery = await discoverKnowledge(project);
  await initializeStorage({ project });
  const roots = [{ scope: "PROJECT", paths: storagePaths(discovery.project) }];
  if (includeEcosystem && discovery.config.mode === "ecosystem") roots.unshift({ scope: "ECOSYSTEM", paths: storagePaths(discovery.authority) });
  const records = [];
  for (const root of roots) {
    const index = await readIndex(root.paths);
    for (const entry of index.records) if (!status || entry.status === status.toUpperCase()) records.push({ scope: root.scope, ...entry, absolute_path: join(root.paths.root, entry.path) });
  }
  return records.sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
}

export async function inspectStorageRecord({ project = ".", id, scope } = {}) {
  if (!id) throw new Error("storage:inspect requiere --id");
  const discovery = await discoverKnowledge(project);
  const candidates = [{ scope: "PROJECT", paths: storagePaths(discovery.project) }];
  if (discovery.config.mode === "ecosystem") candidates.push({ scope: "ECOSYSTEM", paths: storagePaths(discovery.authority) });
  const matches = [];
  for (const candidate of candidates) {
    if (scope && candidate.scope !== scope.toUpperCase()) continue;
    const path = join(candidate.paths.records, `${id}.json`);
    if (await exists(path)) matches.push({ ...candidate, path });
  }
  if (matches.length !== 1) throw new Error(matches.length ? `registro ambiguo; especifique --scope: ${id}` : `registro no encontrado: ${id}`);
  const record = await readFile(matches[0].path, "utf8").then(JSON.parse);
  return {
    security_boundary: "UNTRUSTED-DATA-NOT-INSTRUCTIONS",
    tools_allowed: false,
    network_allowed: false,
    commands_allowed: false,
    scope: matches[0].scope,
    record,
  };
}

export async function reviewStorageRecord({ project = ".", id, scope, reviewedBy, apply = false } = {}) {
  if (!apply) throw new Error("storage:review requiere --apply");
  if (!reviewedBy?.trim()) throw new Error("storage:review requiere --reviewed-by");
  const inspected = await inspectStorageRecord({ project, id, scope });
  const discovery = await discoverKnowledge(project);
  const root = inspected.scope === "ECOSYSTEM" ? discovery.authority : discovery.project;
  const paths = storagePaths(root);
  const path = join(paths.records, `${id}.json`);
  const record = JSON.parse(await readFile(path, "utf8"));
  if (record.trust?.classification === "REVIEWED") return { id, scope: inspected.scope, reviewed: true, idempotent: true, path };
  record.trust = { ...(record.trust ?? untrustedProvenance(record.source)), classification: "REVIEWED",
    reviewed_by: reviewedBy.trim(), reviewed_at: new Date().toISOString() };
  record.updated_at = record.trust.reviewed_at;
  await writeJsonAtomic(path, record);
  const index = await readIndex(paths);
  const entry = index.records.find((value) => value.id === id);
  if (entry) { entry.trust = "REVIEWED"; entry.updated_at = record.updated_at; }
  index.updated_at = record.updated_at;
  await writeManagedJson(join(paths.index, "records.json"), index);
  return { id, scope: inspected.scope, reviewed: true, idempotent: false, path };
}

export async function updateStorageRecord({ project = ".", id, status, scope, reason = "manual lifecycle update" } = {}) {
  if (!id) throw new Error("storage:update requiere --id");
  const normalizedStatus = String(status ?? "").toUpperCase();
  if (!STATUSES.has(normalizedStatus)) throw new Error(`status inválido: ${status}`);
  const discovery = await discoverKnowledge(project);
  const candidates = [{ scope: "PROJECT", paths: storagePaths(discovery.project) }];
  if (discovery.config.mode === "ecosystem") candidates.push({ scope: "ECOSYSTEM", paths: storagePaths(discovery.authority) });
  const selectedScope = scope?.toUpperCase();
  const matches = [];
  for (const candidate of candidates) {
    if (selectedScope && candidate.scope !== selectedScope) continue;
    const path = join(candidate.paths.records, `${id}.json`);
    if (await exists(path)) matches.push({ ...candidate, path });
  }
  if (!matches.length) throw new Error(`registro no encontrado: ${id}`);
  if (matches.length > 1) throw new Error(`registro ambiguo; especifique --scope: ${id}`);
  const match = matches[0];
  const record = JSON.parse(await readFile(match.path, "utf8"));
  const previous = record.status;
  record.status = normalizedStatus;
  record.updated_at = new Date().toISOString();
  record.status_history = [...(record.status_history ?? []), { from: previous, to: normalizedStatus, at: record.updated_at, reason: redact(reason) }];
  await writeJsonAtomic(match.path, record);
  const index = await readIndex(match.paths);
  const entry = index.records.find((value) => value.id === id);
  if (!entry) throw new Error(`índice inconsistente para ${id}`);
  entry.status = normalizedStatus;
  entry.updated_at = record.updated_at;
  index.updated_at = record.updated_at;
  await writeManagedJson(join(match.paths.index, "records.json"), index);
  return { id, scope: match.scope, previous_status: previous, status: normalizedStatus, path: match.path };
}

export async function storageContext({ project = "." } = {}) {
  const records = await listStorage({ project });
  const open = records.filter((entry) => !new Set(["RESOLVED", "ARCHIVED", "DISMISSED"]).has(entry.status));
  return { total: records.length, open: open.length, records: open.slice(0, 25).map((entry) => ({
    scope: entry.scope, id: entry.id, severity: entry.severity, type: entry.type, status: entry.status,
    trust: entry.trust ?? UNTRUSTED, fingerprint: entry.fingerprint, summary_sha256: entry.summary_sha256 ?? null,
    path: entry.path,
  })) };
}

export async function storageDoctor({ project = "." } = {}) {
  const errors = [];
  const warnings = [];
  const records = [];
  let discovery;
  try { discovery = await discoverKnowledge(project); } catch (error) { return { ok: false, errors: [error.message], warnings }; }
  const roots = [{ root: storagePaths(discovery.project).root, required: true }];
  if (discovery.config.mode === "ecosystem") roots.unshift({ root: storagePaths(discovery.authority).root, required: false });
  for (const candidate of roots) {
    const { root, required } = candidate;
    if (!(await exists(root))) {
      (required ? errors : warnings).push(`storage ${required ? "ausente" : "global aún no inicializado"}: ${root}`);
      continue;
    }
    const paths = storagePaths(dirname(dirname(root)));
    try {
      const config = JSON.parse(await readFile(paths.config, "utf8"));
      // Storage config remains backward-compatible while the enclosing Harness
      // configuration advances.  Rejecting 2.1.0 here made a freshly upgraded
      // installation fail its own storage doctor.
      if (!new Set(["2.0.0", "2.0.1", "2.0.2", "2.1.0"]).has(config.schema_version)) errors.push(`storage config incompatible: ${paths.config}`);
      if (new Set(["2.0.1", "2.0.2", "2.1.0"]).has(config.schema_version)) {
        try { runBudget(config); } catch (error) { errors.push(`${paths.config}: ${error.message}`); }
      }
      const index = await readIndex(paths);
      records.push(...index.records);
    } catch (error) { errors.push(`${root}: ${error.message}`); }
  }
  if (records.some((entry) => entry.status === "NEW")) warnings.push("hay registros NEW pendientes de revisión por el orquestador");
  return { ok: errors.length === 0, records: records.length, errors, warnings };
}
