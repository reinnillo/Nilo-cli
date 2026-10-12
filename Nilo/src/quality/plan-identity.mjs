import { join } from "node:path";
import { scmFor } from "#core/scm";
import { sha256 } from "#core/json";
import { harnessPaths } from "#core/paths";
import { unitFile } from "#work/unit-ref";

/**
 * Qué candidato mide un Quality Plan persistido (5.18.0, Q1).
 *
 * Es la parte del plan del candidato que leen la ejecución y el plan. Sólo depende de `core`,
 * así que la importan sin cerrar un ciclo con quien construye el plan
 * (`#quality/candidate-plan` y `#quality/quality`). El candidato es siempre el
 * del proyecto (L4, 11.0.0): una unit sólo escribe en su repo.
 */

/** Donde vive el Quality Plan persistido de la unit. */
export function qualityPlanPath(root, id) {
  return unitFile(join(harnessPaths(root).runtime, "quality", "plans"), id);
}

/** Un plan de otro candidato no se ejecuta. */
export function assertPlanHead(plan, root) {
  const current = scmFor(root).candidate();
  if (sha256(plan.head) !== sha256(current)) {
    throw new Error(`QUALITY-HEAD-MISMATCH: el plan audita ${plan.head.commit_sha} y el proyecto está en ${current.commit_sha}`);
  }
}
