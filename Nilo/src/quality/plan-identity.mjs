import { join } from "node:path";
import { candidate } from "#core/git";
import { sha256 } from "#core/json";
import { harnessPaths } from "#core/paths";
import { unitFile } from "#work/unit-ref";

/**
 * Qué candidato mide un Quality Plan persistido y dónde vive (5.18.0, Q1).
 *
 * Es la parte del plan del candidato que leen la ejecución y el plan. Sólo depende de `core`,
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

/** Un plan de otro candidato no se aprueba ni se ejecuta. */
export function assertPlanHead(plan, root) {
  const current = candidate(planDiffRoot(plan, root));
  if (sha256(plan.head) !== sha256(current)) {
    throw new Error(`QUALITY-HEAD-MISMATCH: el plan audita ${plan.head.commit_sha} y el repo de diff está en ${current.commit_sha}`);
  }
}
