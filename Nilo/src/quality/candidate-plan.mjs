import { blobAt, git, hashWorkingFile, isAncestor, workingTreePaths } from "#core/git";
import { getWorkItem } from "#work/work-items";
import { readUnitCodeRun } from "#work/certification";
import { candidateBase } from "#work/candidate-base";
import { passReceiptFor } from "#work/history";
import { contentDigest, deliveredDigest, foreignOwner, foreignWork, ownChangedPaths, workingBytes } from "#work/foreign-work";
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

/**
 * Todo lo que entregó el candidato: lo heredado, las rondas del developer y las
 * vueltas del debugger, sin lo que cada entrega atribuyó a otro al registrarse (#84).
 */
export function deliveredPaths(run) {
  return [...new Set([...(run?.inherited?.delivered_paths ?? []),
    ...[...(run?.rounds ?? []).map((round) => round.developer), ...(run?.debug_rounds ?? [])].flatMap(ownChangedPaths)])].sort();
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

/**
 * Rutas del candidato que siguen sin commitear: el plan mide `base..HEAD` y no
 * las vería. Lo que es de otro (`foreign`, de `foreignWork`) no lo tiene que
 * commitear esta unit (#84): una entrega registrada antes de 8.0.1 guarda en su
 * diff lo que la hermana escribía en curso, sin atribuirlo.
 */
export function uncommittedCandidatePaths(root, run, foreign = null) {
  const delivered = new Set(deliveredPaths(run));
  const writePaths = run?.unit?.scope?.write_paths ?? [];
  return workingTreePaths(root).filter((path) => delivered.has(path)
    && !foreignOwner(foreign, path, { writePaths, digest: () => contentDigest(workingBytes(root, path)) }));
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
 * otra unit registró no la cambió esta unit. Si la cambió después, el contenido
 * difiere y cuenta.
 *
 * Ni lo que otro escribe en curso (#84): con units en paralelo en el mismo
 * árbol, lo que la hermana aún no entregó también está en el diff de la ronda.
 * `foreign` (de `foreignWork`) y la regla de `foreignOwner` deciden de quién es;
 * `writePaths` es el write-set propio, que en el debugger incluye la
 * autorización de alcance. Lo descontado se devuelve en `foreign`, con su dueño:
 * el auditor tiene que poder ver qué se apartó y por qué.
 */
export function candidateScopePaths(root, run, diff, foreign = null, { writePaths = run?.unit?.scope?.write_paths ?? [] } = {}) {
  const opened = (run?.rounds ?? []).some((round) => round.developer);
  const base = candidateBase(opened ? run : { ...run, rounds: [{ developer: { diff } }] });
  const excluded = new Set(diff?.excluded_cli_input_paths ?? []);
  const object = (ref, path) => git(root, ["rev-parse", "--verify", "--quiet", `${ref}:${path}`], { optional: true }) || null;
  const committed = diff?.mode === "commit-range";
  const delivered = (path) => (committed ? object(diff.head, path) : hashWorkingFile(root, path) || null);
  const deliveredDigest = (path) => contentDigest(committed ? blobAt(root, diff.head, path) : workingBytes(root, path));
  const owners = [];
  const paths = [...new Set([...deliveredPaths(run), ...(diff?.changed_paths ?? [])])]
    .filter((path) => !excluded.has(path) && (base ? object(base, path) : null) !== delivered(path))
    .filter((path) => {
      const owner = foreignOwner(foreign, path, { writePaths, digest: () => deliveredDigest(path) });
      if (owner) owners.push(owner);
      return !owner;
    });
  return { base, paths: paths.sort(), foreign: owners.sort((a, b) => a.path.localeCompare(b.path)) };
}

/**
 * Lo que una entrega (ronda del developer o vuelta del debugger) cambió del
 * candidato y lo que atribuyó a otro (#84). Es lo que audita la auditoría y lo
 * que mide la devolución de una ronda.
 *
 * Una entrega registrada desde 8.0.1 guarda su atribución (`scope_foreign`), y
 * eso es la respuesta. Una anterior no la guarda: su `scope_paths` traía lo que
 * la hermana escribía en curso. Se decide ahora con la misma regla
 * (`foreignOwner`), con los escritores del instante en que se registró y el
 * contenido que entregó: quien escribe hoy no es quien escribía entonces.
 * `writePaths` es el write-set propio, que en el debugger incluye la
 * autorización de alcance.
 */
export async function deliveryScope(root, run, delivery, { writePaths = run?.unit?.scope?.write_paths ?? [] } = {}) {
  const base = delivery?.scope_base ?? null;
  // Una ronda anterior a 5.21.0 no guarda `scope_paths` y se mide con su diff.
  const paths = delivery?.scope_paths ?? delivery?.diff?.changed_paths ?? [];
  if (Array.isArray(delivery?.scope_foreign)) return { base, paths, foreign: delivery.scope_foreign, decided: false };
  const at = delivery?.recorded_at ?? null;
  const foreign = await foreignWork(root, run.unit_id, { at });
  const digest = deliveredDigest(root, delivery);
  const owners = [];
  const own = paths.filter((path) => {
    const owner = foreignOwner(foreign, path, { writePaths, digest: () => digest(path) });
    if (owner) owners.push(owner);
    return !owner;
  });
  return { base, paths: own, foreign: owners.sort((a, b) => a.path.localeCompare(b.path)), decided: true, at };
}

/**
 * El plan del candidato que juzgó el PASS, para certificarlo en el mismo
 * comando. Una unit que se certifica con su bloque (8.1.0) mide desde la base
 * del bloque y lo declara en `certificationScope`: el candidato es el bloque.
 */
export async function planForCertification(root, id, run, { base: blockBase = null, certificationScope = null } = {}) {
  const base = blockBase ?? candidateBase(run);
  return base ? { base, ...(await buildQualityPlan({ project: root, id, base, certificationScope })) } : { base: null };
}

/**
 * Desde dónde se mide un bloque que se certifica entero: el ancestro común de
 * las bases de sus units, que en una rama lineal es la más antigua. Cada unit
 * mide su candidato desde donde lo abrió; el bloque, desde donde lo abrió la
 * primera.
 */
export function blockBase(root, runs) {
  const bases = [...new Set(runs.map((run) => candidateBase(run)).filter(Boolean))];
  if (bases.length < 2) return bases[0] ?? null;
  return git(root, ["merge-base", "--octopus", ...bases], { optional: true }) || null;
}

/**
 * `changes` (M3, 6.0.0): lo que el candidato de una unit cambia frente a su
 * alcance, con la misma medida que aplica el gate (`candidateScopePaths` y las
 * entregas ajenas), más lo que sigue en el árbol de trabajo sin entregar. Es de
 * sólo lectura: dice qué hay, no lo certifica. Lo sin entregar que es de otro
 * lleva su dueño (#84): fuera del write-set no significa que haya que revertirlo.
 */
export async function candidateChanges(root, id) {
  const { item } = await getWorkItem(root, id);
  const writeSet = item.write_set ?? [];
  const inScope = (path) => writeSet.some((pattern) => pathMatchesPattern(path, pattern));
  const run = await readUnitCodeRun(root, id);
  const foreign = await foreignWork(root, id);
  const { base, paths } = run ? candidateScopePaths(root, run, null, foreign) : { base: null, paths: [] };
  const writePaths = run?.unit?.scope?.write_paths ?? writeSet;
  const ownerOf = (path) => foreignOwner(foreign, path, { writePaths, digest: () => contentDigest(workingBytes(root, path)) })?.owner;
  const candidate = new Set(paths);
  return { unit: id, status: item.status, run_state: run?.state ?? null, base, write_set: writeSet,
    candidate: paths.map((path) => ({ path, in_scope: inScope(path) })),
    undelivered: workingTreePaths(root).filter((path) => !candidate.has(path) && !path.startsWith(".Nilo/"))
      .map((path) => ({ path, in_scope: inScope(path), ...(ownerOf(path) ? { owner: ownerOf(path) } : {}) })) };
}
