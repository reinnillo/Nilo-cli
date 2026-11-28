import { writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Marcas de archivado de los almacenes de registros (N1, 1.0.25). Las
 * delegaciones, los runs externos y las sesiones desatendidas sólo crecen: un
 * proyecto con historia acumula miles, y una decisión de `next` sólo necesita
 * los vivos. Cuando un registro queda asentado —en un estado que ya no cambia y
 * fuera de lo vivo—, el archivado lo marca con un fichero vacío a su lado,
 * `<id>.archived`, en el directorio de su almacén. El registro no se mueve:
 * nadie que lo lea por su id o por la ruta que guarda nota nada. Una decisión
 * salta lo marcado con el único `readdir` del directorio, sin abrirlo.
 *
 * La marca sólo afirma lo que ya es definitivo: el estado de un registro
 * asentado no vuelve atrás. Sin marca, un registro se lee y se filtra por su
 * estado como siempre; la marca ahorra la lectura, nunca decide por él.
 */

export const ARCHIVED_SUFFIX = ".archived";

/** Los ids marcados como archivados entre los nombres (o `Dirent`) de un directorio. */
export function archivedIds(entries) {
  const ids = new Set();
  for (const entry of entries) {
    const name = typeof entry === "string" ? entry : entry.name;
    if (name.endsWith(ARCHIVED_SUFFIX)) ids.add(name.slice(0, -ARCHIVED_SUFFIX.length));
  }
  return ids;
}

/** Marca `id` como archivado en `directory`. Idempotente. */
export async function markArchived(directory, id) {
  await writeFile(join(directory, `${id}${ARCHIVED_SUFFIX}`), "", "utf8");
}
