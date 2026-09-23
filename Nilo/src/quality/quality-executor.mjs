import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { canonicalJson, readJson, sha256, writeJsonAtomic } from "#core/json";
import { candidate } from "#core/git";
import { exists, harnessPaths, resolveProject, safeRelativePath, underRoot } from "#core/paths";
import { recordTelemetry, runtimeTiming } from "#runtime/telemetry";
import { readHistory } from "#work/history";
import { configurationRequiredError } from "#core/errors";
import { reusableEvidence, validationEvidenceIdentity } from "#quality/quality";
import { readHarnessConfig } from "#install/install";
import { clearCoverageReceipt, COVERAGE_UNPROVEN, verifyCoverage } from "#quality/quality-coverage";
import { gitBinding, bindingMatches, unitScopePaths, selectExecutionRunner, consumeQualityExecutionApproval, loadQualityExecutionApproval, runQualityOperation, spawnQualityService } from "#execution/execution";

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

export function buildValidationDag(validations, capacity = {}) {
  const limits = { max_concurrency: capacity.max_concurrency ?? 4, cpu_units: capacity.cpu_units ?? 4, memory_mb: capacity.memory_mb ?? 4096 };
  const byId = new Map(validations.map((entry) => [entry.id, entry]));
  if (byId.size !== validations.length) throw new Error("DAG contiene validation ids duplicados");
  for (const validation of validations) {
    for (const dependency of validation.depends_on ?? []) if (!byId.has(dependency)) throw new Error(`${validation.id} depende de validación ausente ${dependency}`);
  }
  const indegree = new Map(validations.map((entry) => [entry.id, (entry.depends_on ?? []).length]));
  const dependents = new Map(validations.map((entry) => [entry.id, []]));
  for (const entry of validations) for (const dependency of entry.depends_on ?? []) dependents.get(dependency).push(entry.id);
  let ready = validations.filter((entry) => indegree.get(entry.id) === 0).map((entry) => entry.id);
  const layers = [];
  let visited = 0;
  while (ready.length) {
    ready.sort((a, b) => (byId.get(b).priority ?? 0) - (byId.get(a).priority ?? 0) || a.localeCompare(b));
    const pending = [...ready];
    const waves = [];
    while (pending.length) {
      const wave = { ids: [], resources: new Set(), cpu: 0, memory: 0 };
      for (let index = 0; index < pending.length;) {
        const id = pending[index];
        const node = byId.get(id);
        const cpu = node.cpu_units ?? 1;
        const memory = node.memory_mb ?? 512;
        if (cpu > limits.cpu_units || memory > limits.memory_mb) throw new Error(`${id} excede capacidad del scheduler`);
        const conflict = (node.resources ?? []).some((resource) => wave.resources.has(resource));
        if (!conflict && wave.ids.length < limits.max_concurrency && wave.cpu + cpu <= limits.cpu_units && wave.memory + memory <= limits.memory_mb) {
          wave.ids.push(id); wave.cpu += cpu; wave.memory += memory;
          for (const resource of node.resources ?? []) wave.resources.add(resource);
          pending.splice(index, 1);
        } else index += 1;
      }
      if (!wave.ids.length) throw new Error("scheduler no pudo asignar recursos");
      waves.push(wave.ids);
    }
    const next = [];
    for (const id of ready) {
      visited += 1;
      for (const dependent of dependents.get(id)) {
        const value = indegree.get(dependent) - 1; indegree.set(dependent, value);
        if (value === 0) next.push(dependent);
      }
    }
    for (const wave of waves) layers.push(wave);
    ready = next;
  }
  if (visited !== validations.length) throw new Error("DAG de validación contiene un ciclo");
  return { nodes: [...byId.values()].sort((a, b) => a.id.localeCompare(b.id)), layers, capacity: limits };
}

function classifyResult(execution) {
  if (execution.exit_code === 0) return "PASS";
  const output = `${execution.stdout}\n${execution.stderr}`;
  return execution.exit_code === -1 || /ECONNREFUSED|ENOSPC|EADDRINUSE|out of memory|timed? out|network|spawn/i.test(output) ? "INFRA-FAIL" : "FAIL";
}

async function runWithRetry(validation, executionContext, runner) {
  const limits = validation.retry ?? {};
  let attempts = 0;
  let execution;
  let status;
  do {
    try {
      execution = await runQualityOperation(executionContext, `validation:${validation.id}`, runner);
    } catch (error) {
      const now = new Date().toISOString();
      execution = { exit_code: -1, stdout: "", stderr: error.message, started_at: now, finished_at: now,
        enforcement: { status: "FAILED-CLOSED", error: error.message } };
    }
    status = classifyResult(execution);
    const allowed = status === "INFRA-FAIL" ? (limits.infra ?? 0) : (limits.flaky ?? 0);
    if (attempts >= allowed || status === "PASS") break;
    attempts += 1;
  } while (true);
  if (execution.exit_code === 0 && attempts > 0) status = "FLAKY-SUSPECTED";
  return { ...execution, result_status: status, retry_count: attempts };
}

async function startSharedService(service, executionContext, runner) {
  if (!service?.id || !service.start_command || !service.ready_url || !Number.isInteger(service.startup_timeout_ms)) {
    throw new Error("service compartido requiere id, start_command, ready_url y startup_timeout_ms");
  }
  const child = await spawnQualityService(executionContext, `service:${service.id}:start`, runner);
  const deadline = Date.now() + service.startup_timeout_ms;
  let lastError = "sin respuesta";
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`service ${service.id} terminó antes de estar listo (${child.exitCode})`);
    try {
      const ready = new URL(service.ready_url);
      const loopback = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]).has(ready.hostname);
      if (executionContext.approval.network_override !== "unrestricted" && !loopback) throw new Error("ready_url requiere loopback o aprobación unrestricted");
      const response = await fetch(ready);
      if (response.ok) return child;
      lastError = `HTTP ${response.status}`;
    } catch (error) { lastError = error.message; }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  child.kill();
  throw new Error(`service ${service.id} no estuvo listo: ${lastError}`);
}

async function stopSharedService(service, child, executionContext, runner) {
  if (service.stop_command) await runQualityOperation(executionContext, `service:${service.id}:stop`, runner);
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

/** La ejecución de la aceptación por el carril unit-policy, si es de esta unit. */
async function acceptanceExecution(root, runId, workItemId) {
  if (!runId) return null;
  const run = await readJson(join(harnessPaths(root).runtime, "execution", "runs", `${runId}.json`)).catch(() => null);
  return run?.lane === "unit-policy" && run.work_item_id === workItemId && run.operation && run.candidate ? run : null;
}

const SAME_EXECUTION_KEYS = Object.freeze(["requested_executable", "executable", "executable_sha256", "npm_cli", "nilo_cli", "args", "cwd",
  "environment_sha256", "environment_allowlist", "network_policy", "network_allowlist"]);

/**
 * ¿Esta validación requerida es exactamente la aceptación que el auditor ya
 * ejecutó? Mismo ejecutable, argumentos, cwd, entorno y red, sobre el mismo
 * commit y sin nada sin commitear en la superficie de la unit. Una validación
 * con cobertura o servicio no se reutiliza: su prueba es otra cosa que el exit code.
 */
function isAcceptanceExecution(acceptance, operation, validation, plan, diffRoot, root) {
  if (!acceptance || validation.coverage || validation.service || diffRoot !== root) return false;
  if (acceptance.result?.exit_code !== 0) return false;
  const bound = acceptance.candidate;
  if (bound.commit_sha !== plan.head.commit_sha || bound.tree_sha !== plan.head.tree_sha || (bound.working_tree_entries ?? []).length) return false;
  return SAME_EXECUTION_KEYS.every((key) => canonicalJson(acceptance.operation[key] ?? null) === canonicalJson(operation[key] ?? null));
}

export async function executeQualityPlan({ project = ".", qualityPlan, role = "developer", runId, additionalJustifications = [], budgetJustification = null,
  executionApproval, executionRunner, executionRunnerName = null, claimId, owner, grant, authority, acceptanceRunId = null }) {
  if (!new Set(["developer", "auditor"]).has(role)) throw new Error("quality:run role debe ser developer o auditor");
  const root = await resolveProject(project);
  const planPath = safeRelativePath(qualityPlan, "quality-plan");
  const plan = await readJson(underRoot(root, planPath));
  if (plan.schema_version !== "2.0.0") throw new Error("quality:run requiere Quality Plan V2");
  if (plan.status !== "READY" || plan.missing_required_categories?.length) throw configurationRequiredError(plan);
  const diffRoot = plan.diff_project?.root ?? root;
  if (canonicalJson(plan.head) !== canonicalJson(candidate(diffRoot))) throw new Error(`QUALITY-HEAD-MISMATCH: el plan audita ${plan.head.commit_sha} y el repo de diff está en ${candidate(diffRoot).commit_sha}`);
  // La corrida se vincula a la superficie de la unit. Un fichero ajeno escrito
  // mientras corre la suite -un log, la salida de otra herramienta- no dice
  // nada sobre este candidato y marcaba el informe entero como no aislado.
  const observedBinding = gitBinding(diffRoot);
  if (typeof runId !== "string" || !runId.trim()) throw new Error("quality:run requiere --run-id");
  if (role !== "auditor" && additionalJustifications.length) throw new Error("Sólo Auditor puede solicitar validaciones adicionales");
  const selected = expandSelection(plan, additionalJustifications);
  const estimatedUnits = selected.reduce((sum, entry) => sum + ({ low: 1, medium: 2, high: 4 }[entry.estimated_cost_class] ?? 2), 0);
  const defaultUnits = ({ docs: 2, low: 4, medium: 8, high: 16, critical: Infinity, l5: Infinity })[plan.risk] ?? 8;
  if (estimatedUnits > defaultUnits && !budgetJustification) throw new Error(`validation_budget excedido (${estimatedUnits}/${defaultUnits}); requiere justificación basada en riesgo`);
  if (budgetJustification && (typeof budgetJustification.reason !== "string" || !Array.isArray(budgetJustification.new_validations))) {
    throw new Error("budget justification requiere reason y new_validations");
  }
  const config = await readHarnessConfig(root);
  const effectiveRunner = executionRunner ?? await selectExecutionRunner(root, { workItemId: plan.work_item_id, owner,
    runnerName: executionRunnerName });
  const executionContext = await loadQualityExecutionApproval({ project: root, qualityPlan: planPath, executionApproval, runId,
    runner: effectiveRunner, claimId, owner, grant, authority });
  // Sólo el auditor reutiliza su propia aceptación: un developer no hereda evidencia de auditoría ni al revés.
  const acceptance = role === "auditor" ? await acceptanceExecution(root, acceptanceRunId, plan.work_item_id) : null;
  const expectedRole = role === "auditor" ? "auditor" : null;
  const { requireExecutionClaim } = await import("#work/claims");
  await requireExecutionClaim(root, plan.work_item_id, { claimId: executionContext.approval.claim_id, owner: executionContext.approval.owner, role: expectedRole });
  const runPlan = { ...plan, evidence_context: { ...plan.evidence_context, execution_binding: observedBinding,
    runner_fingerprint: sha256({ name: effectiveRunner?.name ?? "unisolated", config: config.execution ?? {},
      operations: [...executionContext.operations.values()] }) } };
  const scheduler = config.quality?.scheduler ?? {};
  const dag = buildValidationDag(selected, { max_concurrency: scheduler.max_concurrency, cpu_units: scheduler.max_cpu_units, memory_mb: scheduler.max_memory_mb });
  const paths = harnessPaths(root);
  await mkdir(paths.validationEvidence, { recursive: true });
  const cycle = Math.max(1, (await readHistory(root, plan.work_item_id))?.counters?.cycles + 1 || 1);
  const results = [];
  const resultById = new Map();
  const services = new Map();
  // Una entrada sobrevive entre capas del DAG: dos validaciones idénticas no
  // pueden volver a lanzar la misma operación sólo porque una depende de otra.
  const executionsByKey = new Map();
  let uncertain = true;
  try {
  for (const layer of dag.layers) {
    for (const id of layer) {
      const service = selected.find((entry) => entry.id === id)?.service;
      if (service && !services.has(service.id)) services.set(service.id, { definition: service, child: await startSharedService(service, executionContext, effectiveRunner) });
    }

    const layerResults = await Promise.all(layer.map(async (id) => {
      const validation = selected.find((entry) => entry.id === id);
      const blockedBy = (validation.depends_on ?? []).filter((dependency) => !new Set(["PASS", "CACHED"]).has(resultById.get(dependency)?.result_status));
      if (blockedBy.length) {
        const now = new Date().toISOString();
        await recordTelemetry(root, { schema_version: "1.4.0", event_id: `${runId}:validation:${id}:blocked`, run_id: runId,
          work_item_id: plan.work_item_id, role, cycle, operation_type: "validation", validation_id: id,
          category: validation.category, scope: validation.scope, command: validation.command, exit_code: null,
          result_status: "BLOCKED", blocked_by: blockedBy, whether_required: validation.whether_required,
          selection_reason: validation.selection_reason, evidence_reused: false, risk: plan.risk,
          queue_duration_ms: 0, execution_duration_ms: 0, started_at: now, finished_at: now, duration_ms: 0 });
        return { id, exit_code: null, result_status: "BLOCKED", blocked_by: blockedBy, reused: false, duration_ms: 0 };
      }

      const identity = validationEvidenceIdentity(runPlan, validation);
      const evidencePath = join(paths.validationEvidence, `${identity.sha256}.json`);
      const operation = executionContext.operations.get(`validation:${validation.id}`);
      if (!operation) throw new Error(`operación no aprobada: validation:${validation.id}`);
      const { id: _operationId, ...operationIdentity } = operation;
      // La clave usa la operación aprobada, no sólo el texto del comando: cwd,
      // entorno y política de red también cambian la ejecución efectiva.
      const executionKey = sha256({ operation: operationIdentity, fixture: validation.fixture ?? plan.fixture,
        retry: validation.retry ?? { infra: 0, flaky: 0 }, service: validation.service ?? null, coverage: validation.coverage ?? null });
      let entry = executionsByKey.get(executionKey);
      const duplicatedInThisRun = Boolean(entry);
      if (!entry) {
        const execution = (async () => {
          let result;
          let reused = false;
          if (await exists(evidencePath)) {
            const previous = await readJson(evidencePath);
            if (reusableEvidence(previous, identity.sha256, { role })) { result = previous; reused = true; }
          }
          if (!result && isAcceptanceExecution(acceptance, operation, validation, plan, diffRoot, root)) {
            // La aceptación que el auditor acaba de ejecutar es esta validación:
            // repetirla gastaría la suite otra vez para obtener la misma evidencia.
            const outcome = acceptance.result;
            result = {
              schema_version: "1.5.0", identity: identity.body, identity_sha256: identity.sha256,
              candidate_observed: plan.head, role, validation_id: id, category: validation.category, scope: validation.scope,
              command: validation.command, exit_code: outcome.exit_code, result_status: "PASS", retry_count: 0, coverage: null,
              enforcement: outcome.enforcement ?? null, cache: "unknown", stdout: outcome.stdout, stderr: outcome.stderr,
              ...runtimeTiming(outcome.started_at, outcome.finished_at),
              reused_from: "acceptance", acceptance_run_id: acceptance.run_id,
            };
            await writeJsonAtomic(evidencePath, result);
          }
          if (!result) {
            // Un recibo de cobertura viejo dejaría pasar el gate aunque esta
            // corrida no cubriera nada, así que se borra antes de ejecutar.
            await clearCoverageReceipt(root, validation);
            const outcome = await runWithRetry(validation, executionContext, effectiveRunner);
            // Salir con 0 no demuestra haber ejercido el objetivo. Si la validación
            // declara cobertura y no la prueba, no se registra como PASS.
            const coverage = await verifyCoverage(root, validation);
            const status = coverage && !coverage.ok && outcome.result_status === "PASS"
              ? COVERAGE_UNPROVEN : outcome.result_status;
            result = {
              schema_version: "1.5.0", identity: identity.body, identity_sha256: identity.sha256,
              candidate_observed: plan.head, role, validation_id: id, category: validation.category, scope: validation.scope,
              command: validation.command, exit_code: outcome.exit_code, result_status: status, retry_count: outcome.retry_count,
              coverage,
              enforcement: outcome.enforcement ?? null,
              cache: parseTurboCache(`${outcome.stdout}\n${outcome.stderr}`),
              stdout: outcome.stdout, stderr: outcome.stderr, ...runtimeTiming(outcome.started_at, outcome.finished_at),
            };
            await writeJsonAtomic(evidencePath, result);
          }
          return { result, reused };
        })();
        entry = { execution, canonical_id: id };
        executionsByKey.set(executionKey, entry);
      }
      const canonical = await entry.execution;
      const result = duplicatedInThisRun ? {
        ...canonical.result,
        identity: identity.body,
        identity_sha256: identity.sha256,
        validation_id: id,
        category: validation.category,
        scope: validation.scope,
        command: validation.command,
        result_status: "CACHED",
        reused_from_validation_id: entry.canonical_id,
      } : canonical.result;
      // Cada validación conserva una evidencia atribuible a su categoría e
      // identidad. CACHED deja explícito que no ganó un PASS propio.
      if (duplicatedInThisRun) await writeJsonAtomic(evidencePath, result);
      const reused = duplicatedInThisRun || canonical.reused;

      const timing = reused ? { started_at: new Date().toISOString(), finished_at: new Date().toISOString(), duration_ms: 0 } : runtimeTiming(result.started_at, result.finished_at);
      await recordTelemetry(root, {
        schema_version: "1.4.0", event_id: `${runId}:validation:${id}:${identity.sha256}`, run_id: runId,
        work_item_id: plan.work_item_id, role, cycle, operation_type: "validation", validation_id: id, category: validation.category,
        scope: validation.scope, command: validation.command, exit_code: result.exit_code, cache: reused ? (duplicatedInThisRun ? "deduplicated" : "hit") : result.cache,
        cache_source: duplicatedInThisRun ? "same-run-deduplication" : (reused ? "harness-evidence" : "executor"), whether_required: validation.whether_required,
        selection_reason: validation.selection_reason, evidence_reused: reused, evidence_identity: identity.sha256,
        risk: plan.risk, result_status: reused ? "CACHED" : result.result_status, retry_count: result.retry_count ?? 0,
        queue_duration_ms: 0, execution_duration_ms: timing.duration_ms, build_count: validation.category === "build" && !reused ? 1 : 0,
        e2e_count: validation.category === "e2e" && !reused ? 1 : 0, ...timing,
      });
      return { id, exit_code: result.exit_code, result_status: reused ? "CACHED" : result.result_status, retry_count: result.retry_count ?? 0,
        reused, ...(!duplicatedInThisRun && result.reused_from ? { reused_from: result.reused_from } : {}), enforcement: result.enforcement ?? null, evidence: safeRelativePath(evidencePath.slice(root.length + 1)), duration_ms: timing.duration_ms };
    }));
    results.push(...layerResults);
    for (const result of layerResults) resultById.set(result.id, result);
  }
    uncertain = false;
  } finally {
    let stopError = null;
    try {
      for (const { definition, child } of [...services.values()].reverse()) await stopSharedService(definition, child, executionContext, effectiveRunner);
    } catch (error) { stopError = error; }
    await consumeQualityExecutionApproval(executionContext, runId, { uncertain: uncertain || Boolean(stopError) });
    if (stopError) throw stopError;
  }
  const bindingUnchanged = bindingMatches(diffRoot, observedBinding);
  const report = { schema_version: "1.4.0", candidate: plan.head, diff_project: plan.diff_project ?? null, execution_binding: observedBinding, binding_unchanged: bindingUnchanged,
    agent_id: executionContext.approval.owner, ok: bindingUnchanged && results.length === selected.length && results.every((entry) => new Set(["PASS", "CACHED"]).has(entry.result_status)), work_item_id: plan.work_item_id, run_id: runId, role,
    quality_plan: planPath, quality_plan_sha256: sha256(await readFile(underRoot(root, planPath))), dag, results,
    // El auditor tiene que poder distinguir un PASS aislado de uno que no lo
    // estuvo. Sin esto habria que deducirlo recibo a recibo.
    enforcement: { requested_runner: executionRunnerName, authorization_modes: executionContext.authorization_modes ?? [],
      isolation_verified: (executionContext.authorization_modes ?? []).every((mode) => mode === "unit-local-isolated"), receipts: results.filter((entry) => entry.enforcement).map((entry) => ({ validation_id: entry.id, ...entry.enforcement })) },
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
