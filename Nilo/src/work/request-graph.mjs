import { realpath } from "node:fs/promises";
import { REQUEST_REF, UNIT_REF } from "#core/json";
import { discoverKnowledge } from "#knowledge/knowledge";
import { ecosystemServices } from "#knowledge/ecosystem";
import { unitLocations } from "#work/unit-storage";
import { isClosed } from "#work/unit-states";
import { inboxPath, readArea, readStoreJson } from "#work/request-store";

/**
 * Las esperas entre servicios (P4, 10.1.0). Una petición puede generar otras
 * (A→B→C…) y una respuesta puede cerrar un ciclo de esperas que ninguna sesión
 * destraba: A espera a B, que espera a A. El grafo de esperas tiene dos clases
 * de nodo:
 * - una unit espera a cada `depends_on` (unit o petición) y a cada petición
 *   abierta que envió para ella (`from.unit`: la envió porque la necesita);
 * - una petición abierta espera a las units del destino que la atienden.
 * Lo cerrado no espera a nada: una unit `DONE` o `REMOVED`, una petición
 * completada, rechazada o cancelada. Una espera nueva X→Y cierra un ciclo si Y
 * ya llega a X.
 */

const OPEN_REQUEST = new Set(["SENT", "ACCEPTED"]);
/** Un tope del recorrido: un ecosistema con más nodos abiertos que esto no se recorre entero. */
const MAX_NODES = 5000;

export const unitNode = (service, id) => `unit:${service}:${id}`;
export const requestNode = (service, id) => `request:${service}:${id}`;

/**
 * El grafo de esperas del ecosistema, leído a demanda y una vez por servicio.
 * `services` son los de `ecosystemServices` (id y ruta).
 */
export function waitGraph(services) {
  const byId = new Map(services.filter((service) => service.id).map((service) => [service.id, service.path]));
  const units = new Map(); const outboxes = new Map(); const requests = new Map();
  const unitsOf = async (service) => {
    if (!units.has(service)) {
      const path = byId.get(service);
      units.set(service, path ? new Map([...(await unitLocations(path)).values()].map((entry) => [entry.item.id, entry.item])) : new Map());
    }
    return units.get(service);
  };
  const outboxOf = async (service) => {
    if (!outboxes.has(service)) outboxes.set(service, byId.has(service) ? await readArea(byId.get(service), "outbox") : []);
    return outboxes.get(service);
  };
  const requestOf = async (service, id) => {
    const key = `${service}/${id}`;
    if (!requests.has(key)) requests.set(key, byId.has(service) ? await readStoreJson(byId.get(service), inboxPath(id)) : null);
    return requests.get(key);
  };
  /** Lo que espera un nodo, como nodos. */
  const waitsOn = async (node) => {
    const [kind, service, id] = node.split(":");
    if (kind === "request") {
      const request = await requestOf(service, id);
      return request && OPEN_REQUEST.has(request.status) ? request.units.map((unit) => unitNode(service, unit)) : [];
    }
    const item = (await unitsOf(service)).get(id);
    if (!item || isClosed(item.status)) return [];
    const edges = [];
    for (const ref of item.depends_on ?? []) {
      const match = REQUEST_REF.exec(ref);
      if (match) edges.push(requestNode(match[1], match[2]));
      else if (UNIT_REF.test(ref)) edges.push(unitNode(service, ref));
    }
    for (const reference of await outboxOf(service)) {
      if (reference.unit === id) edges.push(requestNode(reference.to.service, reference.id));
    }
    return edges;
  };
  /** Si desde `start` se llega a `goal` siguiendo esperas; devuelve el camino o null. */
  const path = async (start, goal) => {
    const previous = new Map([[start, null]]);
    const queue = [start];
    while (queue.length && previous.size <= MAX_NODES) {
      const node = queue.shift();
      if (node === goal) {
        const route = [];
        for (let step = node; step !== null; step = previous.get(step)) route.unshift(step);
        return route;
      }
      for (const next of await waitsOn(node)) {
        if (!previous.has(next)) { previous.set(next, node); queue.push(next); }
      }
    }
    return null;
  };
  return { waitsOn, path };
}

const shown = (node) => {
  const [kind, service, id] = node.split(":");
  return kind === "request" ? `request:${service}/${id}` : `${id} (${service})`;
};

/**
 * Falla si las esperas nuevas `from → each of to` cerrarían un ciclo: alguna de
 * `to` ya llega, por esperas, a `from`. El error nombra el ciclo entero.
 */
export async function assertNoWaitCycle(services, from, to) {
  const graph = waitGraph(services);
  for (const target of to) {
    const route = await graph.path(target, from);
    if (route) {
      throw new Error(`REQUEST-WAIT-CYCLE: ${shown(from)} esperaría a ${shown(target)}, que ya espera a ${shown(from)}: `
        + `${[from, ...route].map(shown).join(" → ")}. Ninguna sesión lo destraba; atiéndela con units que no esperen a quien la pidió`);
    }
  }
}

/** Los servicios del ecosistema de `root` y cuál es él; fuera de un ecosistema, ninguno. */
export async function requestServices(root) {
  const discovery = await discoverKnowledge(root);
  if (discovery.config.mode !== "ecosystem") return { discovery, services: [], self: null };
  const services = await ecosystemServices(discovery);
  const own = await realpath(root);
  return { discovery, services, self: services.find((service) => service.path === own) ?? null };
}

/** La petición de una referencia `request:<servicio>/REQ-…`, leída en el buzón de su destino, o null. */
export async function readRequestRef(services, ref) {
  const match = REQUEST_REF.exec(ref);
  if (!match) return null;
  const target = services.find((service) => service.id === match[1]);
  return target ? readStoreJson(target.path, inboxPath(match[2])) : null;
}

/**
 * Por qué una unit de `root` no puede esperar a la petición `ref` (E1, 10.1.0),
 * o null si puede: la petición existe, la envió este servicio —una unit espera
 * lo que pidió su servicio, no lo que otro pidió— y se puede completar. Con
 * `unitId` (una unit que ya existe), la espera nueva no cierra un ciclo.
 */
export async function requestDependencyProblem(root, ref, unitId = null) {
  const { services, self } = await requestServices(root);
  if (!self?.id) return `${ref}: una unit sólo espera peticiones en un servicio de un ecosistema`;
  const request = await readRequestRef(services, ref);
  if (!request) return `${ref}: no existe la petición (nilo request:list da las que envió ${self.id})`;
  if (request.from.service !== self.id) return `${ref}: la envió ${request.from.service}; una unit espera las peticiones que envió su servicio`;
  if (!OPEN_REQUEST.has(request.status) && request.status !== "COMPLETED") return `${ref}: está ${request.status} y no se va a completar`;
  if (unitId) {
    const match = REQUEST_REF.exec(ref);
    try { await assertNoWaitCycle(services, unitNode(self.id, unitId), [requestNode(match[1], match[2])]); } catch (error) { return error.message; }
  }
  return null;
}

/**
 * Las peticiones abiertas que este servicio envió para la unit `unitId`
 * (`from.unit`) o que la unit espera (`refs`), con su estado en el destino.
 */
export async function openRequestsFor(root, unitId, refs = new Set()) {
  const outbox = await readArea(root, "outbox");
  const related = outbox.filter((reference) => reference.unit === unitId || refs.has(`request:${reference.to.service}/${reference.id}`));
  if (!related.length) return [];
  const { services } = await requestServices(root);
  const found = [];
  for (const reference of related) {
    const ref = `request:${reference.to.service}/${reference.id}`;
    const request = await readRequestRef(services, ref);
    if (request && OPEN_REQUEST.has(request.status)) found.push({ id: reference.id, ref, to: reference.to.service, status: request.status });
  }
  return found;
}
