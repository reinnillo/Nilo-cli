import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { assertString, readJson, sha256, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { planMatchesHead, qualityPlanPath } from "#quality/plan-identity";
import { verifyAuthorityGrant } from "#governance/approval-authority";
import { ownerAuthority, signOwnerGrant, ttyPassphrase } from "#governance/owner-signature";
import { loadOwnerProfile } from "#governance/owner-profile";

/**
 * `owner:waive` (#57): la única vía para que una categoría obligatoria del
 * Quality Plan no se exija.
 *
 * Un finding `ACCEPTED_LIMITATION` no sirve para eso: `finding:accept-limitation`
 * acepta cualquier `--approved-by` y no pide presencia humana, así que un agente
 * se eximiría de sus propias pruebas. La excepción la firma el propietario con su
 * passphrase, se liga a la unit, a la categoría y al candidato exacto del plan, y
 * vence. Vive fuera de `grants/`: no es un permiso de ejecución y
 * `currentOwnerGrant` no debe leerla nunca como tal.
 */

export const WAIVER_ISSUER = "nilo-owner-waiver";
const DEFAULT_EXPIRY = 7 * 86_400;
const MAX_EXPIRY = 30 * 86_400;

export function waiversDirectory(root) {
  return join(harnessPaths(root).runtime, "quality", "waivers");
}

/**
 * Las categorías que el propietario puede eximir: las que el plan exige, falte
 * su validación o la tenga (#59). Una validación que no puede pasar en el
 * entorno del candidato deja la categoría tan sin evidencia como la que falta.
 * `quality:plan` y `owner:waive` responden con esta misma regla.
 */
export function waivableCategories({ required_categories: categories = [], required = [], waived_categories: waived = [] }) {
  return [...new Set([...categories, ...required.map((entry) => entry.category), ...waived.map((entry) => entry.category)])].sort();
}

/** Las validaciones requeridas que una excepción de `category` deja de exigir. */
function waivedValidations(plan, category) {
  const already = (plan.waived_categories ?? []).find((entry) => entry.category === category)?.validations ?? [];
  const required = (plan.required ?? []).filter((entry) => entry.category === category).map((entry) => entry.id);
  return [...new Set([...already, ...required])].sort();
}

/** El plan persistido, íntegro y de un candidato que existe en su repo de diff. */
async function waivablePlan(root, id) {
  const path = qualityPlanPath(root, id);
  if (!(await exists(path))) {
    throw new Error(`WAIVER-PLAN-REQUIRED: ${id} no tiene Quality Plan; genéralo con nilo quality:plan --id ${id} --base SHA y vuelve a eximir`);
  }
  const plan = await readJson(path);
  const { plan_sha256: planHash, ...body } = plan;
  // El candidato del plan tiene que seguir existiendo en su repo de diff; no hace falta que sea HEAD.
  let present = false;
  try { present = Boolean(plan.head?.commit_sha) && planMatchesHead(plan, root, plan.head.commit_sha); } catch { present = false; }
  if (plan.work_item_id !== id || planHash !== sha256(body) || !present) {
    throw new Error(`WAIVER-PLAN-INVALID: el Quality Plan persistido de ${id} no es de esta unit, no conserva su hash o su candidato ya no existe; `
      + `vuelve a generarlo con nilo quality:plan --id ${id} --base SHA`);
  }
  return plan;
}

export async function buildQualityWaiver({ project = ".", id, category, reason, expiresInSeconds = DEFAULT_EXPIRY } = {}) {
  assertString(id, "id");
  assertString(category, "category");
  assertString(reason, "reason", { min: 12 });
  if (!Number.isInteger(expiresInSeconds) || expiresInSeconds < 60 || expiresInSeconds > MAX_EXPIRY) {
    throw new Error(`OWNER-WAIVE-EXPIRES-INVALID: --expires-in debe estar entre 60 y ${MAX_EXPIRY} segundos`);
  }
  const root = await resolveProject(project);
  const plan = await waivablePlan(root, id);
  const waivable = waivableCategories(plan);
  if (!waivable.includes(category)) {
    throw new Error(`WAIVER-CATEGORY-NOT-REQUIRED: el Quality Plan de ${id} no exige ${category} `
      + `(exige: ${waivable.join(", ") || "ninguna"}); sólo se exime una categoría que el plan exige`);
  }
  const entry = (plan.remediation?.missing_categories ?? []).find((value) => value.category === category);
  const profile = await loadOwnerProfile(root);
  const now = Date.now();
  const waiver = {
    id: randomUUID(), issuer: WAIVER_ISSUER, authentication: "passphrase", signed_by: profile.effective.id ?? null,
    work_item_id: id, category, reason,
    required_by: entry?.required_by ?? [], triggering_paths: entry?.triggering_paths ?? [],
    // Lo que deja de exigirse, tal como lo vio quien firma (#59).
    validations: waivedValidations(plan, category),
    base_sha: plan.base_sha, candidate_head: plan.head, candidate_sha256: sha256(plan.head),
    not_before: new Date(now - 5_000).toISOString(), expires_at: new Date(now + expiresInSeconds * 1000).toISOString(),
  };
  return { root, plan, waiver };
}

/**
 * Firma y guarda la excepción. No reescribe el plan: el siguiente `quality:plan`
 * sobre el mismo candidato la aplica. La passphrase se pide por terminal, tras
 * decir qué se firma; `askPassphrase` es el canal de las pruebas.
 */
export async function ownerWaive({ project = ".", id, category, reason, expiresInSeconds = DEFAULT_EXPIRY, askPassphrase = ttyPassphrase } = {}) {
  const { root, plan, waiver } = await buildQualityWaiver({ project, id, category, reason, expiresInSeconds });
  const why = waiver.required_by.map((entry) => entry.reason).join("; ") || "requerida por el plan";
  const dropped = waiver.validations.length ? ` Deja de exigir ${waiver.validations.join(", ")} para este candidato.` : "";
  const summary = `Eximir ${category} del Quality Plan de ${id} en el candidato ${plan.head.commit_sha.slice(0, 12)} (${why}).${dropped}`;
  const envelope = await signOwnerGrant({ project: root, grant: waiver, askPassphrase: (prompt) => askPassphrase(`${summary}\n${prompt}`) });
  verifyAuthorityGrant(envelope, await ownerAuthority(root));
  const path = join(waiversDirectory(root), `${waiver.id}.json`);
  await writeJsonAtomic(path, envelope);
  const diffRoot = plan.diff_project?.root;
  const diffProject = diffRoot && diffRoot !== root ? ` --diff-project ${diffRoot}` : "";
  return {
    status: "signed", waiver_id: waiver.id, path: relative(root, path).replaceAll("\\", "/"), work_item_id: id, category,
    candidate: plan.head.commit_sha, expires_at: waiver.expires_at,
    next: `nilo quality:plan --id ${id} --base ${plan.base_sha} --head ${plan.head.commit_sha}${diffProject}`,
    revoke_with: `nilo owner:revoke --grant-id ${waiver.id} --apply`,
  };
}

/**
 * Excepciones que valen para este plan: firmadas con la clave del perfil de
 * usuario, vigentes, no revocadas, de esta unit y de este candidato. Las que no
 * valen se devuelven con su motivo, para que la remediación no calle por qué una
 * excepción firmada no se aplicó.
 */
export async function validWaivers(project, id, head) {
  const root = await resolveProject(project);
  const directory = waiversDirectory(root);
  const waived = new Map();
  const rejected = [];
  if (!(await exists(directory))) return { waived, rejected };
  const envelopes = [];
  for (const name of (await readdir(directory)).filter((entry) => entry.endsWith(".json")).sort()) {
    const envelope = await readJson(join(directory, name)).catch(() => null);
    if (envelope?.grant?.issuer === WAIVER_ISSUER && envelope.grant.work_item_id === id) envelopes.push({ name, envelope });
  }
  if (!envelopes.length) return { waived, rejected };
  const authority = await ownerAuthority(root);
  envelopes.sort((left, right) => Date.parse(right.envelope.grant.not_before) - Date.parse(left.envelope.grant.not_before));
  for (const { name, envelope } of envelopes) {
    const { grant } = envelope;
    let reason = null;
    try { verifyAuthorityGrant(envelope, authority ?? {}); } catch (error) { reason = error.message; }
    if (!reason && grant.candidate_sha256 !== sha256(head)) reason = "WAIVER-CANDIDATE-MISMATCH";
    if (reason) { rejected.push({ waiver_id: grant.id ?? name, category: grant.category, reason }); continue; }
    if (waived.has(grant.category)) continue;
    waived.set(grant.category, {
      category: grant.category, waiver_id: grant.id, signed_by: grant.signed_by, reason: grant.reason, expires_at: grant.expires_at,
      path: relative(root, join(directory, name)).replaceAll("\\", "/"),
    });
  }
  return { waived, rejected };
}
