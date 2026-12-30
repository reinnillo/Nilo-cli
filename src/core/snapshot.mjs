import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { canonicalJson, sha256 } from "#core/json";
import { withLock } from "#core/lock";
import { REPO_MARKERS, SKIP_DIRECTORIES, projectTree } from "#core/project-boundary";
import { either, p, t } from "#core/texts";
import { coveredContent, credentialExample, credentialFile, exampleWithKey, keyContent } from "#core/untrusted-text";
import { assertStoreIntegrity, storeWrite } from "#core/store-journal";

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
 * Nilo es otra instalación. Lo que no se puede leer, tampoco (`projectTree`).
 */

const SCHEMA_VERSION = "1.0.0";
const SNAPSHOT_ID = /^[0-9a-f]{64}$/;
const SHORT_ID = /^[0-9a-f]{7,64}$/;
// Un fichero escrito en el mismo instante en que se mide puede cambiar sin que
// cambien su tamaño ni su fecha: su hash no se recuerda hasta que se asiente.
const SETTLED_MS = 2000;

/**
 * El almacén de instantáneas como almacén con diario (I2, 21.1.0, #95): `HEAD` y
 * `snapshots/` sólo cambian con `scm:commit`, `scm:use` y `upgrade`, y cada
 * escritura deja su línea en `.Nilo/scm/journal/scm.jsonl`. Lo que difiere se
 * cambió por fuera de la CLI (Edit, Bash u otro proceso) y se rechaza antes de
 * congelar, montar o medir un candidato (`SCM-STORE-OUT-OF-BAND`). La comparación
 * es la de todo almacén (`#core/store-journal`), la misma del de trabajo. Los objetos no van al
 * diario: su nombre es el sha256 de su contenido y se verifican al leerlos. El
 * índice (`index.json`) es una caché de medidas, no estado.
 */
const SNAPSHOT_FILE = /^(?:HEAD|snapshots\/[0-9a-f]{64}\.json)$/;
export const SCM_STORE = Object.freeze({
  directory: "scm",
  areas: Object.freeze([".Nilo/scm/"]),
  filePattern: SNAPSHOT_FILE,
  files: async (base) => {
    const found = existsSync(join(base, "HEAD")) ? ["HEAD"] : [];
    const folder = join(base, "snapshots");
    if (existsSync(folder)) for (const name of (await readdir(folder)).filter((entry) => entry.endsWith(".json"))) found.push(`snapshots/${name}`);
    return found;
  },
  journalOf: () => "scm",
  // Sin git, Nilo no guarda otra copia de su propio almacén.
  restore: (root, path) => t`sin git, Nilo no guarda otra copia de ${path}: restáuralo desde una copia de .Nilo/scm`,
  errorCode: "SCM-STORE-OUT-OF-BAND",
  eventCode: "SCM-STORE-EVENT",
  label: t("el almacén de instantáneas (.Nilo/scm)"),
  commands: t("nilo scm:commit o nilo scm:use"),
  create: t("congela lo que haga falta con nilo scm:commit"),
});

/** Falla si `HEAD` o una instantánea no es lo que escribió la CLI. Sin instantáneas ni diario no hay nada que comparar. */
export const assertSnapshotStore = (root) => assertStoreIntegrity(root, { store: SCM_STORE });

/** El error de un fichero del almacén que no es lo que nombra: cambió por fuera de la CLI. */
function tampered(path, detail) {
  return new Error(t(p`SCM-STORE-OUT-OF-BAND: ${path} ${detail}: cambió fuera de los comandos de Nilo (${SCM_STORE.commands}). `,
    "Restáuralo desde una copia; sin git, Nilo no guarda otra."));
}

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

/** La regla que ve una clave en el ejemplo `path` tal como está ahora, o null si no es un ejemplo o está limpio. */
function keyInExample(root, path) {
  const file = join(root, path);
  return credentialExample(path) && existsSync(file) && statSync(file).isFile() ? exampleWithKey(path, readFileSync(file, "utf8")) : null;
}

/**
 * ¿Es `path` entorno y no contenido (#93, 21.1.0)? Sin git no hay un `.gitignore` que diga que `.env` o una clave privada lo
 * son: lo dice `credentialFile`. No se mide, no se congela y el árbol del bloque lo copia como copia lo instalado. `digest`
 * es lo que una instantánea guarda de él: decide si el fichero ya no está.
 */
const privateFile = (root, path, digest = null) => credentialFile(path, () => keyContent(root, path)
  ?? (digest && !existsSync(join(root, path)) ? keyContent(snapshotPaths(root).objects, digest) : null));

/** Los ejemplos que no se guardan porque llevan dentro lo que parece una clave: `[{ path, rule }]`. */
export function examplesWithKey(root) {
  return projectTree(root, { stopAt: REPO_MARKERS }).files.map((path) => ({ path, rule: keyInExample(root, path) })).filter((entry) => entry.rule);
}

/**
 * El límite de lo que mide una instantánea, tal como está ahora: una función que
 * dice si `path` (relativa, con `/`) queda fuera; `digest`, lo que se guardó de él.
 * Recuerda qué directorio es un repo durante su vida, así que filtrar los ficheros
 * de una instantánea cuesta un `stat` por directorio, no por fichero.
 */
export function snapshotBoundary(root) {
  const repositories = new Map();
  const isRepository = (directory) => {
    if (!repositories.has(directory)) repositories.set(directory, REPO_MARKERS.some((marker) => existsSync(join(root, directory, marker))));
    return repositories.get(directory);
  };
  return (path, digest) => {
    const segments = path.split("/");
    if (segments.slice(0, -1).some((segment) => SKIP_DIRECTORIES.has(segment)) || privateFile(root, path, digest)) return true;
    for (let depth = 1; depth < segments.length; depth += 1) if (isRepository(segments.slice(0, depth).join("/"))) return true;
    return false;
  };
}

/** ¿Es `path` (relativa, con `/`) algo que una instantánea no mide? */
export function excludedFromSnapshot(root, path, digest) {
  return snapshotBoundary(root)(path, digest);
}

/**
 * Los ficheros de `snapshot` vistos desde el límite de ahora (#93, 21.1.0): el
 * único camino a `snapshot.files`. Una carpeta que pasó a ser repo, o que se
 * volvió entorno, después de guardarse la instantánea ya no es de la raíz: sus
 * rutas no se montan, no se comparan ni se heredan al congelar, y la próxima
 * instantánea ya no las lleva. Lo guardado no se reescribe: el id y el `tree`
 * de una instantánea son los suyos.
 */
export function snapshotFiles(root, snapshot) {
  const excluded = snapshotBoundary(root);
  return Object.fromEntries(Object.entries(snapshot?.files ?? {}).filter(([path, digest]) => !excluded(path, digest)));
}

/** Lo que `snapshot` guardaba de una carpeta que ahora es otro repo (RN1, 1.8.2): ya no es de la raíz, pero es el «antes» de ese repo. */
export function snapshotFilesUnder(snapshot, prefix) {
  return new Map(Object.entries(snapshot?.files ?? {}).filter(([path]) => path.startsWith(`${prefix}/`)));
}

/** El sha256 de `path` en `snapshot` visto desde el límite de ahora, o null. */
export function snapshotDigest(root, snapshot, path) {
  const digest = snapshot?.files?.[path];
  return digest && !excludedFromSnapshot(root, path, digest) ? digest : null;
}

/** Los ficheros que mide una instantánea, relativos a la raíz y ordenados. */
function projectFiles(root) {
  return projectTree(root, { stopAt: REPO_MARKERS }).files.filter((path) => !privateFile(root, path));
}

/**
 * Lo instalado que una instantánea no mide: los directorios de dependencias,
 * builds y cachés, y los ficheros de credenciales. Es lo que con git sería lo
 * ignorado: el árbol del bloque lo enlaza o lo copia. También los ejemplos que aún
 * no guardó nadie: hasta 1.8.1 eran credenciales, y sus pruebas contaban con ellos.
 */
export function snapshotEnvironment(root) {
  const tree = projectTree(root, { stopAt: REPO_MARKERS });
  const saved = resolveSnapshot(root, "HEAD")?.files ?? {};
  return [...tree.skipped, ...tree.files.filter((path) => privateFile(root, path) || (credentialExample(path) && !(path in saved)))].sort();
}

/**
 * El sha256 de cada fichero que hay ahora. Un fichero cuyo tamaño y fecha no
 * cambiaron desde la última medida no se relee: recorrer el proyecto cuesta un
 * `stat` por fichero, como `git status` con su índice.
 *
 * Leer no escribe (RD2, 1.6.0): hasta 1.5.0 reescribía su caché de fechas en
 * cada medida, también dentro de la decisión de `next`, que sólo debía leer.
 * Guardarla es un efecto que pide quien mide para quedarse con la medida
 * (`persist`: el cierre del turno).
 */
export function workingManifest(root, { persist = false } = {}) {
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
  if (persist && canonicalJson(next) !== canonicalJson(cache) && existsSync(snapshotPaths(root).directory)) writeAtomic(index, `${JSON.stringify(next)}\n`);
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

/**
 * La instantánea `id`, verificada contra su nombre: su id es el sha256 de su
 * cuerpo y su `tree` el de su manifiesto. Una editada sin recomputarlos se
 * rechaza al leerla; una reescrita con ids nuevos es un fichero que el diario no
 * tiene (`assertSnapshotStore`).
 */
function readSnapshot(root, id) {
  const found = readJsonOrNull(join(snapshotPaths(root).snapshots, `${id}.json`));
  if (!found) return null;
  const { id: declared, tree, ...body } = found;
  if (declared !== id || sha256(body) !== id || sha256(body.files ?? {}) !== tree) {
    throw tampered(`.Nilo/scm/snapshots/${id}.json`, t("no es la instantánea que nombra (su id o su tree no son el sha256 de su contenido)"));
  }
  return found;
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

/** Escribe una instantánea y la hace cabeza, cada fichero con su línea en el diario del almacén. */
async function writeSnapshot(root, snapshot, event) {
  const prefix = `.Nilo/${SCM_STORE.directory}/`;
  for (const record of snapshotRecords(snapshot)) {
    const path = record.path.slice(prefix.length);
    // Quien congela ya comprobó el almacén entero bajo su candado.
    await storeWrite(root, [path], { event }, () => { writeAtomic(join(root, record.path), record.content); return { [path]: sha256(record.content) }; }, SCM_STORE, { checked: false });
  }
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
    await assertSnapshotStore(root);
    if (headId(root)) return readSnapshot(root, headId(root));
    return writeSnapshot(root, baseSnapshot(root, options), "scm:base");
  });
}

/** El rechazo de guardar lo que está tapado (SE1, 1.8.5): lo que se ve en su sitio no es el fichero. */
export const coveredPath = (paths) => new Error(t(p`SCM-PATH-COVERED: ${paths.join(", ")} ${either(paths.length > 1, "están tapados", "está tapado")} porque `,
  "Nilo no enseña las claves en el chat: lo que se ve aquí no es su contenido, y guardarlo lo cambiaría por él; quítalo de las rutas a congelar"));

/** De `paths`, las que ahora mismo están tapadas. */
export const coveredPaths = (root, paths) => paths.filter((path) => { const bytes = keyContent(root, path); return bytes && coveredContent(bytes); });

/**
 * Congela `paths` tal como están: la cabeza nueva es la anterior con esas rutas
 * actualizadas (o quitadas, si ya no existen). Su contenido queda en `objects/`.
 */
export async function commitSnapshot(root, paths, message) {
  const boundary = snapshotBoundary(root);
  const saved = resolveSnapshot(root, "HEAD")?.files ?? {};
  const excluded = paths.filter((path) => boundary(path, saved[path]));
  if (excluded.length) {
    const examples = excluded.filter((path) => keyInExample(root, path));
    const credentials = excluded.filter((path) => !examples.includes(path) && privateFile(root, path, saved[path]));
    const others = excluded.filter((path) => !credentials.includes(path) && !examples.includes(path));
    throw new Error(`SCM-PATH-EXCLUDED: ${[
      credentials.length && t(p`${credentials.join(", ")} ${either(credentials.length > 1, "son ficheros", "es un fichero")} de credenciales: es entorno de la máquina, no `,
        "contenido, y sin git Nilo no lo mide ni lo guarda (como git no versiona lo que ignora); quítalo de las rutas a congelar"),
      examples.length && t`${examples.join(", ")} ${either(examples.length > 1, "son ejemplos y llevan", "es un ejemplo y lleva")} dentro lo que parece una clave, y así no se guarda: deja vacío ese valor`,
      others.length && t(p`${others.join(", ")} ${either(others.length > 1, "no se miden", "no se mide")} en las instantáneas (directorio generado, de dependencias o de otro `,
        "repositorio) y no se puede congelar"),
    ].filter(Boolean).join("; ")}`);
  }
  const scm = snapshotPaths(root);
  mkdirSync(scm.directory, { recursive: true });
  return withLock(scm.directory, "scm", async () => {
    // La cabeza nueva hereda de la de ahora: una cambiada por fuera quedaría adoptada como padre.
    await assertSnapshotStore(root);
    const parent = headId(root);
    const files = parent ? snapshotFiles(root, readSnapshot(root, parent)) : {};
    for (const path of paths) {
      const file = join(root, path);
      if (!existsSync(file)) { delete files[path]; continue; }
      const bytes = readFileSync(file);
      if (coveredContent(bytes)) throw coveredPath([path]);
      const digest = sha256(bytes);
      const object = join(scm.objects, digest);
      if (!existsSync(object)) writeAtomic(object, bytes);
      files[path] = digest;
    }
    return writeSnapshot(root, buildSnapshot({ parent, message, files }), "scm:commit");
  });
}

/**
 * Guarda el contenido de ahora de `paths` antes de que Nilo los reescriba. La base sólo tiene su hash: sin esta copia, las
 * instantáneas que ya los nombran (la cabeza, o la base de una unit en marcha) no se podrían volver a montar.
 */
export function keepContent(root, paths) {
  const { directory, objects } = snapshotPaths(root);
  if (!existsSync(directory)) return;
  for (const path of paths) {
    const file = join(root, path);
    if (!existsSync(file) || excludedFromSnapshot(root, path)) continue;
    const bytes = readFileSync(file);
    if (coveredContent(bytes)) continue;
    const object = join(objects, sha256(bytes));
    if (!existsSync(object)) writeAtomic(object, bytes);
  }
}

/** El contenido de `path` en una instantánea, si Nilo lo guardó o si el fichero sigue igual. */
export function snapshotBlob(root, snapshot, path) {
  return storedContent(root, path, snapshotDigest(root, snapshot, path));
}

/**
 * El contenido con sha256 `digest` de `path`: su objeto, o el fichero si sigue
 * igual. null si no hay ninguno. Un objeto que no es el contenido que nombra se
 * rechaza (I2, 21.1.0): devolverlo montaría un árbol que nadie congeló.
 */
export function storedContent(root, path, digest) {
  if (!digest) return null;
  const object = join(snapshotPaths(root).objects, digest);
  if (existsSync(object)) {
    const bytes = readFileSync(object);
    if (sha256(bytes) !== digest) throw tampered(`.Nilo/scm/objects/${digest}`, t`no es el contenido de ${path} que nombra`);
    return bytes;
  }
  const file = join(root, path);
  if (!existsSync(file)) return null;
  const bytes = readFileSync(file);
  return sha256(bytes) === digest ? bytes : null;
}

/**
 * Los objetos guardados que sólo guardan credenciales: antes de 21.1.0 congelar `.env` lo copiaba a `objects/` (#93), y
 * antes de 1.8.5, un `.key` o un `.pem` (SE1). Decide lo que guardó cada uno, no lo que haya ahora. Uno que también guarda
 * una ruta que no es de credenciales es contenido compartido y no está. `{ digest, paths }`.
 */
export function credentialOnlyObjects(root) {
  const { snapshots, objects } = snapshotPaths(root);
  if (!existsSync(snapshots) || !existsSync(objects)) return [];
  const references = new Map();
  for (const name of readdirSync(snapshots).filter((entry) => entry.endsWith(".json"))) {
    for (const [path, digest] of Object.entries(readJsonOrNull(join(snapshots, name))?.files ?? {})) {
      if (!references.has(digest)) references.set(digest, new Set());
      references.get(digest).add(path);
    }
  }
  return readdirSync(objects).filter((digest) => references.has(digest) && [...references.get(digest)].every((path) => credentialFile(path, () => keyContent(objects, digest)))).sort()
    .map((digest) => ({ digest, paths: [...references.get(digest)].sort() }));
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
