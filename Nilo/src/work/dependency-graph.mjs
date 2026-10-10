import { isClosed, satisfiesDependency } from "#work/unit-states";
import { unitLocation } from "#work/unit-storage";

/**
 * El juicio del grafo de dependencias de las units (A2, 10.0.0): un solo
 * dueño para el índice, que lo comprueba al leer el almacén, y para
 * `work:update`, que lo comprueba antes de escribir un `depends_on`. Hasta
 * 10.0.0 sólo lo corría el índice, y un ciclo sólo podía llegar editando la
 * unit a mano (#85): ninguna escritura lo miraba.
 *
 * `entries` son las units vivas (`{ id, item }`); `archived`, el estado de
 * cada archivada. Una dependencia sólo la cumple una archivada que la satisface,
 * donde el recorrido termina: una retirada (`REMOVED`) existe, pero no se va a
 * terminar. Una relación de hallazgo sólo exige que la unit exista: la de una
 * retirada se queda como evidencia.
 */
export function detectCycles(entries, archived = new Map()) {
  const ids = new Set(entries.map((entry) => entry.id)); const byId = new Map(entries.map((entry) => [entry.id, entry])); const visiting = new Set(); const visited = new Set();
  const satisfied = (id) => archived.has(id) && satisfiesDependency(archived.get(id));
  const walk = (id) => { if (satisfied(id)) return; if (visiting.has(id)) throw new Error(`ciclo de dependencias: ${id}`); if (visited.has(id)) return; visiting.add(id); const entry = byId.get(id); for (const next of entry.item.depends_on ?? []) { if (!ids.has(next) && !satisfied(next)) throw new Error(`depends_on huérfano: ${id} -> ${next}`); walk(next); } visiting.delete(id); visited.add(id); };
  for (const entry of entries) { for (const relation of entry.item.relations ?? []) if (!ids.has(relation.work_item_id) && !archived.has(relation.work_item_id)) throw new Error(`relación huérfana: ${entry.id} -> ${relation.work_item_id}`); walk(entry.id); }
}

/**
 * Lo que una referencia de `depends_on` dice de la unit que la declara (R3,
 * 10.1.0): `satisfied` si ya no la retiene; `never` si no se va a satisfacer
 * (una unit cerrada sin terminar); `blocking`, el código de lo que la detiene
 * sin que avance sola (una unit `BLOCKED`), o null. `status` es el estado de lo
 * referido, o null si no existe. Hasta 10.1.0 lo decidían `claim`, el lote,
 * `next`, `work:update` y `work:show` cada uno con su lectura: el lote y `next`
 * sólo veían las units vivas, así que una dependencia archivada y terminada
 * retenía en el lote lo que `claim` admitía.
 */
function verdict(ref, status) {
  const satisfied = status !== null && satisfiesDependency(status);
  return { ref, status, satisfied, never: status !== null && !satisfied && isClosed(status), blocking: status === "BLOCKED" ? "BLOCKED" : null };
}

/**
 * Un resolutor de referencias de `depends_on` que recuerda lo que lee. `units`
 * son las que el llamador ya tiene leídas; las demás (archivadas, retiradas)
 * se buscan una vez.
 */
export function dependencyResolver(root, { units = [] } = {}) {
  const known = new Map(units.map((unit) => [unit.id, unit.status]));
  return async (ref) => {
    if (!known.has(ref)) known.set(ref, (await unitLocation(root, ref, { archived: true }))?.item.status ?? null);
    return verdict(ref, known.get(ref));
  };
}

/** El veredicto de una sola referencia. Con varias, `dependencyResolver` lee cada unit una vez. */
export const dependencyStatus = (root, ref) => dependencyResolver(root)(ref);
