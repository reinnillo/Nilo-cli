import { scmFor } from "#core/scm";
import { getWorkItem } from "#work/work-items";
import { readUnitCodeRun } from "#work/candidate";
import { candidateBase, candidateUntrackedBase } from "#work/candidate-base";
import { candidateWritePaths, reservedChanges, unitReservation } from "#work/reservations";
import { pathMatchesPattern } from "#execution/code-unit";

/**
 * El candidato de una unit: desde qué base se mide y qué entregó. Hasta 8.1.0
 * decidía también qué Quality Plan certificaba cada PASS (5.18.0, Q1), y hasta
 * 9.0.0 qué de lo medido era de otra unit; con las reservas (L2) lo de la unit
 * es lo que cubre la suya.
 */

export { candidateBase } from "#work/candidate-base";

/** Lo que dejó una entrega (ronda del developer o vuelta del debugger) en el candidato. */
export function deliveredPathsOf(delivery) {
  return delivery?.scope_paths ?? delivery?.diff?.changed_paths ?? [];
}

/** Todo lo que entregó el candidato: lo heredado, las rondas del developer y las vueltas del debugger. */
export function deliveredPaths(run) {
  return [...new Set([...(run?.inherited?.delivered_paths ?? []),
    ...[...(run?.rounds ?? []).map((round) => round.developer), ...(run?.debug_rounds ?? [])].flatMap(deliveredPathsOf)])].sort();
}

/**
 * Lo que los runs terminales de una unit (`runs`, del más reciente al más
 * antiguo) dejan al siguiente: la base y las rutas entregadas de los que no
 * terminaron aprobados, hasta el primero que el auditor aprobó (su último
 * evento es `audit-pass`) o cuya base ya no está en la historia de HEAD. Se
 * recorren todos, no sólo el último: un run abierto antes de 5.21.0 no guarda lo
 * que heredó.
 */
export async function inheritedCandidate(root, runs) {
  const chain = [];
  for (const run of runs) {
    if (run.state === "COMPLETED" && run.transitions?.at(-1)?.event === "audit-pass") break;
    const base = candidateBase(run);
    if (!base || !await scmFor(root).isAncestor(base, "HEAD")) break;
    chain.push({ run, base });
  }
  if (!chain.length) return null;
  return { run_id: chain[0].run.run_id, base_commit: chain.at(-1).base, untracked_base: candidateUntrackedBase(chain.at(-1).run),
    delivered_paths: [...new Set(chain.flatMap(({ run }) => deliveredPaths(run)))].sort() };
}

/**
 * Lo que queda en el proyecto de lo que entregó la unit `id` (EN8, 1.8.4), frente a como estaba todo al abrirla: `paths`, lo que
 * sigue cambiado (también lo creado que sigue y lo borrado que falta); `saved`, las revisiones que ya se llevaron algo suyo, que
 * tienen su sitio en la historia aunque otra lo deshiciera; y `unknown`, si no se puede saber cómo estaba. Sin nada de eso, se deshizo.
 */
export async function leftOfDelivery(root, id, run) {
  const base = candidateBase(run);
  const delivered = deliveredPaths(run);
  if (!base || !delivered.length) return { paths: [], saved: [], unknown: true };
  const scm = scmFor(root);
  const measured = await reservedChanges(root, await unitReservation(root, id, candidateWritePaths(run)), base, { untrackedBase: candidateUntrackedBase(run) });
  const changed = new Set(measured.paths);
  return { paths: delivered.filter((path) => changed.has(path)), saved: await scm.log(base, "HEAD", delivered), unknown: Boolean(measured.without_before), base };
}

/** Lo del candidato de la unit `id` (con su run `run`) que sigue sin commitear: lo que cubre su reserva. */
export async function uncommittedCandidatePaths(root, id, run) {
  const reservation = await unitReservation(root, id, candidateWritePaths(run));
  return (await reservedChanges(root, reservation, candidateBase(run), { untrackedBase: candidateUntrackedBase(run) })).uncommitted;
}

/**
 * `changes` (M3, 6.0.0): lo que el candidato de una unit cambia frente a su
 * base, con la medida de la entrega (lo que cubre su reserva y alguna entrega
 * registró), y lo que el árbol tiene sin entregar, dentro o fuera de su
 * write-set. Es de sólo lectura: dice qué hay, no lo certifica. Una ruta del
 * candidato fuera del write-set es una extensión.
 */
export async function candidateChanges(root, id) {
  const { item } = await getWorkItem(root, id);
  const writeSet = item.write_set ?? [];
  const inScope = (path) => writeSet.some((pattern) => pathMatchesPattern(path, pattern));
  const run = await readUnitCodeRun(root, id);
  const reservation = await unitReservation(root, id, run ? candidateWritePaths(run) : writeSet);
  const measured = await reservedChanges(root, reservation, run ? candidateBase(run) : null, { untrackedBase: candidateUntrackedBase(run) });
  const delivered = new Set(deliveredPaths(run));
  const { base } = measured;
  const paths = measured.paths.filter((path) => delivered.has(path));
  const candidate = new Set(paths);
  return { unit: id, status: item.status, run_state: run?.state ?? null, base, write_set: writeSet,
    extensions: reservation.extensions.map((entry) => ({ path: entry.path, reason: entry.reason ?? null })),
    candidate: paths.map((path) => ({ path, in_scope: inScope(path) })),
    undelivered: (await scmFor(root).workingTreePaths()).filter((path) => !candidate.has(path) && !path.startsWith(".Nilo/"))
      .map((path) => ({ path, in_scope: inScope(path) })) };
}
