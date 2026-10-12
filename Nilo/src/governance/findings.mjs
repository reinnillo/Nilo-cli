import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { UNIT_REF, UPPER_ID, assertString, readJson, sha256, writeJsonAtomic } from "#core/json";
import { scmFor } from "#core/scm";
import { exists, harnessPaths, isDerivedView, resolveProject, safeRelativePath, underRoot } from "#core/paths";
import { getWorkItem, updateWorkItem } from "#work/work-items";
import { unitDirectory, unitFile } from "#work/unit-ref";
import { withLock } from "#core/lock";
import { requireApprover } from "#governance/owner-profile";
import { evidenceAttestations, recordEvidenceAttestation } from "#governance/evidence-attestation";
import { auditorIndependence, independentAuditor } from "#work/candidate";
import { blockOf } from "#work/blocks";
import { placeCommand } from "#work/unit-placement";
import { openFollowUps } from "#work/block-record";
import { isClosed, isCompleted } from "#work/unit-states";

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
    if (targetId !== null && targetId !== undefined) assertString(targetId, "target-id", { pattern: UNIT_REF });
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
  assertString(id, "id", { pattern: UNIT_REF });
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
    const claimPath = unitFile(harness.claims, id);
    const claim = (await exists(claimPath)) ? await readJson(claimPath) : null;
    const actorRole = claim?.role ?? null;
    if (actorRole === "security-adversary" && classification === "DIRECT-CANDIDATE") {
      throw new Error("security-adversary no certifica ni bloquea el candidato; use RELATED-FOLLOW-UP o UNRELATED-EVIDENCE");
    }
    // Una deuda sin unit que la asuma abre su seguimiento en el bloque de la unit (U3, 9.0.0):
    // `next` la da al planner, que crea la unit y la enlaza con un finding con el id del seguimiento.
    if (classification === "RELATED-FOLLOW-UP" && !targetId) return openFindingFollowUp(root, { id, findingId, summary, causality,
      paths: normalizedPaths, evidence: normalizedEvidence, actorRole });
    let target = null;
    if (classification === "RELATED-FOLLOW-UP") {
      if (targetId === id) throw new Error("RELATED-FOLLOW-UP requiere una unit destino diferente");
      target = (await getWorkItem(root, targetId)).item;
      if (isClosed(target.status)) throw new Error(`La unit destino ${target.id} ya esta ${target.status} y no puede asumir deuda nueva`);
      if (actorRole === "security-adversary" && target.risk !== "l5") {
        throw new Error("security-adversary sólo puede crear o enlazar follow-ups L5");
      }
    }

    const directory = unitDirectory(harness.findings, id);
    const findingPath = join(directory, `${findingId}.json`);
    if (await exists(findingPath)) throw new Error(`Finding ya existe: ${findingId}`);
    const evidenceEntries = [];
    for (const path of normalizedEvidence) {
      const pinned = await pinFile(root, path, "evidencia");
      evidenceEntries.push({ path: pinned.path, sha256: pinned.sha256 });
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
      candidate: scmFor(root).candidate(),
      candidate_effect: classification === "DIRECT-CANDIDATE" ? "local" : "none",
      actor_role: actorRole,
      created_at: new Date().toISOString(),
    };
    const finding = signedFinding(body);
    await mkdir(directory, { recursive: true });
    await writeJsonAtomic(findingPath, finding);

    if (target) {
      const record = { event: "finding-record", actor: claim?.owner ?? null };
      await updateWorkItem(root, id, {
        relations: addRelation(source, {
          type: "RELATED-FOLLOW-UP", direction: "outbound", work_item_id: target.id, finding_id: findingId,
        }),
      }, null, record);
      await updateWorkItem(root, target.id, {
        relations: addRelation(target, {
          type: "RELATED-FOLLOW-UP", direction: "inbound", work_item_id: source.id, finding_id: findingId,
        }),
      }, null, record);
    }
    return { path: safeRelativePath(findingPath.slice(root.length + 1)), finding };
  });
}

async function openFindingFollowUp(root, { id, findingId, summary, causality, paths, evidence, actorRole }) {
  const block = await blockOf(root, id);
  if (!block) throw new Error(`FINDING-FOLLOW-UP-UNPLACED: ${id} no está en ningún bloque que abra su seguimiento; ubícala con ${placeCommand(id)}`);
  const pinned = [];
  for (const path of evidence) {
    const exact = await pinFile(root, path, "evidencia");
    pinned.push({ path: exact.path, sha256: exact.sha256 });
  }
  const [followUp] = await openFollowUps(root, block.ref, [{ kind: "finding", finding: findingId, units: [id],
    detail: `${findingId} de ${id}: ${summary}. ${causality}`, causality, paths, evidence: pinned, opened_by: actorRole }]);
  return { follow_up: followUp, block: block.ref,
    next: `el planner crea la unit que lo asume y lo enlaza: nilo finding:add --id ${id} --finding-id ${followUp.id} `
      + "--classification RELATED-FOLLOW-UP --summary TEXT --causality TEXT --path PATH --evidence PATH --target-id UNIT" };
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
  if (sameCandidate(resolutionCandidate, scmFor(root).candidate(head))) return true;
  return scmFor(root).isAncestor(resolutionCandidate?.commit_sha, head);
}

const SHA256 = /^[0-9a-f]{64}$/;

/** Dónde se guarda la copia del contenido fijado: su propio sha256, nada más. */
function pinnedCopy(root, digest) {
  if (!SHA256.test(digest ?? "")) throw new Error(`sha256 fijado inválido: ${String(digest)}`);
  return join(harnessPaths(root).findingEvidence, digest);
}

/**
 * Fija un fichero como evidencia: su hash y una copia de su contenido (#63).
 *
 * Un finding probaba lo que fijó sólo si el fichero seguía igual en su ruta, y
 * un artefacto de runtime no lo garantiza: la evidencia de validaciones se
 * nombra por su identidad de entrada y otra corrida la reescribe, y los planes
 * y runs se regeneran. Con la copia, la prueba no depende de quién escriba
 * después en esa ruta. `finding:add`, `finding:resolve` y
 * `finding:accept-limitation` fijan todo por aquí.
 */
async function pinFile(root, value, label) {
  const path = safeRelativePath(value, label);
  // Una vista derivada se regenera sola: fijar su hash como evidencia produce un
  // fallo permanente que nadie puede resolver, y ademas no prueba nada.
  if (isDerivedView(path)) throw new Error(`DERIVED-VIEW-NOT-EVIDENCE: ${path} se regenera y no puede fijarse como ${label}`);
  const absolute = underRoot(root, path);
  if (!(await exists(absolute))) throw new Error(`No existe ${label}: ${path}`);
  const bytes = await readFile(absolute);
  const digest = sha256(bytes);
  const copy = pinnedCopy(root, digest);
  if (!(await exists(copy))) {
    await mkdir(harnessPaths(root).findingEvidence, { recursive: true });
    await writeFile(copy, bytes);
  }
  return { path, absolute, sha256: digest, bytes };
}

/**
 * El contenido que se fijó, si sigue recuperable con su hash: el objeto de git
 * del candidato (una fuente versionada que se editó después), el fichero en su
 * ruta o la copia de `pinFile`. Todo lector de evidencia fijada pasa por aquí.
 */
async function pinnedContent(root, ref, commitSha = null) {
  const recorded = commitSha ? scmFor(root).blobAt(commitSha, ref.path) : null;
  if (recorded && sha256(recorded) === ref.sha256) return { state: "intact", bytes: recorded, from: "git" };
  const absolute = underRoot(root, ref.path);
  const present = await exists(absolute);
  if (present) {
    const bytes = await readFile(absolute);
    if (sha256(bytes) === ref.sha256) return { state: "intact", bytes, from: "path" };
  }
  const copy = pinnedCopy(root, ref.sha256);
  if (await exists(copy)) {
    const bytes = await readFile(copy);
    if (sha256(bytes) === ref.sha256) return { state: "intact", bytes, from: "copy" };
  }
  return { state: present ? "drifted" : "missing", bytes: null, from: null };
}

/** Lo fijado sigue probado, pero la ruta ya no lo contiene: se dice, sin bloquear. */
function copyWarning(findingId, label, ref, pinned) {
  return pinned.from === "copy"
    ? `${findingId}: ${label} ${ref.path} cambió o se borró después de fijarse; se verificó con su copia en .Nilo/runtime/finding-evidence`
    : null;
}

/** Cola de los mensajes de evidencia irrecuperable: dónde se buscó la copia y cuál es la salida (#66). */
function noCopy(id, findingId) {
  return "; su contenido fijado tampoco está en .Nilo/runtime/finding-evidence (lo fijado antes de 5.20.1 no tiene copia). "
    + `Si no se puede recuperar, el auditor independiente atesta su pérdida: nilo finding:attest-evidence --id ${id} --finding-id ${findingId} --reason TEXT --claim-id UUID --owner AUDITOR`;
}

/**
 * Toda ref que un finding fijó, con el campo donde vive y el commit en cuyo
 * blob puede seguir: la del finding, la de su resolución y su retest, y la de
 * su aceptación. Son las que lee `verifyFindings`.
 */
function pinnedRefs(finding) {
  const { body, lifecycle } = finding;
  const resolution = lifecycle?.resolution;
  const retest = resolution && resolution.manual_override !== true
    ? [["resolution.retest.quality_plan", resolution.retest?.quality_plan], ["resolution.retest.quality_run", resolution.retest?.quality_run]]
    : [];
  return [
    ...(body?.evidence ?? []).map((ref) => ({ field: "evidence", ref, commitSha: body.candidate?.commit_sha ?? null })),
    ...(resolution?.evidence ?? []).map((ref) => ({ field: "resolution.evidence", ref, commitSha: resolution.candidate?.commit_sha ?? null })),
    ...retest.filter(([, ref]) => ref).map(([field, ref]) => ({ field, ref, commitSha: null })),
    ...(lifecycle?.acceptance?.evidence ?? []).map((ref) => ({ field: "acceptance.evidence", ref, commitSha: null })),
  ];
}

/**
 * Lo que un finding fijó y ya no se puede recuperar por ningún camino. Una copia
 * que existe con otro contenido no es una pérdida sino una alteración, y no se
 * atesta.
 */
async function lostEvidence(root, finding) {
  const lost = [];
  for (const { field, ref, commitSha } of pinnedRefs(finding)) {
    if (isDerivedView(ref.path)) continue;
    if ((await pinnedContent(root, ref, commitSha)).state === "intact") continue;
    const copy = pinnedCopy(root, ref.sha256);
    if (await exists(copy)) {
      throw new Error(`ATTEST-COPY-ALTERED: la copia de ${field} ${ref.path} en .Nilo/runtime/finding-evidence no conserva el contenido fijado; `
        + "eso es una alteración, no una pérdida, y no se atesta");
    }
    lost.push({ field, path: ref.path, sha256: ref.sha256 });
  }
  return lost;
}

/**
 * `finding:attest-evidence` (#66, S2 de 8.0.0): el auditor independiente de la
 * unit registra, con su motivo, que la evidencia fijada de un finding se perdió.
 * Las refs las calcula Nilo, no quien atesta, y `verifyFindings` las da desde
 * entonces como aviso que nombra al auditor. Nada se re-fija ni se da por
 * verificado. Hasta 7.1.2 lo firmaba el propietario con su passphrase.
 */
export async function attestLostEvidence({ project = ".", id, findingId, reason, claimId, owner } = {}) {
  assertString(id, "id", { pattern: UNIT_REF });
  assertString(findingId, "finding-id", { pattern: FINDING_ID });
  assertString(reason, "reason", { min: 12 });
  const root = await resolveProject(project);
  await independentAuditor(root, id, { claimId, owner });
  const harness = harnessPaths(root);
  return withLock(harness.locks, "control", async () => {
    const findingPath = join(unitDirectory(harness.findings, id), `${findingId}.json`);
    if (!(await exists(findingPath))) throw new Error(`Finding inexistente: ${findingId}`);
    const finding = await readJson(findingPath);
    if (finding.body_sha256 !== sha256(finding.body) || finding.lifecycle_sha256 !== sha256(finding.lifecycle)) {
      throw new Error("Finding no conserva sus firmas de integridad");
    }
    if (finding.body.source_work_item_id !== id) throw new Error(`${findingId} no es un finding de ${id}`);
    const lost = await lostEvidence(root, finding);
    if (!lost.length) throw new Error(`ATTEST-NOTHING-LOST: toda la evidencia que fijó ${findingId} sigue recuperable; no hay pérdida que atestar`);
    const { attestation, path } = await recordEvidenceAttestation({ root, id, finding, lost, reason: reason.trim(), agentId: owner });
    return { status: "recorded", attestation_id: attestation.id, path, work_item_id: id, finding_id: findingId, lost };
  });
}

/**
 * `finding:resolve` (9.0.0): el auditor independiente de una unit que juzga sola
 * (una general de riesgo alto) da por corregido un DIRECT-CANDIDATE con evidencia
 * nueva sobre un candidato nuevo. Sin Quality Plan ni Quality Run: la prueba es
 * su juicio con evidencia. Una unit de código lo verifica en la auditoría de su
 * bloque (U3), porque su candidato no se commitea hasta el PASS.
 */
export async function resolveFinding({ project = ".", id, findingId, claimId, owner, evidence = [], head = "HEAD" }) {
  assertString(id, "id", { pattern: UNIT_REF });
  assertString(findingId, "finding-id", { pattern: FINDING_ID });
  assertString(claimId, "claim-id");
  assertString(owner, "owner");
  if (!evidence.length) throw new Error("finding:resolve requiere evidencia nueva");
  const root = await resolveProject(project);
  const harness = harnessPaths(root);
  return withLock(harness.locks, "control", async () => {
    const { item } = await getWorkItem(root, id);
    if (item.kind === "code") {
      throw new Error(`FINDING-RESOLVE-BY-BLOCK-AUDIT: ${id} es de código: el auditor verifica ${findingId} corregido en la auditoría de su bloque, `
        + `con un check {"unit": "${id}", "finding": "${findingId}", "status": "PASS", "observed": "...", "evidence": "..."} en nilo code:block:audit`);
    }
    const admission = await auditorIndependence(root, item, owner);
    if (!admission.ok) throw new Error(`${admission.code}: ${admission.detail}`);
    const claimPath = unitFile(harness.claims, id);
    if (!(await exists(claimPath))) throw new Error("finding:resolve requiere claim activo del auditor");
    const claim = await readJson(claimPath);
    if (claim.claim_id !== claimId || claim.owner !== owner || claim.role !== "auditor") {
      throw new Error("finding:resolve sólo admite el auditor propietario del claim activo");
    }
    if (Date.parse(claim.expires_at) <= Date.now()) throw new Error("El claim del auditor expiró");
    const { findingPath, finding } = await openDirectFinding(root, harness, id, findingId);
    const currentCandidate = scmFor(root).candidate(head);
    if (sameCandidate(currentCandidate, finding.body.candidate) || currentCandidate.tree_sha === finding.body.candidate?.tree_sha) {
      throw new Error("La resolución requiere un candidato nuevo con árbol distinto al finding");
    }
    const historicalPaths = new Set((finding.body.evidence ?? []).map((entry) => entry.path));
    const evidenceEntries = [];
    for (const value of unique(evidence.map((entry) => safeRelativePath(entry, "evidence")))) {
      if (historicalPaths.has(value)) throw new Error(`La evidencia de resolución debe ser nueva: ${value}`);
      const exact = await pinFile(root, value, "evidence");
      evidenceEntries.push({ path: exact.path, sha256: exact.sha256 });
    }
    return writeResolution(root, findingPath, finding, { candidate: currentCandidate, resolved_at: new Date().toISOString(), resolved_by: owner,
      evidence: evidenceEntries, audit: { claim_id: claimId } });
  });
}

/**
 * U3 (9.0.0): el auditor verificó corregido un DIRECT-CANDIDATE en la auditoría
 * del bloque que aprobó la unit. La resolución es esa auditoría, sobre el
 * candidato que el PASS acaba de commitear.
 */
export async function resolveVerifiedFinding({ project = ".", id, findingId, auditor, block, observed, evidence }) {
  const root = await resolveProject(project);
  const harness = harnessPaths(root);
  return withLock(harness.locks, "control", async () => {
    const { findingPath, finding } = await openDirectFinding(root, harness, id, findingId);
    return writeResolution(root, findingPath, finding, { candidate: scmFor(root).candidate(), resolved_at: new Date().toISOString(), resolved_by: auditor,
      evidence: [], block_audit: { block, observed, evidence } });
  });
}

/** El DIRECT-CANDIDATE abierto de la unit, íntegro, o el error que impide resolverlo. */
async function openDirectFinding(root, harness, id, findingId) {
  const findingPath = join(unitDirectory(harness.findings, id), `${findingId}.json`);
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
  return { findingPath, finding };
}

async function writeResolution(root, findingPath, finding, resolution) {
  const lifecycle = { status: "RESOLVED", resolution };
  const next = { ...finding, lifecycle, lifecycle_sha256: sha256(lifecycle) };
  await writeJsonAtomic(findingPath, next);
  return { path: safeRelativePath(findingPath.slice(root.length + 1)), finding: next };
}

/**
 * Records an owner-approved decision that a DIRECT-CANDIDATE is an accepted
 * limitation.  This is deliberately not a resolution: the original finding
 * remains intact and its acceptance is separately signed and evidenced.
 */
export async function acceptFindingLimitation({
  project = ".", id, findingId, approvedBy, reason, evidence = [], apply = false,
}) {
  assertString(id, "id", { pattern: UNIT_REF });
  assertString(findingId, "finding-id", { pattern: FINDING_ID });
  assertString(reason, "reason", { min: 12 });
  if (!apply) throw new Error("finding:accept-limitation requiere --apply");
  if (!evidence.length) throw new Error("finding:accept-limitation requiere evidencia");
  const root = await resolveProject(project);
  const approver = await requireApprover(root, approvedBy, "approved-by debe ser texto no vacío");
  const harness = harnessPaths(root);
  return withLock(harness.locks, "control", async () => {
    const findingPath = join(unitDirectory(harness.findings, id), `${findingId}.json`);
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
      acceptanceEvidence.push(await pinFile(root, value, "evidence"));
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
  const directory = unitDirectory(harnessPaths(root).findings, id);
  if (!(await exists(directory))) return [];
  const names = (await readdir(directory)).filter((name) => name.endsWith(".json")).sort();
  const findings = [];
  for (const name of names) {
    const path = join(directory, name);
    findings.push({ path: safeRelativePath(path.slice(root.length + 1)), finding: await readJson(path) });
  }
  return findings;
}

/** Los hallazgos DIRECT-CANDIDATE de la unit que siguen abiertos, por id. */
export async function openDirectFindings(project, id) {
  return (await listFindings(project, id).catch(() => []))
    .filter(({ finding }) => finding?.body?.classification === "DIRECT-CANDIDATE" && finding.lifecycle?.status === "OPEN")
    .map(({ finding }) => finding.body.finding_id);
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
    const NO_COPY = noCopy(id, body.finding_id);
    // Una ref irrecuperable que el propietario atestó como perdida deja de bloquear, y se dice (#66).
    const attestations = await evidenceAttestations(root, id, entry.finding);
    for (const rejected of attestations.rejected) {
      warnings.push(`${body.finding_id}: la atestación ${rejected.attestation_id} no vale (${rejected.reason})`);
    }
    const attestedLoss = (label, ref) => {
      const attested = attestations.attested(ref);
      if (attested) {
        warnings.push(`${body.finding_id}: ${label} ${ref.path} se perdió; el ${attested.decided_by?.role ?? "auditor"} ${attested.decided_by?.agent_id ?? "independiente"} atestó la pérdida `
          + `el ${attested.at} (${attested.id}): ${attested.reason}; su contenido original no se verificó`);
      }
      return Boolean(attested);
    };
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
        const pinned = await pinnedContent(root, evidence, body.candidate?.commit_sha);
        drifted = pinned.state !== "intact";
        const moved = copyWarning(body.finding_id, "evidencia", evidence, pinned);
        if (moved) warnings.push(moved);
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
        if (attestedLoss("evidencia", evidence)) continue;
        const message = `${body.finding_id}: evidencia ausente o modificada ${evidence.path}${NO_COPY}`;
        (body.classification === "UNRELATED-EVIDENCE"
          || (body.classification === "DIRECT-CANDIDATE" && lifecycle?.status === "RESOLVED")
          || (body.classification === "RELATED-FOLLOW-UP" && relatedRelationIntact && isCompleted(relatedTarget?.status))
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
        // La auditoría del bloque es su prueba (U3); las demás resoluciones fijan evidencia nueva.
        if (!resolution.block_audit && !resolutionEvidence.length) errors.push(`${body.finding_id}: resolución sin evidencia nueva`);
        for (const evidence of resolutionEvidence) {
          try {
            const pinned = await pinnedContent(root, evidence, resolution.candidate?.commit_sha);
            const { state } = pinned;
            const moved = copyWarning(body.finding_id, "evidencia de resolución", evidence, pinned);
            if (moved) warnings.push(moved);
            if (state !== "intact" && attestedLoss("evidencia de resolución", evidence)) continue;
            if (state === "missing") errors.push(`${body.finding_id}: evidencia de resolución ausente ${evidence.path}${NO_COPY}`);
            else if (state === "drifted") errors.push(`${body.finding_id}: evidencia de resolución ausente o modificada ${evidence.path}${NO_COPY}`);
          } catch (error) { errors.push(`${body.finding_id}: evidencia de resolución inválida ${error.message}`); }
        }
        if (resolution.block_audit) {
          const audit = resolution.block_audit;
          if (typeof audit.block !== "string" || !audit.block || typeof audit.observed !== "string" || !audit.observed.trim()
            || typeof audit.evidence !== "string" || !audit.evidence.trim()) {
            errors.push(`${body.finding_id}: resolución por la auditoría del bloque sin bloque, observado o evidencia`);
          }
        } else if (resolution.audit) {
          if (typeof resolution.audit.claim_id !== "string" || !resolution.audit.claim_id) {
            errors.push(`${body.finding_id}: resolución del auditor sin el claim con que la registró`);
          }
        } else if (resolution.manual_override === true) {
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
            // El plan de la unit se regenera con cada quality:plan: se lee lo que se fijó, no la ruta (#63).
            const planPinned = await pinnedContent(root, planRef);
            const runPinned = await pinnedContent(root, runRef);
            // Sin el plan o el run no hay retest que comparar: sólo lo salva una pérdida atestada de lo que falta.
            const retest = [["plan del retest", planRef, planPinned], ["run del retest", runRef, runPinned]];
            const missing = retest.filter(([, , pinned]) => !pinned.bytes);
            if (missing.length && missing.every(([, ref]) => attestations.attested(ref))) {
              for (const [label, ref] of missing) attestedLoss(label, ref);
            } else {
              if (missing.length) throw new Error(`plan o run fijado irrecuperable${NO_COPY}`);
              for (const [label, ref, pinned] of retest) {
                const moved = copyWarning(body.finding_id, label, ref, pinned);
                if (moved) warnings.push(moved);
              }
              const plan = JSON.parse(planPinned.bytes);
              const run = JSON.parse(runPinned.bytes);
              if (!sameCandidate(plan.head, resolution.candidate) || plan.work_item_id !== id
                || run.run_id !== runRef.run_id || run.work_item_id !== id || run.role !== "auditor" || !run.ok
                || run.quality_plan !== planRef.path || run.quality_plan_sha256 !== planRef.sha256
                || !(run.results ?? []).every((result) => result.exit_code === 0 && new Set(["PASS", "CACHED"]).has(result.result_status))) {
                errors.push(`${body.finding_id}: retest de resolución no coincide o dejó de ser PASS`);
              }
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
            if (isDerivedView(evidence.path)) {
              warnings.push(`${body.finding_id}: evidencia de aceptación no verificable por ser una vista derivada ${evidence.path}`);
            } else {
              const pinned = await pinnedContent(root, evidence);
              if (pinned.state !== "intact" && !attestedLoss("evidencia de aceptación", evidence)) {
                errors.push(`${body.finding_id}: evidencia de aceptación ausente o modificada ${evidence.path}${NO_COPY}`);
              }
              const moved = copyWarning(body.finding_id, "evidencia de aceptación", evidence, pinned);
              if (moved) warnings.push(moved);
            }
          } catch (error) { errors.push(`${body.finding_id}: evidencia de aceptación inválida ${error.message}`); }
        }
      }
    }
  }
  return { schema_version: "1.0.0", ok: errors.length === 0, errors, warnings, findings: entries };
}

export const findingConstants = Object.freeze({ classifications: [...CLASSIFICATIONS] });
