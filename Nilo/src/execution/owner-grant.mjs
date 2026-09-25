import { randomUUID } from "node:crypto";
import { join, relative } from "node:path";
import { readJson, sha256, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { candidate, changedPaths, isAncestor, workingTreePaths } from "#core/git";
import { getWorkItem } from "#work/work-items";
import { listClaims } from "#work/claims";
import { pathMatchesPattern } from "#execution/code-unit";
import { operationScope } from "#execution/execution-policy";
import { approveQualityExecution, operationFromCommand, unitScopePaths } from "#execution/execution";
import { gitBinding } from "#execution/candidate-binding";
import { buildQualityPlan } from "#quality/quality";
import { verifyAuthorityGrant } from "#governance/approval-authority";
import { GRANT_ISSUER, grantsDirectory, ISOLATION_LIMITATION_FINDING, ownerAuthority, signOwnerGrant, ttyPassphrase } from "#governance/owner-signature";
import { loadOwnerProfile } from "#governance/owner-profile";
import { readHarnessConfig } from "#install/install";

/**
 * `owner:sign` (O4): el grant que `verifyAuthorityGrant` ya esperaba y que la
 * CLI no sabía emitir.
 *
 * Cubre el carril local sin aislamiento de UN candidato: la aceptación de la
 * unit y, si el candidato ya está commiteado, las validaciones de su Quality
 * Plan, cada una por el hash exacto de su operación. Lo ejerce el actor con el
 * claim vivo de la unit (el auditor) y caduca. El recibo de lo que se ejecute
 * con él declara `network_enforced: false` y queda `UNVERIFIED`: la firma
 * autoriza, no aísla.
 */

const HIGH_RISKS = new Set(["high", "critical", "l5"]);

/** De qué commit parte el candidato del run: el mismo criterio con el que se certifica. */
async function candidateBase(root, id) {
  const path = join(harnessPaths(root).codeRuns, `${id}.json`);
  const run = (await exists(path)) ? await readJson(path).catch(() => null) : null;
  const entry = [...(run?.debug_rounds ?? []), ...(run?.rounds ?? [])].at(-1);
  const diff = entry?.diff ?? entry?.developer?.diff;
  const changed = diff?.changed_paths ?? [];
  const dirty = new Set(workingTreePaths(root));
  if (changed.some((path_) => dirty.has(path_))) return { base: null, committed: false, reason: "CANDIDATE-UNCOMMITTED" };
  const base = diff?.mode === "commit-range" ? diff.base : entry?.developer?.candidate?.base?.commit_sha ?? run?.base_commit ?? null;
  return { base, committed: Boolean(base), reason: base ? null : "BASE-UNKNOWN" };
}

/** Si todo lo commiteado desde `commit` cae fuera del write_set: commits de otras units, no del candidato. */
async function onlyForeignCommitsSince(root, id, commit) {
  const { item } = await getWorkItem(root, id);
  const writeSet = item.write_set ?? [];
  if (!writeSet.length || !isAncestor(root, commit, "HEAD")) return false;
  return changedPaths(root, commit, "HEAD").every(({ path }) => !writeSet.some((pattern) => pathMatchesPattern(path, pattern)));
}

/**
 * El Quality Plan persistido, si es READY y mide el candidato actual: es el que
 * ejecutará `quality:run`, así que la firma cubre los mismos hashes. Tras una
 * ronda sin cambios el run registra HEAD como base y el plan reconstruido no
 * tenía diff; el que se hizo con la base real se ignoraba (#56).
 *
 * Si otra unit mergeó encima sin tocar la unit, el candidato sigue siendo el
 * `head` del plan (`displaced`): reconstruirlo sobre HEAD mediría esos commits.
 */
async function currentPlan(root, id) {
  const path = join(harnessPaths(root).runtime, "quality", "plans", `${id}.json`);
  const plan = (await exists(path)) ? await readJson(path).catch(() => null) : null;
  if (plan?.work_item_id !== id || !plan.head) return null;
  const diffRoot = plan.diff_project?.root ?? root;
  let head;
  try { head = candidate(diffRoot, "HEAD"); } catch { return null; }
  if (sha256(plan.head) === sha256(head)) return plan.status === "READY" ? { path, plan } : null;
  return diffRoot === root && await onlyForeignCommitsSince(root, id, plan.head.commit_sha) ? { path, plan, displaced: true } : null;
}

async function signedOperations(root, item, claim) {
  const acceptance = item.code_unit?.acceptance?.test_command ? [item.code_unit.acceptance.test_command] : (item.tests ?? []);
  const operations = [];
  for (const command of acceptance) {
    operations.push({ kind: "acceptance", command, operation: await operationFromCommand(root, "acceptance", command, { cwd: ".", network_policy: "deny" }) });
  }
  const { base, committed, reason } = await candidateBase(root, item.id);
  let plan = null;
  let planError = null;
  if (committed) {
    const persisted = await currentPlan(root, item.id);
    if (persisted?.displaced) {
      return { operations, validations_covered: false, quality_plan_status: "CANDIDATE-NOT-HEAD", quality_plan_error: null,
        base: persisted.plan.base_sha, candidate_head: persisted.plan.head.commit_sha };
    }
    // El motivo de un plan que no se pudo construir va a la salida: tragarlo
    // dejaba la firma acotada a la aceptación sin decir por qué (#56).
    plan = persisted
      ?? await buildQualityPlan({ project: root, id: item.id, base }).catch((error) => { planError = error.message; return null; });
    if (plan?.plan.status === "READY") {
      const preview = await approveQualityExecution({ project: root, qualityPlan: relative(root, plan.path).replaceAll("\\", "/"),
        claimId: claim.claim_id, owner: claim.owner, approver: { id: "owner-signature-preview", source: "owner-profile", profile_sha256: null } });
      for (const operation of preview.approval.operations) operations.push({ kind: "validation", command: operation.id, operation });
    }
  }
  return { operations, validations_covered: operations.some((entry) => entry.kind === "validation"),
    quality_plan_status: plan?.plan.status ?? (committed ? "PLAN-FAILED" : reason), quality_plan_error: planError, base };
}

/** Por qué la firma cubre sólo la aceptación y qué la amplía, según la causa. */
function coverageNote(id, status, error, base, candidateHead) {
  const accepts = "la firma cubre la aceptación";
  if (status === "CANDIDATE-NOT-HEAD") {
    return `el candidato (${candidateHead}) ya no es HEAD: encima hay commits de otras units, y un plan sobre HEAD los mediría: ${accepts}. `
      + `Aísla el candidato sin mover HEAD (nilo candidate:isolate --head ${candidateHead} --apply), genera allí su plan `
      + `(nilo quality:plan --project RUTA --id ${id} --base ${base}) y vuelve a firmar con --project RUTA`;
  }
  if (status === "CANDIDATE-UNCOMMITTED") return `el candidato tiene cambios sin commitear: ${accepts}; para certificar, commitea el candidato y vuelve a firmar`;
  const replan = `nilo quality:plan --id ${id} --base SHA`;
  if (status === "BASE-UNKNOWN" || status === "PLAN-FAILED") {
    return `no se pudo construir el Quality Plan del candidato${base ? ` desde la base que registra el run (${base})` : ": el run no registra de qué commit parte"}`
      + `${error ? ` (${error})` : ""}: ${accepts}. Si la ronda no cambió archivos, esa base es el propio HEAD. Genera el plan con la base real `
      + `(${replan}) y vuelve a firmar: owner:sign usa el plan persistido del candidato actual`;
  }
  return `el Quality Plan del candidato está en ${status}: ${accepts}; resuelve lo que indica ${replan} y vuelve a firmar`;
}

export async function buildOwnerGrant({ project = ".", id, expiresInSeconds = 3600, withoutRunner = false } = {}) {
  if (!Number.isInteger(expiresInSeconds) || expiresInSeconds < 60 || expiresInSeconds > 86_400) {
    throw new Error("OWNER-SIGN-EXPIRES-INVALID: --expires-in debe estar entre 60 y 86400 segundos");
  }
  const root = await resolveProject(project);
  const { item } = await getWorkItem(root, id);
  const claim = (await listClaims(root)).find((entry) => entry.work_item_id === id);
  if (!claim || !(Date.parse(claim.expires_at) > Date.now())) {
    throw new Error(`OWNER-SIGN-CLAIM-REQUIRED: la firma se liga al actor con el claim vivo de ${id}; que el auditor la reclame primero `
      + `(nilo claim --id ${id} --owner AGENT_ID --role auditor)`);
  }
  const { operations, validations_covered, quality_plan_status, quality_plan_error, base, candidate_head } = await signedOperations(root, item, claim);
  if (!operations.length) throw new Error(`OWNER-SIGN-NOTHING-TO-SIGN: ${id} no declara comando de aceptación`);
  const profile = await loadOwnerProfile(root);
  const now = Date.now();
  const candidateBinding = gitBinding(root, { scopePaths: await unitScopePaths(root, id) });
  const grant = {
    id: randomUUID(), issuer: GRANT_ISSUER, authentication: "passphrase", signed_by: profile.effective.id ?? null,
    project: root, work_item_id: id, owner: claim.owner, claim_role: claim.role, execution_class: "local",
    allow_unisolated_local: true, network_enforced: false,
    // Con Docker habilitado el runner aislado manda siempre; saltárselo para
    // este candidato es una decisión que se firma, no una que tome un agente (#42).
    ...(withoutRunner ? { runner: "local" } : {}),
    operation_hashes: [...new Set(operations.map((entry) => sha256(operationScope(entry.operation))))].sort(),
    operations: operations.map((entry) => ({ kind: entry.kind, command: entry.command })),
    candidate_binding: candidateBinding, candidate_sha256: sha256(candidateBinding),
    not_before: new Date(now - 5_000).toISOString(), expires_at: new Date(now + expiresInSeconds * 1000).toISOString(),
    single_use: false,
  };
  return { root, item, grant, validations_covered, quality_plan_status, quality_plan_error, base, candidate_head };
}

/**
 * Firma y guarda el grant. La passphrase se pide por terminal; `askPassphrase`
 * es el canal de las pruebas y la CLI no lo expone.
 */
export async function ownerSign({ project = ".", id, expiresInSeconds = 3600, withoutRunner = false, askPassphrase = ttyPassphrase } = {}) {
  const { root, item, grant, validations_covered, quality_plan_status, quality_plan_error, base, candidate_head } = await buildOwnerGrant({ project, id, expiresInSeconds, withoutRunner });
  const envelope = await signOwnerGrant({ project: root, grant, askPassphrase });
  verifyAuthorityGrant(envelope, await ownerAuthority(root));
  const path = join(grantsDirectory(root), `${grant.id}.json`);
  await writeJsonAtomic(path, envelope);
  const highRisk = HIGH_RISKS.has(item.risk);
  // Firmar sin --without-runner con Docker habilitado no saca la auditoría del
  // runner: quien lo hizo esperando lo contrario gastó rondas sin saberlo (#50).
  const dockerEnabled = (await readHarnessConfig(root))?.execution?.runners?.docker?.enabled === true;
  return {
    status: "signed", grant_id: grant.id, path: relative(root, path).replaceAll("\\", "/"), work_item_id: id, owner: grant.owner,
    expires_at: grant.expires_at, covers: grant.operations, validations_covered, quality_plan_status,
    runner: grant.runner === "local" ? "local: fuera del runner aislado aunque esté habilitado" : "el runner aislado, si el proyecto lo habilitó",
    ...(dockerEnabled && grant.runner !== "local" ? { runner_note: "este proyecto habilitó el runner aislado y sigue mandando: code:run:audit "
      + "ejecuta la aceptación dentro de él y esta firma no se usa mientras el runner conceda el carril aislado. Si la aceptación "
      + `necesita salir de él (p. ej. Docker real), firma con ! nilo owner:sign --id ${id} --without-runner` } : {}),
    enforcement: { network_enforced: false, isolation_verified: false, status: "UNVERIFIED" },
    ...(quality_plan_error ? { quality_plan_error } : {}),
    ...(candidate_head ? { candidate_head } : {}),
    ...(validations_covered ? {} : { note: coverageNote(id, quality_plan_status, quality_plan_error, base, candidate_head) }),
    ...(highRisk ? { requires_accepted_limitation: {
      finding_id: ISOLATION_LIMITATION_FINDING,
      detail: `${id} es ${item.risk}: sin aislamiento, close:prepare exige además aceptar esa limitación, antes de la auditoría`,
      commands: [
        `nilo finding:add --id ${id} --finding-id ${ISOLATION_LIMITATION_FINDING} --classification DIRECT-CANDIDATE --summary TEXT --causality TEXT --path PATH --evidence ${relative(root, path).replaceAll("\\", "/")}`,
        `nilo finding:accept-limitation --id ${id} --finding-id ${ISOLATION_LIMITATION_FINDING} --reason TEXT --evidence ${relative(root, path).replaceAll("\\", "/")} --apply`,
      ] } } : {}),
  };
}
