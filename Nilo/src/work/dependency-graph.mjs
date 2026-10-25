import { isClosed, satisfiesDependency } from "#work/unit-states";
import { unitLocation } from "#work/unit-storage";
import { REQUEST_REF } from "#core/json";
import { readRequestRef, requestServices } from "#work/request-graph";
import { blockOf } from "#work/blocks";
import { codeRunDeliveries, readUnitCodeRun, runAwaitsAudit } from "#work/candidate";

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
 * `BLOCKED`, `REQUEST-REJECTED`), o null. `satisfied` es `"delivered"` cuando la cumple
 * la entrega de una hermana del bloque (12.3.0, `dependencyResolver`). `status` es el estado de lo referido,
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
 *
 * `dependent` es la unit que declara la referencia. Dentro de un bloque (12.3.0)
 * una dependencia de código se cumple para su hermana de código con la entrega
 * (`satisfied: "delivered"`): una unit de código sólo llega a DONE con el PASS
 * del bloque, y el bloque no se audita hasta que todas entregan, así que exigir
 * DONE dejaba a cada una esperando a la otra. Una dependencia que vuelve a
 * desarrollo (un FAIL del bloque) deja de cumplir para la hermana que aún no
 * entregó nada; la que ya entregó construyó sobre ella y sigue, y la siguiente
 * auditoría del bloque juzga las dos. Entre bloques, sin `dependent` (una
 * petición que espera a sus units) o con una unit general de por medio, que
 * cierra sin la auditoría del bloque, sigue exigiendo DONE.
 */
export function dependencyResolver(root, { units = [] } = {}) {
  const known = new Map(units.map((unit) => [unit.id, unit]));
  const blocks = new Map();
  let services = null;
  const blockRefOf = async (id) => {
    if (!blocks.has(id)) blocks.set(id, (await blockOf(root, id))?.ref ?? null);
    return blocks.get(id);
  };
  const sameBlock = async (item, dependent) => {
    const block = await blockRefOf(dependent.id);
    return block !== null && block === await blockRefOf(item.id);
  };
  // La regla del bloque: las dos de código, en el mismo bloque, y la dependencia entregada esperando su
  // auditoría o la hermana ya construida sobre ella.
  const deliveredInBlock = async (item, dependent) => dependent?.kind === "code" && item.kind === "code"
    && await sameBlock(item, dependent)
    && (await runAwaitsAudit(root, item) || codeRunDeliveries(await readUnitCodeRun(root, dependent.id)).length > 0);
  return async (ref, dependent = null) => {
    if (REQUEST_REF.test(ref)) {
      if (!known.has(ref)) {
        services ??= (await requestServices(root)).services;
        known.set(ref, { status: (await readRequestRef(services, ref))?.status ?? null });
      }
      return requestVerdict(ref, known.get(ref).status);
    }
    if (!known.has(ref)) known.set(ref, (await unitLocation(root, ref, { archived: true }))?.item ?? null);
    const item = known.get(ref);
    const verdict = unitVerdict(ref, item?.status ?? null);
    if (verdict.satisfied || verdict.never || !item || !(await deliveredInBlock(item, dependent))) return verdict;
    return { ...verdict, satisfied: "delivered", blocking: null };
  };
}

/** El veredicto de una sola referencia. Con varias, `dependencyResolver` lee cada unit una vez. */
export const dependencyStatus = (root, ref) => dependencyResolver(root)(ref);
