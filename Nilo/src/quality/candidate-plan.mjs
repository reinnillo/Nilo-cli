import { exists } from "#core/paths";
import { candidate, changedPaths, isAncestor, workingTreePaths } from "#core/git";
import { readJson, sha256 } from "#core/json";
import { getWorkItem } from "#work/work-items";
import { readUnitCodeRun } from "#work/certification";
import { pathMatchesPattern } from "#execution/code-unit";
import { QualityPlanError, buildQualityPlan, qualityPlanPath } from "#quality/quality";

/**
 * El Quality Plan del candidato de una unit (5.18.0, Q1).
 *
 * Qué plan corresponde al candidato —desde qué base, hasta qué head, en qué
 * repo de diff, si vale el persistido o hay que construirlo— se respondía en
 * `quality:plan`, en la certificación automática de `code:run:audit`, en
 * `owner:sign` y, para la identidad frente al árbol, por duplicado en
 * `quality:approve` y `quality:run`. Cada issue del área (#30, #32, #33, #39,
 * #55, #56, #57) corrigió cómo uno de ellos calculaba una parte. Este módulo es
 * el único que lo decide; `buildQualityPlan` sólo construye el plan que se le
 * pide.
 */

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

/** El plan persistido de la unit, o null si no existe o no se puede leer. */
export async function readUnitPlan(root, id) {
  const path = qualityPlanPath(root, id);
  if (!(await exists(path))) return null;
  const plan = await readJson(path).catch(() => null);
  return plan?.work_item_id === id ? { path, plan } : null;
}

/**
 * De qué commit parte el candidato de la unit: el HEAD sobre el que se entregó
 * la primera ronda del run (o la base del rango que declaró), y si no, el HEAD
 * con que se abrió el run.
 *
 * El candidato es todo lo que el run entregó, no la última ronda. Antes la
 * firma tomaba la última ronda del developer y la certificación, la entrega que
 * juzgó el PASS: con la ronda anterior ya commiteada, una ronda sin cambios no
 * tenía diff (#56) y una ronda con cambios certificaba sólo los suyos (5.18.0, Q2).
 */
export function candidateBase(run) {
  const first = (run?.rounds ?? []).find((round) => round.developer);
  const diff = first?.developer?.diff;
  if (diff?.mode === "commit-range" && diff.base) return diff.base;
  return first?.developer?.candidate?.base?.commit_sha ?? run?.base_commit ?? null;
}

/** Rutas del candidato que siguen sin commitear: el plan mide `base..HEAD` y no las vería. */
export function uncommittedCandidatePaths(root, run) {
  const delivered = new Set([...(run?.rounds ?? []).map((round) => round.developer?.diff), ...(run?.debug_rounds ?? []).map((round) => round.diff)]
    .flatMap((diff) => diff?.changed_paths ?? []));
  return workingTreePaths(root).filter((path) => delivered.has(path));
}

/**
 * De qué commit parte el candidato que va a firmar el propietario, y si está
 * commiteado: sin commit no hay diff que el plan pueda medir.
 */
async function signingBase(root, id) {
  const run = await readUnitCodeRun(root, id);
  if (uncommittedCandidatePaths(root, run).length) return { base: null, committed: false, reason: "CANDIDATE-UNCOMMITTED" };
  const base = candidateBase(run);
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
 * ejecutará `quality:run`, así que la firma cubre los mismos hashes, aunque se
 * construyera con otra base (a mano o fijado por un recibo, #55, #56).
 *
 * Si otra unit mergeó encima sin tocar la unit, el candidato sigue siendo el
 * `head` del plan (`displaced`): reconstruirlo sobre HEAD mediría esos commits.
 */
async function currentPlan(root, id) {
  const persisted = await readUnitPlan(root, id);
  if (!persisted?.plan.head) return null;
  const { plan } = persisted;
  let matches;
  try { matches = planMatchesHead(plan, root); } catch { return null; }
  if (matches) return plan.status === "READY" ? persisted : null;
  return planDiffRoot(plan, root) === root && await onlyForeignCommitsSince(root, id, plan.head.commit_sha)
    ? { ...persisted, displaced: true } : null;
}

/**
 * El plan que corresponde al candidato que se va a firmar.
 *
 * @returns {Promise<{status: string, base: string | null, plan?: {path: string, plan: object}, candidate_head?: string, error?: string}>}
 *   `status` es el del plan, o por qué no lo hay: `CANDIDATE-UNCOMMITTED`,
 *   `BASE-UNKNOWN`, `CANDIDATE-NOT-HEAD` o `PLAN-FAILED` con su `error`.
 */
export async function planForSigning(root, id) {
  const { base, committed, reason } = await signingBase(root, id);
  if (!committed) return { status: reason, base };
  const persisted = await currentPlan(root, id);
  if (persisted?.displaced) {
    return { status: "CANDIDATE-NOT-HEAD", base: persisted.plan.base_sha, candidate_head: persisted.plan.head.commit_sha };
  }
  if (persisted) return { status: persisted.plan.status, base, plan: persisted };
  try {
    const built = await buildQualityPlan({ project: root, id, base });
    return { status: built.plan.status, base, plan: built };
  } catch (error) {
    // El motivo de un plan que no se pudo construir va a la salida: tragarlo
    // dejaba la firma acotada a la aceptación sin decir por qué (#56).
    if (error instanceof QualityPlanError) return { status: "PLAN-FAILED", base, error: error.message };
    throw error;
  }
}

/** El plan del candidato que juzgó el PASS, para certificarlo en el mismo comando. */
export async function planForCertification(root, id, run) {
  const base = candidateBase(run);
  return base ? { base, ...(await buildQualityPlan({ project: root, id, base })) } : { base: null };
}
