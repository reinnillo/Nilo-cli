import { join } from "node:path";

/**
 * Cómo una referencia de unit se convierte en clave de fichero.
 *
 * El runtime guarda por unit claims, historial, code-runs, findings, planes y
 * runs de calidad, autorizaciones, propuestas, recibos y recuperación. Cada
 * módulo construía su ruta con el id pelado (`${id}.json`), y eso sólo es
 * correcto mientras el id sea global y no lleve separadores de ruta. Una
 * referencia por initiative (`<slug>/U-000`) rompe los dos supuestos a la vez:
 * `U-000` se repite entre initiatives y la barra abriría un directorio.
 *
 * Este módulo es el único dueño de esa traducción. La clave de una referencia
 * `<slug>/U-000` es `<slug>--U-000` (el slug no admite `--`, así que la frontera
 * es única), y la de un id legado en MAYÚSCULAS es el id tal cual: los
 * ficheros que ya existen no cambian de nombre.
 */

const SEPARATOR = "--";

/** La clave de fichero de una referencia de unit. */
export function unitKey(ref) {
  const value = String(ref);
  const slash = value.indexOf("/");
  return slash === -1 ? value : `${value.slice(0, slash)}${SEPARATOR}${value.slice(slash + 1)}`;
}

/**
 * La referencia que corresponde a una clave leída del disco.
 *
 * Un slug empieza en minúscula y un id legado nunca (es MAYÚSCULAS), así que la
 * primera letra decide la forma sin adivinar.
 */
export function unitRefFromKey(key) {
  const value = String(key);
  const separator = value.indexOf(SEPARATOR);
  if (!/^[a-z]/.test(value) || separator === -1) return value;
  return `${value.slice(0, separator)}/${value.slice(separator + SEPARATOR.length)}`;
}

/** Fichero de la unit dentro de `directory`: `<clave><suffix>`. */
export function unitFile(directory, ref, suffix = ".json") {
  return join(directory, `${unitKey(ref)}${suffix}`);
}

/** Directorio de la unit dentro de `directory`. */
export function unitDirectory(directory, ref) {
  return join(directory, unitKey(ref));
}
