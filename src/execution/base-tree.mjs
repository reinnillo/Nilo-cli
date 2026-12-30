import { scmFor } from "#core/scm";
import { t } from "#core/texts";
import { mountRevision } from "#execution/block-tree";
import { reservedWithoutBefore } from "#work/reservations";

/**
 * El proyecto como era antes de una entrega (F1, 22.8.0; BA1, 1.5.0): dónde se comprueba que una reorganización no cambió
 * nada y si un fallo ya estaba.
 *
 * Es la revisión base entera, en su propio árbol, con lo que la reserva tenía sin guardar al abrirse (RO1, 1.8.4). Hasta 1.8.3
 * se devolvían a su base sólo las rutas de la entrega dentro del árbol del bloque, que ya lleva lo de otras tareas: salía una
 * mezcla que el proyecto nunca tuvo, y una reorganización correcta reprobaba por ella.
 */

/**
 * Por qué no se puede volver a la base, o null (BA1; RN1, 1.8.2): no guarda el contenido de algo que existía, o no se sabe si
 * existía. Tomar lo segundo por «no existía» quitaba los ficheros, la prueba fallaba porque no estaban y un defecto de la
 * entrega pasaba por anterior a ella.
 */
export function baseGap({ root, base, paths, untracked, reservation }) {
  if (!base) return t("no consta de qué revisión partió la entrega");
  const scm = scmFor(root);
  const [unknown] = reservedWithoutBefore(scm, reservation, base, paths);
  if (unknown) return t`la base ${String(base).slice(0, 12)} no dice qué había en ${unknown}, un repositorio que entonces no tenía historia o no existía`;
  const missing = paths.find((path) => path in untracked || (scm.contentId(base, path) !== null && scm.blobAt(base, path) === null))
    // Lo que estaba suelto al abrir sólo dejó su hash: si alguien lo cambió, su contenido de entonces ya no está.
    ?? Object.keys(untracked).find((path) => scm.hashWorkingFile(path) !== untracked[path]);
  return missing ? t`la base ${String(base).slice(0, 12)} no guarda el contenido de ${missing}` : null;
}

/** Monta la base. Devuelve su ruta y `release`, o `gap`: por qué no se puede. `unsaved`: lo que se pone encima, sin guardar y de nadie. */
export async function mountBaseTree({ root, base, paths, untracked, reservation, outputs = [], commands = [], unsaved = [] }) {
  const gap = baseGap({ root, base, paths, untracked, reservation });
  if (gap) return { gap };
  try {
    return await mountRevision(root, { revision: base, current: [...new Set([...Object.keys(untracked), ...unsaved])], outputs, commands });
  } catch (error) {
    return { gap: t`la base ${String(base).slice(0, 12)} no se pudo montar entera: ${error.message}` };
  }
}
