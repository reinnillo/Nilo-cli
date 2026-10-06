import { readJson } from "#core/json";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { unitFile } from "#work/unit-ref";

/**
 * El documento de historia de una unit, sin la regla que lo escribe.
 *
 * Lo leen los módulos que deciden sobre una unit (candidato, roles, seguridad,
 * `next`), y `history`, que escribe sus transiciones, depende de varios de
 * ellos para cerrar una unit (9.0.0, E2). Leer desde aquí evita que esos
 * lectores dependan del escritor: un ciclo de importación.
 */

/** Dónde está la historia de `id`: la ruta vigente y la de antes de la migración de eventos. */
export function historyLocations(paths, id) {
  return { current: unitFile(paths.workHistoryEvents, id), legacy: unitFile(paths.history, id) };
}

/** La historia de `id`, en la ruta vigente o en la legada, o null si no tiene. */
export async function readHistoryAt(paths, id) {
  const { current, legacy } = historyLocations(paths, id);
  return (await exists(current)) ? readJson(current) : (await exists(legacy)) ? readJson(legacy) : null;
}

export async function readHistory(project = ".", id) {
  return readHistoryAt(harnessPaths(await resolveProject(project)), id);
}
