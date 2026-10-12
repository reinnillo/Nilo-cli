import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { harnessPaths, resolveProject } from "#core/paths";
import { SKIP_DIRECTORIES } from "#core/project-boundary";
import { scmProviderName } from "#core/scm";
import { SURVEY_SENSITIVE_NAMES, containsSensitiveMaterial } from "#knowledge/knowledge";
import { extractFile, isTestPath, tokenize } from "#knowledge/index-extractors";
import { pathMatchesPattern } from "#execution/code-unit";
import { unitRefFromKey } from "#work/unit-ref";

/**
 * Índice del proyecto (5.13.0).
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

// 1.1.0: símbolos, imports, encabezados y manifiestos por lenguaje (K2). Un
// índice anterior no los tiene y se reconstruye solo.
export const INDEX_SCHEMA_VERSION = "1.1.0";
export const DEFAULT_INDEX_LIMITS = Object.freeze({ max_files: 50_000, max_file_bytes: 512 * 1024 });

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
 * Índice vivo para un proceso de larga vida (el servidor MCP, M1 de 6.0.0).
 *
 * Cada consulta del servidor releía `files.jsonl`, lanzaba tres procesos git y
 * reescribía la cabecera: 70–370 ms por llamada en un repo mediano, aunque no
 * hubiera cambiado nada. Con una sesión, los registros viven en memoria, el
 * listado del índice de git (`ls-files -s`) se reutiliza mientras `.git/index`
 * y HEAD no cambien, y sólo se miran los modificados (`diff-files`) y los no
 * rastreados. Se persiste sólo si algo cambió.
 */
export function createIndexSession() {
  return { records: null, meta: null, staged: null, stamp: null, gitDirs: undefined,
    stats: { loads: 0, listings: 0, persisted: 0 } };
}

/** Huella del índice de git y de HEAD: si no cambia, el listado de `ls-files -s` sigue valiendo. */
async function gitStamp(root, session) {
  if (session.gitDirs === undefined) {
    const dirs = await git(root, ["rev-parse", "--absolute-git-dir", "--git-common-dir"]);
    const [gitDir, common] = dirs ? dirs.trim().split(/\r?\n/) : [];
    session.gitDirs = gitDir ? { gitDir, common: common ? resolve(root, common) : gitDir } : null;
  }
  if (!session.gitDirs) return null;
  const { gitDir, common } = session.gitDirs;
  const index = await stat(join(gitDir, "index")).catch(() => null);
  const head = await readFile(join(gitDir, "HEAD"), "utf8").catch(() => null);
  if (head === null) return null;
  const ref = head.match(/^ref: (.+)$/m)?.[1]?.trim();
  const refStat = ref ? (await stat(join(gitDir, ref)).catch(() => null)) ?? (await stat(join(common, ref)).catch(() => null)) : null;
  const packed = await stat(join(common, "packed-refs")).catch(() => null);
  return JSON.stringify([index?.mtimeMs ?? null, index?.size ?? null, head.trim(), refStat?.mtimeMs ?? null, packed?.mtimeMs ?? null]);
}

/** `ls-files -s`, reutilizado dentro de una sesión mientras el índice de git no cambie. */
async function stagedListing(root, session) {
  if (!session) return git(root, ["ls-files", "-s", "-z"]);
  const stamp = await gitStamp(root, session);
  if (stamp !== null && stamp === session.stamp && session.staged !== null) return session.staged;
  const staged = await git(root, ["ls-files", "-s", "-z"]);
  session.stats.listings += 1;
  session.staged = staged;
  session.stamp = staged === null ? null : stamp;
  return staged;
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
async function projectFiles(root, limits, session = null) {
  // `ls-files -m` hace lo mismo que `diff-files` y tarda cuatro veces más. Sin
  // git (`scm.provider: none`) no se pregunta a ninguno: un repo padre
  // contestaría por el suyo.
  const [staged, modified, others] = scmProviderName(root) === "none" ? [null, null, null] : await Promise.all([stagedListing(root, session),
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
export async function refreshProjectIndex({ project = ".", rebuild = false, maxFiles, maxFileBytes, refresh = true, session = null } = {}) {
  const started = Date.now();
  const root = await resolveProject(project);
  const limits = resolveLimits({ maxFiles, maxFileBytes });
  let stored = null;
  if (!rebuild && session?.records) stored = { meta: session.meta, records: session.records };
  else if (!rebuild) {
    stored = await readStored(root);
    if (session) session.stats.loads += 1;
  }
  // Sin refresco perezoso: lo que hay guardado, tal cual, con su edad. Lo usa
  // quien ya sabe que está al día (el hook que refresca cada edición).
  if (!refresh && stored) {
    return { root, meta: stored.meta, records: stored.records, refresh: { reindexed: 0, removed: 0, rebuilt: false, skipped: true, duration_ms: Date.now() - started } };
  }
  const sameLimits = stored && stored.meta.limits?.max_files === limits.max_files && stored.meta.limits?.max_file_bytes === limits.max_file_bytes;
  const previous = sameLimits ? stored.records : new Map();
  const listing = await projectFiles(root, limits, session);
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
  // que acaba de leer y la próxima lo vuelve a intentar. En una sesión la
  // cabecera vive en memoria: sólo se escribe si algo cambió.
  if (session) {
    session.records = records;
    session.meta = meta;
    if (changed) { session.stats.persisted += 1; await persist(root, meta, records, changed).catch(() => {}); }
  } else await persist(root, meta, records, changed).catch(() => {});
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
// En orden de ruta: el `Map` guarda el orden en que se cargó o actualizó cada
// fichero, y de este orden salen importadores, pruebas y documentos.
export function indexedRecords(index) {
  return [...index.records.values()].filter((record) => !record.excluded)
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
}

// --- grafo (K2) -------------------------------------------------------------------

const JS_EXTENSIONS = [".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".mts", ".cts"];

function directoryOf(path) {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
}

/** Une y normaliza tramos de ruta del repo; `null` si se sale de la raíz. */
function joinRepo(...parts) {
  const segments = [];
  for (const segment of parts.filter((part) => part !== "").join("/").split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") { if (!segments.length) return null; segments.pop(); } else segments.push(segment);
  }
  return segments.join("/");
}

function firstExisting(files, candidates) {
  return candidates.find((candidate) => candidate && files.has(candidate)) ?? null;
}

function jsCandidates(base) {
  if (base === null) return [];
  const stem = base.replace(/\.(?:js|mjs|cjs|jsx)$/, "");
  return [base, ...JS_EXTENSIONS.map((extension) => `${base}${extension}`),
    // TypeScript con imports ESM escribe `./x.js` para `x.ts`.
    ...(stem !== base ? JS_EXTENSIONS.map((extension) => `${stem}${extension}`) : []),
    ...JS_EXTENSIONS.map((extension) => `${base}/index${extension}`)];
}

/** `#core/paths` según el campo `imports` del package.json más cercano. */
function packageImport(spec, from, manifests) {
  for (let directory = directoryOf(from); ; directory = directoryOf(directory)) {
    const manifest = manifests.get(directory ? `${directory}/package.json` : "package.json");
    const imports = manifest?.package?.imports;
    if (imports && typeof imports === "object") {
      for (const [key, value] of Object.entries(imports)) {
        const target = typeof value === "string" ? value : value?.default ?? value?.import ?? value?.node ?? null;
        if (typeof target !== "string") continue;
        if (key === spec) return joinRepo(directory, target);
        const star = key.indexOf("*");
        if (star !== -1 && spec.startsWith(key.slice(0, star)) && spec.endsWith(key.slice(star + 1))) {
          const middle = spec.slice(star, spec.length - (key.length - star - 1));
          return joinRepo(directory, target.replace("*", middle));
        }
      }
    }
    if (!directory) return null;
  }
}

function pythonCandidates(spec, from) {
  const leading = /^\.+/.exec(spec)?.[0].length ?? 0;
  const module = spec.slice(leading).replaceAll(".", "/");
  const bases = [];
  if (leading) {
    let directory = directoryOf(from);
    for (let level = 1; level < leading; level += 1) directory = directoryOf(directory);
    bases.push(joinRepo(directory, module));
  } else {
    bases.push(module, `src/${module}`, joinRepo(directoryOf(from), module));
  }
  return bases.filter((base) => base !== null && base !== "").flatMap((base) => [`${base}.py`, `${base}/__init__.py`]);
}

/** Una ruta importada, resuelta a un fichero del repo; `null` si es externa o no se encuentra. */
function resolveImport(spec, record, files, context) {
  const from = record.path;
  if (record.language === "javascript" || record.language === "typescript") {
    if (spec.startsWith(".")) return firstExisting(files, jsCandidates(joinRepo(directoryOf(from), spec)));
    if (spec.startsWith("#")) return firstExisting(files, jsCandidates(packageImport(spec, from, context.manifests)));
    return null;
  }
  if (record.language === "python") return firstExisting(files, pythonCandidates(spec, from));
  if (record.language === "ruby" && spec.startsWith("./")) {
    const base = joinRepo(directoryOf(from), spec.slice(2));
    return firstExisting(files, [base, `${base}.rb`]);
  }
  if (record.language === "php" && /\.php$/.test(spec)) return firstExisting(files, [joinRepo(directoryOf(from), spec), joinRepo(spec)]);
  return null;
}

/** Paquetes Go: el import `modulo/ruta` es el directorio `ruta` junto al go.mod. */
function resolveGoImport(spec, context) {
  for (const [directory, module] of context.goModules) {
    if (spec === module || spec.startsWith(`${module}/`)) {
      const target = joinRepo(directory, spec.slice(module.length + 1));
      return context.goPackages.get(target ?? "") ?? [];
    }
  }
  return [];
}

function stemOf(path) {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return name.replace(/\.(?:test|spec)(?=\.[^.]+$)/i, "").replace(/^test_/, "").replace(/_test(?=\.[^.]+$)/, "")
    .replace(/Tests?(?=\.(?:java|cs)$)/, "").replace(/\.[^.]+$/, "");
}

/**
 * Grafo derivado del índice: imports resueltos a rutas del repo, sus inversos y
 * el mapa prueba↔fuente. Se calcula al consultar, no se guarda: así un fichero
 * nuevo resuelve los imports de los demás sin reindexarlos.
 */
export function projectGraph(index) {
  const records = indexedRecords(index);
  const files = new Set(records.map((record) => record.path));
  const manifests = new Map(records.filter((record) => record.package).map((record) => [record.path, record]));
  const goModules = records.filter((record) => record.package?.module).map((record) => [directoryOf(record.path), record.package.module]);
  const goPackages = new Map();
  for (const record of records.filter((entry) => entry.language === "go" && !/_test\.go$/.test(entry.path))) {
    const directory = directoryOf(record.path);
    goPackages.set(directory, [...(goPackages.get(directory) ?? []), record.path]);
  }
  const context = { manifests, goModules, goPackages };
  const imports = new Map();
  const external = new Map();
  const importers = new Map();
  for (const record of records) {
    const resolved = new Set();
    const outside = [];
    for (const spec of record.imports ?? []) {
      const targets = record.language === "go" ? resolveGoImport(spec, context) : [resolveImport(spec, record, files, context)].filter(Boolean);
      if (targets.length) for (const target of targets) { if (target !== record.path) resolved.add(target); }
      else outside.push(spec);
    }
    imports.set(record.path, [...resolved].sort());
    if (outside.length) external.set(record.path, outside);
    for (const target of resolved) importers.set(target, [...(importers.get(target) ?? []), record.path]);
  }

  // Prueba↔fuente: por convención de nombre y por lo que la prueba importa.
  const tests = new Map();
  const sources = new Map();
  const pair = (test, source) => {
    if (!(sources.get(test) ?? []).includes(source)) sources.set(test, [...(sources.get(test) ?? []), source]);
    if (!(tests.get(source) ?? []).includes(test)) tests.set(source, [...(tests.get(source) ?? []), test]);
  };
  const byStem = new Map();
  for (const record of records) {
    if (isTestPath(record.path) || !record.language || record.language === "markdown" || record.language === "manifest") continue;
    const stem = stemOf(record.path);
    byStem.set(stem, [...(byStem.get(stem) ?? []), record.path]);
  }
  for (const record of records.filter((entry) => isTestPath(entry.path) && entry.language && entry.language !== "markdown")) {
    const named = byStem.get(stemOf(record.path)) ?? [];
    // Mismo directorio primero; si el nombre es ambiguo en el repo, no se adivina.
    const sameDirectory = named.filter((path) => directoryOf(path) === directoryOf(record.path));
    for (const source of sameDirectory.length ? sameDirectory : named.length <= 2 ? named : []) pair(record.path, source);
    for (const target of imports.get(record.path) ?? []) if (!isTestPath(target)) pair(record.path, target);
  }
  return { imports, external, importers, tests, sources };
}

// --- consultas (K3) ----------------------------------------------------------------

/**
 * Las respuestas del índice nombran ficheros y leen del disco sólo la línea que
 * citan. Ese texto es del proyecto: dato no confiable, nunca instrucción.
 */
const CONTENT_TRUST = "untrusted-data";
const SNIPPET_CHARS = 160;
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 100;

function limitOf(value) {
  return Number.isInteger(value) && value > 0 ? Math.min(value, MAX_LIMIT) : DEFAULT_LIMIT;
}

/** Una línea del fichero tal como está ahora en disco, recortada. */
async function snippets(root, requests) {
  const byPath = new Map();
  for (const { path, line } of requests) byPath.set(path, [...(byPath.get(path) ?? []), line]);
  const result = new Map();
  await Promise.all([...byPath.entries()].map(async ([path, lines]) => {
    let text;
    try { text = await readFile(join(root, path), "utf8"); } catch { return; }
    const all = text.split(/\r?\n/);
    for (const line of lines) {
      const value = (all[line - 1] ?? "").trim();
      result.set(`${path}:${line}`, value.length > SNIPPET_CHARS ? `${value.slice(0, SNIPPET_CHARS)}…` : value);
    }
  }));
  return result;
}

function respond(index, body) {
  return { index: indexStatus(index), content: CONTENT_TRUST, ...body };
}

function recordFor(index, path) {
  const normalized = String(path ?? "").replaceAll("\\", "/").replace(/^\.\//, "");
  if (!normalized || normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized) || normalized.split("/").includes("..")) {
    throw new Error(`INDEX-PATH-INVALID: ${path} debe ser una ruta relativa dentro del proyecto`);
  }
  const record = index.records.get(normalized);
  if (!record) {
    const reason = excludedByPath(normalized);
    throw new Error(reason
      ? `INDEX-PATH-EXCLUDED: ${normalized} no se indexa (${reason})`
      : `INDEX-PATH-UNKNOWN: ${normalized} no está en el índice; comprueba la ruta con nilo find`);
  }
  if (record.excluded) throw new Error(`INDEX-PATH-EXCLUDED: ${normalized} no se indexa (${record.excluded})`);
  return record;
}

// BM25 sencillo sobre campos con peso: la ruta y los nombres pesan más que los
// términos del contenido, porque es lo que alguien escribe cuando busca.
const BM25 = Object.freeze({ k1: 1.2, b: 0.75 });
const FIELD_WEIGHTS = Object.freeze({ path: 2, symbols: 3, headings: 2, terms: 1 });

function fileDocument(record) {
  const fields = {
    path: tokenize(record.path),
    symbols: (record.symbols ?? []).flatMap((symbol) => tokenize(symbol.name)),
    headings: (record.headings ?? []).flatMap((heading) => tokenize(heading.text)),
    terms: record.terms ?? [],
  };
  const weights = new Map();
  let length = 0;
  for (const [field, tokens] of Object.entries(fields)) {
    for (const token of tokens) { weights.set(token, (weights.get(token) ?? 0) + FIELD_WEIGHTS[field]); length += FIELD_WEIGHTS[field]; }
  }
  return { weights, length };
}

function rank(documents, queryTokens) {
  const total = documents.length;
  if (!total || !queryTokens.length) return [];
  const average = documents.reduce((sum, entry) => sum + entry.document.length, 0) / total || 1;
  const frequency = new Map(queryTokens.map((token) => [token, documents.filter((entry) => entry.document.weights.has(token)).length]));
  const scored = [];
  for (const entry of documents) {
    let score = 0;
    for (const token of queryTokens) {
      const tf = entry.document.weights.get(token);
      if (!tf) continue;
      const df = frequency.get(token);
      const idf = Math.log(1 + (total - df + 0.5) / (df + 0.5));
      score += idf * (tf * (BM25.k1 + 1)) / (tf + BM25.k1 * (1 - BM25.b + BM25.b * entry.document.length / average));
    }
    if (score > 0) scored.push({ ...entry, score: score + (entry.bonus ?? 0) });
  }
  return scored.sort((left, right) => right.score - left.score || left.at.localeCompare(right.at));
}

/** La mejor línea para citar un fichero: la definición o el encabezado que nombra la búsqueda. */
function bestLine(record, queryTokens) {
  const named = [...(record.symbols ?? []).map((symbol) => ({ name: symbol.name, line: symbol.line })),
    ...(record.headings ?? []).map((heading) => ({ name: heading.text, line: heading.line }))];
  let best = { line: 1, hits: 0 };
  for (const entry of named) {
    const hits = tokenize(entry.name).filter((token) => queryTokens.includes(token)).length;
    if (hits > best.hits) best = { line: entry.line, hits };
  }
  return best.line;
}

async function workUnits(root) {
  const { listWorkItems } = await import("#work/work-items");
  return (await listWorkItems(root).catch(() => [])).map((item) => ({ id: item.id, status: item.status, goal: item.goal ?? "",
    write_set: item.write_set ?? [] }));
}

/**
 * `nilo find QUERY`: ficheros, símbolos, secciones de documentación o units
 * que mejor responden a la búsqueda, como `ruta:línea` y una línea de contexto.
 */
export async function findInProject({ project = ".", query, kind = "file", limit, ...options } = {}) {
  if (typeof query !== "string" || !query.trim()) throw new Error("find requiere QUERY: el texto que buscas");
  if (!["file", "symbol", "doc", "unit"].includes(kind)) throw new Error("--kind debe ser file, symbol, doc o unit");
  const index = await refreshProjectIndex({ project, ...options });
  const queryTokens = [...new Set(tokenize(query))];
  const exact = query.trim().toLowerCase();
  const cap = limitOf(limit);
  let entries;
  if (kind === "unit") {
    entries = (await workUnits(index.root)).map((unit) => {
      const document = fileDocument({ path: unit.id, symbols: [], headings: [{ text: unit.goal }], terms: unit.write_set.flatMap(tokenize) });
      return { at: unit.id, unit, document, bonus: unit.id.toLowerCase() === exact ? 10 : 0 };
    });
  } else {
    // Sólo se arman documentos para los ficheros que pueden puntuar: tokenizar
    // diez mil rutas y símbolos por consulta costaba más que el refresco.
    const mentions = (record) => {
      const haystack = `${record.path} ${(record.symbols ?? []).map((symbol) => symbol.name).join(" ")} ${(record.headings ?? []).map((heading) => heading.text).join(" ")}`
        .normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
      return queryTokens.some((token) => haystack.includes(token) || (record.terms ?? []).includes(token));
    };
    const records = indexedRecords(index).filter(mentions);
    if (kind === "file") entries = records.map((record) => ({ at: record.path, record, document: fileDocument(record) }));
    else if (kind === "symbol") {
      entries = records.flatMap((record) => (record.symbols ?? []).map((symbol) => ({ at: `${record.path}:${symbol.line}`, record, symbol,
        document: fileDocument({ path: "", symbols: [symbol], headings: [], terms: tokenize(record.path) }),
        bonus: symbol.name.toLowerCase() === exact ? 10 : 0 })));
    } else {
      entries = records.filter((record) => record.language === "markdown").flatMap((record) => (record.headings ?? []).map((heading) => ({
        at: `${record.path}:${heading.line}`, record, heading,
        document: fileDocument({ path: record.path, symbols: [], headings: [heading], terms: [] }) })));
    }
  }
  const ranked = rank(entries, queryTokens);
  const top = ranked.slice(0, cap);
  const lines = kind === "unit" ? new Map() : await snippets(index.root, top.map((entry) => {
    const line = entry.symbol?.line ?? entry.heading?.line ?? bestLine(entry.record, queryTokens);
    entry.line = line;
    return { path: entry.record.path, line };
  }));
  const results = top.map((entry) => {
    if (kind === "unit") return { id: entry.unit.id, status: entry.unit.status, goal: entry.unit.goal, score: Number(entry.score.toFixed(3)) };
    const at = `${entry.record.path}:${entry.line}`;
    return { at, ...(entry.symbol ? { symbol: entry.symbol.name, kind: entry.symbol.kind, lines: `${entry.symbol.line}-${entry.symbol.end}` } : {}),
      ...(entry.heading ? { heading: entry.heading.text, anchor: entry.heading.anchor, lines: `${entry.heading.line}-${entry.heading.end}` } : {}),
      snippet: lines.get(at) ?? "", score: Number(entry.score.toFixed(3)) };
  });
  return respond(index, { query, kind, results, total: ranked.length,
    ...(ranked.length > cap ? { limited: { limit: cap, omitted: ranked.length - cap } } : {}) });
}

/** `nilo outline PATH`: definiciones y secciones con su rango, para leer sólo el tramo necesario. */
export async function outlineFile({ project = ".", path, ...options } = {}) {
  const index = await refreshProjectIndex({ project, ...options });
  const record = recordFor(index, path);
  return respond(index, {
    path: record.path, language: record.language, lines: record.lines,
    ...(record.error ? { marked: record.error } : {}),
    symbols: (record.symbols ?? []).map((symbol) => ({ name: symbol.name, kind: symbol.kind, lines: `${symbol.line}-${symbol.end}`,
      ...(symbol.exported ? { exported: true } : {}) })),
    ...(record.headings?.length ? { headings: record.headings.map((heading) => ({ level: heading.level, text: heading.text,
      anchor: heading.anchor, lines: `${heading.line}-${heading.end}` })) } : {}),
  });
}

async function readJsonFiles(directory) {
  let names;
  try { names = await readdir(directory); } catch { return []; }
  const documents = await Promise.all(names.filter((name) => name.endsWith(".json"))
    .map((name) => readFile(join(directory, name), "utf8").then(JSON.parse).catch(() => null)));
  return documents.filter(Boolean);
}

/** Units que tocaron la ruta según los runs de código que Nilo conserva, incluidos los archivados. */
async function unitsTouching(root, path) {
  const paths = harnessPaths(root);
  const runs = [...await readJsonFiles(paths.codeRuns), ...await readJsonFiles(join(paths.codeRuns, "archive"))];
  const touched = new Map();
  for (const run of runs) {
    const changed = [...(run.rounds ?? []).map((round) => round.developer?.diff?.changed_paths ?? []),
      ...(run.debug_rounds ?? []).map((round) => round.diff?.changed_paths ?? [])].flat();
    if (changed.includes(path)) touched.set(run.unit_id, { id: run.unit_id, run_state: run.state });
  }
  const { listWorkItems } = await import("#work/work-items");
  const status = new Map((await listWorkItems(root).catch(() => [])).map((item) => [item.id, item.status]));
  return [...touched.values()].map((unit) => ({ ...unit, status: status.get(unit.id) ?? "ARCHIVED" }))
    .sort((left, right) => left.id.localeCompare(right.id));
}

async function openFindingsFor(root, path) {
  const directory = harnessPaths(root).findings;
  let units;
  try { units = await readdir(directory); } catch { return []; }
  const found = [];
  for (const unit of units) {
    for (const finding of await readJsonFiles(join(directory, unit))) {
      const body = finding.body ?? finding;
      if ((finding.lifecycle?.status ?? "OPEN") !== "OPEN" || !(body.paths ?? []).includes(path)) continue;
      found.push({ finding_id: body.finding_id, unit: body.source_work_item_id ?? unitRefFromKey(unit), classification: body.classification, summary: body.summary });
    }
  }
  return found;
}

/** `nilo related PATH`: lo que rodea a un fichero, para no abrir diez para entender uno. */
export async function relatedToFile({ project = ".", path, ...options } = {}) {
  const index = await refreshProjectIndex({ project, ...options });
  const record = recordFor(index, path);
  const graph = projectGraph(index);
  const docs = indexedRecords(index).filter((entry) => entry.language === "markdown" && (entry.refs ?? []).some((ref) => {
    const clean = ref.replace(/^\.\//, "");
    return joinRepo(directoryOf(entry.path), clean) === record.path || clean === record.path;
  })).map((entry) => entry.path);
  return respond(index, {
    path: record.path,
    imports: graph.imports.get(record.path) ?? [],
    ...(graph.external.has(record.path) ? { external: graph.external.get(record.path) } : {}),
    importers: graph.importers.get(record.path) ?? [],
    tests: graph.tests.get(record.path) ?? [],
    ...(graph.sources.has(record.path) ? { sources: graph.sources.get(record.path) } : {}),
    docs,
    units: await unitsTouching(index.root, record.path),
    findings: await openFindingsFor(index.root, record.path),
  });
}

const MAX_REFERENCES = 50;

/** Definiciones de un símbolo: por nombre exacto y, si no hay ninguna, sin distinguir mayúsculas. */
function definitionsOf(records, name) {
  const matching = (compare) => records.flatMap((record) => (record.symbols ?? []).filter((entry) => compare(entry.name))
    .map((entry) => ({ record, entry })));
  const exact = matching((candidate) => candidate === name);
  return exact.length ? exact : matching((candidate) => candidate.toLowerCase() === name.toLowerCase());
}

/** Tope de líneas de una lectura acotada (M3): por defecto y máximo. */
export const READ_LIMITS = Object.freeze({ default_lines: 200, max_lines: 400 });

const lineCap = (value) => (Number.isInteger(value) && value > 0 ? Math.min(value, READ_LIMITS.max_lines) : READ_LIMITS.default_lines);

async function linesOf(root, path) {
  return (await readFile(join(root, path), "utf8")).split(/\r?\n/);
}

/**
 * `symbol` (M3, 6.0.0): el código de una definición por nombre, acotado en
 * líneas. Leer el fichero entero para ver una función era la forma más cara de
 * contestar la pregunta más común.
 */
export async function symbolSource({ project = ".", symbol, path, maxLines, ...options } = {}) {
  if (typeof symbol !== "string" || !symbol.trim()) throw new Error("symbol requiere el nombre del símbolo");
  const index = await refreshProjectIndex({ project, ...options });
  const only = path === undefined ? null : recordFor(index, path).path;
  const found = definitionsOf(indexedRecords(index), symbol.trim()).filter(({ record }) => !only || record.path === only);
  if (!found.length) throw new Error(`INDEX-SYMBOL-UNKNOWN: ${symbol} no tiene definición indexada${only ? ` en ${only}` : ""}; búscalo con find`);
  const cap = lineCap(maxLines);
  const shown = found.slice(0, 3);
  const definitions = await Promise.all(shown.map(async ({ record, entry }) => {
    const lines = await linesOf(index.root, record.path);
    const end = Math.min(entry.end ?? entry.line, entry.line + cap - 1, lines.length);
    return { at: `${record.path}:${entry.line}`, name: entry.name, kind: entry.kind, lines: `${entry.line}-${end}`,
      ...(end < (entry.end ?? entry.line) ? { truncated: { shown: end - entry.line + 1, total: entry.end - entry.line + 1 } } : {}),
      code: lines.slice(entry.line - 1, end).join("\n") };
  }));
  return respond(index, { symbol: symbol.trim(), definitions,
    ...(found.length > shown.length ? { others: found.slice(shown.length).map(({ record, entry }) => `${record.path}:${entry.line}`) } : {}) });
}

/**
 * `read` (M3, 6.0.0): un rango de líneas acotado de un fichero indexado. Pasa
 * por las mismas exclusiones del índice: nada fuera del proyecto, nada sensible
 * por nombre o contenido, nada binario ni del arnés.
 */
export async function readRange({ project = ".", path, from, to, ...options } = {}) {
  const index = await refreshProjectIndex({ project, ...options });
  const record = recordFor(index, path);
  const lines = await linesOf(index.root, record.path);
  const start = Number.isInteger(from) && from > 0 ? Math.min(from, lines.length) : 1;
  const wanted = Number.isInteger(to) && to >= start ? to : start + READ_LIMITS.default_lines - 1;
  const end = Math.min(wanted, start + READ_LIMITS.max_lines - 1, lines.length);
  return respond(index, { path: record.path, lines: `${start}-${end}`, total: lines.length,
    ...(end < Math.min(wanted, lines.length) ? { truncated: { max_lines: READ_LIMITS.max_lines } } : {}),
    code: lines.slice(start - 1, end).join("\n") });
}

/**
 * `nilo where SYMBOL`: dónde se define y dónde se usa. Las referencias se
 * buscan en los ficheros que importan el que lo define y en los que lo nombran
 * entre sus términos: es una búsqueda acotada, y la respuesta lo declara.
 */
export async function whereSymbol({ project = ".", symbol, limit, ...options } = {}) {
  if (typeof symbol !== "string" || !symbol.trim()) throw new Error("where requiere SYMBOL: el nombre que buscas");
  const index = await refreshProjectIndex({ project, ...options });
  const name = symbol.trim();
  const records = indexedRecords(index);
  const definitions = definitionsOf(records, name);
  const graph = projectGraph(index);
  const tokens = tokenize(name);
  const candidates = new Set();
  for (const { record } of definitions) {
    candidates.add(record.path);
    for (const importer of graph.importers.get(record.path) ?? []) candidates.add(importer);
  }
  for (const record of records) if (tokens.length && tokens.every((token) => (record.terms ?? []).includes(token))) candidates.add(record.path);
  const pattern = new RegExp(`(?<![\\w$])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w$])`);
  const definitionLines = new Set(definitions.map(({ record, entry }) => `${record.path}:${entry.line}`));
  const references = [];
  let truncated = false;
  for (const path of [...candidates].sort()) {
    let text;
    try { text = await readFile(join(index.root, path), "utf8"); } catch { continue; }
    const lines = text.split(/\r?\n/);
    for (let line = 0; line < lines.length; line += 1) {
      if (!pattern.test(lines[line]) || definitionLines.has(`${path}:${line + 1}`)) continue;
      if (references.length >= limitOf(limit ?? MAX_REFERENCES)) { truncated = true; break; }
      const value = lines[line].trim();
      references.push({ at: `${path}:${line + 1}`, snippet: value.length > SNIPPET_CHARS ? `${value.slice(0, SNIPPET_CHARS)}…` : value });
    }
    if (truncated) break;
  }
  const defined = await snippets(index.root, definitions.map(({ record, entry }) => ({ path: record.path, line: entry.line })));
  return respond(index, {
    symbol: name,
    definitions: definitions.map(({ record, entry }) => ({ at: `${record.path}:${entry.line}`, kind: entry.kind,
      lines: `${entry.line}-${entry.end}`, snippet: defined.get(`${record.path}:${entry.line}`) ?? "" })),
    references,
    references_scope: "importadores de la definición y ficheros que nombran el símbolo entre sus términos",
    ...(truncated ? { limited: { limit: limitOf(limit ?? MAX_REFERENCES) } } : {}),
  });
}

// --- el índice al servicio de las units (K4) ----------------------------------

/** Un patrón sin comodines nombra un fichero concreto. */
function literalPath(pattern) {
  return !/[*?[\]{}]/.test(pattern);
}

function matchesAny(path, patterns) {
  return patterns.some((pattern) => pathMatchesPattern(path, pattern));
}

/** Sólo si el índice ya existe: ni un brief ni una validación lo construyen como efecto secundario. */
async function builtIndex(project) {
  const root = await resolveProject(project);
  try { await stat(indexPaths(root).meta); } catch { return null; }
  return refreshProjectIndex({ project: root }).catch(() => null);
}

/**
 * Lo que rodea a lo que la unit va a escribir, en el orden en que conviene
 * leerlo: lo que esos ficheros importan, sus pruebas y quien los importa. Sin
 * índice construido devuelve `null` y la lectura sigue como siempre.
 */
export async function relatedReadPaths({ project = ".", writePatterns = [] } = {}) {
  const index = await builtIndex(project);
  if (!index) return null;
  const graph = projectGraph(index);
  const written = indexedRecords(index).map((record) => record.path).filter((path) => matchesAny(path, writePatterns));
  const ordered = [];
  const add = (path) => { if (!ordered.includes(path) && !written.includes(path)) ordered.push(path); };
  for (const path of written) for (const target of graph.imports.get(path) ?? []) add(target);
  for (const path of written) for (const test of graph.tests.get(path) ?? []) add(test);
  for (const path of written) for (const importer of graph.importers.get(path) ?? []) add(importer);
  return ordered.slice(0, 200);
}

const CREATION = /\b(?:cre[ae]\w*|nuev[oa]s?|new|add\w*|añad\w*|introduc\w*)\b/i;
const TEST_RUNNER = /(?:^|\s)(?:node\s+--test|npm\s+(?:run\s+)?test|pnpm\s+(?:run\s+)?test|yarn\s+test|npx\s+(?:jest|vitest|mocha)|jest|vitest|mocha|pytest|go\s+test|cargo\s+test|rspec|phpunit|dotnet\s+test|mvn\s+test|gradle\w*\s+test)\b/;

/**
 * Advertencias de `code:unit:validate` que sólo el índice puede dar. Son
 * avisos: nada de lo que hoy pasa se convierte en error.
 */
export async function unitIndexWarnings({ project = ".", unit } = {}) {
  const index = await builtIndex(project);
  if (!index || !unit?.scope) return [];
  const warnings = [];
  const writePatterns = unit.scope.write_paths ?? [];
  const files = new Set(indexedRecords(index).map((record) => record.path));
  const intent = [unit.objective?.outcome, ...(unit.contract?.outputs ?? []), ...(unit.implementation_guidance?.required ?? [])]
    .filter((text) => typeof text === "string");
  for (const pattern of writePatterns.filter(literalPath)) {
    const exists = files.has(pattern) || [...files].some((path) => path.startsWith(`${pattern.replace(/\/+$/, "")}/`));
    if (exists) continue;
    const declared = intent.some((text) => text.includes(pattern) && CREATION.test(text));
    if (!declared) warnings.push(`write_paths: ${pattern} no existe en el proyecto y la unit no declara que lo crea; si es nuevo, dilo en objective o contract.outputs`);
  }
  const graph = projectGraph(index);
  const written = [...files].filter((path) => matchesAny(path, writePatterns));
  const outside = new Set();
  // Las pruebas que lo importan no son radio de impacto: son las relacionadas, y tienen su propio aviso.
  for (const path of written) {
    for (const importer of graph.importers.get(path) ?? []) if (!matchesAny(importer, writePatterns) && !isTestPath(importer)) outside.add(importer);
  }
  if (outside.size) {
    const list = [...outside].sort();
    warnings.push(`radio de impacto: ${list.length} fichero(s) fuera de write_paths importan lo que la unit cambia `
      + `(${list.slice(0, 5).join(", ")}${list.length > 5 ? ", …" : ""}); un cambio de firma los rompe sin que la unit pueda arreglarlos`);
  }
  const related = [...new Set(written.flatMap((path) => graph.tests.get(path) ?? []))].sort();
  const command = unit.acceptance?.test_command ?? "";
  if (related.length) {
    const named = command.split(/\s+/).filter((token) => /[\/]|\.(?:test|spec)\.|_test\.|test_/.test(token)).map((token) => token.replace(/^["']|["']$/g, "").replaceAll("\\", "/"));
    const runsRelated = named.length ? named.some((token) => related.some((test) => test === token || test.startsWith(`${token.replace(/\/+$/, "")}/`)))
      : TEST_RUNNER.test(command);
    if (!runsRelated) {
      warnings.push(`acceptance.test_command (${command}) no ejecuta ninguna de las pruebas relacionadas con write_paths `
        + `(${related.slice(0, 5).join(", ")}${related.length > 5 ? ", …" : ""})`);
    }
  }
  return warnings;
}

// --- refresco de lo editado (K5) ---------------------------------------------------

/**
 * Pone al día sólo las rutas que se acaban de editar. Lo llama el hook de
 * edición: sin índice construido no hace nada, porque construirlo entero en
 * mitad de una edición es justo el coste que el hook tiene prohibido.
 */
export async function refreshIndexedPaths({ project = ".", paths = [] } = {}) {
  const started = Date.now();
  const root = await resolveProject(project);
  const stored = await readStored(root);
  if (!stored) return { refreshed: [], skipped: "no-index", how: "nilo index" };
  const refreshed = [];
  for (const raw of paths) {
    const path = String(raw ?? "").replaceAll("\\", "/").replace(/^\.\//, "");
    if (!path || path.startsWith("/") || /^[A-Za-z]:/.test(path) || path.split("/").includes("..")) continue;
    const reason = excludedByPath(path);
    let info = null;
    try { info = await stat(join(root, path)); } catch { info = null; }
    if (reason || !info?.isFile()) {
      if (stored.records.delete(path)) refreshed.push({ path, action: "removed" });
      continue;
    }
    const record = await indexFile(root, path, info, stored.meta.limits, stored.records.get(path));
    if (!record) continue;
    stored.records.set(path, record);
    refreshed.push({ path, action: record.excluded ? `excluded:${record.excluded}` : "indexed" });
  }
  const now = new Date().toISOString();
  const tally = counts(stored.records);
  const meta = { ...stored.meta, updated_at: refreshed.length ? now : stored.meta.updated_at, verified_at: stored.meta.verified_at,
    counts: { indexed: tally.indexed, excluded: { ...stored.meta.counts.excluded, ...tally.excluded } } };
  if (refreshed.length) await persist(root, meta, stored.records, true);
  return { refreshed, duration_ms: Date.now() - started };
}
