import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { canonicalJson, sha256 } from "#core/json";
import { withLock } from "#core/lock";
import { REPO_MARKERS, SKIP_DIRECTORIES } from "#core/project-boundary";

/**
 * Instantáneas de Nilo (S2, 12.1.0): el control de versiones de un proyecto sin
 * git (`scm.provider: none`). Dan lo que git daba al flujo:
 *
 * - una **cabeza** (`.Nilo/scm/HEAD`): el estado congelado contra el que se
 *   mide lo que está sin congelar;
 * - una **historia**: cada instantánea nombra a su padre, así que se sabe si una
 *   es ancestro de otra;
 * - el **acto de congelar** (`commit`): la cabeza nueva es la anterior con unas
 *   rutas como están ahora, y sólo ellas, como `git commit --only`.
 *
 * Una instantánea es un manifiesto `{ ruta: sha256 }` con su padre y su mensaje,
 * y su id es el sha256 de ese cuerpo; `tree` es el sha256 del manifiesto. El
 * contenido sólo se guarda (`objects/`) de lo que se congela: la base de un
 * proyecto entero serían sus hashes, no una copia de él.
 *
 * Se mide lo que hay bajo la raíz salvo `SKIP_DIRECTORIES` y los repos anidados:
 * uno con su git lo mide su proveedor (`#core/scm`, U2 de 16.0.0), y uno con su
 * Nilo es otra instalación.
 */

const SCHEMA_VERSION = "1.0.0";
const SNAPSHOT_ID = /^[0-9a-f]{64}$/;
const SHORT_ID = /^[0-9a-f]{7,64}$/;
// Un fichero escrito en el mismo instante en que se mide puede cambiar sin que
// cambien su tamaño ni su fecha: su hash no se recuerda hasta que se asiente.
const SETTLED_MS = 2000;

export function snapshotPaths(root) {
  const directory = join(root, ".Nilo", "scm");
  return { directory, head: join(directory, "HEAD"), snapshots: join(directory, "snapshots"),
    objects: join(directory, "objects"), index: join(directory, "index.json") };
}

function writeAtomic(path, content) {
  mkdirSync(join(path, ".."), { recursive: true });
  const temporary = `${path}.nilo-${randomUUID()}.tmp`;
  writeFileSync(temporary, content);
  renameSync(temporary, path);
}

const readJsonOrNull = (path) => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null);

/** ¿Es `path` (relativa, con `/`) algo que una instantánea no mide? */
export function excludedFromSnapshot(root, path) {
  const segments = path.split("/");
  if (segments.slice(0, -1).some((segment) => SKIP_DIRECTORIES.has(segment))) return true;
  for (let depth = 1; depth < segments.length; depth += 1) {
    const directory = join(root, ...segments.slice(0, depth));
    if (REPO_MARKERS.some((marker) => existsSync(join(directory, marker)))) return true;
  }
  return false;
}

/** Los ficheros que mide una instantánea, relativos a la raíz y ordenados. */
function projectFiles(root) {
  const found = [];
  const queue = [""];
  while (queue.length) {
    const current = queue.shift();
    for (const entry of readdirSync(current ? join(root, current) : root, { withFileTypes: true })) {
      const path = current ? `${current}/${entry.name}` : entry.name;
      if (entry.isFile()) found.push(path);
      else if (entry.isDirectory() && !SKIP_DIRECTORIES.has(entry.name)
        && !REPO_MARKERS.some((marker) => existsSync(join(root, path, marker)))) queue.push(path);
    }
  }
  return found.sort();
}

/**
 * El sha256 de cada fichero que hay ahora. Un fichero cuyo tamaño y fecha no
 * cambiaron desde la última medida no se relee: recorrer el proyecto cuesta un
 * `stat` por fichero, como `git status` con su índice.
 */
export function workingManifest(root) {
  const { index } = snapshotPaths(root);
  const cache = readJsonOrNull(index) ?? {};
  const next = {};
  const files = {};
  const now = Date.now();
  for (const path of projectFiles(root)) {
    const stat = statSync(join(root, path));
    const cached = cache[path];
    const digest = cached && cached[0] === stat.size && cached[1] === stat.mtimeMs
      ? cached[2] : sha256(readFileSync(join(root, path)));
    files[path] = digest;
    if (now - stat.mtimeMs > SETTLED_MS) next[path] = [stat.size, stat.mtimeMs, digest];
  }
  if (canonicalJson(next) !== canonicalJson(cache) && existsSync(snapshotPaths(root).directory)) writeAtomic(index, `${JSON.stringify(next)}\n`);
  return files;
}

/** El sha256 de lo que hay ahora en `path`, o null si no existe. */
export function workingHash(root, path) {
  const file = join(root, path);
  return existsSync(file) && statSync(file).isFile() ? sha256(readFileSync(file)) : null;
}

export function headId(root) {
  const { head } = snapshotPaths(root);
  return existsSync(head) ? readFileSync(head, "utf8").trim() || null : null;
}

function readSnapshot(root, id) {
  return readJsonOrNull(join(snapshotPaths(root).snapshots, `${id}.json`));
}

/**
 * La instantánea que nombra `revision`: `HEAD`, su id o un prefijo único de al
 * menos siete caracteres. null si no hay ninguna.
 */
export function resolveSnapshot(root, revision) {
  if (revision === "HEAD") {
    const id = headId(root);
    return id ? readSnapshot(root, id) : null;
  }
  if (typeof revision !== "string" || !SHORT_ID.test(revision)) return null;
  if (SNAPSHOT_ID.test(revision)) return readSnapshot(root, revision);
  const { snapshots } = snapshotPaths(root);
  const matches = existsSync(snapshots) ? readdirSync(snapshots).filter((name) => name.startsWith(revision) && name.endsWith(".json")) : [];
  return matches.length === 1 ? readSnapshot(root, matches[0].slice(0, -5)) : null;
}

/** Las rutas que difieren entre dos manifiestos, con el estado que git les daría. */
export function manifestChanges(before, after) {
  const paths = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  return paths.filter((path) => before[path] !== after[path])
    .map((path) => ({ status: !(path in before) ? "A" : !(path in after) ? "D" : "M", path }));
}

/** Una instantánea nueva, sin escribir: su id es el sha256 de su cuerpo. */
function buildSnapshot({ parent, message, files }) {
  const body = { schema_version: SCHEMA_VERSION, parent, message, created_at: new Date().toISOString(), files };
  return { id: sha256(body), tree: sha256(files), ...body };
}

/** Los ficheros que la guardan y la hacen cabeza, relativos a la raíz. */
export function snapshotRecords(snapshot) {
  return [{ path: `.Nilo/scm/snapshots/${snapshot.id}.json`, content: `${JSON.stringify(snapshot, null, 2)}\n` },
    { path: ".Nilo/scm/HEAD", content: `${snapshot.id}\n` }];
}

/** Escribe una instantánea y la hace cabeza. */
function writeSnapshot(root, snapshot) {
  for (const record of snapshotRecords(snapshot)) writeAtomic(join(root, record.path), record.content);
  return snapshot;
}

/**
 * La base de un proyecto sin git, sin escribirla: lo que hay ahora, menos
 * `pending` (rutas cuyo estado anterior no se conoce, como lo que una unit en
 * marcha escribió sin que nadie lo midiera), que así cuenta como cambio. No
 * guarda contenido. `upgrade` la planifica y la escribe con sus copias.
 */
export function baseSnapshot(root, { message = "base", pending = () => false } = {}) {
  const files = Object.fromEntries(Object.entries(workingManifest(root)).filter(([path]) => !pending(path)));
  return buildSnapshot({ parent: null, message, files });
}

/** Escribe la base si el proyecto no tiene cabeza; si la tiene, la devuelve. */
export async function createBaseSnapshot(root, options = {}) {
  const paths = snapshotPaths(root);
  mkdirSync(paths.directory, { recursive: true });
  return withLock(paths.directory, "scm", async () => {
    if (headId(root)) return readSnapshot(root, headId(root));
    return writeSnapshot(root, baseSnapshot(root, options));
  });
}

/**
 * Congela `paths` tal como están: la cabeza nueva es la anterior con esas rutas
 * actualizadas (o quitadas, si ya no existen). Su contenido queda en `objects/`.
 */
export async function commitSnapshot(root, paths, message) {
  const excluded = paths.filter((path) => excludedFromSnapshot(root, path));
  if (excluded.length) {
    throw new Error(`SCM-PATH-EXCLUDED: ${excluded.join(", ")} no se mide${excluded.length > 1 ? "n" : ""} en las instantáneas `
      + "(directorio generado, de dependencias o de otro repositorio) y no se puede congelar");
  }
  const scm = snapshotPaths(root);
  mkdirSync(scm.directory, { recursive: true });
  return withLock(scm.directory, "scm", async () => {
    const parent = headId(root);
    const files = { ...(parent ? readSnapshot(root, parent).files : {}) };
    for (const path of paths) {
      const file = join(root, path);
      if (!existsSync(file)) { delete files[path]; continue; }
      const bytes = readFileSync(file);
      const digest = sha256(bytes);
      const object = join(scm.objects, digest);
      if (!existsSync(object)) writeAtomic(object, bytes);
      files[path] = digest;
    }
    return writeSnapshot(root, buildSnapshot({ parent, message, files }));
  });
}

/** El contenido de `path` en una instantánea, si Nilo lo guardó o si el fichero sigue igual. */
export function snapshotBlob(root, snapshot, path) {
  const digest = snapshot?.files?.[path];
  if (!digest) return null;
  const object = join(snapshotPaths(root).objects, digest);
  if (existsSync(object)) return readFileSync(object);
  const file = join(root, path);
  if (!existsSync(file)) return null;
  const bytes = readFileSync(file);
  return sha256(bytes) === digest ? bytes : null;
}

/** De `to` hacia atrás hasta `from` (excluida): las instantáneas entre ambas, la más nueva primero. */
export function snapshotLineage(root, to, { until = null } = {}) {
  const lineage = [];
  let current = to;
  while (current && current.id !== until) {
    lineage.push(current);
    current = current.parent ? readSnapshot(root, current.parent) : null;
  }
  return { lineage, reached: until === null ? true : Boolean(current) };
}
