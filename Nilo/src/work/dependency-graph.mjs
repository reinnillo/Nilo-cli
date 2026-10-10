import { isClosed, satisfiesDependency } from "#work/unit-states";
import { unitLocation } from "#work/unit-storage";
import { REQUEST_REF } from "#core/json";
import { readRequestRef, requestServices } from "#work/request-graph";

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
 * retirada se queda como evidencia. Una petición (`request:…`, E1) no es una
 * unit de este grafo: sus esperas, que cruzan servicios, son de `request-graph`.
 */
export function detectCycles(entries, archived = new Map()) {
  const ids = new Set(entries.map((entry) => entry.id)); const byId = new Map(entries.map((entry) => [entry.id, entry])); const visiting = new Set(); const visited = new Set();
  const satisfied = (id) => archived.has(id) && satisfiesDependency(archived.get(id));
  const walk = (id) => { if (satisfied(id)) return; if (visiting.has(id)) throw new Error(`ciclo de dependencias: ${id}`); if (visited.has(id)) return; visiting.add(id); const entry = byId.get(id); for (const next of (entry.item.depends_on ?? []).filter((ref) => !REQUEST_REF.test(ref))) { if (!ids.has(next) && !satisfied(next)) throw new Error(`depends_on huérfano: ${id} -> ${next}`); walk(next); } visiting.delete(id); visited.add(id); };
  for (const entry of entries) { for (const relation of entry.item.relations ?? []) if (!ids.has(relation.work_item_id) && !archived.has(relation.work_item_id)) throw new Error(`relación huérfana: ${entry.id} -> ${relation.work_item_id}`); walk(entry.id); }
}

/**
 * Lo que una referencia de `depends_on` dice de la unit que la declara (R3,
 * 10.1.0): `satisfied` si ya no la retiene; `never` si no se va a satisfacer
 * (una unit cerrada sin terminar, una petición rechazada o cancelada);
 * `blocking`, el código de lo que la detiene sin que avance sola (una unit
 * `BLOCKED`, `REQUEST-REJECTED`), o null. `status` es el estado de lo referido,
 * o null si no existe, y `kind` dice si es una unit o una petición (E1).
 * Hasta 10.1.0 lo decidían `claim`, el lote, `next`, `work:update` y
 * `work:show` cada uno con su lectura: el lote y `next` sólo veían las units
 * vivas, así que una dependencia archivada y terminada retenía en el lote lo
 * que `claim` admitía.
 */
function unitVerdict(ref, status) {
  const satisfied = status !== null && satisfiesDependency(status);
  return { ref, kind: "unit", status, satisfied, never: status !== null && !satisfied && isClosed(status), blocking: status === "BLOCKED" ? "BLOCKED" : null };
}

/** Una petición se satisface completada; rechazada o cancelada, no se va a satisfacer y retiene a quien la espera. */
function requestVerdict(ref, status) {
  const never = status === "REJECTED" || status === "CANCELLED";
  return { ref, kind: "request", status, satisfied: status === "COMPLETED", never, blocking: never ? "REQUEST-REJECTED" : null };
}

/**
 * Un resolutor de referencias de `depends_on` que recuerda lo que lee. `units`
 * son las que el llamador ya tiene leídas; las demás (archivadas, retiradas)
 * se buscan una vez. Una petición (`request:<servicio>/REQ-…`) se lee en el
 * buzón de su destino, con los servicios del ecosistema leídos una sola vez.
 */
export function dependencyResolver(root, { units = [] } = {}) {
  const known = new Map(units.map((unit) => [unit.id, unit.status]));
  let services = null;
  return async (ref) => {
    if (REQUEST_REF.test(ref)) {
      if (!known.has(ref)) {
        services ??= (await requestServices(root)).services;
        known.set(ref, (await readRequestRef(services, ref))?.status ?? null);
      }
      return requestVerdict(ref, known.get(ref));
    }
    if (!known.has(ref)) known.set(ref, (await unitLocation(root, ref, { archived: true }))?.item.status ?? null);
    return unitVerdict(ref, known.get(ref));
  };
}

/** El veredicto de una sola referencia. Con varias, `dependencyResolver` lee cada unit una vez. */
export const dependencyStatus = (root, ref) => dependencyResolver(root)(ref);
