import { spawn } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { readJson, sha256, writeJsonAtomic } from "./json.mjs";
import { exists, harnessPaths, resolveProject, safeRelativePath, underRoot } from "./paths.mjs";
import { recordTelemetry, runtimeTiming } from "./telemetry.mjs";
import { readHistory } from "./history.mjs";
import { validationEvidenceIdentity } from "./quality.mjs";

const EXTRA_REASONS = new Set(["affected-dependency", "affected-contract", "observed-failure", "shared-behavior", "plausible-regression-risk", "acceptance-criterion", "critical-unrelated-risk"]);

export function validateAdditionalJustification(value, validationId) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Justificación de ${validationId} debe ser objeto`);
  if (value.validation_id !== validationId) throw new Error(`Justificación validation_id no coincide con ${validationId}`);
  if (!EXTRA_REASONS.has(value.reason)) throw new Error(`Justificación ${validationId} tiene reason no permitido`);
  for (const field of ["candidate_evidence", "risk_if_skipped"]) {
    if (typeof value[field] !== "string" || value[field].trim().length < 12) throw new Error(`Justificación ${validationId} requiere ${field}`);
  }
  if (value.related_to_diff !== true && value.reason !== "critical-unrelated-risk") throw new Error(`Justificación ${validationId} debe estar relacionada al diff`);
  return value;
}

export function buildValidationDag(validations) {
  const byId = new Map(validations.map((entry) => [entry.id, entry]));
  if (byId.size !== validations.length) throw new Error("DAG contiene validation ids duplicados");
  for (const validation of validations) {
    for (const dependency of validation.depends_on ?? []) if (!byId.has(dependency)) throw new Error(`${validation.id} depende de validación ausente ${dependency}`);
  }
  const remaining = new Set(byId.keys());
  const done = new Set();
  const layers = [];
  while (remaining.size) {
    const ready = [...remaining].filter((id) => (byId.get(id).depends_on ?? []).every((dependency) => done.has(dependency))).sort();
    if (!ready.length) throw new Error("DAG de validación contiene un ciclo");
    const waves = [];
    for (const id of ready) {
      const node = byId.get(id);
      const mutable = new Set(node.resources ?? []);
      let wave = waves.find((candidate) => [...mutable].every((resource) => !candidate.resources.has(resource)));
      if (!wave) { wave = { ids: [], resources: new Set() }; waves.push(wave); }
      wave.ids.push(id);
      for (const resource of mutable) wave.resources.add(resource);
    }
    for (const wave of waves) layers.push(wave.ids);
    for (const id of ready) { remaining.delete(id); done.add(id); }
  }
  return { nodes: [...byId.values()].sort((a, b) => a.id.localeCompare(b.id)), layers };
}

function runCommand(command, root) {
  return new Promise((resolve) => {
    const startedAt = new Date().toISOString();
    const child = spawn(command, { cwd: root, shell: true, windowsHide: true, env: process.env });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk) => { stdout = `${stdout}${chunk}`.slice(-65_536); });
    child.stderr?.on("data", (chunk) => { stderr = `${stderr}${chunk}`.slice(-65_536); });
    child.on("error", (error) => resolve({ ...runtimeTiming(startedAt), exit_code: -1, stdout, stderr: error.message }));
    child.on("close", (code) => resolve({ ...runtimeTiming(startedAt), exit_code: code ?? -1, stdout, stderr }));
  });
}

async function startSharedService(service, root) {
  if (!service?.id || !service.start_command || !service.ready_url || !Number.isInteger(service.startup_timeout_ms)) {
    throw new Error("service compartido requiere id, start_command, ready_url y startup_timeout_ms");
  }
  const child = spawn(service.start_command, { cwd: root, shell: true, windowsHide: true, env: process.env, stdio: "ignore" });
  const deadline = Date.now() + service.startup_timeout_ms;
  let lastError = "sin respuesta";
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`service ${service.id} terminó antes de estar listo (${child.exitCode})`);
    try {
      const response = await fetch(service.ready_url);
      if (response.ok) return child;
      lastError = `HTTP ${response.status}`;
    } catch (error) { lastError = error.message; }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  child.kill();
  throw new Error(`service ${service.id} no estuvo listo: ${lastError}`);
}

async function stopSharedService(service, child, root) {
  if (service.stop_command) await runCommand(service.stop_command, root);
  if (child.exitCode === null) child.kill();
}

function parseTurboCache(output) {
  if (/cache hit|cache:\s*hit|cache hit, replaying/i.test(output)) return "hit";
  if (/cache miss|cache:\s*miss/i.test(output)) return "miss";
  return "unknown";
}

function expandSelection(plan, additional) {
  const all = [...plan.required, ...plan.recommended, ...plan.prohibited_unless_justified];
  const byId = new Map(all.map((entry) => [entry.id, entry]));
  const selected = new Map(plan.required.map((entry) => [entry.id, { ...entry, whether_required: true, selection_reason: entry.reason }]));
  for (const justification of additional) {
    const validation = byId.get(justification.validation_id);
    if (!validation) throw new Error(`Validación adicional desconocida: ${justification.validation_id}`);
    validateAdditionalJustification(justification, validation.id);
    selected.set(validation.id, { ...validation, whether_required: false, selection_reason: `${justification.reason}: ${justification.risk_if_skipped}`, additional_justification: justification });
  }
  const visit = (entry) => {
    for (const dependencyId of entry.depends_on ?? []) {
      const dependency = byId.get(dependencyId);
      if (!dependency) throw new Error(`${entry.id} depende de validación desconocida ${dependencyId}`);
      if (!selected.has(dependencyId)) selected.set(dependencyId, { ...dependency, whether_required: false, selection_reason: `dependencia de ${entry.id}` });
      visit(dependency);
    }
  };
  for (const entry of [...selected.values()]) visit(entry);
  return [...selected.values()];
}

export async function executeQualityPlan({ project = ".", qualityPlan, role = "developer", runId, additionalJustifications = [], budgetJustification = null }) {
  if (!new Set(["developer", "auditor"]).has(role)) throw new Error("quality:run role debe ser developer o auditor");
  const root = await resolveProject(project);
  const planPath = safeRelativePath(qualityPlan, "quality-plan");
  const plan = await readJson(underRoot(root, planPath));
  if (plan.schema_version !== "2.0.0") throw new Error("quality:run requiere Quality Plan V2");
  if (typeof runId !== "string" || !runId.trim()) throw new Error("quality:run requiere --run-id");
  if (role !== "auditor" && additionalJustifications.length) throw new Error("Sólo Auditor puede solicitar validaciones adicionales");
  const selected = expandSelection(plan, additionalJustifications);
  const estimatedUnits = selected.reduce((sum, entry) => sum + ({ low: 1, medium: 2, high: 4 }[entry.estimated_cost_class] ?? 2), 0);
  const defaultUnits = ({ docs: 2, low: 4, medium: 8, high: 16, critical: Infinity, l5: Infinity })[plan.risk] ?? 8;
  if (estimatedUnits > defaultUnits && !budgetJustification) throw new Error(`validation_budget excedido (${estimatedUnits}/${defaultUnits}); requiere justificación basada en riesgo`);
  if (budgetJustification && (typeof budgetJustification.reason !== "string" || !Array.isArray(budgetJustification.new_validations))) {
    throw new Error("budget justification requiere reason y new_validations");
  }
  const dag = buildValidationDag(selected);
  const paths = harnessPaths(root);
  await mkdir(paths.validationEvidence, { recursive: true });
  const cycle = Math.max(1, (await readHistory(root, plan.work_item_id))?.counters?.cycles + 1 || 1);
  const results = [];
  const services = new Map();
  try {
  for (const layer of dag.layers) {
    for (const id of layer) {
      const service = selected.find((entry) => entry.id === id)?.service;
      if (service && !services.has(service.id)) services.set(service.id, { definition: service, child: await startSharedService(service, root) });
    }
    const layerResults = await Promise.all(layer.map(async (id) => {
      const validation = selected.find((entry) => entry.id === id);
      const identity = validationEvidenceIdentity(plan, validation);
      const evidencePath = join(paths.validationEvidence, `${identity.sha256}.json`);
      let result;
      let reused = false;
      if (await exists(evidencePath)) {
        const previous = await readJson(evidencePath);
        const independent = role !== "auditor" || previous.role === "auditor";
        if (previous.identity_sha256 === identity.sha256 && previous.exit_code === 0 && independent) { result = previous; reused = true; }
      }
      if (!result) {
        const execution = await runCommand(validation.command, root);
        result = {
          schema_version: "1.3.0", identity: identity.body, identity_sha256: identity.sha256,
          candidate_observed: plan.head, role, validation_id: id, category: validation.category, scope: validation.scope,
          command: validation.command, exit_code: execution.exit_code, cache: parseTurboCache(`${execution.stdout}\n${execution.stderr}`),
          stdout: execution.stdout, stderr: execution.stderr, ...runtimeTiming(execution.started_at, execution.finished_at),
        };
        await writeJsonAtomic(evidencePath, result);
      }
      const timing = reused ? { started_at: new Date().toISOString(), finished_at: new Date().toISOString(), duration_ms: 0 } : runtimeTiming(result.started_at, result.finished_at);
      await recordTelemetry(root, {
        schema_version: "1.3.0", event_id: `${runId}:validation:${id}:${identity.sha256}`, run_id: runId,
        work_item_id: plan.work_item_id, role, cycle, operation_type: "validation", validation_id: id, category: validation.category,
        scope: validation.scope, command: validation.command, exit_code: result.exit_code, cache: reused ? "hit" : result.cache,
        cache_source: reused ? "harness-evidence" : "executor", whether_required: validation.whether_required,
        selection_reason: validation.selection_reason, evidence_reused: reused, evidence_identity: identity.sha256,
        risk: plan.risk, build_count: validation.category === "build" && !reused ? 1 : 0,
        e2e_count: validation.category === "e2e" && !reused ? 1 : 0, ...timing,
      });
      return { id, exit_code: result.exit_code, reused, evidence: safeRelativePath(evidencePath.slice(root.length + 1)), duration_ms: timing.duration_ms };
    }));
    results.push(...layerResults);
    if (layerResults.some((entry) => entry.exit_code !== 0)) break;
  }
  } finally {
    for (const { definition, child } of [...services.values()].reverse()) await stopSharedService(definition, child, root);
  }
  const report = { schema_version: "1.3.0", ok: results.every((entry) => entry.exit_code === 0), work_item_id: plan.work_item_id, run_id: runId, role,
    quality_plan: planPath, quality_plan_sha256: sha256(await readFile(underRoot(root, planPath))), dag, results,
    reused_count: results.filter((entry) => entry.reused).length, duplicated_validation_count: results.filter((entry) => entry.reused).length,
    budget: { ...plan.validation_budget, estimated_cost_units: estimatedUnits, default_cost_units: Number.isFinite(defaultUnits) ? defaultUnits : null, exceeded: estimatedUnits > defaultUnits, justification: budgetJustification } };
  const runPath = join(paths.runtime, "quality", "runs", plan.work_item_id, `${runId}.json`);
  await writeJsonAtomic(runPath, report);
  return { ...report, path: safeRelativePath(runPath.slice(root.length + 1)) };
}

export async function loadJustifications(project, paths = []) {
  const root = await resolveProject(project);
  const values = [];
  for (const path of paths) values.push(JSON.parse(await readFile(underRoot(root, safeRelativePath(path, "justification")), "utf8")));
  return values;
}
