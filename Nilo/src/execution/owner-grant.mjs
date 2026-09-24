import { randomUUID } from "node:crypto";
import { join, relative } from "node:path";
import { readJson, sha256, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { candidate, workingTreePaths } from "#core/git";
import { getWorkItem } from "#work/work-items";
import { listClaims } from "#work/claims";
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
  if (changed.some((path_) => dirty.has(path_))) return { base: null, committed: false };
  const base = diff?.mode === "commit-range" ? diff.base : entry?.developer?.candidate?.base?.commit_sha ?? run?.base_commit ?? null;
  return { base, committed: Boolean(base) };
}

/**
 * El Quality Plan persistido, si es READY y mide el candidato actual: es el que
 * ejecutará `quality:run`, así que la firma cubre los mismos hashes. Tras una
 * ronda sin cambios el run registra HEAD como base y el plan reconstruido no
 * tenía diff; el que se hizo con la base real se ignoraba (#56).
 */
async function currentPlan(root, id) {
  const path = join(harnessPaths(root).runtime, "quality", "plans", `${id}.json`);
  const plan = (await exists(path)) ? await readJson(path).catch(() => null) : null;
  if (plan?.work_item_id !== id || plan.status !== "READY" || !plan.head) return null;
  let head;
  try { head = candidate(plan.diff_project?.root ?? root, "HEAD"); } catch { return null; }
  return sha256(plan.head) === sha256(head) ? { path, plan } : null;
}

async function signedOperations(root, item, claim) {
  const acceptance = item.code_unit?.acceptance?.test_command ? [item.code_unit.acceptance.test_command] : (item.tests ?? []);
  const operations = [];
  for (const command of acceptance) {
    operations.push({ kind: "acceptance", command, operation: await operationFromCommand(root, "acceptance", command, { cwd: ".", network_policy: "deny" }) });
  }
  const { base, committed } = await candidateBase(root, item.id);
  let plan = null;
  if (committed) {
    plan = await currentPlan(root, item.id) ?? await buildQualityPlan({ project: root, id: item.id, base }).catch(() => null);
    if (plan?.plan.status === "READY") {
      const preview = await approveQualityExecution({ project: root, qualityPlan: relative(root, plan.path).replaceAll("\\", "/"),
        claimId: claim.claim_id, owner: claim.owner, approver: { id: "owner-signature-preview", source: "owner-profile", profile_sha256: null } });
      for (const operation of preview.approval.operations) operations.push({ kind: "validation", command: operation.id, operation });
    }
  }
  return { operations, validations_covered: operations.some((entry) => entry.kind === "validation"),
    quality_plan_status: plan?.plan.status ?? (committed ? "UNAVAILABLE" : "CANDIDATE-UNCOMMITTED") };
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
  const { operations, validations_covered, quality_plan_status } = await signedOperations(root, item, claim);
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
  return { root, item, grant, validations_covered, quality_plan_status };
}

/**
 * Firma y guarda el grant. La passphrase se pide por terminal; `askPassphrase`
 * es el canal de las pruebas y la CLI no lo expone.
 */
export async function ownerSign({ project = ".", id, expiresInSeconds = 3600, withoutRunner = false, askPassphrase = ttyPassphrase } = {}) {
  const { root, item, grant, validations_covered, quality_plan_status } = await buildOwnerGrant({ project, id, expiresInSeconds, withoutRunner });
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
    ...(validations_covered ? {} : { note: "el candidato no está commiteado o su plan no es READY: la firma cubre la aceptación; para certificar, commitea el candidato y vuelve a firmar" }),
    ...(highRisk ? { requires_accepted_limitation: {
      finding_id: ISOLATION_LIMITATION_FINDING,
      detail: `${id} es ${item.risk}: sin aislamiento, close:prepare exige además aceptar esa limitación, antes de la auditoría`,
      commands: [
        `nilo finding:add --id ${id} --finding-id ${ISOLATION_LIMITATION_FINDING} --classification DIRECT-CANDIDATE --summary TEXT --causality TEXT --path PATH --evidence ${relative(root, path).replaceAll("\\", "/")}`,
        `nilo finding:accept-limitation --id ${id} --finding-id ${ISOLATION_LIMITATION_FINDING} --reason TEXT --evidence ${relative(root, path).replaceAll("\\", "/")} --apply`,
      ] } } : {}),
  };
}
