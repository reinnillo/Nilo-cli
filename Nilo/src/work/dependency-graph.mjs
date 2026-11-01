import { isClosed, satisfiesDependency } from "#work/unit-states";
import { archivedUnitLocations, unitLocation, unitLocations } from "#work/unit-storage";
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
 * sin que avance sola (una unit `BLOCKED`), o null. `satisfied` es `"delivered"`
 * cuando la cumple la entrega de una hermana del bloque (12.3.0,
 * `dependencyResolver`). `status` es el estado de la unit, o null si no existe.
 * Hasta 10.1.0 lo decidían `claim`, el lote, `next`, `work:update` y
 * `work:show` cada uno con su lectura: el lote y `next` sólo veían las units
 * vivas, así que una dependencia archivada y terminada retenía en el lote lo
 * que `claim` admitía.
 */
function unitVerdict(ref, status) {
  const satisfied = status !== null && satisfiesDependency(status);
  return { ref, status, satisfied, never: status !== null && !satisfied && isClosed(status), blocking: status === "BLOCKED" ? "BLOCKED" : null };
}

/**
 * Un resolutor de referencias de `depends_on` que recuerda lo que lee. `units`
 * son las que el llamador ya tiene leídas; las demás (archivadas, retiradas)
 * se buscan una vez.
 *
 * `dependent` es la unit que declara la referencia. Dentro de un bloque (12.3.0)
 * una dependencia de código se cumple para su hermana de código con la entrega
 * (`satisfied: "delivered"`): una unit de código sólo llega a DONE con el PASS
 * del bloque, y el bloque no se audita hasta que todas entregan, así que exigir
 * DONE dejaba a cada una esperando a la otra. Una dependencia que vuelve a
 * desarrollo (un FAIL del bloque) deja de cumplir para la hermana que aún no
 * entregó nada; la que ya entregó construyó sobre ella y sigue, y la siguiente
 * auditoría del bloque juzga las dos. Entre bloques, sin `dependent` o con una
 * unit general de por medio, que cierra sin la auditoría del bloque, sigue
 * exigiendo DONE.
 */
export function dependencyResolver(root, { units = [] } = {}) {
  const known = new Map(units.map((unit) => [unit.id, unit]));
  const blocks = new Map();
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
    if (!known.has(ref)) known.set(ref, (await unitLocation(root, ref, { archived: true }))?.item ?? null);
    const item = known.get(ref);
    const verdict = unitVerdict(ref, item?.status ?? null);
    if (verdict.satisfied || verdict.never || !item || !(await deliveredInBlock(item, dependent))) return verdict;
    return { ...verdict, satisfied: "delivered", blocking: null };
  };
}

/** El veredicto de una sola referencia. Con varias, `dependencyResolver` lee cada unit una vez. */
export const dependencyStatus = (root, ref) => dependencyResolver(root)(ref);

/**
 * Las dependencias que cruzan de initiative (N2, 19.0.0). Una initiative es lo
 * que se publica sola: si una unit suya depende de una unit sin terminar de
 * otra, no llega a producción hasta que la otra termine. Hasta 19.0.0 el grafo
 * no conocía esa frontera y cada comando sólo comprobaba que la dependencia
 * existiera.
 *
 * `live` son las units vivas (`{ id, initiative, item }`); `archived`, la
 * initiative y el estado de cada archivada (`id → { initiative, status }`).
 * Devuelve cada `depends_on` que cruza, con si ya se cumple: una dependencia
 * hacia una unit terminada no hace esperar a nadie, porque esa parte ya está
 * publicada. Una referencia que no se encuentra no cruza nada: su error es otro.
 */
export function crossInitiativeDependencies(live, archived = new Map()) {
  const byId = new Map(live.map((entry) => [entry.id, entry]));
  return live.flatMap((entry) => (entry.item.depends_on ?? []).flatMap((ref) => {
    const target = byId.get(ref) ?? archived.get(ref) ?? null;
    if (!target || target.initiative === entry.initiative) return [];
    const status = target.item?.status ?? target.status ?? null;
    return [{ from: entry.id, from_initiative: entry.initiative, to: ref, to_initiative: target.initiative, status,
      satisfied: status !== null && satisfiesDependency(status) }];
  }));
}

/** Las units vivas y las archivadas, con su initiative, como las lee `crossInitiativeDependencies`. */
async function unitsByInitiative(root) {
  const live = [...(await unitLocations(root)).values()].map((entry) => ({ id: entry.item.id, initiative: entry.initiative_id, item: entry.item }));
  const archived = new Map([...(await archivedUnitLocations(root)).values()]
    .map((entry) => [entry.item.id, { initiative: entry.initiative_id, status: entry.item.status }]));
  return { live, archived };
}

/** Las dependencias cruzadas que ya hay en el proyecto: las que `validate`, `work:review` y la vista avisan. */
export async function initiativeCrossings(root) {
  const { live, archived } = await unitsByInitiative(root);
  return crossInitiativeDependencies(live, archived);
}

export const describeCrossing = (crossing) =>
  `${crossing.from} (${crossing.from_initiative}) depende de ${crossing.to} (${crossing.to_initiative}), que está ${crossing.status ?? "sin estado"}`;

/** El remedio de una dependencia cruzada: una sola redacción para el rechazo y el aviso. */
export const CROSS_INITIATIVE_REMEDY = "una initiative no espera a otra: se publica sola. Si las dos partes no se publican por separado, "
  + "van en la misma initiative; si se publican por separado, quita la dependencia y que la unit funcione sin la otra "
  + "(degradación elegante) y la aproveche cuando llegue. Depender de una unit ya DONE se admite";

/**
 * El único control de las escrituras (N2, 19.0.0): `changed` son las units
 * como quedarían (`{ id, initiative, item }`), nuevas o cambiadas. Se rechaza
 * toda dependencia cruzada sin terminar que el cambio introduce, en las dos
 * direcciones —lo que la unit necesita y lo que otras necesitan de ella—,
 * porque se compara el grafo entero antes y después. Las que ya había se avisan
 * (`initiativeCrossings`), no se rompen.
 */
export async function assertNoCrossInitiativeWait(root, changed) {
  const { live, archived } = await unitsByInitiative(root);
  const key = (crossing) => `${crossing.from}\u0000${crossing.to}`;
  const waiting = (entries) => crossInitiativeDependencies(entries, archived).filter((crossing) => !crossing.satisfied);
  const before = new Set(waiting(live).map(key));
  const replaced = new Set(changed.map((entry) => entry.id));
  const introduced = waiting([...live.filter((entry) => !replaced.has(entry.id)), ...changed]).filter((crossing) => !before.has(key(crossing)));
  if (!introduced.length) return;
  const error = new Error(`WORK-DEPENDENCY-CROSS-INITIATIVE: ${introduced.length} dependencia(s) hacia otra initiative sin terminar; no se escribió nada:\n`
    + `${introduced.map((crossing) => `  - ${describeCrossing(crossing)}`).join("\n")}\n${CROSS_INITIATIVE_REMEDY}`);
  error.code = "WORK-DEPENDENCY-CROSS-INITIATIVE";
  error.errors = introduced;
  throw error;
}
