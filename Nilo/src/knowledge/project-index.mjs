import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { harnessPaths, resolveProject } from "#core/paths";
import { SURVEY_SENSITIVE_NAMES, containsSensitiveMaterial } from "#knowledge/knowledge";
import { extractFile } from "#knowledge/index-extractors";

/**
 * Índice del proyecto (K1, 5.13.0).
 *
 * Un agente encontraba código con `grep` y `find` encadenados, y cada salida se
 * quedaba en su contexto. El índice responde lo mismo desde un mapa ya
 * construido: qué ficheros hay, en qué lenguaje, qué definen y qué importan.
 *
 * Es derivado y descartable: vive en `.Nilo/runtime/index/`, nunca es autoridad
 * y se reconstruye solo si falta. Se construye por código, sin IA ni red y sin
 * ejecutar nada del proyecto. Guarda nombres, líneas y términos, nunca copias
 * del contenido: los fragmentos se leen del disco al consultar.
 *
 * Un índice desactualizado da respuestas falsas, así que toda consulta refresca
 * antes lo que cambió (mtime y tamaño; el hash decide si hay que volver a
 * extraer) y declara la edad del índice.
 */

export const INDEX_SCHEMA_VERSION = "1.0.0";
export const DEFAULT_INDEX_LIMITS = Object.freeze({ max_files: 50_000, max_file_bytes: 512 * 1024 });

const SKIP_DIRECTORIES = new Set([".git", ".Nilo", ".claude", ".codex", ".agents", "node_modules", ".next", ".nuxt", "dist", "build", "coverage", "vendor",
  "__pycache__", ".venv", "venv", "target", ".pytest_cache", ".output"]);
const BINARY_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".icns", ".pdf", ".zip", ".gz",
  ".tgz", ".bz2", ".xz", ".7z", ".rar", ".jar", ".war", ".exe", ".dll", ".so", ".dylib", ".bin", ".o", ".a", ".lib",
  ".class", ".pyc", ".wasm", ".woff", ".woff2", ".ttf", ".otf", ".eot", ".mp3", ".mp4", ".wav", ".ogg", ".mov", ".avi",
  ".webm", ".sqlite", ".db", ".psd", ".ai", ".sketch", ".fig", ".xlsx", ".docx", ".pptx", ".lockb"]);
const CONCURRENCY = 64;

export function indexPaths(root) {
  const directory = join(harnessPaths(root).runtime, "index");
  return { directory, meta: join(directory, "meta.json"), files: join(directory, "files.jsonl") };
}

function extensionOf(path) {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot).toLowerCase() : "";
}

/** Una ruta se excluye sin leerla si algún tramo es del arnés, de dependencias o sensible por nombre. */
export function excludedByPath(path) {
  const segments = path.split("/");
  if (segments.slice(0, -1).some((segment) => SKIP_DIRECTORIES.has(segment))) return "skipped-directory";
  if (segments.some((segment) => SURVEY_SENSITIVE_NAMES.test(segment))) return "sensitive-name";
  if (BINARY_EXTENSIONS.has(extensionOf(path))) return "binary";
  return null;
}

function git(root, args) {
  return new Promise((resolve) => {
    execFile("git", args, { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, windowsHide: true },
      (error, stdout) => resolve(error ? null : stdout));
  });
}

/** Sin git, un recorrido acotado con las mismas exclusiones de directorio. */
async function walkFiles(root, limit) {
  const found = [];
  const queue = [""];
  while (queue.length && found.length <= limit) {
    const current = queue.shift();
    let entries;
    try { entries = await readdir(current ? join(root, current) : root, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const path = current ? `${current}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { if (!SKIP_DIRECTORIES.has(entry.name)) queue.push(path); }
      else if (entry.isFile()) found.push(path);
      if (found.length > limit) break;
    }
  }
  return found;
}

/**
 * Ficheros del proyecto: lo que git conoce más lo nuevo que no ignora, o el
 * recorrido acotado si no hay git. `.gitignore` manda: lo ignorado no existe
 * para el índice.
 *
 * Con git, además, qué ficheros están limpios y con qué blob: uno que git ve
 * igual que su blob no necesita ni un `stat` para saber que el índice sigue al
 * día. Comprobar la fecha de diez mil ficheros costaba más que toda la
 * consulta; así sólo se miran los modificados y los nuevos.
 */
async function projectFiles(root, limits) {
  // `ls-files -m` hace lo mismo que `diff-files` y tarda cuatro veces más.
  const [staged, modified, others] = await Promise.all([git(root, ["ls-files", "-s", "-z"]),
    git(root, ["diff-files", "--name-only", "--relative", "-z"]), git(root, ["ls-files", "-o", "--exclude-standard", "-z"])]);
  const source = staged === null || modified === null || others === null ? "walk" : "git";
  const clean = new Map();
  let raw;
  if (source === "walk") raw = await walkFiles(root, limits.max_files);
  else {
    const touched = new Set(`${modified}\0${others}`.split("\0").filter(Boolean));
    raw = [...touched];
    for (const entry of staged.split("\0")) {
      const tab = entry.indexOf("\t");
      if (tab === -1) continue;
      const path = entry.slice(tab + 1);
      raw.push(path);
      if (!touched.has(path)) clean.set(path, entry.slice(0, tab).split(" ")[1]);
    }
  }
  const files = [...new Set(raw.map((path) => path.replaceAll("\\", "/")))].sort();
  const truncated = files.length > limits.max_files;
  return { source, clean, files: truncated ? files.slice(0, limits.max_files) : files, truncated, total: files.length };
}

async function inBatches(items, worker) {
  const results = new Array(items.length);
  for (let start = 0; start < items.length; start += CONCURRENCY) {
    const slice = items.slice(start, start + CONCURRENCY);
    const done = await Promise.all(slice.map((item, offset) => worker(item, start + offset)));
    done.forEach((value, offset) => { results[start + offset] = value; });
  }
  return results;
}

/** Lee un fichero y decide si se indexa; si no, por qué. Nunca guarda su contenido. */
async function indexFile(root, path, info, limits, previous, blob) {
  const base = { path, size: info.size, mtime: Math.trunc(info.mtimeMs), ...(blob ? { blob } : {}) };
  if (info.size > limits.max_file_bytes) return { ...base, excluded: "too-large" };
  let buffer;
  try { buffer = await readFile(join(root, path)); } catch { return null; }
  const sha256 = createHash("sha256").update(buffer).digest("hex");
  // Mismo contenido con otra fecha: la extracción anterior sigue valiendo.
  if (previous && previous.sha256 === sha256 && !previous.excluded) {
    const { blob: _stale, ...kept } = previous;
    return { ...kept, ...base };
  }
  if (buffer.subarray(0, 8192).includes(0)) return { ...base, sha256, excluded: "binary" };
  const text = buffer.toString("utf8");
  if (containsSensitiveMaterial(text)) return { ...base, sha256, excluded: "sensitive-content" };
  return { ...base, sha256, ...extractFile(path, text) };
}

async function readStored(root) {
  const paths = indexPaths(root);
  try {
    const meta = JSON.parse(await readFile(paths.meta, "utf8"));
    if (meta.schema_version !== INDEX_SCHEMA_VERSION) return null;
    const records = new Map();
    for (const line of (await readFile(paths.files, "utf8")).split("\n")) {
      if (!line) continue;
      const record = JSON.parse(line);
      records.set(record.path, record);
    }
    return { meta, records };
  } catch { return null; }
}

async function writeAtomic(path, content) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, "utf8");
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

/**
 * Los registros sólo se reescriben si algo cambió; la cabecera siempre, porque
 * lleva cuándo se comprobó por última vez contra el disco.
 */
async function persist(root, meta, records, changed) {
  const paths = indexPaths(root);
  await mkdir(paths.directory, { recursive: true });
  if (changed) {
    const lines = [...records.values()].sort((left, right) => left.path.localeCompare(right.path)).map((record) => JSON.stringify(record));
    await writeAtomic(paths.files, `${lines.join("\n")}\n`);
  }
  await writeAtomic(paths.meta, `${JSON.stringify(meta)}\n`);
}

function resolveLimits(options = {}) {
  const pickLimit = (value, fallback) => (Number.isInteger(value) && value > 0 ? value : fallback);
  return { max_files: pickLimit(options.maxFiles, DEFAULT_INDEX_LIMITS.max_files),
    max_file_bytes: pickLimit(options.maxFileBytes, DEFAULT_INDEX_LIMITS.max_file_bytes) };
}

function counts(records) {
  const excluded = {};
  let indexed = 0;
  for (const record of records.values()) {
    if (record.excluded) excluded[record.excluded] = (excluded[record.excluded] ?? 0) + 1;
    else indexed += 1;
  }
  return { indexed, excluded };
}

/**
 * Pone el índice al día con el disco: vuelve a leer sólo lo que cambió de
 * tamaño o de fecha, añade lo nuevo y quita lo borrado. Con `rebuild` empieza
 * de cero. Devuelve el índice en memoria y cuánto tuvo que tocar.
 */
export async function refreshProjectIndex({ project = ".", rebuild = false, maxFiles, maxFileBytes } = {}) {
  const started = Date.now();
  const root = await resolveProject(project);
  const limits = resolveLimits({ maxFiles, maxFileBytes });
  const stored = rebuild ? null : await readStored(root);
  const sameLimits = stored && stored.meta.limits?.max_files === limits.max_files && stored.meta.limits?.max_file_bytes === limits.max_file_bytes;
  const previous = sameLimits ? stored.records : new Map();
  const listing = await projectFiles(root, limits);
  const candidates = [];
  const excludedByName = {};
  for (const path of listing.files) {
    const reason = excludedByPath(path);
    if (reason) excludedByName[reason] = (excludedByName[reason] ?? 0) + 1;
    else candidates.push(path);
  }

  const records = new Map();
  let reindexed = 0;
  await inBatches(candidates, async (path) => {
    const known = previous.get(path);
    const blob = listing.clean.get(path);
    // Limpio para git y con el mismo blob que cuando se indexó: no hace falta
    // ni mirar el disco.
    if (known && blob && known.blob === blob) { records.set(path, known); return; }
    let info;
    try { info = await stat(join(root, path)); } catch { return; }
    if (!info.isFile()) return;
    if (known && !blob && !known.blob && known.size === info.size && known.mtime === Math.trunc(info.mtimeMs)) { records.set(path, known); return; }
    const record = await indexFile(root, path, info, limits, known, blob);
    if (!record) return;
    reindexed += 1;
    records.set(path, record);
  });
  const removed = [...previous.keys()].filter((path) => !records.has(path)).length;
  const changed = !sameLimits || reindexed > 0 || removed > 0;
  const now = new Date().toISOString();
  const tally = counts(records);
  for (const [reason, count] of Object.entries(excludedByName)) tally.excluded[reason] = (tally.excluded[reason] ?? 0) + count;
  const meta = {
    schema_version: INDEX_SCHEMA_VERSION,
    built_at: changed && !sameLimits ? now : stored?.meta.built_at ?? now,
    updated_at: changed ? now : stored?.meta.updated_at ?? now,
    verified_at: now,
    source: listing.source,
    limits,
    truncated: listing.truncated,
    listed_files: listing.total,
    counts: tally,
  };
  // El índice es derivado: si no se puede guardar, la consulta sigue con lo
  // que acaba de leer y la próxima lo vuelve a intentar.
  await persist(root, meta, records, changed).catch(() => {});
  return { root, meta, records, refresh: { reindexed, removed, rebuilt: !sameLimits, duration_ms: Date.now() - started } };
}

/** Lo que toda respuesta del índice declara: edad, límites y si se recortó algo. */
export function indexStatus(index) {
  const { meta, refresh } = index;
  return {
    built_at: meta.built_at,
    verified_at: meta.verified_at,
    age_seconds: Math.max(0, Math.round((Date.now() - Date.parse(meta.verified_at)) / 1000)),
    files: meta.counts.indexed,
    ...(refresh ? { refreshed: refresh.reindexed + refresh.removed } : {}),
    limits: meta.limits,
    ...(meta.truncated ? { truncated: true, listed_files: meta.listed_files,
      warning: `el proyecto tiene ${meta.listed_files} ficheros y el índice cubre ${meta.limits.max_files}: sube --max-files para cubrirlos` } : {}),
  };
}

/** `nilo index [--rebuild]`: construye o refresca, y resume. */
export async function buildProjectIndex(options = {}) {
  const index = await refreshProjectIndex(options);
  let symbols = 0;
  let headings = 0;
  const languages = {};
  const errors = [];
  for (const record of index.records.values()) {
    if (record.excluded) continue;
    symbols += record.symbols?.length ?? 0;
    headings += record.headings?.length ?? 0;
    if (record.language) languages[record.language] = (languages[record.language] ?? 0) + 1;
    if (record.error) errors.push({ path: record.path, error: record.error });
  }
  return { index: indexStatus(index), source: index.meta.source, reindexed: index.refresh.reindexed, removed: index.refresh.removed,
    duration_ms: index.refresh.duration_ms, languages, symbols, headings, excluded: index.meta.counts.excluded,
    ...(errors.length ? { marked: errors.slice(0, 50), marked_total: errors.length } : {}) };
}

/** Los registros consultables: nunca un fichero excluido. */
export function indexedRecords(index) {
  return [...index.records.values()].filter((record) => !record.excluded);
}
