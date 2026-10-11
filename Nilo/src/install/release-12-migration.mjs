import { readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { relayPaths } from "#agents/relay-state";

/**
 * Lo que `upgrade` hace con un proyecto 11.x al llevarlo a 12.0.0 (G1): al 30 %
 * de contexto el relevo es inmediato, así que no queda presencia que vigilar.
 *
 * - Los ficheros del vigilante (`.Nilo/runtime/relay/watch-*.json`) se retiran.
 *   Un `relay:watch` de 11.x que siga vivo lee su fichero en cada vuelta y, sin
 *   él, termina: no hace falta buscar su proceso.
 * - La integración (hooks nuevos y Codex) y los prompts no necesitan nada propio:
 *   `upgrade` reescribe los prompts y resincroniza la integración siempre.
 */
export async function retiredWatchFiles(root) {
  const { directory } = relayPaths(root);
  const names = await readdir(directory).catch(() => []);
  return names.filter((name) => /^watch-.+\.json$/.test(name)).map((name) => {
    const path = join(directory, name);
    return { label: "project", root, relative_path: relative(root, path).replaceAll("\\", "/"), path };
  });
}
