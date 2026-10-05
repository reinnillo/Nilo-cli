import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { candidate } from "#core/git";
import { assertString, readJson, sha256, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject, safeRelativePath, underRoot } from "#core/paths";
import { assertRunAllowsOutcome, readHistory, recordHistory } from "#work/history";
import { AFTER_AUDITOR_PASS } from "#work/unit-states";
import { auditorCertificationWindow, candidateExecution, certifyingAuditor, infrastructureDebugCompleted, readUnitCodeRun } from "#work/certification";
import { getWorkItem } from "#work/work-items";
import { unitDirectory, unitKey } from "#work/unit-ref";
import { planDiffRoot, replanCommand } from "#quality/plan-identity";
import { generateCurrent } from "#work/handoff";
import { verifyFindings } from "#governance/findings";

function resultPassed(entry) {
  return new Set(["PASS", "CACHED"]).has(entry.result_status) && entry.exit_code === 0;
}

function qualityRunPassed(run) {
  return run.ok === true && Array.isArray(run.results) && run.results.every(resultPassed);
}

/**
 * Por qué no hay PASS y qué salidas quedan (#59): qué validación no pasó y, si
 * su categoría no puede certificarse en el entorno de este candidato, la
 * excepción firmada del propietario. Un finding aceptado no la sustituye.
 */
function failedRunError(id, run, plan, root) {
  const byId = new Map([...plan.required, ...plan.recommended, ...plan.prohibited_unless_justified].map((entry) => [entry.id, entry]));
  const failed = (run.results ?? []).filter((entry) => !resultPassed(entry));
  const categories = [...new Set(failed.map((entry) => byId.get(entry.id)?.category).filter(Boolean))].sort();
  const lines = [`PASS requiere Quality Run auditor exitoso: la Quality Run ${run.run_id} de ${id} no pasó.`];
  for (const entry of failed) {
    lines.push(`  ${entry.id} (${byId.get(entry.id)?.category ?? "sin categoría"}): ${entry.result_status}, exit ${entry.exit_code ?? "sin exit"}`
      + (entry.blocked_by?.length ? `, bloqueada por ${entry.blocked_by.join(", ")}` : ""));
  }
  if (!failed.length) lines.push("  El binding del candidato cambió durante la ejecución o faltan resultados; repite quality:run.");
  lines.push("Salidas:",
    "  - Si falla por el candidato: --verdict FAIL con un finding DIRECT-CANDIDATE.",
    "  - Si falla por el entorno: arréglalo y repite quality:run, o registra --verdict BLOCKED.");
  for (const category of categories) {
    lines.push(`  - Si ${category} no puede certificarse en este entorno para este candidato, la exime el auditor independiente con su motivo: `
      + `nilo quality:waive --id ${id} --category ${category} --reason TEXT --claim-id UUID --owner AUDITOR; después ${replanCommand(plan, root)} y una Quality Run nueva.`);
  }
  lines.push("finding:accept-limitation no exime categorías ni validaciones.");
  return new Error(lines.join("\n"));
}

/**
 * Por qué `audit:create` no puede firmar tras el PASS y quién sí (#52): la
 * ventana es de quien `certifyingAuditor` admite, con su claim vivo, y el paso
 * sale de la misma regla que `next`. Se importa en diferido: `next` llega a
 * este módulo por `code-run`.
 */
async function closedWindow(root, item, auditorAgent) {
  const { closingRoute, describeStep } = await import("#work/next");
  const id = item.id;
  const admitted = await certifyingAuditor(root, item, auditorAgent);
  const reason = admitted.ok ? `${auditorAgent} no tiene un claim vivo de auditor sobre la unit` : admitted.detail;
  return `${id} no espera auditoria: está en ${item.status} y la ventana de certificación está cerrada para `
    + `${auditorAgent}: ${reason}. ${describeStep(await closingRoute({ project: root, id }))}`;
}

export async function createAuditReceipt({ project = ".", id, auditorAgent, verdict, runId, qualityPlan, evidence = [], head = "HEAD", reason = "" }) {
  assertString(auditorAgent, "auditor-agent");
  assertString(runId, "run-id");
  if (!new Set(["PASS", "FAIL", "BLOCKED"]).has(verdict)) throw new Error("verdict debe ser PASS, FAIL o BLOCKED");
  const root = await resolveProject(project);
  const { item } = await getWorkItem(root, id);
  // Tras el PASS de `code:run:audit` la unit ya está en un estado posterior al
  // PASS (retest de seguridad o cierre) y el veredicto ya está en el historial:
  // lo que falta es sólo el certificado. Ver `auditorCertificationWindow`: no
  // hay segundo PASS que registrar.
  const certificationWindow = item.status !== "AWAITING_AUDIT"
    ? await auditorCertificationWindow(root, id, auditorAgent) : { ok: false };
  const certifyingPass = certificationWindow.ok;
  if (AFTER_AUDITOR_PASS.includes(item.status) && !certifyingPass) throw new Error(await closedWindow(root, item, auditorAgent));
  if (item.status !== "AWAITING_AUDIT" && !certifyingPass) throw new Error(`${id} no espera auditoria`);
  if (certifyingPass && verdict !== "PASS") {
    throw new Error(`AUDIT-CERTIFICATE-VERDICT-MISMATCH: el auditor ya dio PASS en el ciclo de código; el certificado sólo puede ser PASS, recibió ${verdict}`);
  }
  const history = await readHistory(root, id);
  const developer = candidateExecution(history, await readUnitCodeRun(root, id));
  if (!developer) throw new Error("No existe ejecución candidata de developer/maintainer");
  if (developer.authors.includes(auditorAgent)) throw new Error("El auditor debe ser independiente del ejecutor");
  // Fuera de la ventana, este comando registra el veredicto: con el run abierto
  // es del run, y el recibo no se escribe antes de saberlo (#68, #69). Va tras
  // la admisión: a quien no puede auditar no se le manda a code:run:audit.
  if (!certifyingPass) await assertRunAllowsOutcome(root, item, "auditor", verdict);
  const planPath = safeRelativePath(qualityPlan, "quality-plan");
  const planAbsolute = underRoot(root, planPath);
  if (!(await exists(planAbsolute))) throw new Error(`No existe quality plan: ${planPath}`);
  const plan = await readJson(planAbsolute);
  if (plan.work_item_id !== id) throw new Error("El quality plan pertenece a otro work-item");
  if (plan.validation_scope !== "candidate-diff-and-direct-acceptance-only") throw new Error("Quality plan sin alcance candidato formal");
  if (plan.status !== "READY") throw new Error(`Quality plan no ejecutable: ${plan.status}`);
  const diffRoot = planDiffRoot(plan, root);
  let qualityRun = null;
  let executionIsolation = null;
  if (plan.schema_version === "2.0.0") {
    const runPath = `.Nilo/runtime/quality/runs/${unitKey(id)}/${runId}.json`;
    const runAbsolute = underRoot(root, runPath);
    if (!(await exists(runAbsolute))) throw new Error(`Quality Plan V2 requiere ejecución: ${runPath}`);
    const run = await readJson(runAbsolute);
    const currentCandidate = candidate(diffRoot, head);
    if (sha256(plan.head) !== sha256(currentCandidate) || sha256(run.candidate) !== sha256(currentCandidate)) throw new Error(`AUDIT-PLAN-RUN-CANDIDATE-MISMATCH: el plan/run auditan ${plan.head.commit_sha} y este arbol de trabajo esta en ${currentCandidate.commit_sha}. Aisla el candidato sin mover HEAD con `+`nilo candidate:isolate --head ${plan.head.commit_sha} --apply` + ` y repite la auditoria con --project sobre la ruta devuelta.`);
    if (run.binding_unchanged !== true || run.agent_id !== auditorAgent) throw new Error("AUDIT-RUN-IDENTITY-OR-BINDING-MISMATCH");
    if (run.role !== "auditor" || run.work_item_id !== id || run.quality_plan_sha256 !== sha256(await readFile(planAbsolute))) {
      throw new Error("Ejecución de quality plan no pertenece a este auditor/candidato");
    }
    const passed = qualityRunPassed(run);
    if (verdict === "PASS" && !passed) throw failedRunError(id, run, plan, root);
    if (verdict !== "PASS" && passed) throw new Error(`${verdict} requiere Quality Run auditor fallido o bloqueado`);
    qualityRun = { path: runPath, sha256: sha256(await readFile(runAbsolute)) };
    // El recibo dice si lo que certifica corrió aislado: un PASS sin aislamiento
    // demostrable (la firma del propietario, O4) no vale lo mismo, y el auditor
    // y el cierre tienen que verlo sin abrir la Quality Run.
    executionIsolation = { isolation_verified: run.enforcement?.isolation_verified ?? null,
      authorization_modes: run.enforcement?.authorization_modes ?? [] };
  }
  const findingReport = await verifyFindings(root, id, { allowOpenDirect: verdict !== "PASS", head });
  if (!findingReport.ok) throw new Error(`Findings invalidos: ${findingReport.errors.join("; ")}`);
  const findingEntries = [];
  const auditedCandidate = candidate(root, head);
  const auditedDiffCandidate = candidate(diffRoot, head);
  for (const entry of findingReport.findings) {
    findingEntries.push({
      path: entry.path,
      sha256: sha256(await readFile(underRoot(root, entry.path))),
      classification: entry.finding.body.classification,
    });
  }
  const currentDirectFinding = findingReport.findings.some((entry) => entry.finding.body.classification === "DIRECT-CANDIDATE"
    && entry.finding.lifecycle?.status === "OPEN"
    && entry.finding.body.candidate.commit_sha === auditedCandidate.commit_sha
    && entry.finding.body.candidate.tree_sha === auditedCandidate.tree_sha);
  if (verdict === "FAIL" && !currentDirectFinding) {
    throw new Error("FAIL requiere al menos un finding DIRECT-CANDIDATE");
  }
  const evidenceEntries = [];
  for (const path of evidence) {
    const safe = safeRelativePath(path, "evidence");
    const absolute = underRoot(root, safe);
    evidenceEntries.push({ path: safe, sha256: sha256(await readFile(absolute)) });
  }
  const body = {
    schema_version: "1.3.0",
    work_item_id: id,
    run_id: runId,
    candidate: auditedCandidate,
    diff_project: plan.diff_project ?? null,
    diff_candidate: auditedDiffCandidate,
    developer: { agent_id: developer.agent_id, run_id: developer.run_id },
    candidate_execution_source: developer.source,
    auditor: { agent_id: auditorAgent },
    verdict,
    quality_plan: { path: planPath, sha256: sha256(await readFile(planAbsolute)) },
    quality_run: qualityRun,
    execution_isolation: executionIsolation,
    certification_source: certificationWindow.source ?? "awaiting-audit",
    validation_scope: "candidate-diff-and-direct-acceptance-only",
    global_health_effect: "none",
    findings: findingEntries,
    finding_warnings: findingReport.warnings,
    evidence: evidenceEntries,
    reason,
    created_at: new Date().toISOString(),
  };
  const receipt = { body, body_sha256: sha256(body) };
  const directory = unitDirectory(join(harnessPaths(root).runtime, "audits"), id);
  await mkdir(directory, { recursive: true });
  const path = join(directory, `${runId}.json`);
  if (await exists(path)) throw new Error(`Audit receipt ya existe: ${path}`);
  await writeJsonAtomic(path, receipt);
  if (!certifyingPass) {
    await recordHistory({ project: root, id, role: "auditor", outcome: verdict, runId, agentId: auditorAgent, reason, evidence: [planPath, ...evidence] });
  }
  await generateCurrent(root);
  return { path, receipt };
}

export async function verifyAuditReceipt(project = ".", receiptPath, { id, head = "HEAD" } = {}) {
  const root = await resolveProject(project);
  const safe = safeRelativePath(receiptPath, "audit-receipt");
  const receipt = await readJson(underRoot(root, safe));
  const errors = [];
  const warnings = [];
  if (receipt.body_sha256 !== sha256(receipt.body)) errors.push("body_sha256 no coincide");
  if (id && receipt.body.work_item_id !== id) errors.push("work_item_id no coincide");
  if (receipt.body.certification_source === "infrastructure-debug-complete"
    && !(await infrastructureDebugCompleted(root, receipt.body.work_item_id))) {
    errors.push("la recuperación INFRASTRUCTURE del debugger ya no sostiene la certificación");
  }
  const actual = candidate(root, head);
  if (receipt.body.candidate.commit_sha !== actual.commit_sha || receipt.body.candidate.tree_sha !== actual.tree_sha) errors.push("candidato Git cambió después de la auditoría");
  const plan = underRoot(root, receipt.body.quality_plan.path);
  if (!(await exists(plan)) || sha256(await readFile(plan)) !== receipt.body.quality_plan.sha256) {
    errors.push(`quality plan ausente o modificado: ${receipt.body.quality_plan.path} ya no tiene el sha256 que fijó el recibo `
      + "(se borró o se reescribió después de la auditoría); el auditor del PASS vuelve a certificar el mismo candidato");
  }
  const planValue = await exists(plan) ? await readJson(plan) : null;
  const diffRoot = receipt.body.diff_project?.root ?? planDiffRoot(planValue, root);
  const diffActual = candidate(diffRoot, head);
  if (receipt.body.diff_candidate && sha256(receipt.body.diff_candidate) !== sha256(diffActual)) errors.push("candidato del repo de diff cambió después de la auditoría");
  if (receipt.body.quality_run) {
    const run = underRoot(root, receipt.body.quality_run.path);
    if (!(await exists(run)) || sha256(await readFile(run)) !== receipt.body.quality_run.sha256) errors.push("quality run ausente o modificado");
    else {
      const value = await readJson(run);
      if (sha256(value.candidate) !== sha256(diffActual) || value.agent_id !== receipt.body.auditor.agent_id || value.binding_unchanged !== true) errors.push("quality run candidato/identidad/binding no coincide");
      const passed = qualityRunPassed(value);
      if (receipt.body.verdict === "PASS" && !passed) errors.push("PASS no corresponde a Quality Run exitoso");
      if (receipt.body.verdict !== "PASS" && passed) errors.push(`${receipt.body.verdict} no corresponde a Quality Run fallido o bloqueado`);
    }
  }
  for (const evidence of receipt.body.evidence) {
    const path = underRoot(root, evidence.path);
    if (!(await exists(path)) || sha256(await readFile(path)) !== evidence.sha256) errors.push(`evidencia ausente o modificada: ${evidence.path}`);
  }
  const findingReport = await verifyFindings(root, receipt.body.work_item_id, {
    allowOpenDirect: receipt.body.verdict !== "PASS",
    head,
  });
  if (!findingReport.ok) errors.push(...findingReport.errors.map((error) => `finding: ${error}`));
  warnings.push(...findingReport.warnings.map((warning) => `finding: ${warning}`));
  const currentFindings = new Map(findingReport.findings.map((entry) => [entry.path, entry.finding.body.classification]));
  const receiptFindings = new Map((receipt.body.findings ?? []).map((entry) => [entry.path, entry.classification]));
  for (const [path, classification] of currentFindings) if (!receiptFindings.has(path)) {
    (classification === "UNRELATED-EVIDENCE" ? warnings : errors).push(`finding agregado después de auditoría: ${path}`);
  }
  for (const [path, classification] of receiptFindings) if (!currentFindings.has(path)) {
    (classification === "UNRELATED-EVIDENCE" ? warnings : errors).push(`finding ausente después de auditoría: ${path}`);
  }
  for (const finding of receipt.body.findings ?? []) {
    const absolute = underRoot(root, finding.path);
    if (!(await exists(absolute)) || sha256(await readFile(absolute)) !== finding.sha256) {
      (finding.classification === "UNRELATED-EVIDENCE" ? warnings : errors).push(`finding ausente o modificado: ${finding.path}`);
    }
  }
  return { ok: errors.length === 0, errors, warnings, receipt, path: safe };
}
