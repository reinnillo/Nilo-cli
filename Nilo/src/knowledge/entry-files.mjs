import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { underRoot } from "#core/paths";
import { sha256 } from "#core/json";
import { SENSITIVE_NAMES } from "#core/untrusted-text";

/**
 * Lo común de las colecciones de entradas en ficheros Markdown de `.Nilo/` (la
 * memoria y las notas, 1.4.0): su frontmatter, las fuentes que citan con su
 * hash y el tema que se deriva de ellas. Cada colección decide sus campos; aquí
 * sólo está cómo se leen, se escriben y se comprueban.
 */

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
export function parseFrontmatter(text) {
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

/** Un valor de frontmatter entre comillas, que `parseFrontmatter` lee tal cual. */
export const quoted = (value) => JSON.stringify(value);

/** `ruta sha256:hex`: una fuente tal como la escribe Nilo. */
export function parseSource(value) {
  const match = /^(.+?)\s+sha256:([0-9a-f]{64})$/.exec(String(value).trim());
  return match ? { path: match[1], sha256: match[2] } : { path: String(value).trim(), sha256: null };
}

/** Una fuente como línea de frontmatter. */
export const renderSource = (source) => quoted(`${source.path} sha256:${source.sha256}`);

/** El sha256 de una fuente, leída dentro de la instalación; `null` si ya no existe. */
export async function sourceHash(root, path) {
  const absolute = underRoot(root, path);
  try {
    if (!(await stat(absolute)).isFile()) return null;
    return sha256(await readFile(absolute));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Las fuentes que cita una entrada, con el sha256 de su contenido de ahora. Se
 * rechaza una ruta fuera de la instalación, un fichero sensible, la propia
 * colección (`own`, su directorio relativo) y lo que no existe; `fail(code,
 * detalle)` da el error con el prefijo de la colección.
 */
export async function citeSources(root, paths, { own, ownLabel, fail }) {
  const sources = [];
  for (const raw of [...new Set(paths)]) {
    const path = raw.replaceAll("\\", "/").replace(/^\.\//, "");
    underRoot(root, path);
    if (path.split("/").some((segment) => SENSITIVE_NAMES.test(segment))) throw fail("SOURCE-SENSITIVE", `${path} es un fichero sensible: no se cita`);
    if (path === own || path.startsWith(`${own}/`)) throw fail("SOURCE-INVALID", `${path} es ${ownLabel}: cita lo que la respalda`);
    const hash = await sourceHash(root, path);
    if (!hash) throw fail("SOURCE-MISSING", `${path} no es un fichero de la instalación`);
    sources.push({ path, sha256: hash });
  }
  return sources;
}

/**
 * El tema de una entrada: el que se le dio con `--topic` o, si no, el repo bajo
 * la raíz que contiene sus fuentes (el más cercano con `.git`; la raíz se llama
 * como su carpeta). Fuentes en varios repos: `ecosistema`; sin fuentes: `general`.
 */
export function entryTopic(root, entry) {
  if (entry.topic) return entry.topic;
  const repos = new Set(entry.sources.map((source) => {
    const segments = source.path.replaceAll("\\", "/").split("/").slice(0, -1);
    for (let depth = segments.length; depth > 0; depth -= 1) {
      if (existsSync(join(root, ...segments.slice(0, depth), ".git"))) return segments.slice(0, depth).join("/").toLowerCase();
    }
    return basename(root).toLowerCase();
  }));
  if (!repos.size) return "general";
  return repos.size === 1 ? [...repos][0] : "ecosistema";
}

/** Un tema válido: minúsculas, cifras y `._/-`, hasta 80. */
export const TOPIC = /^[a-z0-9][a-z0-9._\/-]{0,79}$/;
