import { mkdir, readFile, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { candidate, dirtyPaths } from "#core/git";
import { pathMatchesPattern } from "#execution/code-unit";
import { readJson, sha256, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject, safeRelativePath, underRoot } from "#core/paths";
import { getWorkItem } from "#work/work-items";
import { pendingHumanGate } from "#work/owner-decision";
import { placementWarning, reviewUnitPlacement } from "#work/unit-placement";
import { listClaims, releaseClaim } from "#work/claims";
import { verifyAuditReceipt } from "#governance/audit";
import { recordHistory } from "#work/history";
import { unitFile } from "#work/unit-ref";
import { generateCurrent } from "#work/handoff";
import { closingRoute, describeStep } from "#work/next";
import { verifyFindings } from "#governance/findings";
import { verifySessionReceipts } from "#governance/receipts";
import { requiresCertification, verifyRequiredRoles } from "#agents/role-requirements";
import { completeUnitDelegations } from "#agents/agents";
import { ISOLATION_LIMITATION_FINDING } from "#governance/owner-signature";

async function latestReceiptHash(paths) {
  if (!(await exists(paths.sessions))) return null;
  const report = await verifySessionReceipts(paths.root);
  if (!report.ok) throw new Error(`Session receipt inválido: ${report.errors.join("; ")}`);
  return report.receipts.length ? report.receipts.at(-1).sha256 : null;
}

async function currentSnapshot(root, id) {
  const paths = harnessPaths(root);
  const { item } = await getWorkItem(root, id);
  return {
    candidate: candidate(root),
    current_sha256: sha256(await readFile(paths.current)),
    work_item_sha256: sha256(await readFile((await getWorkItem(root, id)).path)),
    status: item.status,
  };
}

export async function prepareClose({ project = ".", id, claimId, owner, auditReceipt = null }) {
  const root = await resolveProject(project);
  const paths = harnessPaths(root);
  const { item, initiative_id: initiativeId } = await getWorkItem(root, id);
  if (item.status !== "AWAITING_ORCHESTRATOR") throw new Error(`${id} no esta AWAITING_ORCHESTRATOR`);
  const claim = (await listClaims(root)).find((entry) => entry.work_item_id === id);
  if (!claim || claim.claim_id !== claimId || claim.owner !== owner) throw new Error("Close requiere claim activo del orquestador");
  // El gate declarado no bloquea: bloquea el que el propietario no ha decidido (#72).
  const gate = pendingHumanGate(item);
  if (gate) throw new Error(`CLOSE-HUMAN-GATE-PENDING: Human gate pendiente: ${gate}. ${describeStep(await closingRoute({ project: root, id }))}`);
  // Cerrar con una pregunta abierta es cerrar por encima de una decisión que el
  // propietario no ha tomado.
  if (item.awaiting_owner) throw new Error(`CLOSE-OWNER-DECISION-PENDING: ${item.awaiting_owner.question}`);
  // La ventana de migracion es para crear, no para completar. Una unit que
  // nunca se ubico en una fase, sesion y bloque reales no puede llegar a DONE:
  // cerrarla daria por terminado un trabajo que el plan no sabe donde ocurrio.
  const placement = await reviewUnitPlacement(root, initiativeId, id);
  if (!placement.ok) throw new Error(`CLOSE-UNIT-PLACEMENT-REQUIRED: ${placementWarning(placement)}`);
  const findingReport = await verifyFindings(root, id);
  if (!findingReport.ok) throw new Error(`Cierre rechazado por findings: ${findingReport.errors.join("; ")}`);
  const findings = [];
  for (const entry of findingReport.findings) {
    findings.push({ path: entry.path, sha256: sha256(await readFile(underRoot(root, entry.path))) });
  }
  // Un rol derivado del riesgo y del write-set tiene que haber participado de
  // verdad, no haber sido declarado. Sin esto, la matriz de roles depende de que
  // el orquestador se acuerde.
  const roles = await verifyRequiredRoles(root, id, item);
  if (!roles.ok) {
    throw new Error(`Cierre rechazado por roles obligatorios sin participacion: ${roles.missing.map((entry) => `${entry.role} (${entry.reason})`).join("; ")}`);
  }
  let audit = null;
  let isolation = null;
  // La obligacion de auditoria depende de que exista un candidato auditable, no
  // solo del riesgo. Una unit de `planner` o `architect` entrega una propuesta y
  // va directa a AWAITING_ORCHESTRATOR: el auditor no puede reclamarla nunca, y
  // `createAuditReceipt` exige un evento de developer que no existe. Exigir el
  // recibo ahi dejaba la unit sin ninguna ruta hacia DONE.
  //
  // No se puede burlar declarando el rol: la condicion se lee del historial y
  // del code-run, asi que si un developer entrego, la auditoria se exige.
  const auditable = roles.produced_candidate;
  // Una unit de código siempre entrega un candidato ejecutable: no puede
  // llegar a DONE sólo porque su riesgo declarado sea medium o low. El recibo
  // de auditoría la liga al candidato exacto y evita cerrar con evidencia de
  // otra ronda. Las units no-code conservan su exención cuando no producen
  // candidato auditable.
  // El rechazo dice qué paso consigue el recibo (#52): la firma es del auditor
  // que dio el PASS, no de quien tiene el claim del orchestrator.
  if (requiresCertification(item) && auditable && !auditReceipt) {
    throw new Error(`CLOSE-AUDIT-RECEIPT-REQUIRED: ${id} (kind ${item.kind ?? "sin kind"}, riesgo ${item.risk}) requiere audit receipt PASS `
      + `y no se pasó --audit-receipt. ${describeStep(await closingRoute({ project: root, id }))}`);
  }
  // Un recibo pasado explícitamente se verifica y se adjunta siempre, aunque la
  // unit no lo exija: descartarlo en silencio dejaba una propuesta que decía
  // "sin candidato auditable" para una unit que sí tuvo auditoría (#46).
  if (auditReceipt) {
    const result = await verifyAuditReceipt(root, auditReceipt, { id });
    // Un recibo que ya no verifica puede tener otra salida (#55): se cita la de `next`.
    if (!result.ok) throw new Error(`Audit receipt invalido: ${result.errors.join("; ")}. ${describeStep(await closingRoute({ project: root, id }))}`);
    if (result.receipt.body.verdict !== "PASS") throw new Error(`Audit verdict no es PASS: ${result.receipt.body.verdict}`);
    audit = { path: safeRelativePath(auditReceipt), body_sha256: result.receipt.body_sha256 };
    isolation = result.receipt.body.execution_isolation ?? null;
    // Sin aislamiento verificado, una unit de riesgo alto sólo cierra si el
    // propietario aceptó esa limitación por escrito. Por defecto, sí se exige.
    if (isolation?.isolation_verified === false && ["high", "critical", "l5"].includes(item.risk)
      && !findingReport.findings.some((entry) => entry.finding.body.finding_id === ISOLATION_LIMITATION_FINDING
        && entry.finding.lifecycle?.status === "ACCEPTED_LIMITATION")) {
      throw new Error(`CLOSE-ISOLATION-LIMITATION-REQUIRED: ${id} es ${item.risk} y su certificación corrió sin aislamiento `
        + `(${isolation.authorization_modes.join(", ") || "sin modo registrado"}). Para cerrarla, el propietario acepta esa limitación con un `
        + `finding ${ISOLATION_LIMITATION_FINDING} (nilo finding:add ... --classification DIRECT-CANDIDATE y nilo finding:accept-limitation) `
        + "antes de la auditoría, o se certifica de nuevo con un runner aislado.");
    }
  }
  const body = {
    schema_version: "1.1.0",
    work_item_id: id,
    owner,
    claim_id: claimId,
    expected: await currentSnapshot(root, id),
    required_roles: roles.required,
    // El cierre dice por que no hay auditoria en vez de omitirla en silencio.
    audit_exemption: audit ? null : (auditable ? null : "unit-sin-candidato-auditable"),
    audit,
    // El cierre refleja cómo corrió lo que certifica: aislado o sólo firmado.
    execution_isolation: isolation,
    findings,
    finding_warnings: findingReport.warnings,
    validation_scope: "candidate-diff-and-direct-acceptance-only",
    global_health_effect: "none",
    previous_receipt_sha256: await latestReceiptHash(paths),
    created_at: new Date().toISOString(),
  };
  const proposal = { body, body_sha256: sha256(body) };
  const directory = join(paths.runtime, "proposals");
  await mkdir(directory, { recursive: true });
  const path = unitFile(directory, id, `-${Date.now()}.json`);
  await writeJsonAtomic(path, proposal);
  return { path, proposal };
}

export async function closeProject({ project = ".", proposal: proposalPath, apply = false }) {
  const root = await resolveProject(project);
  const paths = harnessPaths(root);
  const safe = safeRelativePath(proposalPath, "proposal");
  const proposal = await readJson(underRoot(root, safe));
  const errors = [];
  const warnings = [];
  if (proposal.body_sha256 !== sha256(proposal.body)) errors.push("body_sha256 no coincide");
  const body = proposal.body;
  const snapshot = await currentSnapshot(root, body.work_item_id);
  if (JSON.stringify(snapshot) !== JSON.stringify(body.expected)) errors.push("CAS fallo: current, work-item o candidato Git cambio");
  const claim = (await listClaims(root)).find((entry) => entry.work_item_id === body.work_item_id);
  if (!claim || claim.claim_id !== body.claim_id || claim.owner !== body.owner) errors.push("claim ausente o con ownership distinto");
  if (body.audit) {
    const audit = await verifyAuditReceipt(root, body.audit.path, { id: body.work_item_id });
    if (!audit.ok || audit.receipt.body_sha256 !== body.audit.body_sha256 || audit.receipt.body.verdict !== "PASS") errors.push("audit receipt dejo de ser valido");
  }
  const findingReport = await verifyFindings(root, body.work_item_id);
  if (!findingReport.ok) errors.push(...findingReport.errors.map((error) => `finding: ${error}`));
  warnings.push(...findingReport.warnings.map((warning) => `finding: ${warning}`));
  const currentFindings = [];
  for (const entry of findingReport.findings) {
    currentFindings.push({ path: entry.path, sha256: sha256(await readFile(underRoot(root, entry.path))) });
  }
  if (JSON.stringify(currentFindings) !== JSON.stringify(body.findings ?? [])) errors.push("set de findings cambio despues de preparar el cierre");
  // Cerrar exige que lo que la unit prometió tocar esté commiteado: sin eso el
  // recibo apunta a un candidato que no existe en ningún commit. Lo que la unit
  // nunca prometió tocar no es asunto suyo: bloquear por una nota del
  // propietario o por la salida de otra herramienta dejaba la unit sin ruta a
  // DONE por algo que nadie de la unit hizo. Se dice, no se bloquea.
  const { item: closing } = await getWorkItem(root, body.work_item_id);
  const writeSet = closing.write_set ?? [];
  const dirty = dirtyPaths(root).filter((path) => !path.startsWith(".Nilo/"));
  const inScope = dirty.filter((path) => writeSet.some((pattern) => pathMatchesPattern(path, pattern)));
  const outOfScope = dirty.filter((path) => !inScope.includes(path));
  if (inScope.length) errors.push(`hay cambios de producto sin commit dentro del write-set: ${inScope.join(", ")}`);
  if (outOfScope.length) warnings.push(`cambios sin commit fuera del write-set de ${body.work_item_id}: ${outOfScope.join(", ")}`);
  if (errors.length || !apply) return { applied: false, valid: errors.length === 0, errors, warnings, proposal: safe };

  const runId = `close-${Date.now().toString(36)}`;
  await recordHistory({ project: root, id: body.work_item_id, role: "orchestrator", outcome: "PASS", runId, agentId: body.owner, evidence: [safe, ...(body.audit ? [body.audit.path] : [])] });
  await releaseClaim({ project: root, id: body.work_item_id, claimId: body.claim_id, owner: body.owner });
  await completeUnitDelegations({ project: root, id: body.work_item_id, evidence: [safe] });
  await generateCurrent(root);
  const receiptBody = {
    schema_version: "1.1.0",
    session_id: runId,
    work_item_id: body.work_item_id,
    result: "DONE",
    candidate: candidate(root),
    proposal: { path: safe, sha256: sha256(await readFile(underRoot(root, safe))) },
    audit: body.audit,
    findings: body.findings,
    finding_warnings: warnings,
    previous_receipt_sha256: body.previous_receipt_sha256,
    closed_at: new Date().toISOString(),
  };
  const receipt = { body: receiptBody, body_sha256: sha256(receiptBody) };
  await mkdir(paths.sessions, { recursive: true });
  const receiptPath = join(paths.sessions, `${runId}-${basename(safe, ".json")}.json`);
  await writeJsonAtomic(receiptPath, receipt);
  return { applied: true, valid: true, errors: [], warnings, receipt: receiptPath };
}
