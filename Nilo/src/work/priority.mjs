/**
 * La prioridad de una initiative (P1, 21.6.0): la fija el propietario, del 1
 * (lo primero) al 9, y una initiative sin prioridad va detrás de todas las que
 * la tienen. Es la única regla de orden entre initiatives: la aplican el orden
 * del plan que sigue `next` (`workTreeOrder`) y la elección de proyecto de
 * `wake` (P2). Hasta 21.5.0 las initiatives se trabajaban por su id, sin nada
 * que el propietario pudiera decir.
 */

export const PRIORITY_RANGE = Object.freeze({ min: 1, max: 9 });

export const isPriority = (value) => Number.isInteger(value) && value >= PRIORITY_RANGE.min && value <= PRIORITY_RANGE.max;

/** El rango de una prioridad: la suya, o detrás de todas si no tiene. */
export const priorityRank = (priority) => (isPriority(priority) ? priority : Infinity);

/** Compara dos prioridades: negativo si la primera va antes. Las iguales empatan; el desempate es de quien ordena. */
export function comparePriority(left, right) {
  const a = priorityRank(left);
  const b = priorityRank(right);
  return a === b ? 0 : a < b ? -1 : 1;
}

/** El orden de las initiatives: por prioridad y, a igual prioridad, por id. */
export const compareInitiatives = (left, right) => comparePriority(left?.priority, right?.priority) || String(left?.id).localeCompare(String(right?.id));
