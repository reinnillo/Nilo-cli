import { readdir } from "node:fs/promises";
import { sha256, writeJsonAtomic } from "#core/json";
import { withLock } from "#core/lock";
import { harnessPaths } from "#core/paths";
import { agentPaths, memoryContextPath, readDirectory, readMemoryContextRecord } from "#agents/delegation-store";
import { t } from "#core/texts";
import { pathMatchesPattern } from "#execution/code-unit";
import { MEMORY_RECALL, compactMemorySnapshot, memorySnapshot, recallMemory } from "#knowledge/memory";
import { normsForWork } from "#knowledge/memory-norms";
import { recallNotes } from "#knowledge/notes";
import { manualFor, signalIndex } from "#agents/memory-touch";

/** Lo que dice la sesión cuando no hay recuerdo por un motivo que no es la falta de relación. */
const unavailable = (reason) => t`Memoria relacionada: no se buscó (${reason}). Búscalo con \`nilo memory:search "consulta"\` si lo necesitas.`;
const notesUnavailable = (reason) => t`Notas relacionadas: no se buscaron (${reason}). Búscalas con \`nilo note:search "consulta"\` si las necesitas.`;

/**
 * Un solo recuerdo para un mensaje o un encargo (MEM3 y NT3, 1.4.0): primero las
 * notas abiertas relacionadas, con su tope, y la memoria en los bytes que dejan
 * dentro del mismo presupuesto. `delivered` (clave → sha256) es lo que la sesión
 * registra como recibido: los ficheros de memoria por su nombre y las notas por
 * su ruta, `.Nilo/notes/<fichero>`.
 */
async function recallRelated(root, { text, cited = null, paths = [], exclude = {}, inView = new Set(), covered = new Set(), label, budget = MEMORY_RECALL.bytes, namesOnly = false }) {
  const notes = namesOnly ? { status: "empty", entries: [], context: "" } : await recallNotes(root, { text, cited, exclude });
  const used = notes.context ? Buffer.byteLength(notes.context, "utf8") + 2 : 0;
  const memory = await recallMemory(root, { text, cited, paths, exclude, inView, covered, label, budget: budget - used, namesOnly });
  const context = [notes.status === "unavailable" ? notesUnavailable(notes.reason) : notes.context,
    memory.status === "unavailable" ? unavailable(memory.reason) : memory.context].filter(Boolean).join("\n\n");
  const delivered = { ...Object.fromEntries(memory.entries.map((entry) => [entry.file, entry.sha256])),
    ...Object.fromEntries(notes.entries.map((entry) => [entry.key, entry.sha256])) };
  return { context, delivered, memory: memory.entries.map((entry) => entry.name), notes: notes.entries.map((entry) => entry.id) };
}

/**
 * Las entradas cuya línea entera trae la vista que recibió la sesión. Una huella de
 * 1.6.0 a 1.8.1 tiene también las que llegaron sólo por su nombre, que no cuentan; en
 * una anterior, todas sus claves son líneas enteras.
 */
const fullLinesInView = (record) => new Set(record?.kinds
  ? Object.entries(record.kinds).filter(([, kind]) => kind === "line").map(([file]) => file)
  : Object.keys(record?.entries ?? {}));

/**
 * El recuerdo del mensaje de una sesión (MEM3 y NT3, 1.4.0): las notas abiertas
 * y lo que la memoria sabe de él que la sesión no ha recibido ya. Lo entregado
 * queda en la huella de la sesión (`recalled`: clave → sha256), que se vacía al
 * abrirla de nuevo o compactar; una entrada o una nota que cambia se vuelve a
 * entregar. Sin sesión, sin registro. Lo que suman los de una sesión tiene tope
 * (ME3, 1.8.2): pasado `MEMORY_RECALL.session`, llegan los nombres.
 */
export async function recallForPrompt(root, sessionId, prompt) {
  // Las páginas del manual que llama el mensaje, y las que van siempre, con el primero (ME5, 1.8.2); lo suelto, en el sitio que dejan.
  const manual = sessionId ? await manualFor(root, { sessionId, agentId: null, main: true }, [{ t: "m", x: prompt }]).catch(manualUnavailable) : { text: "", names: new Set() };
  const recall = await recallForMessage(root, sessionId, prompt, manual);
  return [manual.text, recall].filter(Boolean).join("\n\n");
}

/** Lo que cabe en la respuesta de un hook de mensaje: los dos programas la recortan hacia los 10.000 caracteres. */
const PROMPT_CHARS = 9_000;
/** Un manual que no se pudo mirar no quita el recuerdo del mensaje. */
const manualUnavailable = (error) => ({ names: new Set(), text: ["LOCK-BUSY", "MEMORY-TRANSACTION-PENDING"].includes(error.code) ? "" : t`Manual del proyecto: no se pudo mirar (${error.message}). Ábrelo con \`nilo memory:page NOMBRE\` si lo necesitas.` });

async function recallForMessage(root, sessionId, prompt, manual) {
  const record = sessionId ? await readMemoryContextRecord(root, sessionId).catch(() => null) : null;
  const used = record?.recalled_chars ?? 0;
  if (used >= MEMORY_RECALL.session + MEMORY_RECALL.names) return "";
  const recall = await recallRelated(root, { text: prompt, exclude: record?.recalled ?? {}, inView: fullLinesInView(record), covered: manual.names, budget: Math.min(MEMORY_RECALL.bytes, PROMPT_CHARS - manual.text.length), label: t("tu mensaje"), namesOnly: used >= MEMORY_RECALL.session });
  if (sessionId && Object.keys(recall.delivered).length) {
    await withLock(harnessPaths(root).locks, "control", async () => {
      const current = await readMemoryContextRecord(root, sessionId).catch(() => null) ?? { index_hash: null, entries: {} };
      await writeJsonAtomic(memoryContextPath(root, sessionId), { ...current, recalled: { ...(current.recalled ?? {}), ...recall.delivered }, recalled_chars: (current.recalled_chars ?? 0) + recall.context.length });
    });
  }
  return recall.context;
}

/**
 * El recuerdo del encargo de un rol (MEM3 y NT3, 1.4.0): las notas abiertas y
 * lo que la memoria sabe de su objetivo y de lo que va a escribir, primero lo
 * que cita esas rutas. Cada rol es un contexto nuevo: no se excluye nada, y de
 * lo que ya trae la vista que recibe (`inView`) no se repite la línea.
 */
export async function recallForLaunch(root, { objective = "", titles = [], writePaths = [], exclude = {}, inView = new Set(), covered = new Set() } = {}) {
  const cited = writePaths.length ? (path) => writePaths.some((pattern) => pathMatchesPattern(path, pattern)) : null;
  const recall = await recallRelated(root, { text: [objective, ...titles].join("\n"), cited, paths: writePaths, exclude, inView, covered, label: t("tu encargo") });
  return { context: recall.context, entries: recall.memory, notes: recall.notes };
}

/**
 * La memoria del encargo de un rol y lo que su delegación registra de ella. Por
 * defecto, la vista entera más el recuerdo del encargo: la misma memoria para
 * todos los roles (1.1.0). Compacta (LP1, 1.5.0), sólo las líneas de la vista que
 * citan lo que va a escribir, el recuerdo y los nombres de lo que se deja fuera,
 * que quedan también en `memory_delivery.omitted`: un rol que necesita una
 * entrada omitida la ve nombrada y la pide. De las dos formas van enteras las
 * normas que rigen lo que va a escribir (NP1, 1.8.3), y sus `documents`.
 */
export async function launchMemory(root, { compact = false, objective = "", titles = [], goals = [], writePaths = [] } = {}) {
  const norms = await normsForWork(root, { writePaths, text: [objective, ...titles, ...goals].join("\n") });
  const cited = writePaths.length ? (path) => writePaths.some((pattern) => pathMatchesPattern(path, pattern)) : null;
  const snapshot = compact ? await compactMemorySnapshot(root, { cited }) : await memorySnapshot(root);
  const index = await signalIndex(root);
  const manual = index ? await (await import("#agents/memory-manual")).manualForLaunch(root, index, { text: [objective, ...titles].join("\n"), writePaths }) : { text: "", pages: [], names: new Set() };
  const recall = await recallForLaunch(root, { objective, titles, writePaths, exclude: norms.delivered, inView: new Set(snapshot.lines.map((line) => line.file)), covered: manual.names });
  const omitted = compact ? snapshot.omitted.filter((name) => !recall.entries.includes(name) && !manual.names.has(name) && !norms.names.includes(name)) : [];
  const view = omitted.length ? t`${snapshot.context}\nOmitidas de la vista: ${omitted.join(", ")}.\n` : snapshot.context;
  return { context: [view, norms.context, manual.text, recall.context].filter(Boolean).join("\n\n"), documents: norms.documents,
    delivery: { source: "launch-prompt", ...(compact ? { mode: "compact" } : {}), index_hash: view ? sha256(view) : null,
      ...(norms.names.length ? { norms: norms.names } : {}), ...(manual.pages.length ? { pages: manual.pages } : {}), ...(recall.entries.length ? { recalled: recall.entries } : {}), ...(recall.notes.length ? { recalled_notes: recall.notes } : {}),
      ...(omitted.length ? { omitted } : {}) } };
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
  const combinations = providers.flatMap((host) => providers.map((executor) => ({ host, executor, prepared: 0, compact: 0, dispatch_reported: 0, received: "unknown" })));
  for (const delegation of delegations) {
    if (delegation.memory_delivery?.source !== "launch-prompt" || !delegation.memory_delivery.index_hash) continue;
    const match = combinations.find((item) => item.host === byId.get(delegation.session_id) && item.executor === delegation.executor?.provider);
    if (!match) continue;
    match.prepared += 1;
    if (delegation.memory_delivery.mode === "compact") match.compact += 1;
    if (delegation.launch_evidence) match.dispatch_reported += 1;
  }
  return { primary, combinations };
}
