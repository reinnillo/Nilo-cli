import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { withLock } from "#core/lock";
import { exists, harnessPaths, ownerHome } from "#core/paths";
import { sameRoot } from "#autonomy/machine";

/**
 * Los proyectos con Nilo de este equipo (CP1, 1.8.0), en `NILO_HOME/installed-projects.json`.
 * Se apuntan solos al instalar Nilo en uno, al ponerlo al día y al abrir una sesión
 * en él. Saber cuáles hay no da permiso para nada: abrirlos al chat o actualizarlos lo
 * decide el propietario. Buscarlos por el disco sería lento y encontraría copias.
 */
const listPath = (env) => join(ownerHome(env), "installed-projects.json");
const UNWRITABLE = new Set(["EACCES", "EPERM", "EROFS"]);

const readRoots = async (env) => ((await exists(listPath(env))) ? (await readJson(listPath(env))).projects ?? [] : []);

/** Un worktree de git es otra copia de trabajo de un proyecto, no otro proyecto. */
async function isWorktree(root) {
  const pointer = await readFile(join(root, ".git"), "utf8").catch((error) => { if (["ENOENT", "EISDIR", "EACCES", "EPERM"].includes(error.code)) return ""; throw error; });
  return /^gitdir:.*[\\/]worktrees[\\/]/m.test(pointer);
}

/** Apunta un proyecto. Donde no se puede escribir, como dentro del encierro del chat, no se apunta y nada falla. */
export async function rememberProject(root, env = process.env) {
  if ((await readRoots(env)).some((other) => sameRoot(other, root)) || await isWorktree(root)) return;
  try {
    await withLock(join(ownerHome(env), "locks"), "installed-projects", async () => {
      const roots = await readRoots(env);
      if (!roots.some((other) => sameRoot(other, root))) await writeJsonAtomic(listPath(env), { schema_version: "1.0.0", projects: [...roots, root].sort() });
    });
  } catch (error) { if (!UNWRITABLE.has(error.code)) throw error; }
}

/** Los apuntados, y los de `others`, que siguen en su sitio, cada uno una vez. */
export async function installedProjects({ others = [], env = process.env } = {}) {
  const roots = [...await readRoots(env), ...others].filter((root, index, all) => all.findIndex((other) => sameRoot(other, root)) === index);
  const kept = await Promise.all(roots.map(async (root) => await exists(harnessPaths(root).config) && !await isWorktree(root)));
  return roots.filter((_, index) => kept[index]);
}
