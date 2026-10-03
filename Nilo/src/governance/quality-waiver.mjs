import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { assertString, readJson, sha256, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { planMatchesHead, qualityPlanPath, replanCommand } from "#quality/plan-identity";
import { independentAuditor } from "#work/certification";

/**
 * `quality:waive` (#57, S2 de 8.0.0): la única vía para que una categoría
 * obligatoria del Quality Plan no se exija.
 *
 * Un finding `ACCEPTED_LIMITATION` no sirve para eso: es una decisión sobre lo
 * que la unit entrega, no sobre cómo se prueba. Hasta 7.1.2 la excepción la
 * firmaba el propietario con su passphrase, para que un agente no se eximiera
 * de sus propias pruebas. Esa garantía la da el flujo: la decide el auditor con
 * el claim vivo de la unit, que no entregó el candidato, con su motivo. Se liga
 * a la unit, a la categoría y al candidato exacto del plan, vence, y el plan, el
 * recibo y el cierre la nombran.
 */

export const WAIVER_ISSUER = "nilo-auditor-waiver";
/** La excepción firmada por el propietario en 7.x: `upgrade` la convierte (M1). */
export const LEGACY_WAIVER_ISSUER = "nilo-owner-waiver";
const DEFAULT_EXPIRY = 7 * 86_400;
const MAX_EXPIRY = 30 * 86_400;

export function waiversDirectory(root) {
  return join(harnessPaths(root).runtime, "quality", "waivers");
}

/**
 * Las categorías que se pueden eximir: las que el plan exige, falte su
 * validación o la tenga (#59). Una validación que no puede pasar en el entorno
 * del candidato deja la categoría tan sin evidencia como la que falta.
 * `quality:plan` y `quality:waive` responden con esta misma regla.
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

/**
 * `nilo quality:waive`: el auditor independiente exime una categoría que no
 * aplica a este candidato. No reescribe el plan: el siguiente `quality:plan`
 * sobre el mismo candidato la aplica.
 */
export async function auditorWaive({ project = ".", id, category, reason, claimId, owner, expiresInSeconds = DEFAULT_EXPIRY } = {}) {
  assertString(id, "id");
  assertString(category, "category");
  assertString(reason, "reason", { min: 12 });
  if (!Number.isInteger(expiresInSeconds) || expiresInSeconds < 60 || expiresInSeconds > MAX_EXPIRY) {
    throw new Error(`QUALITY-WAIVE-EXPIRES-INVALID: --expires-in debe estar entre 60 y ${MAX_EXPIRY} segundos`);
  }
  const root = await resolveProject(project);
  await independentAuditor(root, id, { claimId, owner });
  const plan = await waivablePlan(root, id);
  const waivable = waivableCategories(plan);
  if (!waivable.includes(category)) {
    throw new Error(`WAIVER-CATEGORY-NOT-REQUIRED: el Quality Plan de ${id} no exige ${category} `
      + `(exige: ${waivable.join(", ") || "ninguna"}); sólo se exime una categoría que el plan exige`);
  }
  const entry = (plan.remediation?.missing_categories ?? []).find((value) => value.category === category);
  const now = Date.now();
  const waiver = {
    id: randomUUID(), issuer: WAIVER_ISSUER, decided_by: { role: "auditor", agent_id: owner },
    work_item_id: id, category, reason: reason.trim(),
    required_by: entry?.required_by ?? [], triggering_paths: entry?.triggering_paths ?? [],
    // Lo que deja de exigirse, tal como lo vio quien decide (#59).
    validations: waivedValidations(plan, category),
    base_sha: plan.base_sha, candidate_head: plan.head, candidate_sha256: sha256(plan.head),
    not_before: new Date(now - 5_000).toISOString(), expires_at: new Date(now + expiresInSeconds * 1000).toISOString(),
  };
  const path = join(waiversDirectory(root), `${waiver.id}.json`);
  await writeJsonAtomic(path, { waiver, waiver_sha256: sha256(waiver) });
  return { status: "recorded", waiver_id: waiver.id, path: relative(root, path).replaceAll("\\", "/"), work_item_id: id, category,
    candidate: plan.head.commit_sha, expires_at: waiver.expires_at, validations: waiver.validations, next: replanCommand(plan, root) };
}

/**
 * Excepciones que valen para este plan: íntegras, vigentes, de esta unit y de
 * este candidato. Las que no valen se devuelven con su motivo, para que la
 * remediación no calle por qué una excepción no se aplicó.
 */
export async function validWaivers(project, id, head, { now = Date.now() } = {}) {
  const root = await resolveProject(project);
  const directory = waiversDirectory(root);
  const waived = new Map();
  const rejected = [];
  if (!(await exists(directory))) return { waived, rejected };
  const records = [];
  for (const name of (await readdir(directory)).filter((entry) => entry.endsWith(".json")).sort()) {
    const record = await readJson(join(directory, name)).catch(() => null);
    if (record?.grant?.issuer === LEGACY_WAIVER_ISSUER && record.grant.work_item_id === id) {
      rejected.push({ waiver_id: record.grant.id ?? name, category: record.grant.category,
        reason: "WAIVER-LEGACY-SIGNED: excepción firmada en 7.x; nilo upgrade --apply la convierte" });
      continue;
    }
    if (record?.waiver?.issuer === WAIVER_ISSUER && record.waiver.work_item_id === id) records.push({ name, record });
  }
  records.sort((left, right) => Date.parse(right.record.waiver.not_before) - Date.parse(left.record.waiver.not_before));
  for (const { name, record } of records) {
    const { waiver } = record;
    let reason = null;
    if (record.waiver_sha256 !== sha256(waiver)) reason = "WAIVER-INTEGRITY";
    else if (!(Date.parse(waiver.not_before) <= now && Date.parse(waiver.expires_at) > now)) reason = "WAIVER-EXPIRED-OR-NOT-YET-VALID";
    else if (waiver.candidate_sha256 !== sha256(head)) reason = "WAIVER-CANDIDATE-MISMATCH";
    if (reason) { rejected.push({ waiver_id: waiver.id ?? name, category: waiver.category, reason }); continue; }
    if (waived.has(waiver.category)) continue;
    waived.set(waiver.category, {
      category: waiver.category, waiver_id: waiver.id, decided_by: waiver.decided_by, reason: waiver.reason, expires_at: waiver.expires_at,
      path: relative(root, join(directory, name)).replaceAll("\\", "/"),
    });
  }
  return { waived, rejected };
}
