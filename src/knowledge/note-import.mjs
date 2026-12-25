import { lstat, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { readJson, sha256, writeJsonAtomic } from "#core/json";
import { withLock } from "#core/lock";
import { exists, harnessPaths, resolveProject, safeRelativePath, underRoot } from "#core/paths";
import { t } from "#core/texts";
import { memoryEntries, memoryPaths, parseMemoryEntry } from "#knowledge/memory";
import { applyMemoryTransaction } from "#knowledge/memory-transaction";
import { closeNote, importedNote } from "#knowledge/notes";

/**
 * Lo escrito antes de las notas (NT5, 1.4.0) se quedó donde el agente pudo
 * dejarlo: en la memoria, que se entrega en cada sesión, o en un documento de
 * `.Nilo/docs/`. `nilo note:import` lo pasa a una nota con su contenido, sus
 * fuentes y su fecha, y retira el original en la misma operación: lo mismo no
 * queda en dos sitios. El original se archiva y `note:import:restore` lo
 * devuelve. Qué es una nota lo juzga el agente leyéndolo; Nilo hace el traslado.
 *
 * - De la memoria, la retirada es una transacción de la memoria
 *   (`#knowledge/memory-transaction`): el original se mueve a su archivo y el
 *   índice se reescribe en la misma operación; la nota se abre dentro de ella,
 *   así que si no se puede abrir la entrada vuelve a su sitio.
 * - De un documento, el original se archiva antes de abrir la nota y se borra
 *   después: si la nota no se abre, el documento sigue donde estaba.
 */

export const DOCS_DIRECTORY = ".Nilo/docs";
const importsDirectory = (root) => join(harnessPaths(root).runtime, "notes", "imports");
const importPath = (root, id) => join(importsDirectory(root), `${id}.json`);
const IMPORT_ID = /^import-[a-f0-9-]{36}$/;

function importError(code, detail) {
  return Object.assign(new Error(`${code}: ${detail}`), { code });
}

/** El título de la nota: el que diga el agente o el del original, entre 3 y 200 caracteres. */
function noteTitle(given, fallback) {
  const title = String(given ?? fallback ?? "").replace(/\s+/g, " ").trim();
  if (title.length < 3) throw importError("NOTE-IMPORT-TITLE", t("el original no dice de qué trata: da --title"));
  return title.length > 200 ? `${title.slice(0, 199)}…` : title;
}

const day = (date) => date.toISOString().slice(0, 10);

/** Un documento de `.Nilo/docs/`: un fichero .md normal dentro de esa carpeta, y nada fuera de `.Nilo/`. */
async function docFile(root, path) {
  const relative = safeRelativePath(path, "--doc");
  if (!relative.startsWith(`${DOCS_DIRECTORY}/`) || !/\.md$/i.test(relative)) {
    throw importError("NOTE-IMPORT-DOC-INVALID", t`${relative} no es un documento .md de ${DOCS_DIRECTORY}/: sólo se trasladan esos`);
  }
  const absolute = underRoot(root, relative);
  const info = await lstat(absolute).catch((error) => { if (error.code === "ENOENT") return null; throw error; });
  if (!info) throw importError("NOTE-IMPORT-NOT-FOUND", t`no existe ${relative}`);
  if (!info.isFile()) throw importError("NOTE-IMPORT-DOC-INVALID", t`${relative} no es un fichero normal`);
  return { relative, absolute, mtime: info.mtime };
}

/** Separa el primer encabezado de un documento (su título) del resto (el cuerpo). */
function splitDocument(text, fallback) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const index = lines.findIndex((line) => line.trim());
  const heading = index >= 0 ? /^#{1,6}\s+(.+)$/.exec(lines[index].trim()) : null;
  return heading ? { title: heading[1], body: lines.slice(index + 1).join("\n").trim() } : { title: fallback, body: text.trim() };
}

/**
 * `nilo note:import --memory NOMBRE | --doc RUTA [--title T] [--kind K]`: pasa
 * una entrada de memoria o un documento de `.Nilo/docs/` a una nota y retira el
 * original, archivado para deshacerlo. Devuelve la nota y la orden que lo
 * restaura.
 */
export async function importNote({ project = ".", memory = null, doc = null, title = null, kind = "mejora", now = () => new Date() } = {}) {
  if (Boolean(memory) === Boolean(doc)) throw importError("NOTE-IMPORT-SOURCE", t("di qué se pasa a nota: --memory NOMBRE o --doc RUTA, uno"));
  const root = await resolveProject(project);
  const id = `import-${randomUUID()}`;
  return withLock(harnessPaths(root).locks, "note-import", async () => {
    await mkdir(importsDirectory(root), { recursive: true });
    const record = memory ? await fromMemory(root, { id, name: memory, title, kind, now }) : await fromDoc(root, { id, path: doc, title, kind, now });
    return { status: "imported", from: record.from, ...(record.name ? { name: record.name } : { path: record.path }), note: record.note,
      restore: `nilo note:import:restore --id ${id}` };
  });
}

async function fromMemory(root, { id, name, title, kind, now }) {
  const listed = (await memoryEntries(root)).find((candidate) => candidate.name === name);
  if (!listed) throw importError("NOTE-IMPORT-NOT-FOUND", t`no hay entrada de memoria ${name}; nilo memory:list da las que hay`);
  // El catálogo describe la entrada; lo que se traslada es su fichero entero.
  const text = await readFile(join(memoryPaths(root).directory, listed.file), "utf8");
  const entry = parseMemoryEntry(text, listed.file);
  const record = { id, from: "memory", name: entry.name, file: entry.file, sha256: sha256(text), text, started_at: now().toISOString(), status: "started" };
  await writeJsonAtomic(importPath(root, id), record);
  let note = null;
  // La nota se abre dentro de la transacción: si no se puede, la entrada vuelve a la memoria.
  await applyMemoryTransaction(root, { id, inputs: [{ file: entry.file, sha256: record.sha256 }], outputs: [] }, {
    afterOutput: async () => {
      note = await importedNote(root, { title: noteTitle(title, entry.description), body: entry.body, kind, topic: entry.topic ?? null,
        sources: entry.sources.filter((source) => source.sha256), created: entry.updated ?? day(now()), origin: t`memoria ${entry.name}` });
    },
  });
  const done = { ...record, status: "completed", note: note.id, imported_at: now().toISOString() };
  await writeJsonAtomic(importPath(root, id), done);
  return done;
}

async function fromDoc(root, { id, path, title, kind, now }) {
  const file = await docFile(root, path);
  const text = await readFile(file.absolute, "utf8");
  const record = { id, from: "doc", path: file.relative, sha256: sha256(text), text, started_at: now().toISOString(), status: "started" };
  await writeJsonAtomic(importPath(root, id), record);
  const parts = splitDocument(text, basename(file.relative).replace(/\.md$/i, "").replace(/[-_]+/g, " "));
  const note = await importedNote(root, { title: noteTitle(title, parts.title), body: parts.body || parts.title, kind, topic: null, sources: [],
    created: day(file.mtime), origin: t`documento ${file.relative}` });
  // Se borra lo que se leyó: si cambió entretanto, la nota no lo tiene y el documento se queda.
  if (sha256(await readFile(file.absolute, "utf8")) !== record.sha256) {
    throw importError("NOTE-IMPORT-CHANGED", t`${file.relative} cambió durante el traslado: queda en su sitio; la nota ${note.id} tiene lo que se leyó`);
  }
  await rm(file.absolute);
  const done = { ...record, status: "completed", note: note.id, imported_at: now().toISOString() };
  await writeJsonAtomic(importPath(root, id), done);
  return done;
}

/**
 * `nilo note:import:restore --id ID`: devuelve el original a su sitio, sin
 * sustituir lo que haya ocupado ese nombre después, y descarta su nota si sigue
 * abierta.
 */
export async function restoreImport({ project = ".", id, now = () => new Date() } = {}) {
  if (typeof id !== "string" || !IMPORT_ID.test(id)) throw importError("NOTE-IMPORT-ID", t("--id es el de un traslado (import-…), como lo dio note:import"));
  const root = await resolveProject(project);
  return withLock(harnessPaths(root).locks, "note-import", async () => {
    const record = await readJson(importPath(root, id)).catch((error) => { if (error.code === "ENOENT") return null; throw error; });
    if (!record || !["completed", "restored"].includes(record.status)) throw importError("NOTE-IMPORT-NOT-FOUND", t`no hay un traslado terminado ${id}`);
    if (record.status === "restored") return publicImport(record);
    if (sha256(record.text) !== record.sha256) throw importError("NOTE-IMPORT-ARCHIVE-CHANGED", t`el original archivado de ${id} no es el que se trasladó`);
    if (record.from === "memory") {
      await applyMemoryTransaction(root, { id: `restore-${randomUUID()}`, inputs: [{ file: record.file, sha256: null }], outputs: [{ file: record.file, text: record.text }] });
    } else {
      const absolute = underRoot(root, record.path);
      if (await exists(absolute)) throw importError("NOTE-IMPORT-RESTORE-CONFLICT", t`${record.path} ya existe: no se sustituye`);
      await mkdir(dirname(absolute), { recursive: true });
      await writeFile(absolute, record.text, { encoding: "utf8", flag: "wx" });
    }
    const where = record.from === "memory" ? t`la memoria (${record.name})` : record.path;
    await closeNote({ project: root, id: record.note, as: "descartada", reason: t`Devuelta a ${where} con nilo note:import:restore`, by: "nilo", now })
      // Una nota que ya se cerró (resuelta o descartada por alguien) se deja como está.
      .catch((error) => { if (error.code !== "NOTE-CLOSED") throw error; });
    const restored = { ...record, status: "restored", restored_at: now().toISOString() };
    await writeJsonAtomic(importPath(root, id), restored);
    return publicImport(restored);
  });
}

const publicImport = ({ text: _text, ...record }) => record;

/** Los traslados hechos, del más antiguo al más reciente, sin el texto archivado. */
export async function listImports(root) {
  const names = await readdir(importsDirectory(root)).catch((error) => { if (error.code === "ENOENT") return []; throw error; });
  const records = [];
  for (const name of names.filter((entry) => IMPORT_ID.test(entry.replace(/\.json$/, "")))) records.push(publicImport(await readJson(join(importsDirectory(root), name))));
  return records.sort((left, right) => left.started_at.localeCompare(right.started_at));
}

/** El tamaño del índice de la memoria, que es lo que se entrega en cada sesión. */
export async function memoryIndexBytes(root) {
  return stat(memoryPaths(root).index).then((info) => info.size, (error) => { if (error.code === "ENOENT") return 0; throw error; });
}

/**
 * La revisión de las notas sueltas: tras actualizar desde antes de 1.4.0, si la
 * memoria o `.Nilo/docs/` tienen algo, la migración la deja pendiente y `next`
 * la propone una sola vez a la sesión del propietario. El agente lee por lotes
 * acotados (`memory:list`, los documentos), pasa lo que sea pendiente con
 * `note:import` y da el informe de `note:import:list`: qué pasó y cuánto bajó el
 * índice de la memoria desde que se propuso.
 */
export const NOTES_IMPORT_REVIEW_FILE = ".Nilo/runtime/notes/import-review.json";
const reviewPath = (root) => join(root, NOTES_IMPORT_REVIEW_FILE);
const readReview = (root) => readJson(reviewPath(root)).catch((error) => { if (error.code === "ENOENT") return null; throw error; });

/** ¿Hay dónde buscar notas sueltas? Alguna entrada de memoria o algún documento .md en `.Nilo/docs/`. */
export async function looseNotesCandidates(root, { niloDocs = [] } = {}) {
  const absent = (error) => { if (error.code === "ENOENT") return []; throw error; };
  const memory = await readdir(join(root, ".Nilo", "memory")).catch(absent);
  if (memory.some((name) => /\.md$/i.test(name) && name !== "MEMORY.md")) return true;
  // Lo que escribe el propio Nilo en .Nilo/docs/ (los avisos del upgrade) no lo dejó nadie para después.
  const own = new Set(niloDocs);
  const docs = await readdir(join(root, ...DOCS_DIRECTORY.split("/")), { recursive: true }).catch(absent);
  return docs.some((name) => /\.md$/i.test(name) && !own.has(`${DOCS_DIRECTORY}/${name.replaceAll("\\", "/")}`));
}

/** Lo que `next` da a la sesión del propietario mientras la revisión está pendiente; null si no lo está. */
export async function importReviewNotice(root) {
  const state = await readReview(root);
  if (!state?.pending) return null;
  return { message: t("Antes de las notas, lo pendiente se guardaba en la memoria o en .Nilo/docs/. Léelos por lotes (nilo memory:list; los documentos de ",
    ".Nilo/docs/), pasa a nota lo que es para más adelante, no lo vigente, y cuéntale al propietario qué pasaste con nilo note:import:list."),
  command: t("nilo note:import --memory NOMBRE | --doc RUTA [--title T] [--kind idea|mejora|error]"), report: "nilo note:import:list", guide: "knowledge-placement" };
}

/** La revisión ya se propuso: no se vuelve a proponer, y se guarda el índice de la memoria de ese momento para el informe. */
export async function acknowledgeImportReview(root, now = new Date()) {
  return withLock(harnessPaths(root).locks, "note-import", async () => {
    const state = await readReview(root);
    if (!state?.pending) return;
    await writeJsonAtomic(reviewPath(root), { pending: false, proposed_at: now.toISOString(), memory_index_bytes: await memoryIndexBytes(root) });
  });
}

/** `nilo note:import:list`: los traslados, los restaurados aparte, y el índice de la memoria antes de la revisión y ahora. */
export async function importReport({ project = "." } = {}) {
  const root = await resolveProject(project);
  const state = await readReview(root);
  const records = await listImports(root);
  const summary = (record) => ({ id: record.id, from: record.from, ...(record.name ? { name: record.name } : { path: record.path }), note: record.note,
    at: record.imported_at ?? record.started_at, ...(record.status === "started" ? { unfinished: true } : {}) });
  return { imported: records.filter((record) => record.status !== "restored").map(summary), restored: records.filter((record) => record.status === "restored").map(summary),
    memory_index_bytes: { ...(state?.memory_index_bytes !== undefined ? { before: state.memory_index_bytes } : {}), now: await memoryIndexBytes(root) } };
}
