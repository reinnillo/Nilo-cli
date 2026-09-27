import { execFileSync } from "node:child_process";

const repositoryRoots = new Set();

/**
 * Un proyecto Nilo es la raiz de su repositorio: es lo que exige `init`
 * (`resolveRepositoryRoot`) y lo que este modulo da por hecho. `status` y
 * `diff` devuelven rutas relativas a la raiz del repositorio y listan el
 * repositorio entero; `hash-object` y `ls-files`, relativas al directorio
 * actual. Desde un subdirectorio, el candidato contaria los cambios de todo el
 * repositorio con rutas que ningun write-set nombra.
 *
 * Se compara lo que git ve (`--show-prefix` vacio), no rutas: no depende de
 * mayusculas, nombres 8.3 ni symlinks, y un worktree vinculado es la raiz de su
 * propio arbol. Fuera de un repositorio no hay nada que comprobar: la
 * operacion falla, o devuelve `null` si es opcional, como siempre.
 */
function assertRepositoryRoot(root) {
  const key = String(root);
  if (repositoryRoots.has(key)) return;
  const run = (args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true }).trim();
  let prefix;
  try { prefix = run(["rev-parse", "--show-prefix"]); } catch { return; }
  if (prefix) {
    const toplevel = run(["rev-parse", "--show-toplevel"]);
    throw new Error(`NILO_REPOSITORY_ROOT_REQUIRED: ${root} no es la raíz de su repositorio Git: está en ${prefix} `
      + `dentro de ${toplevel}. Nilo mide candidato, alcance y evidencia con rutas relativas a la raíz del `
      + "repositorio, y desde un subdirectorio contaría los cambios de todo el repositorio. Instala Nilo en "
      + `${toplevel}, o haz de ${root} su propio repositorio (git init).`);
  }
  repositoryRoots.add(key);
}

export function git(root, args, { optional = false } = {}) {
  assertRepositoryRoot(root);
  try {
    return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true }).trimEnd();
  } catch (error) {
    if (optional) return null;
    const detail = error?.stderr?.toString().trim() || error.message;
    throw new Error(`git ${args.join(" ")} fallo: ${detail}`);
  }
}

export function candidate(root, head = "HEAD") {
  const commit = git(root, ["rev-parse", "--verify", head]);
  const tree = git(root, ["rev-parse", `${commit}^{tree}`]);
  return { commit_sha: commit, tree_sha: tree };
}

export function changedPaths(root, base, head = "HEAD") {
  const output = git(root, ["diff", "--name-status", "--find-renames", base, head]);
  if (!output) return [];
  return output.split(/\r?\n/).map((line) => {
    const parts = line.split("\t");
    const status = parts[0];
    const path = parts.at(-1).replaceAll("\\", "/");
    return { status, path };
  });
}

export function isClean(root) {
  return git(root, ["status", "--porcelain"]) === "";
}

/**
 * Rutas sucias del arbol, fichero a fichero.
 *
 * `git status --porcelain` colapsa un directorio nuevo entero en su prefijo
 * (`docs/`), y un prefijo no se puede contrastar contra un write-set ni
 * revertir. Las altas se toman de `ls-files --others`, que las enumera una a
 * una.
 */
export function workingTreePaths(root) {
  const untracked = (git(root, ["ls-files", "--others", "--exclude-standard"], { optional: true }) ?? "")
    .split(/\r?\n/).filter(Boolean).map((path) => path.replaceAll("\\", "/"));
  const tracked = dirtyPaths(root).filter((path) => !path.endsWith("/"));
  return [...new Set([...tracked, ...untracked])];
}

/**
 * Hash del contenido que el arbol tiene AHORA en esa ruta, o `null` si no
 * existe. Es lo que permite distinguir "este fichero ya estaba sucio y sigue
 * igual" de "alguien lo ha vuelto a tocar".
 */
export function hashWorkingFile(root, path) {
  return git(root, ["hash-object", "--", path], { optional: true });
}

export function dirtyPaths(root) {
  const output = git(root, ["status", "--porcelain"]);
  if (!output) return [];
  return output.split(/\r?\n/).map((line) => line.slice(3).replace(/^.* -> /, "").replaceAll("\\", "/"));
}

/**
 * True when `ancestor` is reachable from `descendant` (or is the same commit).
 * Returns false when either revision is unknown to this repository, which is
 * the honest answer after a rebase or a squash rewrites the recorded commit.
 */
export function isAncestor(root, ancestor, descendant) {
  if (typeof ancestor !== "string" || !ancestor) return false;
  assertRepositoryRoot(root);
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", ancestor, descendant],
      { cwd: root, stdio: "ignore", windowsHide: true });
    return true;
  } catch { return false; }
}

/**
 * Bytes of `path` as recorded in `commit`, or null when the path was not
 * tracked there.  This lets evidence be verified against the immutable object
 * it was signed over instead of against a working tree that keeps moving.
 */
export function blobAt(root, commit, path) {
  if (typeof commit !== "string" || !commit || typeof path !== "string" || !path) return null;
  assertRepositoryRoot(root);
  try {
    return execFileSync("git", ["cat-file", "blob", `${commit}:${path}`],
      { cwd: root, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  } catch { return null; }
}

/** Directorio `.git` compartido por el repositorio y todos sus worktrees. */
export function commonGitDir(root) {
  const value = git(root, ["rev-parse", "--git-common-dir"]);
  return isAbsolutePath(value) ? value.replaceAll("\\", "/") : `${root.replaceAll("\\", "/")}/${value}`;
}

function isAbsolutePath(value) {
  return value.startsWith("/") || /^[A-Za-z]:/.test(value);
}

/**
 * True cuando `root` es un worktree vinculado y no el arbol principal.
 *
 * La comparacion es sobre los directorios que Git reporta, no sobre rutas
 * construidas: en un worktree vinculado `--git-dir` apunta a
 * `<common>/worktrees/<nombre>` mientras `--git-common-dir` sigue apuntando al
 * `.git` compartido. Es la unica senal que no depende de convenciones de ruta,
 * de mayusculas ni de nombres cortos 8.3 de Windows.
 */
export function isLinkedWorktree(root) {
  const gitDir = git(root, ["rev-parse", "--absolute-git-dir"]).replaceAll("\\", "/").toLowerCase();
  return gitDir !== commonGitDir(root).toLowerCase();
}

/**
 * Worktrees vinculados al repositorio, incluido el principal.
 *
 * `--porcelain` es el único formato estable: la salida legible alinea columnas
 * y rompe en cuanto una ruta lleva espacios, que en Windows es lo normal.
 */
export function worktrees(root) {
  const output = git(root, ["worktree", "list", "--porcelain"], { optional: true }) ?? "";
  const entries = [];
  let current = null;
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      current = { path: line.slice("worktree ".length).replaceAll("\\", "/"), commit_sha: null, detached: false, branch: null };
      entries.push(current);
    } else if (!current) continue;
    else if (line.startsWith("HEAD ")) current.commit_sha = line.slice("HEAD ".length);
    else if (line === "detached") current.detached = true;
    else if (line.startsWith("branch ")) current.branch = line.slice("branch ".length);
  }
  return entries;
}

export function addWorktree(root, path, commit) {
  git(root, ["worktree", "add", "--detach", path, commit]);
}

export function removeWorktree(root, path, { force = false } = {}) {
  git(root, ["worktree", "remove", ...(force ? ["--force"] : []), path]);
  git(root, ["worktree", "prune"], { optional: true });
}
