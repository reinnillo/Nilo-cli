import { execFile, execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { infrastructureError } from "#core/error-class";
import { scopedPeek, scopedRead } from "#core/read-scope";
import { p, t } from "#core/texts";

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
    throw new Error(t(p`NILO_REPOSITORY_ROOT_REQUIRED: ${root} no es la raíz de su repositorio Git: está en ${prefix} `,
      p`dentro de ${toplevel}. Nilo mide candidato, alcance y evidencia con rutas relativas a la raíz del `,
      "repositorio, y desde un subdirectorio contaría los cambios de todo el repositorio. Prepara para Nilo ",
      p`${toplevel}, haz de ${root} su propio repositorio (git init), o mídelo sin git con nilo scm:use none.`));
  }
  repositoryRoots.add(key);
}

/**
 * Una raíz de repositorio que ya se sabe (N1, 1.0.24): un directorio con `.git`
 * que encontró el recorrido de la topología es la raíz de su repo, así que no
 * se lanza `rev-parse` para comprobarlo.
 */
export function knownRepositoryRoot(root) {
  repositoryRoots.add(String(root));
}

export function git(root, args, { optional = false } = {}) {
  assertRepositoryRoot(root);
  try {
    return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true }).trimEnd();
  } catch (error) {
    if (optional) return null;
    const detail = error?.stderr?.toString().trim() || error.message;
    throw infrastructureError(t`git ${args.join(" ")} fallo: ${detail}`);
  }
}

/**
 * `git` sin bloquear (N1 y N3, 1.0.24): lo que se pregunta a varios repos a la
 * vez. Mismo contrato que `git`: la salida sin el final en blanco, null si es
 * opcional y falla, o el error con lo que dijo git.
 */
export async function gitAsync(root, args, { optional = false } = {}) {
  assertRepositoryRoot(root);
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      if (!error) resolve(stdout.trimEnd());
      else if (optional) resolve(null);
      else reject(infrastructureError(t`git ${args.join(" ")} fallo: ${String(stderr ?? "").trim() || error.message}`));
    });
  });
}

/**
 * Un comando de git cuyo fallo es un resultado, no una excepción: su código y su
 * salida entera, que es lo que dice un hook que lo rechaza.
 */
export function gitResult(root, args) {
  assertRepositoryRoot(root);
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  return { exit_code: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr || result.error?.message || "" };
}

/** `gitResult` sin bloquear (M1, 1.8.0): lo que se le pide a cada repo de una instalación. Mismo contrato. */
export async function gitResultAsync(root, args) {
  assertRepositoryRoot(root);
  return new Promise((resolve) => {
    execFile("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      const exit_code = !error ? 0 : typeof error.code === "number" ? error.code : 1;
      resolve({ exit_code, stdout: stdout ?? "", stderr: stderr || (typeof error?.code === "number" ? "" : error?.message) || "" });
    });
  });
}

/**
 * Los campos de una salida `-z` de git (G1, 1.0.24). Sin `-z`, git cita una
 * ruta con tildes, comillas, tabuladores o barras (`core.quotePath`, activo por
 * defecto) y Nilo la tomaba literal: `src/a/canción.js` llegaba como
 * `"src/a/canci\303\263n.js"` y ninguna reserva la cubría. Con `-z` cada ruta
 * llega tal cual, con `/`, terminada en NUL.
 */
function nulFields(output) {
  return (output ?? "").split("\0").filter(Boolean);
}

/** Una lista de rutas de git, enteras: `args` es el comando (`ls-files …`, `diff --name-only …`) sin `-z`. */
export async function gitPaths(root, args, { optional = false } = {}) {
  return nulFields(await gitAsync(root, [args[0], "-z", ...args.slice(1)], { optional }));
}

/**
 * Las entradas de `git status --porcelain=v1 -z`: `{ status, path }`, con la
 * ruta nueva de un renombrado o una copia (su origen viene detrás y no es del
 * árbol), y la rama si se pidió con `-b`. El único lector de esa salida.
 */
export function porcelainEntries(output) {
  const fields = nulFields(output);
  const branch = fields[0]?.startsWith("## ") ? fields.shift().slice(3) : null;
  const entries = [];
  for (let index = 0; index < fields.length; index += 1) {
    const status = fields[index].slice(0, 2);
    entries.push({ status, path: fields[index].slice(3) });
    if (/[RC]/.test(status)) index += 1;
  }
  return { branch, entries };
}

export async function candidate(root, head = "HEAD") {
  const commit = await gitAsync(root, ["rev-parse", "--verify", head]);
  const tree = await gitAsync(root, ["rev-parse", `${commit}^{tree}`]);
  return { commit_sha: commit, tree_sha: tree };
}

/** `[{ status, path }]` entre dos revisiones; de un renombrado o una copia, la ruta nueva. */
export async function changedPaths(root, base, head = "HEAD") {
  const fields = await gitPaths(root, ["diff", "--name-status", "--find-renames", base, head]);
  const changes = [];
  for (let index = 0; index < fields.length; index += 1) {
    const status = fields[index];
    if (/^[RC]/.test(status)) index += 1;
    index += 1;
    changes.push({ status, path: fields[index] });
  }
  return changes;
}

export function isClean(root) {
  return git(root, ["status", "--porcelain"]) === "";
}

/**
 * Rutas sucias del arbol, fichero a fichero, en un solo proceso (N1, 1.0.24):
 * lo trackeado que cambió (de un renombrado, la ruta nueva) y lo nuevo sin
 * trackear. `-uall` enumera un directorio nuevo fichero a fichero en vez de
 * colapsarlo en su prefijo (`docs/`), que no se puede contrastar contra un
 * write-set ni revertir; un repo anidado sí sale como su directorio. Es
 * asíncrono: los repos de una instalación se leen a la vez.
 */
export async function workingTreePaths(root) {
  return [...(await repositoryStatus(root)).paths];
}

/** Lo mismo con la revisión de HEAD (null sin historia), en el mismo proceso: `{ head, paths }`. */
export async function workingTree(root) {
  const { head, paths } = await repositoryStatus(root);
  return { head, paths: [...paths] };
}

/** Antes de la ruta de una entrada de `status --porcelain=v2`, tantos campos separados por espacio. */
const V2_FIELDS = { 1: 8, 2: 9, u: 10, "?": 1 };

/**
 * El estado de un repo en un proceso (N5, 1.0.24): `{ head, paths }`, lo sucio
 * fichero a fichero y la revisión de HEAD (`# branch.oid`; null sin historia).
 * En un ámbito de lectura se lee una vez por repo, y `headOf` toma de ahí la
 * cabeza: el hook Stop decidía con un `git status` por repo y medía su progreso
 * con otro proceso por repo, y en Windows crear un proceso bloquea.
 */
function repositoryStatus(root) {
  return scopedRead(`status:${root}`, async () => {
    const fields = nulFields(await gitAsync(root, ["status", "--porcelain=v2", "--branch", "-z", "-uall"]));
    let head = null;
    const paths = [];
    for (let index = 0; index < fields.length; index += 1) {
      const field = fields[index];
      if (field.startsWith("# branch.oid ")) head = field.slice("# branch.oid ".length) === "(initial)" ? null : field.slice("# branch.oid ".length);
      const count = V2_FIELDS[field[0]];
      if (!count || field.startsWith("# ")) continue;
      let at = 0;
      for (let seen = 0; seen < count; seen += 1) at = field.indexOf(" ", at) + 1;
      paths.push(field.slice(at));
      // Un renombrado o una copia lleva detrás su origen, que no es del árbol.
      if (field[0] === "2") index += 1;
    }
    return { head, paths: [...new Set(paths)] };
  });
}

/**
 * La revisión de HEAD, o null sin historia ni repositorio. Si el estado del repo
 * ya se leyó en el ámbito de la operación, de ahí; si no, `rev-parse`.
 */
export async function headOf(root) {
  const known = await scopedPeek(`status:${root}`)?.catch(() => null);
  if (known) return known.head;
  return (await gitAsync(root, ["rev-parse", "--verify", "--quiet", "HEAD"], { optional: true })) || null;
}

/**
 * Hash del contenido que el arbol tiene AHORA en esa ruta, o `null` si no
 * existe. Es lo que permite distinguir "este fichero ya estaba sucio y sigue
 * igual" de "alguien lo ha vuelto a tocar".
 */
export function hashWorkingFile(root, path) {
  return git(root, ["hash-object", "--", path], { optional: true });
}

/** Lo que `revision` guarda bajo `prefix` ("" todo): cada ruta, relativa a `root`, con la identidad de su contenido. Vacío si no guarda nada ahí o no la conoce. */
export function filesUnder(root, revision, prefix = "") {
  assertRepositoryRoot(root);
  const listed = spawnSync("git", ["ls-tree", "-r", "-z", revision, ...(prefix ? ["--", `${prefix}/`] : [])],
    { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  if (listed.error?.code === "ENOBUFS") throw infrastructureError(t`git ls-tree en ${root} devolvió más de lo que se puede leer`);
  return new Map(nulFields(listed.status === 0 ? listed.stdout : "").map((line) => {
    const tab = line.indexOf("\t");
    const [, type, id] = line.slice(0, tab).split(" ");
    return type === "blob" ? [line.slice(tab + 1), id] : null;
  }).filter(Boolean));
}

/**
 * Lo que `revision` guarda bajo `prefix` y el disco tiene distinto o ya no tiene, relativo a `root`. Con un índice aparte: el del
 * repositorio puede haber soltado ya esa carpeta (RN1, 1.8.2). Compara git, con sus filtros y sus enlaces, como siempre.
 */
export async function changedUnder(root, revision, prefix) {
  assertRepositoryRoot(root);
  const directory = await mkdtemp(join(tmpdir(), "nilo-index-"));
  const run = (args) => new Promise((resolve, reject) => {
    execFile("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, windowsHide: true, env: { ...process.env, GIT_INDEX_FILE: join(directory, "index") } },
      (error, stdout, stderr) => (error ? reject(infrastructureError(t`git ${args.join(" ")} fallo: ${String(stderr ?? "").trim() || error.message}`)) : resolve(stdout)));
  });
  try {
    await run(["read-tree", `--prefix=${prefix}/`, `${revision}:${prefix}`]);
    return nulFields(await run(["-c", "diff.autoRefreshIndex=true", "diff", "--name-only", "--no-renames", "-z"]));
  } finally { await rm(directory, { recursive: true, force: true }); }
}

/**
 * True when `ancestor` is reachable from `descendant` (or is the same commit).
 * Returns false when either revision is unknown to this repository, which is
 * the honest answer after a rebase or a squash rewrites the recorded commit.
 */
export async function isAncestor(root, ancestor, descendant) {
  if (typeof ancestor !== "string" || !ancestor) return false;
  return (await gitResultAsync(root, ["merge-base", "--is-ancestor", ancestor, descendant])).exit_code === 0;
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
