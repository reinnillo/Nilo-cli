import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readJson, sha256, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths } from "#core/paths";
import { withLock } from "#core/lock";
import { t } from "#core/texts";
import { credentialFile, keyContent } from "#core/untrusted-text";
import { RETENTION_MS } from "#work/runtime-areas";

/**
 * Lo que reprobó un bloque, guardado (RF1, 1.6.1). Una entrega reprobada se
 * corrige en el árbol de trabajo y nunca se commitea: sólo existe entera en el
 * árbol aislado donde se juzgó, que se borra. Sin ella no se puede demostrar que
 * una comprobación nueva detecta ese defecto (`#quality/failure-checks`).
 *
 * Vive en `.Nilo/runtime/failures/`: un registro por bloque reprobado
 * (`F-<fecha>-<huella>.json`: la base, lo que cambió el bloque y los fallos de
 * cada unit) y el contenido por su sha256 en `objects/`, una vez aunque se
 * repita. No guarda los ficheros de credenciales ni los que pasan de 1 MB: los
 * nombra en `omitted`. Lo que pasa de 90 días se borra al guardar.
 */

const MAX_FILE_BYTES = 1024 * 1024;
const RECORD_NAME = /^F-[\w-]+\.json$/;

const failuresPath = (root) => harnessPaths(root).failures;
const objectPath = (root, digest) => join(failuresPath(root), "objects", digest);

/** El contenido de `paths` en el árbol del bloque antes de juzgarlo: lo que corren sus comandos puede cambiarlo. */
export async function captureCandidate(tree, paths) {
  const files = [];
  const omitted = [];
  for (const path of paths) {
    const info = await stat(join(tree, path)).catch((error) => { if (error.code === "ENOENT") return null; throw error; });
    // Borrarlo es parte de lo que reprobó.
    if (!info) { files.push({ path, sha256: null, bytes: null }); continue; }
    if (!info.isFile()) { omitted.push({ path, reason: "not-a-file" }); continue; }
    if (info.size > MAX_FILE_BYTES) { omitted.push({ path, reason: "too-large" }); continue; }
    const bytes = await readFile(join(tree, path));
    if (credentialFile(path, () => bytes)) { omitted.push({ path, reason: "credential" }); continue; }
    files.push({ path, sha256: sha256(bytes), bytes });
  }
  return { files, omitted };
}

/** Los registros guardados, del más antiguo al más nuevo. */
export async function listFailedCandidates(root) {
  const directory = failuresPath(root);
  if (!(await exists(directory))) return [];
  const names = (await readdir(directory)).filter((name) => RECORD_NAME.test(name)).sort();
  return Promise.all(names.map((name) => readJson(join(directory, name))));
}

/** El contenido guardado de un fichero de un registro: sus bytes, o null si la entrega lo borró. Falla si ya no es el que se guardó. */
export async function failedContent(root, { path, sha256: digest }) {
  if (digest === null) return null;
  const bytes = await readFile(objectPath(root, digest)).catch(() => null);
  if (!bytes || sha256(bytes) !== digest) throw new Error(t`FAILED-CANDIDATE-CORRUPT: el contenido guardado de ${path} falta o no es el que reprobó`);
  return bytes;
}

/**
 * Las claves que quedaron guardadas con una entrega reprobada antes de 1.8.5 (SE1): los objetos que sólo guardan claves y los
 * registros que los nombran, ya sin ellas.
 */
export async function failedCredentialCopies(root) {
  const records = await listFailedCandidates(root);
  const isKey = (file) => file.sha256 !== null && credentialFile(file.path, () => keyContent(join(failuresPath(root), "objects"), file.sha256));
  const held = records.map((record) => ({ record, keys: record.files.filter(isKey) })).filter(({ keys }) => keys.length);
  const content = new Set(records.flatMap((record) => record.files.filter((file) => !isKey(file)).map((file) => file.sha256)));
  const digests = [...new Set(held.flatMap(({ keys }) => keys.map((file) => file.sha256)))].filter((digest) => !content.has(digest)).sort();
  const stored = new Set(await readdir(join(failuresPath(root), "objects")).catch(() => []));
  const at = (name) => `.Nilo/runtime/failures/${name}`;
  return { paths: held.flatMap(({ keys }) => keys.map((file) => file.path)),
    objects: digests.filter((digest) => stored.has(digest)).map((digest) => ({ relative_path: at(`objects/${digest}`), path: objectPath(root, digest) })),
    records: held.map(({ record, keys }) => ({ relative_path: at(`${record.id}.json`), content: `${JSON.stringify({ ...record,
      files: record.files.filter((file) => !keys.includes(file)), omitted: [...record.omitted, ...keys.map(({ path }) => ({ path, reason: "credential" }))] }, null, 2)}\n` })) };
}

/** Borra los registros vencidos y el contenido que ya no nombra ninguno. */
async function prune(root, now) {
  const records = await listFailedCandidates(root);
  const expired = records.filter((record) => now - Date.parse(record.at) > RETENTION_MS);
  if (!expired.length) return;
  for (const record of expired) await rm(join(failuresPath(root), `${record.id}.json`), { force: true });
  const used = new Set(records.filter((record) => !expired.includes(record)).flatMap((record) => record.files.map((file) => file.sha256)));
  for (const digest of await readdir(join(failuresPath(root), "objects")).catch(() => [])) {
    if (!used.has(digest)) await rm(objectPath(root, digest), { force: true });
  }
}

/**
 * Guarda lo que reprobó el bloque: `captured` (de `captureCandidate`), la
 * revisión sobre la que se montó y, por unit reprobada, sus rutas y sus fallos.
 * Devuelve el registro.
 */
export async function storeFailedCandidate(root, { block, base, captured, units, at = new Date().toISOString() }) {
  return withLock(harnessPaths(root).locks, "failed-candidates", async () => {
    await mkdir(join(failuresPath(root), "objects"), { recursive: true });
    for (const file of captured.files) {
      if (file.bytes !== null && !(await exists(objectPath(root, file.sha256)))) await writeFile(objectPath(root, file.sha256), file.bytes);
    }
    const files = captured.files.map(({ path, sha256: digest }) => ({ path, sha256: digest }));
    const body = { schema_version: "1.0.0", at, block, base, files, omitted: captured.omitted, units };
    const record = { id: `F-${at.replace(/[^0-9]/g, "").slice(0, 17)}-${sha256(JSON.stringify(body)).slice(0, 8)}`, ...body };
    await writeJsonAtomic(join(failuresPath(root), `${record.id}.json`), record);
    await prune(root, Date.parse(at));
    return record;
  });
}

/** Las causas que sólo vio un auditor: ningún comando las detectó. */
const AUDITOR_CAUSES = Object.freeze(["criterion", "finding"]);
/** Units con un fallo así, sin revisar, a partir de las que se pide buscar lo que se repite (RF2, 1.6.1). */
export const REPEATED_FAILURE_UNITS = 5;

const reviewsPath = (root) => join(failuresPath(root), "reviews.json");

/** Lo que ya se revisó: `{ <fallo>: { outcome: "check" | "dismissed", … } }`. */
export async function failureReviews(root) {
  return (await exists(reviewsPath(root))) ? (await readJson(reviewsPath(root))).reviews : {};
}

/** Marca `failures` como revisados; olvida los de registros que ya se borraron. */
export async function reviewFailures(root, failures, review) {
  return withLock(harnessPaths(root).locks, "failed-candidates", async () => {
    const known = new Set((await auditorFailures(root)).map((entry) => entry.failure));
    const kept = Object.entries(await failureReviews(root)).filter(([failure]) => known.has(failure));
    await writeJsonAtomic(reviewsPath(root), { schema_version: "1.0.0", reviews: { ...Object.fromEntries(kept), ...Object.fromEntries(failures.map((failure) => [failure, review])) } });
  });
}

/** Cada unit que reprobó sólo porque un auditor vio el defecto, con su registro. `failure` la nombra: `<registro>:<unit>`. */
export async function auditorFailures(root) {
  return (await listFailedCandidates(root)).flatMap((record) => record.units
    .filter((unit) => unit.causes.length && unit.causes.every((cause) => AUDITOR_CAUSES.includes(cause)))
    .map((unit) => ({ failure: `${record.id}:${unit.unit}`, record, unit })));
}

/** Los que nadie ha revisado. */
export async function unreviewedFailures(root) {
  const reviews = await failureReviews(root);
  return (await auditorFailures(root)).filter((entry) => !Object.hasOwn(reviews, entry.failure));
}
