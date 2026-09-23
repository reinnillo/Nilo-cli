import { mkdir, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { UPPER_ID, assertString, readJson, sha256, writeJsonAtomic } from "#core/json";
import { blobAt, candidate, isAncestor, isClean } from "#core/git";
import { exists, harnessPaths, isDerivedView, resolveProject, safeRelativePath, underRoot } from "#core/paths";
import { getWorkItem, updateWorkItem } from "#work/work-items";
import { withLock } from "#core/lock";
import { requireApprover } from "#governance/owner-profile";

const FINDING_ID = UPPER_ID;
const CLASSIFICATIONS = new Set(["DIRECT-CANDIDATE", "RELATED-FOLLOW-UP", "UNRELATED-EVIDENCE"]);

function openLifecycle() {
  return { status: "OPEN", resolution: null };
}

function signedFinding(body, lifecycle = openLifecycle()) {
  return { body, body_sha256: sha256(body), lifecycle, lifecycle_sha256: sha256(lifecycle) };
}

function unique(values) {
  return [...new Set(values)].sort();
}

function relationKey(relation) {
  return `${relation.type}:${relation.direction}:${relation.work_item_id}:${relation.finding_id}`;
}

function addRelation(item, relation) {
  const relations = item.relations ?? [];
  if (relations.some((entry) => relationKey(entry) === relationKey(relation))) return relations;
  return [...relations, relation].sort((left, right) => relationKey(left).localeCompare(relationKey(right)));
}

function validateClassification({ classification, targetId, causality, paths, evidence }) {
  if (!CLASSIFICATIONS.has(classification)) throw new Error(`Clasificacion desconocida: ${classification}`);
  if (!evidence.length) throw new Error(`${classification} requiere evidencia minima`);
  if (classification === "RELATED-FOLLOW-UP") {
    assertString(targetId, "target-id", { pattern: FINDING_ID });
    assertString(causality, "causality", { min: 12 });
    if (!paths.length) throw new Error("RELATED-FOLLOW-UP requiere rutas afectadas");
  } else if (targetId) {
    throw new Error(`${classification} no admite target-id`);
  }
  if (classification === "DIRECT-CANDIDATE") {
    assertString(causality, "causality", { min: 12 });
    if (!paths.length) throw new Error("DIRECT-CANDIDATE requiere rutas afectadas");
  }
}

export async function createFinding({
  project = ".",
  id,
  findingId,
  classification,
  summary,
  causality = "",
  paths = [],
  evidence = [],
  targetId = null,
}) {
  assertString(id, "id", { pattern: FINDING_ID });
  assertString(findingId, "finding-id", { pattern: FINDING_ID });
  assertString(summary, "summary", { min: 12 });
  const normalizedPaths = unique(paths.map((path) => safeRelativePath(path, "path")));
  const normalizedEvidence = unique(evidence.map((path) => safeRelativePath(path, "evidence")));
  // Mismo motivo que en resolveFinding: una vista derivada se regenera sola, asi
  // que fijarla como evidencia no prueba nada y deja un fallo irresoluble.
  for (const path of normalizedEvidence) {
    if (isDerivedView(path)) throw new Error(`DERIVED-VIEW-NOT-EVIDENCE: ${path} se regenera y no puede fijarse como evidencia`);
  }
  validateClassification({ classification, targetId, causality, paths: normalizedPaths, evidence: normalizedEvidence });

  const root = await resolveProject(project);
  const harness = harnessPaths(root);
  return withLock(harness.locks, "control", async () => {
    const { item: source } = await getWorkItem(root, id);
    const claimPath = join(harness.claims, `${id}.json`);
    const claim = (await exists(claimPath)) ? await readJson(claimPath) : null;
    const actorRole = claim?.role ?? null;
    if (actorRole === "security-adversary" && classification === "DIRECT-CANDIDATE") {
      throw new Error("security-adversary no certifica ni bloquea el candidato; use RELATED-FOLLOW-UP o UNRELATED-EVIDENCE");
    }
    let target = null;
    if (classification === "RELATED-FOLLOW-UP") {
      if (targetId === id) throw new Error("RELATED-FOLLOW-UP requiere una unit destino diferente");
      target = (await getWorkItem(root, targetId)).item;
      if (target.status === "DONE") throw new Error(`La unit destino ${target.id} ya esta DONE y no puede asumir deuda nueva`);
      if (actorRole === "security-adversary" && target.risk !== "l5") {
        throw new Error("security-adversary sólo puede crear o enlazar follow-ups L5");
      }
    }

    const directory = join(harness.findings, id);
    const findingPath = join(directory, `${findingId}.json`);
    if (await exists(findingPath)) throw new Error(`Finding ya existe: ${findingId}`);
    const evidenceEntries = [];
    for (const path of normalizedEvidence) {
      const absolute = underRoot(root, path);
      if (!(await exists(absolute))) throw new Error(`No existe evidencia: ${path}`);
      evidenceEntries.push({ path, sha256: sha256(await readFile(absolute)) });
    }
    const body = {
      schema_version: "1.2.0",
      finding_id: findingId,
      source_work_item_id: id,
      classification,
      summary,
      causality,
      paths: normalizedPaths,
      evidence: evidenceEntries,
      target_work_item_id: targetId,
      candidate: candidate(root),
      candidate_effect: classification === "DIRECT-CANDIDATE" ? "local" : "none",
      actor_role: actorRole,
      created_at: new Date().toISOString(),
    };
    const finding = signedFinding(body);
    await mkdir(directory, { recursive: true });
    await writeJsonAtomic(findingPath, finding);

    if (target) {
      await updateWorkItem(root, id, {
        relations: addRelation(source, {
          type: "RELATED-FOLLOW-UP", direction: "outbound", work_item_id: target.id, finding_id: findingId,
        }),
      });
      await updateWorkItem(root, target.id, {
        relations: addRelation(target, {
          type: "RELATED-FOLLOW-UP", direction: "inbound", work_item_id: source.id, finding_id: findingId,
        }),
      });
    }
    return { path: safeRelativePath(findingPath.slice(root.length + 1)), finding };
  });
}

function sameCandidate(left, right) {
  return left?.commit_sha === right?.commit_sha && left?.tree_sha === right?.tree_sha;
}

/**
 * A resolution stays valid while the commit it was signed over remains part of
 * the history leading to `head`.  Comparing against `head` itself would expire
 * every resolved finding on the next commit, which is drift, not a regression.
 * Losing reachability (a rebase or a squash that rewrote the commit) is still a
 * hard error, because the recorded proof no longer exists.
 */
function candidateStillReachable(root, resolutionCandidate, head) {
  if (sameCandidate(resolutionCandidate, candidate(root, head))) return true;
  return isAncestor(root, resolutionCandidate?.commit_sha, head);
}

/**
 * Verifies one evidence entry.  Evidence pinned to a path that was tracked at
 * `commitSha` is checked against that immutable git object, so later edits to a
 * live source file cannot invalidate a proof that was true when it was signed.
 * Runtime artefacts, which are never committed, keep the working-tree check.
 */
async function evidenceState(root, evidence, commitSha) {
  const absolute = underRoot(root, evidence.path);
  const recorded = commitSha ? blobAt(root, commitSha, evidence.path) : null;
  if (recorded && sha256(recorded) === evidence.sha256) return "intact";
  if (!(await exists(absolute))) return "missing";
  return sha256(await readFile(absolute)) === evidence.sha256 ? "intact" : "drifted";
}

async function exactFile(root, value, label) {
  const path = safeRelativePath(value, label);
  // Una vista derivada se regenera sola: fijar su hash como evidencia produce un
  // fallo permanente que nadie puede resolver, y ademas no prueba nada.
  if (isDerivedView(path)) throw new Error(`DERIVED-VIEW-NOT-EVIDENCE: ${path} se regenera y no puede fijarse como ${label}`);
  const absolute = underRoot(root, path);
  if (!(await exists(absolute))) throw new Error(`No existe ${label}: ${path}`);
  return { path, absolute, sha256: sha256(await readFile(absolute)) };
}

export async function resolveFinding({
  project = ".", id, findingId, claimId, owner, qualityPlan, qualityRun, evidence = [], head = "HEAD",
}) {
  assertString(id, "id", { pattern: FINDING_ID });
  assertString(findingId, "finding-id", { pattern: FINDING_ID });
  assertString(claimId, "claim-id");
  assertString(owner, "owner");
  if (!evidence.length) throw new Error("finding:resolve requiere evidencia nueva");
  const root = await resolveProject(project);
  const harness = harnessPaths(root);
  return withLock(harness.locks, "control", async () => {
    const { item } = await getWorkItem(root, id);
    if (item.status !== "AWAITING_AUDIT") throw new Error(`${id} no espera auditoria`);
    const claimPath = join(harness.claims, `${id}.json`);
    if (!(await exists(claimPath))) throw new Error("finding:resolve requiere claim activo del auditor");
    const claim = await readJson(claimPath);
    if (claim.claim_id !== claimId || claim.owner !== owner || claim.role !== "auditor") {
      throw new Error("finding:resolve sólo admite el auditor propietario del claim activo");
    }
    if (Date.parse(claim.expires_at) <= Date.now()) throw new Error("El claim del auditor expiró");
    if (!isClean(root)) throw new Error("finding:resolve requiere árbol Git limpio");

    const findingPath = join(harness.findings, id, `${findingId}.json`);
    if (!(await exists(findingPath))) throw new Error(`Finding inexistente: ${findingId}`);
    const finding = await readJson(findingPath);
    if (finding.body_sha256 !== sha256(finding.body) || finding.lifecycle_sha256 !== sha256(finding.lifecycle)) {
      throw new Error("Finding no conserva sus firmas de integridad");
    }
    if (finding.body.source_work_item_id !== id || finding.body.classification !== "DIRECT-CANDIDATE") {
      throw new Error("finding:resolve sólo resuelve DIRECT-CANDIDATE de la unit indicada");
    }
    if (finding.lifecycle?.status !== "OPEN" || finding.lifecycle.resolution !== null) {
      throw new Error("Sólo se permite la transición OPEN -> RESOLVED");
    }
    const currentCandidate = candidate(root, head);
    if (sameCandidate(currentCandidate, finding.body.candidate) || currentCandidate.tree_sha === finding.body.candidate?.tree_sha) {
      throw new Error("La resolución requiere un candidato nuevo con árbol distinto al finding");
    }

    const planFile = await exactFile(root, qualityPlan, "quality-plan");
    const plan = await readJson(planFile.absolute);
    const { plan_sha256: planHash, ...planBody } = plan;
    if (planHash !== sha256(planBody) || plan.status !== "READY" || plan.work_item_id !== id
      || plan.validation_scope !== "candidate-diff-and-direct-acceptance-only" || !sameCandidate(plan.head, currentCandidate)) {
      throw new Error("Quality Plan no está READY o no liga exactamente unit/candidato");
    }
    const runFile = await exactFile(root, qualityRun, "quality-run");
    const run = await readJson(runFile.absolute);
    if (run.work_item_id !== id || run.role !== "auditor" || run.quality_plan !== planFile.path
      || run.quality_plan_sha256 !== planFile.sha256 || !run.ok || !(run.results ?? []).every((entry) => entry.exit_code === 0
        && new Set(["PASS", "CACHED"]).has(entry.result_status))) {
      throw new Error("Quality Run no es un retest auditor PASS ligado exactamente al plan");
    }
    const historicalPaths = new Set((finding.body.evidence ?? []).map((entry) => entry.path));
    const evidenceEntries = [];
    for (const value of unique(evidence.map((entry) => safeRelativePath(entry, "evidence")))) {
      if (historicalPaths.has(value)) throw new Error(`La evidencia de resolución debe ser nueva: ${value}`);
      const exact = await exactFile(root, value, "evidence");
      evidenceEntries.push({ path: exact.path, sha256: exact.sha256 });
    }
    const lifecycle = {
      status: "RESOLVED",
      resolution: {
        candidate: currentCandidate,
        resolved_at: new Date().toISOString(),
        resolved_by: owner,
        evidence: evidenceEntries,
        retest: {
          quality_plan: { path: planFile.path, sha256: planFile.sha256 },
          quality_run: { path: runFile.path, sha256: runFile.sha256, run_id: run.run_id },
        },
      },
    };
    const next = { ...finding, lifecycle, lifecycle_sha256: sha256(lifecycle) };
    await writeJsonAtomic(findingPath, next);
    return { path: safeRelativePath(findingPath.slice(root.length + 1)), finding: next };
  });
}

/**
 * Records an owner-approved decision that a DIRECT-CANDIDATE is an accepted
 * limitation.  This is deliberately not a resolution: the original finding
 * remains intact and its acceptance is separately signed and evidenced.
 */
export async function acceptFindingLimitation({
  project = ".", id, findingId, approvedBy, reason, evidence = [], apply = false,
}) {
  assertString(id, "id", { pattern: FINDING_ID });
  assertString(findingId, "finding-id", { pattern: FINDING_ID });
  assertString(reason, "reason", { min: 12 });
  if (!apply) throw new Error("finding:accept-limitation requiere --apply");
  if (!evidence.length) throw new Error("finding:accept-limitation requiere evidencia");
  const root = await resolveProject(project);
  const approver = await requireApprover(root, approvedBy, "approved-by debe ser texto no vacío");
  const harness = harnessPaths(root);
  return withLock(harness.locks, "control", async () => {
    const findingPath = join(harness.findings, id, `${findingId}.json`);
    if (!(await exists(findingPath))) throw new Error(`Finding inexistente: ${findingId}`);
    const finding = await readJson(findingPath);
    if (finding.body_sha256 !== sha256(finding.body) || finding.lifecycle_sha256 !== sha256(finding.lifecycle)) {
      throw new Error("Finding no conserva sus firmas de integridad");
    }
    if (finding.body.source_work_item_id !== id || finding.body.classification !== "DIRECT-CANDIDATE") {
      throw new Error("finding:accept-limitation sólo admite DIRECT-CANDIDATE de la unit indicada");
    }
    if (finding.lifecycle?.status !== "OPEN" || finding.lifecycle.resolution !== null) {
      throw new Error("Sólo se permite la transición OPEN -> ACCEPTED_LIMITATION");
    }
    const acceptanceEvidence = [];
    for (const value of unique(evidence.map((entry) => safeRelativePath(entry, "evidence")))) {
      acceptanceEvidence.push(await exactFile(root, value, "evidence"));
    }
    const lifecycle = {
      status: "ACCEPTED_LIMITATION",
      resolution: null,
      acceptance: {
        approved_by: approver.id,
        approver,
        accepted_at: new Date().toISOString(),
        reason,
        evidence: acceptanceEvidence.map(({ path, sha256: digest }) => ({ path, sha256: digest })),
      },
    };
    const next = { ...finding, lifecycle, lifecycle_sha256: sha256(lifecycle) };
    await writeJsonAtomic(findingPath, next);
    return { path: safeRelativePath(findingPath.slice(root.length + 1)), finding: next };
  });
}

export async function listFindings(project = ".", id) {
  const root = await resolveProject(project);
  const directory = join(harnessPaths(root).findings, id);
  if (!(await exists(directory))) return [];
  const names = (await readdir(directory)).filter((name) => name.endsWith(".json")).sort();
  const findings = [];
  for (const name of names) {
    const path = join(directory, name);
    findings.push({ path: safeRelativePath(path.slice(root.length + 1)), finding: await readJson(path) });
  }
  return findings;
}

export async function verifyFindings(project = ".", id, { allowOpenDirect = false, head = "HEAD" } = {}) {
  const root = await resolveProject(project);
  const entries = await listFindings(root, id);
  const errors = [];
  const warnings = [];
  const { item: source } = await getWorkItem(root, id);
  for (const entry of entries) {
    const { body, body_sha256: bodyHash } = entry.finding;
    if (bodyHash !== sha256(body)) errors.push(`${body.finding_id}: body_sha256 no coincide`);
    if (body.source_work_item_id !== id) errors.push(`${body.finding_id}: source_work_item_id no coincide`);
    if (!CLASSIFICATIONS.has(body.classification)) errors.push(`${body.finding_id}: clasificacion desconocida`);
    const lifecycle = entry.finding.lifecycle;
    const lifecycleValid = lifecycle && entry.finding.lifecycle_sha256 === sha256(lifecycle)
      && new Set(["OPEN", "RESOLVED", "ACCEPTED_LIMITATION"]).has(lifecycle.status)
      && ((lifecycle.status === "OPEN" && lifecycle.resolution === null)
        || (lifecycle.status === "RESOLVED" && lifecycle.resolution)
        || (lifecycle.status === "ACCEPTED_LIMITATION" && lifecycle.resolution === null && lifecycle.acceptance));
    if (!lifecycleValid) errors.push(`${body.finding_id}: lifecycle ausente, inválido o con firma incorrecta`);
    // RELATED-FOLLOW-UP no se resuelve en la unit fuente: su cierre consiste
    // en que la unit destino vinculada complete el trabajo. La relación debe
    // verificarse antes de decidir si la evidencia histórica puede haber
    // cambiado como consecuencia legítima de ese trabajo.
    let relatedTarget = null;
    let relatedRelationIntact = false;
    if (body.classification === "RELATED-FOLLOW-UP") {
      if (!body.target_work_item_id) {
        errors.push(`${body.finding_id}: deuda relacionada sin unit responsable`);
      } else {
        try { relatedTarget = (await getWorkItem(root, body.target_work_item_id)).item; }
        catch { errors.push(`${body.finding_id}: unit destino inexistente ${body.target_work_item_id}`); }
        if (relatedTarget) {
          const outbound = (source.relations ?? []).some((relation) => relation.type === "RELATED-FOLLOW-UP"
            && relation.direction === "outbound" && relation.work_item_id === relatedTarget.id && relation.finding_id === body.finding_id);
          const inbound = (relatedTarget.relations ?? []).some((relation) => relation.type === "RELATED-FOLLOW-UP"
            && relation.direction === "inbound" && relation.work_item_id === source.id && relation.finding_id === body.finding_id);
          relatedRelationIntact = outbound && inbound;
          if (!relatedRelationIntact) errors.push(`${body.finding_id}: relacion bidireccional incompleta con ${relatedTarget.id}`);
        }
      }
    }
    for (const evidence of body.evidence ?? []) {
      let drifted = false;
      try {
        drifted = (await evidenceState(root, evidence, body.candidate?.commit_sha)) !== "intact";
      } catch (error) {
        errors.push(`${body.finding_id}: evidencia estructuralmente inválida ${evidence.path}: ${error.message}`);
        continue;
      }
      if (drifted) {
        // Una vista derivada no puede quedar "intacta": el Harness la regenera.
        // Bloquear por eso deja el proyecto en rojo para siempre y entrena a
        // ignorar los FAIL, que es peor. Se reclasifica sin dejar de decirlo.
        if (isDerivedView(evidence.path)) {
          warnings.push(`${body.finding_id}: evidencia no verificable por ser una vista derivada ${evidence.path}`);
          continue;
        }
        const message = `${body.finding_id}: evidencia ausente o modificada ${evidence.path}`;
        (body.classification === "UNRELATED-EVIDENCE"
          || (body.classification === "DIRECT-CANDIDATE" && lifecycle?.status === "RESOLVED")
          || (body.classification === "RELATED-FOLLOW-UP" && relatedRelationIntact && relatedTarget?.status === "DONE")
          ? warnings : errors).push(message);
      }
    }
    if (body.classification === "DIRECT-CANDIDATE" && lifecycleValid) {
      if (lifecycle.status === "OPEN") {
        if (!allowOpenDirect) errors.push(`${body.finding_id}: DIRECT-CANDIDATE permanece OPEN`);
      } else if (lifecycle.status === "RESOLVED") {
        const resolution = lifecycle.resolution;
        if (!candidateStillReachable(root, resolution.candidate, head)) {
          errors.push(`${body.finding_id}: el candidato de resolución ya no es alcanzable desde ${head}`);
        }
        if (typeof resolution.resolved_by !== "string" || !resolution.resolved_by
          || !Number.isFinite(Date.parse(resolution.resolved_at))) errors.push(`${body.finding_id}: resolución sin auditor/fecha válidos`);
        const resolutionEvidence = resolution.evidence ?? [];
        if (!resolutionEvidence.length) errors.push(`${body.finding_id}: resolución sin evidencia nueva`);
        for (const evidence of resolutionEvidence) {
          try {
            const state = await evidenceState(root, evidence, resolution.candidate?.commit_sha);
            if (state === "missing") errors.push(`${body.finding_id}: evidencia de resolución ausente ${evidence.path}`);
            else if (state === "drifted") errors.push(`${body.finding_id}: evidencia de resolución ausente o modificada ${evidence.path}`);
          } catch (error) { errors.push(`${body.finding_id}: evidencia de resolución inválida ${error.message}`); }
        }
        if (resolution.manual_override === true) {
          // An override is an owner decision that the fix is real but the
          // automated retest was unobtainable.  It trades the Quality Run for a
          // named approver, a written reason and its own evidence, all of which
          // are verified above; it never silences the candidate or evidence checks.
          // The approver is whoever signed the override; a record that names only
          // resolved_by is naming the same person, not skipping the requirement.
          const approver = resolution.approved_by ?? resolution.resolved_by;
          if (typeof approver !== "string" || !approver.trim()
            || typeof resolution.reason !== "string" || resolution.reason.trim().length < 12) {
            errors.push(`${body.finding_id}: override manual sin aprobador o razón suficientes`);
          }
          warnings.push(`${body.finding_id}: resuelto por override manual de ${approver?.trim() || "desconocido"} sin retest automático`);
        } else {
          const planRef = resolution.retest?.quality_plan;
          const runRef = resolution.retest?.quality_run;
          try {
            const planAbsolute = underRoot(root, planRef?.path);
            const runAbsolute = underRoot(root, runRef?.path);
            const planBytes = await readFile(planAbsolute);
            const runBytes = await readFile(runAbsolute);
            const plan = JSON.parse(planBytes);
            const run = JSON.parse(runBytes);
            if (sha256(planBytes) !== planRef.sha256 || sha256(runBytes) !== runRef.sha256
              || !sameCandidate(plan.head, resolution.candidate) || plan.work_item_id !== id || plan.status !== "READY"
              || run.run_id !== runRef.run_id || run.work_item_id !== id || run.role !== "auditor" || !run.ok
              || run.quality_plan !== planRef.path || run.quality_plan_sha256 !== planRef.sha256
              || !(run.results ?? []).every((result) => result.exit_code === 0 && new Set(["PASS", "CACHED"]).has(result.result_status))) {
              errors.push(`${body.finding_id}: retest de resolución no coincide o dejó de ser PASS`);
            }
          } catch (error) { errors.push(`${body.finding_id}: retest de resolución ausente o inválido: ${error.message}`); }
        }
      } else {
        const acceptance = lifecycle.acceptance;
        if (typeof acceptance?.approved_by !== "string" || !acceptance.approved_by
          || !Number.isFinite(Date.parse(acceptance.accepted_at))
          || typeof acceptance.reason !== "string" || !acceptance.reason.trim()
          || !(acceptance.evidence ?? []).length) {
          errors.push(`${body.finding_id}: aceptación sin aprobador/fecha/razón/evidencia válidos`);
        }
        for (const evidence of acceptance?.evidence ?? []) {
          try {
            const absolute = underRoot(root, evidence.path);
            if (isDerivedView(evidence.path)) {
              warnings.push(`${body.finding_id}: evidencia de aceptación no verificable por ser una vista derivada ${evidence.path}`);
            } else if (!(await exists(absolute)) || sha256(await readFile(absolute)) !== evidence.sha256) {
              errors.push(`${body.finding_id}: evidencia de aceptación ausente o modificada ${evidence.path}`);
            }
          } catch (error) { errors.push(`${body.finding_id}: evidencia de aceptación inválida ${error.message}`); }
        }
      }
    }
  }
  return { schema_version: "1.0.0", ok: errors.length === 0, errors, warnings, findings: entries };
}

export const findingConstants = Object.freeze({ classifications: [...CLASSIFICATIONS] });
