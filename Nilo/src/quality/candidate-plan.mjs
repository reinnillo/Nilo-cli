import { blobAt, git, hashWorkingFile, isAncestor, workingTreePaths } from "#core/git";
import { getWorkItem } from "#work/work-items";
import { readUnitCodeRun } from "#work/certification";
import { candidateBase } from "#work/candidate-base";
import { passReceiptFor } from "#work/history";
import { contentDigest, foreignDeliveries, workingBytes } from "#work/foreign-work";
import { pathMatchesPattern } from "#execution/code-unit";
import { buildQualityPlan } from "#quality/quality";

/**
 * El Quality Plan del candidato de una unit (5.18.0, Q1).
 *
 * Qué plan corresponde al candidato —desde qué base, hasta qué head, en qué
 * repo de diff, si vale el persistido o hay que construirlo— se respondía en
 * `quality:plan`, en la certificación automática de `code:run:audit`, en
 * `owner:sign` (retirado en 8.0.0) y, para la identidad frente al árbol, por duplicado en
 * `quality:approve` y `quality:run`. Cada issue del área (#30, #32, #33, #39,
 * #55, #56, #57) corrigió cómo uno de ellos calculaba una parte. Este módulo es
 * el único que lo decide; `buildQualityPlan` sólo construye el plan que se le
 * pide. Lo que identifica a un plan persistido (su ruta, su repo de diff y si su
 * head es el candidato) está en `#quality/plan-identity`, que no depende de nada
 * de esto.
 */

export { candidateBase } from "#work/candidate-base";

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
 *
 * Tampoco lo que otra unit entregó (#71). En una rama compartida, el rango de
 * una ronda arrastra lo que otras units commitearon mientras estaba abierta, y
 * el run siguiente lo hereda. Una ruta cuyo contenido en la entrega es el que
 * otra unit registró (`foreign`, de `foreignDeliveries`) no la cambió esta
 * unit. Si la cambió después, el contenido difiere y cuenta.
 */
export function candidateScopePaths(root, run, diff, foreign = new Map()) {
  const opened = (run?.rounds ?? []).some((round) => round.developer);
  const base = candidateBase(opened ? run : { ...run, rounds: [{ developer: { diff } }] });
  const excluded = new Set(diff?.excluded_cli_input_paths ?? []);
  const object = (ref, path) => git(root, ["rev-parse", "--verify", "--quiet", `${ref}:${path}`], { optional: true }) || null;
  const committed = diff?.mode === "commit-range";
  const delivered = (path) => (committed ? object(diff.head, path) : hashWorkingFile(root, path) || null);
  const deliveredDigest = (path) => contentDigest(committed ? blobAt(root, diff.head, path) : workingBytes(root, path));
  const paths = [...new Set([...deliveredPaths(run), ...(diff?.changed_paths ?? [])])]
    .filter((path) => !excluded.has(path) && (base ? object(base, path) : null) !== delivered(path))
    .filter((path) => !foreign.get(path)?.has(deliveredDigest(path)));
  return { base, paths: paths.sort() };
}

/** El plan del candidato que juzgó el PASS, para certificarlo en el mismo comando. */
export async function planForCertification(root, id, run) {
  const base = candidateBase(run);
  return base ? { base, ...(await buildQualityPlan({ project: root, id, base })) } : { base: null };
}

/**
 * `changes` (M3, 6.0.0): lo que el candidato de una unit cambia frente a su
 * alcance, con la misma medida que aplica el gate (`candidateScopePaths` y las
 * entregas ajenas), más lo que sigue en el árbol de trabajo sin entregar. Es de
 * sólo lectura: dice qué hay, no lo certifica.
 */
export async function candidateChanges(root, id) {
  const { item } = await getWorkItem(root, id);
  const writeSet = item.write_set ?? [];
  const inScope = (path) => writeSet.some((pattern) => pathMatchesPattern(path, pattern));
  const run = await readUnitCodeRun(root, id);
  const { base, paths } = run ? candidateScopePaths(root, run, null, await foreignDeliveries(root, id)) : { base: null, paths: [] };
  const candidate = new Set(paths);
  return { unit: id, status: item.status, run_state: run?.state ?? null, base, write_set: writeSet,
    candidate: paths.map((path) => ({ path, in_scope: inScope(path) })),
    undelivered: workingTreePaths(root).filter((path) => !candidate.has(path) && !path.startsWith(".Nilo/"))
      .map((path) => ({ path, in_scope: inScope(path) })) };
}
