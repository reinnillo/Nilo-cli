import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { readJson } from "#core/json";
import { exists } from "#core/paths";
import { archiveRetired } from "#install/release-13-migration";

/**
 * Migración a 15.0.0: un solo flujo. Lo que 15.0.0 retira no se borra, se
 * archiva, como en 13.0.0.
 *
 * Flash (F4) era un segundo carril con su registro (`.Nilo/work/flash/`): su
 * velocidad pasa al flujo único y su despliegue va detrás del juez (F3). Los
 * flashes, abiertos o no, pasan a `.Nilo/runtime/legacy-15/`; los abiertos se
 * dicen en el informe, porque lo que quedó desplegado sin commit se retoma como
 * una unit. La guía `flash` que instalaba el producto se retira.
 *
 * Puro respecto al disco, como `release13Archive`: devuelve contenido, retiradas
 * e informe para que `upgrade` los escriba con su backup y su rollback.
 */

export const LEGACY_ARCHIVE_15 = ".Nilo/runtime/legacy-15";

const RETIRED_DIRECTORIES = Object.freeze([".Nilo/work/flash"]);
export const RETIRED_HARNESS_FILES_15 = Object.freeze([".Nilo/guides/flash.md"]);

/** Los flashes que no llegaron a DONE: lo que quedó en producción sin auditar ni commitear. */
async function openFlashes(root) {
  const directory = join(root, ".Nilo", "work", "flash");
  if (!(await exists(directory))) return [];
  const open = [];
  for (const name of (await readdir(directory)).filter((entry) => /^FLASH-\d{3,}\.json$/.test(entry)).sort()) {
    const flash = await readJson(join(directory, name)).catch(() => null);
    if (flash && flash.status !== "DONE") open.push({ id: flash.id, status: flash.status, request: flash.requested?.text ?? null });
  }
  return open;
}

export async function release15Archive(root) {
  const open = await openFlashes(root);
  const archive = await archiveRetired(root, { archiveDirectory: LEGACY_ARCHIVE_15, directories: RETIRED_DIRECTORIES,
    harnessFiles: RETIRED_HARNESS_FILES_15 });
  return { ...archive, report: open.length ? { open_flashes: open, archive: `${LEGACY_ARCHIVE_15}/work/flash`,
    next: "lo que un flash abierto dejó sin auditar ni commitear se retoma como una unit: nilo work:add --from PATH con su documento como contexto" } : null };
}
