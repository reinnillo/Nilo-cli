import { scmFor } from "#core/scm";
import { sha256 } from "#core/json";
import { t } from "#core/texts";
import { pathMatchesPattern } from "#execution/code-unit";

/**
 * Vinculación de una autorización al candidato que cubre.
 *
 * Vive aparte de `execution.mjs` porque la usan tanto las aprobaciones como el
 * gate de autorización (`execution-policy.mjs`), que comprueba que el grant
 * firmado por el propietario sigue hablando del mismo candidato.
 */
const GENERATED_BINDING_ARTIFACTS = new Set([".Nilo/CURRENT.json", ".Nilo/HANDOFF.md", ".Nilo/context.lock.json", ".Nilo/runtime/**"]);

function isGeneratedBindingArtifact(path) {
  return [...GENERATED_BINDING_ARTIFACTS].some((pattern) => (pattern.endsWith("/**")
    ? path.startsWith(pattern.slice(0, -2))
    : path === pattern));
}

/**
 * Estado sin commitear del árbol, fichero a fichero.
 *
 * Antes se firmaba un único hash de `status + diff + staged + untracked` de
 * todo el repositorio. Con eso el rechazo sólo podía decir "el working tree
 * cambió" —sin nombrar qué— y cualquier fichero ajeno a la unit invalidaba una
 * aprobación que nunca dijo cubrirlo. Por ruta y contenido se pueden hacer las
 * dos cosas: acotar la vinculación a lo que la unit declara y nombrar
 * exactamente qué se movió.
 */
export async function workingTreeEntries(root, scopePaths = null) {
  const scm = scmFor(root);
  const paths = (await scm.workingTreePaths())
    .filter((path) => !isGeneratedBindingArtifact(path))
    .filter((path) => !scopePaths || scopePaths.some((pattern) => pathMatchesPattern(path, pattern)))
    .sort();
  if (paths.length > 1000) throw new Error(t("working tree excede el límite de 1000 archivos sin commitear"));
  return paths.map((path) => ({ path, sha256: scm.hashWorkingFile(path) ?? "deleted" }));
}

/**
 * Vinculación del candidato: commit, árbol y estado sin commitear.
 *
 * `scopePaths` acota únicamente la parte sin commitear. El commit y el árbol
 * siguen siendo del repositorio entero: si el candidato se mueve, la aprobación
 * deja de valer, y eso no se negocia.
 */
export async function gitBinding(root, { scopePaths = null } = {}) {
  const current = await scmFor(root).candidate();
  return { ...current, working_tree_sha256: sha256(await workingTreeEntries(root, scopePaths)),
    working_tree_scope: scopePaths ? [...scopePaths].sort() : null };
}

/** Vinculación con el detalle que permite explicar un rechazo. */
export async function bindingFor(root, scopePaths) {
  return { ...await gitBinding(root, { scopePaths }), working_tree_entries: await workingTreeEntries(root, scopePaths) };
}

export async function bindingMatches(root, recorded) {
  const observed = await gitBinding(root, { scopePaths: recorded?.working_tree_scope ?? null });
  return observed.commit_sha === recorded?.commit_sha
    && observed.tree_sha === recorded?.tree_sha
    && observed.working_tree_sha256 === recorded?.working_tree_sha256;
}

/** Qué se movió entre lo aprobado y lo que hay ahora, para que el rechazo sirva. */
export async function bindingDrift(root, recorded) {
  const current = await scmFor(root).candidate();
  if (current.commit_sha !== recorded?.commit_sha || current.tree_sha !== recorded?.tree_sha) {
    return t`el candidato pasó de ${recorded?.commit_sha} a ${current.commit_sha}`;
  }
  const scope = recorded?.working_tree_scope ?? null;
  const before = new Map((recorded?.working_tree_entries ?? []).map((entry) => [entry.path, entry.sha256]));
  const after = new Map((await workingTreeEntries(root, scope)).map((entry) => [entry.path, entry.sha256]));
  const moved = [...new Set([...before.keys(), ...after.keys()])].filter((path) => before.get(path) !== after.get(path));
  if (moved.length) return t`cambió sin commitear ${moved.join(", ")}`;
  return scope ? t`cambió algo dentro de ${scope.join(", ")}` : t("cambió el árbol de trabajo");
}

