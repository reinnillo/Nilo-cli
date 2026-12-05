import { readdir } from "node:fs/promises";
import { writeJsonAtomic } from "#core/json";
import { withLock } from "#core/lock";
import { harnessPaths } from "#core/paths";
import { agentPaths, memoryContextPath, readDirectory, readMemoryContextRecord } from "#agents/delegation-store";
import { pathMatchesPattern } from "#execution/code-unit";
import { recallMemory } from "#knowledge/memory";

/** Lo que dice la sesión cuando no hay recuerdo por un motivo que no es la falta de relación. */
const unavailable = (reason) => `Memoria relacionada: no se buscó (${reason}). Búscalo con \`nilo memory:search "consulta"\` si lo necesitas.`;

/**
 * El recuerdo del mensaje de una sesión (MEM3, 1.4.0): lo que la memoria sabe
 * de él y la sesión no ha recibido ya. Lo entregado queda en la huella de la
 * sesión (`recalled`: fichero → sha256), que se vacía al abrirla de nuevo o
 * compactar; una entrada que cambia se vuelve a entregar. Sin sesión, sin
 * registro.
 */
export async function recallForPrompt(root, sessionId, prompt) {
  const record = sessionId ? await readMemoryContextRecord(root, sessionId).catch(() => null) : null;
  const recall = await recallMemory(root, { text: prompt, exclude: record?.recalled ?? {}, inView: new Set(Object.keys(record?.entries ?? {})), label: "tu mensaje" });
  if (recall.status === "unavailable") return unavailable(recall.reason);
  if (!recall.entries.length) return "";
  if (sessionId) {
    await withLock(harnessPaths(root).locks, "control", async () => {
      const current = await readMemoryContextRecord(root, sessionId).catch(() => null) ?? { index_hash: null, entries: {} };
      const recalled = { ...(current.recalled ?? {}), ...Object.fromEntries(recall.entries.map((entry) => [entry.file, entry.sha256])) };
      await writeJsonAtomic(memoryContextPath(root, sessionId), { ...current, recalled });
    });
  }
  return recall.context;
}

/**
 * El recuerdo del encargo de un rol (MEM3, 1.4.0): lo que la memoria sabe de su
 * objetivo y de lo que va a escribir, primero lo que cita esas rutas. Cada rol
 * es un contexto nuevo: no se excluye nada, y de lo que ya trae la vista que
 * recibe (`inView`) no se repite la línea.
 */
export async function recallForLaunch(root, { objective = "", titles = [], writePaths = [], inView = new Set() } = {}) {
  const cited = writePaths.length ? (path) => writePaths.some((pattern) => pathMatchesPattern(path, pattern)) : null;
  const recall = await recallMemory(root, { text: [objective, ...titles].join("\n"), cited, inView, label: "tu encargo" });
  if (recall.status === "unavailable") return { context: unavailable(recall.reason), entries: [] };
  return { context: recall.context, entries: recall.entries.map((entry) => entry.name) };
}

/** Evidencia registrada de mensajes preparados; el anfitrión no confirma su recepción. */
export async function memoryDeliveryEvidence(root) {
  const paths = agentPaths(root);
  const [sessions, delegations, contextFiles] = await Promise.all([
    readDirectory(paths.sessions), readDirectory(paths.delegations),
    readdir(paths.memoryContexts).catch((error) => { if (error.code === "ENOENT") return []; throw error; }),
  ]);
  const providers = ["claude", "codex"];
  const byId = new Map(sessions.map((session) => [session.session_id, session.provider]));
  const contexts = new Set();
  for (const file of contextFiles.filter((name) => name.endsWith(".json"))) {
    const id = file.slice(0, -5);
    if (byId.has(id) && (await readMemoryContextRecord(root, id))?.index_hash) contexts.add(id);
  }
  const primary = providers.map((provider) => ({ provider,
    prepared_sessions: sessions.filter((session) => session.provider === provider && contexts.has(session.session_id)).length,
    received: "unknown" }));
  const combinations = providers.flatMap((host) => providers.map((executor) => ({ host, executor, prepared: 0, dispatch_reported: 0, received: "unknown" })));
  for (const delegation of delegations) {
    if (delegation.memory_delivery?.source !== "launch-prompt" || !delegation.memory_delivery.index_hash) continue;
    const match = combinations.find((item) => item.host === byId.get(delegation.session_id) && item.executor === delegation.executor?.provider);
    if (!match) continue;
    match.prepared += 1;
    if (delegation.launch_evidence) match.dispatch_reported += 1;
  }
  return { primary, combinations };
}
