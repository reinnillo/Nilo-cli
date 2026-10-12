import { blobAt, candidate, changedPaths, git, gitResult, hashWorkingFile, isAncestor, workingTreePaths } from "#core/git";

/**
 * El control de versiones del proyecto, por un solo sitio (R1, 12.1.0). El flujo
 * (candidato, alcance, congelar, historia, evidencia) no llama a git: pide estas
 * operaciones al proveedor del proyecto. Los identificadores que devuelven
 * (`commit_sha`, `tree_sha`) son opacos: sólo se comparan y se pasan de vuelta.
 */

const lines = (output) => (output ?? "").split(/\r?\n/).filter(Boolean).map((path) => path.replaceAll("\\", "/"));

function gitProvider(root) {
  return {
    name: "git",
    root,
    /** ¿Hay un repositorio en el que medir? */
    available: () => git(root, ["rev-parse", "--is-inside-work-tree"], { optional: true }) === "true",
    /** La revisión de HEAD, o null si no hay ninguna (sin historia o sin repositorio). */
    headId: () => git(root, ["rev-parse", "--verify", "--quiet", "HEAD"], { optional: true }) || null,
    /** `{ commit_sha, tree_sha }` de una revisión; falla si no existe. */
    candidate: (revision = "HEAD") => candidate(root, revision),
    /** `[{ status, path }]` entre dos revisiones. */
    changedPaths: (base, head = "HEAD") => changedPaths(root, base, head),
    /**
     * Lo que el árbol de trabajo tiene distinto de `revision`, fichero a fichero:
     * lo trackeado que difiere (también lo borrado) y lo nuevo sin trackear. Sin
     * revisión (un repositorio sin historia) todo lo que hay es nuevo.
     */
    changedSince: (revision) => {
      const tracked = revision ? lines(git(root, ["diff", "--name-only", "--no-renames", revision], { optional: true })) : [];
      return [...new Set([...tracked, ...lines(git(root, ["ls-files", "--others", "--exclude-standard"], { optional: true }))])];
    },
    /** El `--stat` de `paths` frente a `base`: lo trackeado y lo nuevo sin trackear. */
    diffStat: (base, paths) => {
      if (!paths.length) return "";
      const tracked = git(root, ["diff", "--stat", ...(base ? [base] : []), "--", ...paths], { optional: true }) ?? "";
      const created = lines(git(root, ["ls-files", "--others", "--exclude-standard", "--", ...paths], { optional: true }))
        .map((path) => ` ${path} | nuevo`);
      return [tracked, ...created].filter(Boolean).join("\n");
    },
    workingTreePaths: () => workingTreePaths(root),
    hashWorkingFile: (path) => hashWorkingFile(root, path),
    isAncestor: (ancestor, descendant) => isAncestor(root, ancestor, descendant),
    blobAt: (revision, path) => blobAt(root, revision, path),
    /** Identidad del contenido de `path` en `revision`, o null si no está. */
    contentId: (revision, path) => git(root, ["rev-parse", `${revision}:${path}`], { optional: true }),
    /** Fecha de una revisión: determinista para la misma revisión. */
    revisionDate: (revision) => git(root, ["show", "-s", "--format=%cI", revision]),
    /** ¿Existe esa revisión? Falla, como las demás, si la raíz no es la de su repositorio. */
    hasRevision: (ref) => git(root, ["cat-file", "-e", `${ref}^{commit}`], { optional: true }) !== null,
    /** Las revisiones de `from` (excluida) a `to`, una línea cada una. */
    log: (from, to) => (git(root, ["log", "--oneline", "--no-decorate", `${from}..${to}`], { optional: true }) ?? "").split("\n").filter(Boolean),
    isIgnored: (path) => git(root, ["check-ignore", "-q", "--", path], { optional: true }) !== null,
    isTracked: (path) => git(root, ["ls-files", "--error-unmatch", "--", path], { optional: true }) !== null,
    /** ¿Se puede congelar algo? Sin identidad de git no hay commit posible. */
    canCommit: () => {
      const identity = gitResult(root, ["var", "GIT_COMMITTER_IDENT"]);
      return identity.exit_code === 0 ? { ok: true } : { ok: false, detail: identity.stderr.trim().split("\n")[0] };
    },
    /**
     * Congela `paths` tal como están, y sólo ellos (`--only`: lo que otro tenga en
     * el índice no entra). Un commit que falla es el rechazo de un hook: sus rutas
     * salen del índice y se devuelve su salida entera.
     */
    commitPaths: (paths, messages) => {
      git(root, ["add", "--", ...paths]);
      const result = gitResult(root, ["commit", "--only", ...messages.flatMap((message) => ["-m", message]), "--", ...paths]);
      if (result.exit_code === 0) return { ...result, sha: git(root, ["rev-parse", "HEAD"]) };
      git(root, ["reset", "-q", "--", ...paths]);
      return { ...result, sha: null, command: "git commit" };
    },
    branch: () => git(root, ["rev-parse", "--abbrev-ref", "HEAD"]),
    /** Publica la rama en su upstream, o en el primer remoto. `{ pushed, error }`. */
    publish: (branch) => {
      const upstream = git(root, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], { optional: true });
      const remote = upstream ? null : lines(git(root, ["remote"], { optional: true }))[0];
      if (!upstream && !remote) return { pushed: false, error: "el repositorio no tiene remoto" };
      try { git(root, upstream ? ["push"] : ["push", "-u", remote, branch]); return { pushed: true, error: null }; }
      catch (error) { return { pushed: false, error: error.message }; }
    },
  };
}

/** El proveedor de control de versiones de `root`. */
export function scmFor(root) {
  return gitProvider(String(root));
}
