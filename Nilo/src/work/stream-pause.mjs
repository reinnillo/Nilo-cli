import { withLock } from "#core/lock";
import { harnessPaths, resolveProject } from "#core/paths";
import { assertAttended } from "#autonomy/machine";
import { readStreams, saveStreams } from "#work/stream-registry";
import { generateCurrent } from "#work/handoff";
import { readInitiativeTree } from "#work/unit-placement";
import { unitLocations } from "#work/unit-storage";
import { listStreams, liveInitiativeIds, liveStreams } from "#work/work-plan";

/**
 * La pausa de un frente (FRE2, 1.4.0): la decisión del propietario de no
 * trabajar un pedido por ahora, sin tocar el estado de sus units. Vive en el
 * registro de frentes (`paused`: desde cuándo, por qué y quién) y se lee con un
 * solo predicado, `pausedInitiatives`, que usan `next` (y con él la sesión
 * desatendida, `wake`, el Stop y la toma del lease, que deciden con `next`) y
 * `CURRENT.json` (`withoutPaused`), y el resumen. Ninguno guarda su propia regla.
 */

const ids = (value) => (Array.isArray(value) ? value : String(value ?? "").split(",")).map((id) => String(id).trim()).filter(Boolean);

/** El frente de cada id pedido, o el error que dice qué falta. Una initiative anterior sin frente se agrupa primero. */
function findStreams(registry, wanted) {
  if (!wanted.length) throw new Error("STREAM-REQUIRED: indica el frente con --stream ID[,ID…] (nilo stream:list los da)");
  return wanted.map((id) => {
    const stream = registry.streams.find((entry) => entry.id === id);
    if (!stream) throw new Error(`STREAM-UNKNOWN: no hay frente ${id}; nilo stream:list los da, y una initiative anterior sin frente se agrupa antes con nilo stream:assign`);
    return stream;
  });
}

/**
 * `nilo stream:pause`: del propietario, en una sesión atendida, como la prioridad.
 * Con `all`, todos los frentes activos salvo `except` (SES2, 1.4.0): lo urgente
 * pasa delante en un paso, y cada frente se retoma por separado.
 */
export async function pauseStreams({ project = ".", streams, all = false, except = null, reason = null, sessionId = null, env = process.env, now = () => new Date() } = {}) {
  assertAttended(env, "pausar un frente");
  if (reason !== null && (typeof reason !== "string" || !reason.trim())) throw new Error("STREAM-REASON-INVALID: --reason dice por qué se pausa");
  if (all && ids(streams).length) throw new Error("STREAM-PAUSE-SCOPE: o --stream ID[,ID…] o --all [--except ID], no los dos");
  if (!all && except !== null) throw new Error("STREAM-PAUSE-SCOPE: --except va con --all");
  const root = await resolveProject(project);
  return withLock(harnessPaths(root).locks, "control", async () => {
    const registry = await readStreams(root);
    const kept = except === null ? [] : findStreams(registry, ids(except)).map((stream) => stream.id);
    const chosen = new Set(all ? registry.streams.filter((stream) => !stream.paused && !kept.includes(stream.id)).map((stream) => stream.id)
      : findStreams(registry, ids(streams)).map((stream) => stream.id));
    const at = now().toISOString();
    const paused = { since: at, ...(reason ? { reason: reason.trim() } : {}), ...(sessionId ? { by: sessionId } : {}) };
    await saveStreams(root, { ...registry, streams: registry.streams.map((stream) => chosen.has(stream.id) && !stream.paused ? { ...stream, status: "paused", paused } : stream) });
    await generateCurrent(root);
    // Una initiative anterior sin frente no se puede pausar: se dice, para que no se crea pausada.
    const ungrouped = all ? (await liveStreams(root)).filter((stream) => stream.legacy && stream.progress.closed < stream.progress.total).map((stream) => stream.id) : [];
    return { paused: (await pausedStreams(root)).filter((stream) => chosen.has(stream.id)), ...(kept.length ? { kept: kept[0] } : {}),
      ...(ungrouped.length ? { not_paused: { initiatives: ungrouped, why: "no tienen frente: nilo stream:assign las agrupa y entonces se pueden pausar" } } : {}),
      why: "next, CURRENT.json, la autonomía y wake dejan de proponerlo; lo reclamado termina su paso. nilo stream:resume lo devuelve como quedó" };
  });
}

/** `nilo stream:resume`: devuelve el frente a `next` con sus units como quedaron. */
export async function resumeStream({ project = ".", stream, env = process.env } = {}) {
  assertAttended(env, "retomar un frente");
  const root = await resolveProject(project);
  return withLock(harnessPaths(root).locks, "control", async () => {
    const registry = await readStreams(root);
    const [found] = findStreams(registry, ids(stream).slice(0, 1));
    if (!found.paused) throw new Error(`STREAM-NOT-PAUSED: el frente ${found.id} no está en pausa`);
    await saveStreams(root, { ...registry, streams: registry.streams.map((entry) => {
      if (entry.id !== found.id) return entry;
      const { paused: _paused, ...rest } = entry;
      return { ...rest, status: "active" };
    }) });
    await generateCurrent(root);
    return { resumed: (await listStreams(root)).find((entry) => entry.id === found.id) };
  });
}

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
