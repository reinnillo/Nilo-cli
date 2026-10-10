import { satisfiesDependency } from "#work/unit-states";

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
