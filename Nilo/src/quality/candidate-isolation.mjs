import { lstat, mkdir, readdir, readlink, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { addWorktree, candidate, commonGitDir, isAncestor, isLinkedWorktree, removeWorktree, worktrees } from "#core/git";
import { exists, harnessPaths, resolveRepositoryRoot } from "#core/paths";

/**
 * Aislamiento de candidato: auditar un commit que ya no es HEAD.
 *
 * Todo el carril de cierre —`quality:run`, `audit:create`, `close`— compara el
 * candidato del plan contra `candidate(root)`, es decir contra el HEAD del árbol
 * donde corre. Es la comparación correcta: las validaciones ejecutan comandos
 * sobre el árbol de trabajo, así que una evidencia firmada sobre un commit
 * distinto del que está en disco no prueba nada sobre ese commit.
 *
 * El efecto secundario era un callejón sin salida. En cuanto caían commits
 * encima del candidato —un bump de metadata, una limpieza de docs— el único
 * camino para volver a aislarlo era `checkout` o `rebase` sobre el repositorio
 * de trabajo: mover el HEAD del owner para satisfacer al Harness. Nilo pedía
 * una operación destructiva de Git como precio de su propia auditoría.
 *
 * `git worktree add --detach` resuelve exactamente eso: un segundo árbol de
 * trabajo, en HEAD desacoplado sobre el commit candidato, sin tocar el HEAD ni
 * la rama del repositorio principal y sin reescribir un solo objeto. Dentro de
 * ese árbol `candidate(root)` **es** el candidato, así que el carril entero
 * corre sin excepción, sin flag de bypass y sin relajar ninguna comparación.
 *
 * ## Por qué `.Nilo` se enlaza en vez de copiarse
 *
 * El árbol aislado sólo debe aportar el *producto* en el commit candidato. El
 * estado de gobierno —claims, history, findings, planes, evidencia, recibos,
 * el work-item y su status— es vivo y único: existe una sola cola y un solo
 * historial, no uno por árbol. Un worktree pelado nace con `.Nilo/runtime/`
 * vacío (está en `.gitignore`) y con el resto de `.Nilo/` congelado en el
 * commit candidato, así que el claim que autoriza la corrida no existiría ahí y
 * un `close` marcaría DONE en una copia desechable.
 *
 * Por eso `.Nilo` del árbol aislado es un enlace al `.Nilo` del repositorio
 * principal. El producto queda en el commit candidato; el gobierno sigue siendo
 * el vigente. `close` ya excluye `.Nilo/` de su comprobación de árbol sucio, de
 * modo que el enlace no se confunde con trabajo de producto sin commitear.
 */

const ISOLATION_DIRECTORY = "nilo-candidates";
const LINK_TYPE = process.platform === "win32" ? "junction" : "dir";

function isolationRoot(root) {
  return join(commonGitDir(root), ISOLATION_DIRECTORY);
}

function isolationPath(root, commitSha) {
  return join(isolationRoot(root), commitSha.slice(0, 12));
}

function normalize(path) {
  return path.replaceAll("\\", "/").replace(/\/$/, "").toLowerCase();
}

/**
 * Raíz del repositorio principal, rechazando un árbol aislado como origen.
 *
 * Aislar desde dentro de un aislamiento produciría un enlace `.Nilo` que apunta
 * a otro enlace y un árbol cuyo `git worktree remove` depende de un padre que
 * ya no existe. El error nombra la ruta a la que volver.
 */
async function primaryRoot(project) {
  const root = await resolveRepositoryRoot(project);
  if (isLinkedWorktree(root)) {
    throw new Error(`CANDIDATE-ISOLATION-NESTED: ${root} es un árbol de trabajo vinculado, no el repositorio principal; `
      + "ejecuta candidate:isolate, candidate:list y candidate:release desde la raíz del repositorio");
  }
  return root;
}

async function linkState(path) {
  try {
    const stats = await lstat(path);
    if (!stats.isSymbolicLink()) return { kind: stats.isDirectory() ? "directory" : "file", target: null };
    return { kind: "link", target: await readlink(path) };
  } catch { return { kind: "absent", target: null }; }
}

/**
 * Sustituye `.Nilo` del árbol aislado por un enlace al `.Nilo` vivo.
 *
 * El `.Nilo` que `git worktree add` materializa es el del commit candidato y se
 * descarta entero: es una copia de sólo lectura de un estado de gobierno que
 * hace tiempo avanzó, y conservarlo sería peor que no tenerlo —el carril leería
 * un work-item congelado y creería que es el vigente—. Lo que se borra son
 * ficheros versionados y reproducibles con `git checkout`, nunca estado vivo:
 * el `.Nilo` del repositorio principal no se toca en ningún momento.
 */
async function linkHarness(root, worktreePath) {
  const { harness: source } = harnessPaths(root);
  const target = join(worktreePath, ".Nilo");
  await mkdir(source, { recursive: true });
  const state = await linkState(target);
  if (state.kind === "link") return { path: target, target: source, created: false };
  if (state.kind !== "absent") await rm(target, { recursive: true, force: true });
  await symlink(source, target, LINK_TYPE);
  return { path: target, target: source, created: true };
}

/**
 * Desenlaza antes de destruir el árbol.
 *
 * `git worktree remove` borra el directorio completo. Si `.Nilo` sigue siendo
 * un enlace —una junction en Windows— ese borrado recursivo puede atravesarlo y
 * llevarse el estado de gobierno real del repositorio. Quitar primero el enlace
 * deja al removedor un árbol que sólo contiene producto desechable.
 */
async function unlinkHarness(worktreePath) {
  const target = join(worktreePath, ".Nilo");
  const state = await linkState(target);
  if (state.kind !== "link") return false;
  await rm(target, { recursive: false, force: true });
  return true;
}

function describe(root, entry) {
  return {
    path: entry.path,
    candidate: { commit_sha: entry.commit_sha },
    detached: entry.detached,
    reachable_from_head: isAncestor(root, entry.commit_sha, "HEAD"),
  };
}

export async function listCandidateIsolations({ project = "." } = {}) {
  const root = await primaryRoot(project);
  const isolation = normalize(isolationRoot(root));
  const entries = worktrees(root).filter((entry) => normalize(entry.path).startsWith(`${isolation}/`));
  return {
    schema_version: "1.0.0",
    repository: root,
    isolation_root: isolationRoot(root),
    isolations: entries.map((entry) => describe(root, entry)),
  };
}

export async function isolateCandidate({ project = ".", head, apply = false } = {}) {
  if (typeof head !== "string" || !head.trim()) throw new Error("candidate:isolate requiere --head");
  const root = await primaryRoot(project);
  const target = candidate(root, head);
  // Aislar sólo lo que ya está en la historia de esta rama. Un commit inalcanzable
  // desde HEAD no es "el candidato que quedó enterrado": es otra línea de trabajo,
  // y auditarla como si fuera ésta produciría un recibo que no describe nada de
  // lo que la rama va a cerrar.
  if (!isAncestor(root, target.commit_sha, "HEAD")) {
    throw new Error(`CANDIDATE-NOT-IN-HISTORY: ${target.commit_sha} no es alcanzable desde HEAD; `
      + "candidate:isolate sólo aísla un candidato ya contenido en la historia de esta rama");
  }
  const worktreePath = isolationPath(root, target.commit_sha);
  const existing = worktrees(root).find((entry) => normalize(entry.path) === normalize(worktreePath));
  if (existing) {
    if (existing.commit_sha !== target.commit_sha) {
      throw new Error(`CANDIDATE-ISOLATION-CONFLICT: ${worktreePath} ya existe sobre ${existing.commit_sha}; `
        + `libéralo con candidate:release --head ${existing.commit_sha} --apply`);
    }
    const harness = await linkHarness(root, worktreePath);
    return result(root, target, worktreePath, harness, { created: false });
  }
  if (!apply) {
    return {
      schema_version: "1.0.0", applied: false, repository: root, candidate: target,
      path: worktreePath,
      plan: `git worktree add --detach ${worktreePath} ${target.commit_sha} y enlazar .Nilo al del repositorio principal`,
      note: "candidate:isolate requiere --apply. No mueve HEAD ni la rama actual.",
    };
  }
  await mkdir(isolationRoot(root), { recursive: true });
  addWorktree(root, worktreePath, target.commit_sha);
  let harness;
  try { harness = await linkHarness(root, worktreePath); }
  catch (error) {
    await unlinkHarness(worktreePath);
    removeWorktree(root, worktreePath, { force: true });
    throw error;
  }
  return result(root, target, worktreePath, harness, { created: true });
}

function result(root, target, worktreePath, harness, { created }) {
  return {
    schema_version: "1.0.0",
    applied: true,
    created,
    repository: root,
    candidate: target,
    path: worktreePath,
    harness_link: { path: harness.path, target: harness.target, type: LINK_TYPE },
    head_moved: false,
    next_steps: [
      `nilo quality:plan --project ${worktreePath} --id ID --base SHA`,
      `nilo quality:run --project ${worktreePath} --quality-plan PATH --execution-approval PATH --role auditor --run-id ID`,
      `nilo audit:create --project ${worktreePath} --id ID --auditor-agent ID --verdict PASS --run-id ID --quality-plan PATH`,
      `nilo close --project ${worktreePath} --proposal PATH --apply`,
      `nilo candidate:release --head ${target.commit_sha} --apply`,
    ],
  };
}

export async function releaseCandidateIsolation({ project = ".", head, apply = false, force = false } = {}) {
  if (typeof head !== "string" || !head.trim()) throw new Error("candidate:release requiere --head");
  const root = await primaryRoot(project);
  const target = candidate(root, head);
  const worktreePath = isolationPath(root, target.commit_sha);
  const existing = worktrees(root).find((entry) => normalize(entry.path) === normalize(worktreePath));
  if (!existing) throw new Error(`CANDIDATE-ISOLATION-ABSENT: no hay aislamiento para ${target.commit_sha}`);
  if (!apply) {
    return { schema_version: "1.0.0", applied: false, repository: root, candidate: target, path: worktreePath,
      plan: `desenlazar .Nilo y ejecutar git worktree remove ${worktreePath}`,
      note: "candidate:release requiere --apply." };
  }
  const unlinked = await unlinkHarness(worktreePath);
  removeWorktree(root, worktreePath, { force });
  // El contenedor desaparece sólo cuando queda vacío: un `rm -rf` incondicional
  // se llevaría por delante los demás candidatos aislados del repositorio.
  if (await exists(isolationRoot(root)) && !(await readdir(isolationRoot(root))).length) {
    await rm(isolationRoot(root), { recursive: false, force: true }).catch(() => {});
  }
  return { schema_version: "1.0.0", applied: true, repository: root, candidate: target, path: worktreePath,
    harness_unlinked: unlinked, head_moved: false };
}

export const candidateIsolationConstants = Object.freeze({ directory: ISOLATION_DIRECTORY, link_type: LINK_TYPE });
