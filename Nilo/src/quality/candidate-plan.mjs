import { changedPaths, git, hashWorkingFile, isAncestor, workingTreePaths } from "#core/git";
import { getWorkItem } from "#work/work-items";
import { readUnitCodeRun } from "#work/certification";
import { passReceiptFor } from "#work/history";
import { pathMatchesPattern } from "#execution/code-unit";
import { QualityPlanError, buildQualityPlan } from "#quality/quality";
import { planDiffRoot, planMatchesHead, readUnitPlan } from "#quality/plan-identity";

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
 * pide. Lo que identifica a un plan persistido (su ruta, su repo de diff y si su
 * head es el candidato) está en `#quality/plan-identity`, que no depende de nada
 * de esto.
 */

/**
 * De qué commit parte el candidato de la unit: la base desde la que se midió la
 * primera entrega (el rango que declaró o el HEAD con que se abrió su ronda), y
 * si no, el HEAD con que se abrió el run. Sólo un run sin `base_commit` cae al
 * HEAD sobre el que se entregó.
 *
 * El candidato es todo lo que el run entregó, no la última ronda. Antes la
 * firma tomaba la última ronda del developer y la certificación, la entrega que
 * juzgó el PASS: con la ronda anterior ya commiteada, una ronda sin cambios no
 * tenía diff (#56) y una ronda con cambios certificaba sólo los suyos (5.18.0, Q2).
 * El HEAD de la entrega no sirve de base si el developer commiteó antes de
 * registrarla, como le pide su prompt: ya es su commit y `base..HEAD` queda
 * vacío (#64).
 *
 * Un run abierto sobre otro de la misma unit que no se certificó parte de la
 * base de ese (`inherited`, #65): su trabajo sigue en HEAD y es parte del
 * candidato. Medirlo desde el HEAD con que se abrió el run nuevo dejaba ese
 * trabajo sin certificar y convertía en violación devolver algo a la base.
 */
export function candidateBase(run) {
  const first = (run?.rounds ?? []).find((round) => round.developer);
  return run?.inherited?.base_commit ?? first?.developer?.diff?.base ?? run?.base_commit ?? first?.developer?.candidate?.base?.commit_sha ?? null;
}

/** Todo lo que entregó el candidato: lo heredado, las rondas del developer y las vueltas del debugger. */
export function deliveredPaths(run) {
  return [...new Set([...(run?.inherited?.delivered_paths ?? []),
    ...[...(run?.rounds ?? []).map((round) => round.developer?.diff), ...(run?.debug_rounds ?? []).map((round) => round.diff)]
      .flatMap((diff) => diff?.changed_paths ?? [])])].sort();
}

/**
 * Lo que los runs terminales de una unit (`runs`, del más reciente al más
 * antiguo) dejan al siguiente: la base y las rutas entregadas de los que no se
 * certificaron seguidos, hasta el primero certificado (un recibo PASS posterior
 * a su apertura, como en `uncertifiableCompletion`) o cuya base ya no está en la
 * historia de HEAD. Se recorren todos, no sólo el último: un run abierto antes
 * de 5.21.0 no guarda lo que heredó.
 */
export async function uncertifiedCandidate(root, runs) {
  const chain = [];
  for (const run of runs) {
    if (await passReceiptFor(root, run.unit_id, { run_id: null, recorded_at: run.created_at })) break;
    const base = candidateBase(run);
    if (!base || !isAncestor(root, base, "HEAD")) break;
    chain.push({ run, base });
  }
  if (!chain.length) return null;
  return { run_id: chain[0].run.run_id, base_commit: chain.at(-1).base,
    delivered_paths: [...new Set(chain.flatMap(({ run }) => deliveredPaths(run)))].sort() };
}

/** Rutas del candidato que siguen sin commitear: el plan mide `base..HEAD` y no las vería. */
export function uncommittedCandidatePaths(root, run) {
  const delivered = new Set(deliveredPaths(run));
  return workingTreePaths(root).filter((path) => delivered.has(path));
}

/**
 * Lo que el candidato cambia, que es a lo que se aplica el alcance de la unit
 * (#65): las rutas que entregó alguna ronda, contando la que se registra
 * (`diff`), cuyo contenido en la entrega ya no es el de `candidateBase`.
 *
 * El alcance medía el diff de la ronda. Con la ronda anterior commiteada,
 * devolver a la base una ruta fuera del write-set salía como violación, y
 * dejarla como estaba pasaba. Lo que otra unit cambió sin que ninguna ronda lo
 * entregara no es del candidato.
 */
export function candidateScopePaths(root, run, diff) {
  const opened = (run?.rounds ?? []).some((round) => round.developer);
  const base = candidateBase(opened ? run : { ...run, rounds: [{ developer: { diff } }] });
  const excluded = new Set(diff?.excluded_cli_input_paths ?? []);
  const object = (ref, path) => git(root, ["rev-parse", "--verify", "--quiet", `${ref}:${path}`], { optional: true }) || null;
  const delivered = (path) => (diff?.mode === "commit-range" ? object(diff.head, path) : hashWorkingFile(root, path) || null);
  const paths = [...new Set([...deliveredPaths(run), ...(diff?.changed_paths ?? [])])]
    .filter((path) => !excluded.has(path) && (base ? object(base, path) : null) !== delivered(path));
  return { base, paths: paths.sort() };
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
