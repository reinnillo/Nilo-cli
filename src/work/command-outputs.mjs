import { mkdir, readdir, rm, rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { exists, harnessPaths } from "#core/paths";
import { t } from "#core/texts";
import { readBlockRecord, recordedBlocks } from "#work/block-record";
import { unitKey } from "#work/unit-ref";
import { unitLocations } from "#work/unit-storage";

/**
 * La salida entera de cada aceptación o validación que falla (AM3, 1.8.2). El
 * registro de un run guarda sólo el final, para no crecer sin límite; con
 * cientos de pruebas, la que falló puede estar antes, y hasta 1.8.1 eso ya no
 * existía en ningún sitio. Aquí queda en un fichero de la unit, que el registro
 * nombra en `output_file`.
 *
 * Quien llama censura el texto antes de darlo. Un comando que pasa no deja
 * fichero, y al archivar la unit se borran los suyos; los que nombra un
 * seguimiento de su bloque, que se arregla después, caducan con su área.
 */

const AREA = ".Nilo/runtime/outputs";
const outputsPath = (root) => join(harnessPaths(root).runtime, "outputs");

/**
 * Guarda `text` y devuelve su ruta, relativa a la raíz. `slot` es un nombre fijo:
 * lo nuevo sustituye a lo anterior, y sin texto lo quita (la prueba que el
 * developer repite mientras trabaja). Sin él, cada fallo tiene su fichero.
 */
export async function saveCommandOutput(root, { unitId, label, slot = null, text }) {
  const key = unitKey(unitId);
  const directory = join(outputsPath(root), key);
  const name = `${slot ?? `${label.replace(/[^\w.-]+/g, "-").slice(0, 80)}-${new Date().toISOString().replace(/[:.]/g, "-")}`}.txt`;
  if (!text) {
    if (slot) await rm(join(directory, name), { force: true });
    return null;
  }
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, name), text, "utf8");
  return `${AREA}/${key}/${name}`;
}

/** Dónde está entera la salida de `command`, para añadirlo a lo que se cita de ella; vacío si no se guardó. */
export const outputPlace = (command) => (command?.output_file ? t`; la salida entera está en ${command.output_file}` : "");

/** Borra las salidas de las units que ya no están abiertas, salvo las que nombra un seguimiento de bloque: ésas las lee quien lo arregla. */
export async function clearClosedOutputs(root) {
  const base = outputsPath(root);
  if (!(await exists(base))) return;
  const open = new Set([...(await unitLocations(root)).keys()].map(unitKey));
  const closed = (await readdir(base)).filter((key) => !open.has(key));
  if (!closed.length) return;
  const cited = JSON.stringify(await Promise.all((await recordedBlocks(root)).map(async (ref) => (await readBlockRecord(root, ref)).follow_ups)));
  for (const key of closed) {
    for (const name of await readdir(join(base, key))) if (!cited.includes(`${AREA}/${key}/${name}`)) await rm(join(base, key, name), { force: true });
    await rmdir(join(base, key)).catch((error) => { if (!["ENOTEMPTY", "EEXIST"].includes(error.code)) throw error; });
  }
}
