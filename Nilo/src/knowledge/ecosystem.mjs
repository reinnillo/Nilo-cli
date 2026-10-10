import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { readJson } from "#core/json";
import { exists } from "#core/paths";

/**
 * Los servicios de un ecosistema (R1, 10.1.0). Un servicio es un proyecto con
 * `.Nilo/config.json` bajo `ecosystem_root`. Hasta 10.1.0 lo recorrían
 * `storage` (las bandejas de señales) y `reconcileKnowledge`, cada uno con su
 * búsqueda y su lista de directorios que saltar, y ninguno daba la identidad del
 * servicio: para dirigirle algo hace falta nombrarlo. Aquí se enumeran una vez.
 */

/** Directorios donde no vive un proyecto Nilo: dependencias, salidas de build y estado de herramientas. */
const SKIP = new Set([".git", ".svn", ".Nilo", ".claude", ".codex", ".agents", "node_modules", "vendor", "dist", "build",
  "coverage", ".next", ".nuxt", ".output", "__pycache__", ".pytest_cache", ".venv", "venv", "storage", "uploads", "volumes"]);

/**
 * Las raíces de los proyectos Nilo bajo `ecosystemRoot`, ordenadas. Con `nested`
 * también busca dentro de un proyecto (la reconciliación de conocimiento revisa
 * los anidados); sin él, un proyecto es una hoja. `budget` (el de `storage`)
 * acota directorios y proyectos.
 */
export async function ecosystemProjectRoots(ecosystemRoot, { nested = false, budget = null } = {}) {
  const roots = [];
  const queue = [resolve(ecosystemRoot)];
  while (queue.length) {
    if (budget && !budget.take("directories")) break;
    const directory = queue.shift();
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    if (await exists(join(directory, ".Nilo", "config.json"))) {
      if (budget && !budget.take("projects")) break;
      roots.push(directory);
      if (!nested) continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || SKIP.has(entry.name)) continue;
      queue.push(join(directory, entry.name));
    }
  }
  return [...new Set(roots)].sort();
}

/**
 * Cada servicio del ecosistema de `discovery` con su id (`project.name` de su
 * config), su ruta y la versión de Nilo que lo montó (`.Nilo/manifest.json`).
 * Se resuelve del disco cada vez: no hay registro que pueda quedar desfasado.
 */
export async function ecosystemServices(discovery) {
  const roots = discovery.config.mode === "ecosystem" ? await ecosystemProjectRoots(discovery.config.ecosystem_root) : [discovery.project];
  return Promise.all(roots.map(async (path) => {
    const config = await readJson(join(path, ".Nilo", "config.json")).catch(() => null);
    const manifest = await readJson(join(path, ".Nilo", "manifest.json")).catch(() => null);
    return { id: config?.project?.name ?? null, path, nilo_version: manifest?.product?.version ?? null };
  }));
}
