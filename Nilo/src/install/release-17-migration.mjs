import { readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { exists } from "#core/paths";
import { archiveRetired } from "#install/release-13-migration";

/**
 * Migración a 17.0.0: una sola memoria (M4). El índice del proyecto y el
 * servidor MCP que lo servía se retiran; la memoria nativa en `.Nilo/memory/`
 * los sustituye.
 *
 * - El hook que refrescaba el índice tras cada edición lo instalaba el producto:
 *   se retira sin archivar. `agents:integration` ya no lo escribe y quita su
 *   entrada de la configuración local, y la del servidor `nilo` de `.mcp.json`.
 * - `.Nilo/runtime/index` es una vista derivada del código, que se regeneraba
 *   en cada consulta: se retira sin archivar, porque no guarda nada que el
 *   código no tenga.
 *
 * Puro respecto al disco, como `release16Archive`: devuelve contenido y
 * retiradas para que `upgrade` los escriba con su backup y su rollback.
 */

export const LEGACY_ARCHIVE_17 = ".Nilo/runtime/legacy-17";
export const RETIRED_HARNESS_FILES_17 = Object.freeze([".Nilo/hooks/claude-index-hook.mjs"]);
const DERIVED_INDEX = ".Nilo/runtime/index";

async function derivedIndexFiles(root) {
  const base = join(root, DERIVED_INDEX);
  if (!(await exists(base))) return [];
  const found = [];
  const walk = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else found.push(relative(root, path).replaceAll("\\", "/"));
    }
  };
  await walk(base);
  return found.sort();
}

export async function release17Archive(root) {
  return archiveRetired(root, { archiveDirectory: LEGACY_ARCHIVE_17,
    harnessFiles: [...RETIRED_HARNESS_FILES_17, ...await derivedIndexFiles(root)] });
}
