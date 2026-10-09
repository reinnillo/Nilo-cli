/**
 * El juicio del grafo de dependencias de las units (A2, 10.0.0): un solo
 * dueño para el índice, que lo comprueba al leer el almacén, y para
 * `work:update`, que lo comprueba antes de escribir un `depends_on`. Hasta
 * 10.0.0 sólo lo corría el índice, y un ciclo sólo podía llegar editando la
 * unit a mano (#85): ninguna escritura lo miraba.
 *
 * `entries` son las units vivas (`{ id, item }`); `terminalIds`, las archivadas
 * que satisfacen una dependencia, donde el recorrido termina.
 */
export function detectCycles(entries, terminalIds = new Set()) {
  const ids = new Set(entries.map((entry) => entry.id)); const byId = new Map(entries.map((entry) => [entry.id, entry])); const visiting = new Set(); const visited = new Set();
  const known = (id) => ids.has(id) || terminalIds.has(id);
  const walk = (id) => { if (terminalIds.has(id)) return; if (visiting.has(id)) throw new Error(`ciclo de dependencias: ${id}`); if (visited.has(id)) return; visiting.add(id); const entry = byId.get(id); for (const next of entry.item.depends_on ?? []) { if (!known(next)) throw new Error(`depends_on huérfano: ${id} -> ${next}`); walk(next); } visiting.delete(id); visited.add(id); };
  for (const entry of entries) { for (const relation of entry.item.relations ?? []) if (!known(relation.work_item_id)) throw new Error(`relación huérfana: ${entry.id} -> ${relation.work_item_id}`); walk(entry.id); }
}

