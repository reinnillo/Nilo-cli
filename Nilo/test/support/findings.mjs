import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { sha256 } from "#core/json";

/**
 * Altera una evidencia ya fijada por un finding: su fichero y la copia que
 * guardó al fijarla (#63). Cambiar sólo el fichero ya no rompe el finding, porque
 * lo que prueba es el contenido fijado; manipularlo exige tocar las dos.
 */
export async function alterarEvidenciaFijada(root, absolute, content) {
  const copy = join(root, ".Nilo", "runtime", "finding-evidence", sha256(await readFile(absolute)));
  await writeFile(absolute, content, "utf8");
  if (existsSync(copy)) await writeFile(copy, content, "utf8");
}
