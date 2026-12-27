import { open, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { SKIP_DIRECTORIES, outsideProject } from "#core/project-boundary";
import { MEMORY_DIRECTORY, MEMORY_INDEX } from "#knowledge/memory";

/**
 * Dónde guarda Claude Code su memoria si nadie se lo dice (ME1 y ME2, 1.8.2): `<configuración>/projects/<ruta>/memory/`,
 * con la ruta del proyecto escrita con guiones. Aquí se reconoce qué carpetas son de este proyecto y de las que tiene
 * dentro. Dos rutas distintas pueden dar el mismo nombre (`web-api` y `web/api`): lo que lo aclara es la carpeta de
 * trabajo que anotan las sesiones guardadas a su lado, y lo que no se puede aclarar no se toma por propio.
 */

const folded = (value) => (process.platform === "win32" ? value.toLowerCase() : value);
/** La ruta de un proyecto como la escribe Claude Code en el nombre de su carpeta. */
export const claudeSlug = (path) => resolve(path).replace(/[^A-Za-z0-9]/g, "-");
const piece = (name) => folded(name.replace(/[^A-Za-z0-9]/g, "-"));

const directories = async (path) => (await readdir(path, { withFileTypes: true }).catch(() => []))
  .filter((entry) => entry.isDirectory() && !SKIP_DIRECTORIES.has(entry.name)).map((entry) => entry.name);

/** Las carpetas bajo `base` cuyo nombre con guiones es `rest`: normalmente ninguna o una. */
async function foldersNamed(base, rest) {
  if (rest === "") return [base];
  const found = [];
  for (const name of await directories(base)) {
    const own = `-${piece(name)}`;
    if (rest === own || rest.startsWith(`${own}-`)) found.push(...await foldersNamed(join(base, name), rest.slice(own.length)));
  }
  return found;
}

/** Las carpetas de trabajo que anotan las sesiones guardadas en una carpeta de Claude; basta el principio de unas pocas. */
async function recordedFolders(folder, { files = 5, bytes = 65_536 } = {}) {
  const names = (await readdir(folder).catch(() => [])).filter((name) => name.endsWith(".jsonl")).slice(0, files);
  const seen = new Set();
  for (const name of names) {
    const handle = await open(join(folder, name), "r").catch(() => null);
    if (!handle) continue;
    try {
      const buffer = Buffer.alloc(bytes);
      const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
      for (const [, cwd] of buffer.toString("utf8", 0, bytesRead).matchAll(/"cwd":("(?:[^"\\]|\\.)*")/g)) { try { seen.add(JSON.parse(cwd)); } catch { /* una línea cortada */ } }
    } finally { await handle.close(); }
  }
  return [...seen];
}

/**
 * De quién es la carpeta `slug` de Claude: `{ own: true, folder }` (este proyecto o una carpeta suya), `{ own: false }`
 * o `{ own: null }` si dos rutas dan ese nombre y nada dice cuál es.
 */
export async function claudeFolderOwner(root, slug, projects = null) {
  const [name, base] = [folded(slug), folded(claudeSlug(root))];
  if (name !== base && !name.startsWith(`${base}-`)) return { own: false };
  const inside = await foldersNamed(root, name.slice(base.length));
  if (!inside.length) return { own: false };
  const recorded = projects ? await recordedFolders(join(projects, slug)) : [];
  if (recorded.length) return recorded.some((cwd) => !outsideProject(root, cwd)) ? { own: true, folder: inside[0] } : { own: false };
  const parent = dirname(resolve(root));
  const beside = [];
  for (const other of await directories(parent)) {
    const own = folded(claudeSlug(join(parent, other)));
    if (other !== basename(resolve(root)) && (name === own || name.startsWith(`${own}-`))) beside.push(...await foldersNamed(join(parent, other), name.slice(own.length)));
  }
  return beside.length || inside.length > 1 ? { own: null } : { own: true, folder: inside[0] };
}

/** La carpeta de configuración de Claude Code en este entorno. */
export const claudeHome = (env = process.env) => env.CLAUDE_CONFIG_DIR ?? join(env.USERPROFILE ?? env.HOME ?? homedir(), ".claude");

/**
 * Si `path` es una nota de la memoria que escribe Claude: `{ place: "project", file }` en la del proyecto,
 * `{ place: "claude", file }` en la que Claude usaba antes para él, o null.
 */
export async function providerNote(root, path) {
  const absolute = resolve(root, path).replaceAll("\\", "/");
  const file = basename(absolute);
  if (!/\.md$/i.test(file)) return null;
  if (folded(dirname(absolute)) === folded(resolve(root, MEMORY_DIRECTORY).replaceAll("\\", "/"))) return { place: "project", file, index: file === MEMORY_INDEX, absolute };
  const [, projects, slug] = /^(.*\/projects)\/([^/]+)\/memory\/[^/]+$/.exec(absolute) ?? [];
  if (!slug || !(await claudeFolderOwner(root, slug, projects)).own) return null;
  return { place: "claude", file, index: file === MEMORY_INDEX, absolute };
}
