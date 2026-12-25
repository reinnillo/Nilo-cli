import { readStreams } from "#work/stream-registry";
import { readInitiativeTree } from "#work/unit-placement";
import { unitLocations } from "#work/unit-storage";
import { liveInitiativeIds, liveStreams } from "#work/work-plan";

/**
 * Qué no se trabaja porque su frente está en pausa (FRE2, 1.4.0): un solo
 * predicado, `pausedInitiatives`, que usan `next` (y con él la sesión
 * desatendida, `wake`, el Stop y la toma del lease, que deciden con `next`),
 * `CURRENT.json` y su validación (`withoutPaused`), el hub y el resumen. Ninguno
 * guarda su propia regla. Sólo lee: las órdenes son `#work/stream-pause`.
 */

/**
 * Las initiatives vivas cuyo frente está en pausa, cada una con su frente: lo
 * único que dice qué no se trabaja. Sin frentes en pausa no lee ningún árbol.
 */
export async function pausedInitiatives(root) {
  const paused = new Map((await readStreams(root)).streams.filter((stream) => stream.paused).map((stream) => [stream.id, stream]));
  const result = new Map();
  if (!paused.size) return result;
  for (const id of await liveInitiativeIds(root)) {
    const stream = (await readInitiativeTree(root, id))?.tree?.stream;
    if (stream && paused.has(stream)) result.set(id, paused.get(stream));
  }
  return result;
}

/** Las units que se pueden trabajar: fuera las de un frente en pausa. */
export async function withoutPaused(root, items) {
  const paused = await pausedInitiatives(root);
  if (!paused.size) return items;
  const initiativeOf = new Map([...(await unitLocations(root)).values()].map((entry) => [entry.item.id, entry.initiative_id]));
  return items.filter((item) => !paused.has(initiativeOf.get(item.id)));
}

/** Los frentes en pausa con su avance, desde cuándo y por qué: lo que enseñan `next`, `report` y la vista. Sin leer el historial. */
export async function pausedStreams(root) {
  if (!(await readStreams(root)).streams.some((stream) => stream.paused)) return [];
  return (await liveStreams(root)).filter((stream) => stream.paused).map((stream) => ({ id: stream.id, title: stream.title,
    progress: `${stream.progress.closed}/${stream.progress.total}`, since: stream.paused.since, ...(stream.paused.reason ? { reason: stream.paused.reason } : {}) }));
}
