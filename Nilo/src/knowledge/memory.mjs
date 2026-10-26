import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { resolveProject, underRoot } from "#core/paths";
import { sha256, writeTextAtomic } from "#core/json";
import { SENSITIVE_NAMES, containsSensitiveMaterial } from "#core/untrusted-text";

/**
 * La memoria del proyecto (M2, 17.0.0): la memoria automática del proveedor,
 * movida a `.Nilo/memory/` por la integración (M1) y con esteroides de Nilo.
 *
 * Hasta 16.0.0 Nilo mantenía su propio índice del código, que sólo respondía si
 * el modelo lo llamaba; la memoria nativa entra sola en cada sesión. Aquí se
 * fija su formato, que es lo que hace que el modelo la use bien:
 *
 * - un hecho por fichero, con el frontmatter de la memoria nativa (`name`,
 *   `description`, `metadata.type`) y las fuentes que cita con su sha256, para
 *   saber cuándo envejece;
 * - `MEMORY.md`, una línea por entrada, derivado de los ficheros y dentro de lo
 *   que el proveedor carga al abrir sesión (200 líneas o 25 KB): lo que sobra
 *   no lo ve nadie.
 *
 * Una entrada escrita a mano o por el proveedor, sin fuentes, se lee igual.
 */

/** Dónde vive la memoria del proyecto, relativa a la instalación. */
export const MEMORY_DIRECTORY = ".Nilo/memory";
export const MEMORY_INDEX = "MEMORY.md";
export const MEMORY_TYPES = Object.freeze(["user", "feedback", "project", "reference"]);
/** Lo que Claude Code carga de `MEMORY.md` al abrir sesión: lo que pase de ahí no llega al modelo. */
export const MEMORY_INDEX_BUDGET = Object.freeze({ lines: 200, bytes: 25_000 });
/** Una línea del índice tiene que decir de qué trata la entrada, no contenerla. */
export const MEMORY_DESCRIPTION_MAX = 200;
const NAME = /^[a-z0-9][a-z0-9-]{1,79}$/;
const INDEX_HEADER = ["# Memoria del proyecto", "", "Una línea por entrada; el detalle está en su fichero. Lo escribe `nilo memory:add`.", ""];

export function memoryPaths(root) {
  const directory = join(root, ...MEMORY_DIRECTORY.split("/"));
  return { directory, index: join(directory, MEMORY_INDEX) };
}

const scalar = (raw) => {
  const value = raw.trim();
  if (value.startsWith("\"")) { try { return JSON.parse(value); } catch { return value; } }
  return value.replace(/^'(.*)'$/, "$1");
};

/**
 * El frontmatter que escriben Nilo y el proveedor: claves de primer nivel,
 * `metadata` con las suyas y listas de `- valor`. No es un parser de YAML
 * general: lo que no entiende lo deja fuera, y la entrada se sigue leyendo.
 */
function parseFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!match) return { fields: {}, body: text };
  const fields = {};
  // La clave abierta (sin valor en su línea) de cada nivel: es un mapa si le
  // siguen pares más sangrados, y una lista si le siguen `- valor`.
  let open = null;
  let parent = null;
  for (const line of match[1].split(/\r?\n/)) {
    const item = /^\s*-\s+(.*)$/.exec(line);
    if (item) {
      if (open && !Array.isArray(open.owner[open.key])) open.owner[open.key] = [];
      if (open) open.owner[open.key].push(scalar(item[1]));
      continue;
    }
    const pair = /^(\s*)([A-Za-z_][\w-]*):(?:\s+(.*))?$/.exec(line);
    if (!pair) continue;
    const [, indent, key, value] = pair;
    if (!indent) parent = null;
    const owner = indent && parent && !Array.isArray(parent) ? parent : fields;
    if (value === undefined || value === "") {
      owner[key] = {};
      open = { owner, key };
      if (!indent) parent = owner[key];
      continue;
    }
    open = null;
    owner[key] = scalar(value);
  }
  return { fields, body: text.slice(match[0].length) };
}

/** `ruta sha256:hex`: la fuente tal como la escribe `nilo memory:add`. */
function parseSource(value) {
  const match = /^(.+?)\s+sha256:([0-9a-f]{64})$/.exec(String(value).trim());
  return match ? { path: match[1], sha256: match[2] } : { path: String(value).trim(), sha256: null };
}

/** Una entrada de la memoria leída de su fichero. */
export function parseMemoryEntry(text, file) {
  const { fields, body } = parseFrontmatter(text);
  const metadata = fields.metadata && typeof fields.metadata === "object" && !Array.isArray(fields.metadata) ? fields.metadata : {};
  const firstLine = body.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "";
  const staleSources = Array.isArray(metadata.stale_sources) ? metadata.stale_sources : [];
  return {
    file,
    name: typeof fields.name === "string" && fields.name ? fields.name : file.replace(/\.md$/i, ""),
    description: typeof fields.description === "string" && fields.description ? fields.description : firstLine.slice(0, MEMORY_DESCRIPTION_MAX),
    type: metadata.type ?? fields.type ?? null,
    sources: (Array.isArray(metadata.sources) ? metadata.sources : []).map(parseSource),
    stale: metadata.stale_since ? { since: metadata.stale_since, sources: staleSources } : null,
    body: body.trim(),
  };
}

const quoted = (value) => JSON.stringify(value);

/** El fichero de una entrada: el frontmatter de la memoria nativa, con las fuentes y su obsolescencia en `metadata`. */
export function renderMemoryEntry(entry) {
  const lines = ["---", `name: ${entry.name}`, `description: ${quoted(entry.description)}`, "metadata:", `  type: ${entry.type}`];
  if (entry.sources.length) lines.push("  sources:", ...entry.sources.map((source) => `    - ${quoted(`${source.path} sha256:${source.sha256}`)}`));
  if (entry.stale) lines.push(`  stale_since: ${quoted(entry.stale.since)}`, "  stale_sources:", ...entry.stale.sources.map((path) => `    - ${quoted(path)}`));
  lines.push("---", "", entry.body.trim(), "");
  return lines.join("\n");
}

/** Las entradas de la memoria, por nombre. Sin directorio, ninguna. */
export async function readMemory(root) {
  const { directory } = memoryPaths(root);
  const files = await readdir(directory).catch((error) => { if (error.code === "ENOENT") return []; throw error; });
  const entries = [];
  for (const file of files.filter((name) => /\.md$/i.test(name) && name !== MEMORY_INDEX).sort()) {
    entries.push(parseMemoryEntry(await readFile(join(directory, file), "utf8"), file));
  }
  return entries.sort((left, right) => left.name.localeCompare(right.name));
}

/** La línea del índice: el nombre enlazado a su fichero, de qué trata y si sus fuentes cambiaron. */
function indexLine(entry) {
  const description = entry.description.replace(/\s+/g, " ").trim();
  return `- [${entry.name}](${entry.file}) — ${description}${entry.stale ? " · OBSOLETA: sus fuentes cambiaron; verifícala antes de usarla" : ""}`;
}

export function renderMemoryIndex(entries) {
  return `${[...INDEX_HEADER, ...entries.map(indexLine)].join("\n")}\n`;
}

/** Cuánto ocupa el índice frente a lo que el proveedor carga. */
export function indexBudget(entries) {
  const text = renderMemoryIndex(entries);
  const lines = text.split("\n").length - 1;
  const bytes = Buffer.byteLength(text, "utf8");
  return { lines, bytes, max_lines: MEMORY_INDEX_BUDGET.lines, max_bytes: MEMORY_INDEX_BUDGET.bytes,
    within: lines <= MEMORY_INDEX_BUDGET.lines && bytes <= MEMORY_INDEX_BUDGET.bytes };
}

/** Reescribe `MEMORY.md` desde los ficheros: el índice es una vista, nunca una segunda fuente. */
export async function writeMemoryIndex(root, entries = null) {
  const current = entries ?? await readMemory(root);
  await writeTextAtomic(memoryPaths(root).index, renderMemoryIndex(current));
  return indexBudget(current);
}

const normalizedText = (text) => String(text ?? "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, " ").trim();

function memoryError(code, detail) {
  const error = new Error(`${code}: ${detail}`);
  error.code = code;
  return error;
}

/** El sha256 de una fuente, leída dentro de la instalación; `null` si ya no existe. */
async function sourceHash(root, path) {
  const absolute = underRoot(root, path);
  try {
    if (!(await stat(absolute)).isFile()) return null;
    return sha256(await readFile(absolute));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

/** Las fuentes de una entrada cuyo contenido ya no es el que citó. */
export async function changedSources(root, entry) {
  const changed = [];
  for (const source of entry.sources) {
    if (!source.sha256) continue;
    if ((await sourceHash(root, source.path)) !== source.sha256) changed.push(source.path);
  }
  return changed;
}

function validEntry({ name, description, type, body }) {
  if (typeof name !== "string" || !NAME.test(name)) throw memoryError("MEMORY-NAME-INVALID", `--name debe ser un slug en minúsculas (a-z, 0-9 y guiones, 2-80): ${name}`);
  if (typeof description !== "string" || !description.trim() || /[\r\n]/.test(description)) {
    throw memoryError("MEMORY-DESCRIPTION-INVALID", "--description es una línea que dice de qué trata la entrada");
  }
  if (description.length > MEMORY_DESCRIPTION_MAX) throw memoryError("MEMORY-DESCRIPTION-INVALID", `--description excede ${MEMORY_DESCRIPTION_MAX} caracteres: el detalle va en --body`);
  if (!MEMORY_TYPES.includes(type)) throw memoryError("MEMORY-TYPE-INVALID", `--type debe ser ${MEMORY_TYPES.join(", ")}`);
  if (typeof body !== "string" || !body.trim()) throw memoryError("MEMORY-BODY-REQUIRED", "--body lleva el hecho");
  if (containsSensitiveMaterial(`${description}\n${body}`)) throw memoryError("MEMORY-SENSITIVE", "la entrada lleva un secreto: la memoria nombra dónde está, nunca su valor");
}

/**
 * `nilo memory:add`: escribe (o reescribe, con el mismo nombre) una entrada y
 * su línea del índice. Cada `--path` es una fuente que el hecho cita: se guarda
 * con el sha256 de su contenido de ahora, y reescribir la entrada lo renueva y
 * le quita la marca de obsoleta. Rechaza la entrada que repite la descripción de
 * otra (se actualiza la existente) y la que dejaría el índice fuera de lo que el
 * proveedor carga.
 */
export async function writeMemory({ project = ".", name, description, type = "project", body, paths = [] } = {}) {
  const root = await resolveProject(project);
  validEntry({ name, description, type, body });
  const sources = [];
  for (const raw of [...new Set(paths)]) {
    const path = raw.replaceAll("\\", "/").replace(/^\.\//, "");
    underRoot(root, path);
    if (path.split("/").some((segment) => SENSITIVE_NAMES.test(segment))) throw memoryError("MEMORY-SOURCE-SENSITIVE", `${path} es un fichero sensible: no se cita`);
    if (path === MEMORY_DIRECTORY || path.startsWith(`${MEMORY_DIRECTORY}/`)) throw memoryError("MEMORY-SOURCE-INVALID", `${path} es la propia memoria: cita lo que la respalda`);
    const hash = await sourceHash(root, path);
    if (!hash) throw memoryError("MEMORY-SOURCE-MISSING", `${path} no es un fichero de la instalación`);
    sources.push({ path, sha256: hash });
  }
  const existing = await readMemory(root);
  const others = existing.filter((entry) => entry.name !== name);
  const duplicate = others.find((entry) => normalizedText(entry.description) === normalizedText(description));
  if (duplicate) {
    throw memoryError("MEMORY-DUPLICATE", `${duplicate.name} ya dice lo mismo: actualízala con nilo memory:add --name ${duplicate.name}`);
  }
  const previous = existing.find((entry) => entry.name === name);
  const entry = { file: previous?.file ?? `${name}.md`, name, description: description.trim(), type, body: body.trim(), sources, stale: null };
  const next = [...others, entry].sort((left, right) => left.name.localeCompare(right.name));
  const budget = indexBudget(next);
  if (!budget.within) {
    throw memoryError("MEMORY-INDEX-FULL", `el índice pasaría a ${budget.lines} líneas y ${budget.bytes} bytes, más de lo que el proveedor carga `
      + `(${MEMORY_INDEX_BUDGET.lines} líneas, ${MEMORY_INDEX_BUDGET.bytes} bytes): consolida entradas antes de añadir otra`);
  }
  await writeTextAtomic(join(memoryPaths(root).directory, entry.file), renderMemoryEntry(entry));
  await writeMemoryIndex(root, next);
  return { status: previous ? "updated" : "created", entry: { name, file: `${MEMORY_DIRECTORY}/${entry.file}`, type, sources }, index: budget };
}

/**
 * `nilo memory:list`: cada entrada con su estado. `stale` la marcó el curador;
 * `changed` son fuentes que cambiaron sin marcar todavía (se editaron fuera del
 * flujo). Las duplicadas y el presupuesto, para consolidar.
 */
export async function memoryStatus({ project = "." } = {}) {
  const root = await resolveProject(project);
  const entries = await readMemory(root);
  const listed = [];
  for (const entry of entries) {
    const changed = await changedSources(root, entry);
    listed.push({ name: entry.name, file: `${MEMORY_DIRECTORY}/${entry.file}`, type: entry.type, description: entry.description,
      sources: entry.sources.length, ...(entry.stale ? { stale: entry.stale } : {}), ...(changed.length ? { changed } : {}) });
  }
  const groups = new Map();
  for (const entry of entries) {
    const key = normalizedText(entry.description);
    groups.set(key, [...(groups.get(key) ?? []), entry.name]);
  }
  return { directory: MEMORY_DIRECTORY, index: `${MEMORY_DIRECTORY}/${MEMORY_INDEX}`, entries: listed,
    duplicates: [...groups.values()].filter((names) => names.length > 1), budget: indexBudget(entries) };
}
