import { join } from "node:path";
import { candidate } from "#core/git";
import { readJson, sha256 } from "#core/json";
import { exists, harnessPaths } from "#core/paths";
import { unitFile } from "#work/unit-ref";

/**
 * Qué candidato mide un Quality Plan persistido y dónde vive (5.18.0, Q1).
 *
 * Es la parte del plan del candidato que leen la aprobación, la ejecución, la
 * auditoría, `next` y las excepciones del propietario. Sólo depende de `core`,
 * así que la importan sin cerrar un ciclo con quien construye el plan
 * (`#quality/candidate-plan` y `#quality/quality`).
 */

/** Donde vive el Quality Plan persistido de la unit. */
export function qualityPlanPath(root, id) {
  return unitFile(join(harnessPaths(root).runtime, "quality", "plans"), id);
}

/** El repo donde el plan mide el diff: un hermano o un candidato aislado, o el propio proyecto. */
export function planDiffRoot(plan, root) {
  return plan?.diff_project?.root ?? root;
}

/** ¿Es el head del plan el candidato que hay en su repo de diff? */
export function planMatchesHead(plan, root, head = "HEAD") {
  return sha256(plan.head) === sha256(candidate(planDiffRoot(plan, root), head));
}

/** Un plan de otro candidato no se aprueba ni se ejecuta. */
export function assertPlanHead(plan, root) {
  const current = candidate(planDiffRoot(plan, root));
  if (sha256(plan.head) !== sha256(current)) {
    throw new Error(`QUALITY-HEAD-MISMATCH: el plan audita ${plan.head.commit_sha} y el repo de diff está en ${current.commit_sha}`);
  }
}

/** El `quality:plan` que vuelve a generar este plan sobre el mismo candidato y la misma base. */
export function replanCommand(plan, root) {
  const diffRoot = planDiffRoot(plan, root);
  const diffProject = diffRoot !== root ? ` --diff-project ${diffRoot}` : "";
  return `nilo quality:plan --id ${plan.work_item_id} --base ${plan.base_sha} --head ${plan.head.commit_sha}${diffProject}`;
}

/** El plan persistido de la unit, o null si no existe o no se puede leer. */
export async function readUnitPlan(root, id) {
  const path = qualityPlanPath(root, id);
  if (!(await exists(path))) return null;
  const plan = await readJson(path).catch(() => null);
  return plan?.work_item_id === id ? { path, plan } : null;
}
