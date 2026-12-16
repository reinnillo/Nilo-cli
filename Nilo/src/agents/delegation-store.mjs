import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { assertString, readJson, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { getWorkItem } from "#work/work-items";
import { delegationCovers } from "#agents/delegation-scope";
import { isOpenStatus } from "#work/unit-states";
import { withLock } from "#core/lock";
import { archivedIds, markArchived } from "#core/archive-marks";
import { recordStage } from "#runtime/timing-ledger";
import { scopedText } from "#core/read-scope";

/** El dueño registra preparación, despacho y fallo; un registro antiguo no se retrocompleta. */
export async function recordDelegationTiming(root, delegation) {
  if (!delegation.timing_started_at) return;
  return recordStage(root, { id: `delegation:${delegation.delegation_id}`, kind: "coordination", source: "delegation",
    unit: delegation.work_item_id, delegation: delegation.delegation_id, initiative: delegation.initiative_id ?? null,
    units: delegation.work_item_ids ?? [], block: delegation.block ?? null, role: delegation.to_role ?? null,
    session_id: delegation.session_id ?? null,
    started_at: delegation.timing_started_at, ended_at: delegation.dispatched_at ?? delegation.completed_at ?? null,
    outcome: delegation.status });
}

/**
 * Los ficheros de sesiones y delegaciones de agente, sin la regla que las crea.
 *
 * `history` completa las delegaciones de una unit al cerrarla (9.0.0, E2), y
 * `agents`, que crea delegaciones, lee claims y bloques que a su vez leen la
 * historia. Leer y completar desde aquí evita que `history` dependa de `agents`:
 * un ciclo de importación.
 */

export function agentPaths(root) {
  const runtime = harnessPaths(root).runtime;
  return {
    sessions: join(runtime, "agents", "sessions"),
    memoryContexts: join(runtime, "agents", "memory-context"),
    delegations: join(runtime, "agents", "delegations"),
  };
}

/** Huella derivada de lo preparado para una sesión: no contiene la memoria. */
export function memoryContextPath(root, sessionId) {
  if (typeof sessionId !== "string" || !/^[A-Za-z0-9._-]+$/.test(sessionId)) throw new Error("session-id inválido");
  return join(agentPaths(root).memoryContexts, `${sessionId}.json`);
}

export async function readMemoryContextRecord(root, sessionId) {
  const path = memoryContextPath(root, sessionId);
  try {
    const record = await readJson(path);
    const validHash = (value) => value === null || (typeof value === "string" && /^[a-f0-9]{64}$/.test(value));
    if (!record || typeof record !== "object" || Array.isArray(record) || !validHash(record.index_hash)
      || !record.entries || typeof record.entries !== "object" || Array.isArray(record.entries)
      || Object.values(record.entries).some((value) => !validHash(value) || value === null)
      || (record.kinds !== undefined && (!record.kinds || typeof record.kinds !== "object" || Array.isArray(record.kinds)
        || Object.values(record.kinds).some((kind) => kind !== "line" && kind !== "title")))
      || (record.recalled !== undefined && (!record.recalled || typeof record.recalled !== "object" || Array.isArray(record.recalled)
        || Object.values(record.recalled).some((value) => typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value))))) throw new Error("formato inválido");
    return record;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    const detail = error instanceof SyntaxError ? "JSON inválido" : error.message;
    const failure = new Error(`MEMORY-CONTEXT-INVALID: no se puede leer la huella de la sesión ${sessionId}: ${detail}`);
    failure.code = "MEMORY-CONTEXT-INVALID";
    failure.sessionId = sessionId;
    throw failure;
  }
}

/** Descarta sólo una huella derivada; la siguiente reanudación vuelve a preparar el índice completo. */
export async function resetMemoryContext({ project = ".", sessionId } = {}) {
  const root = await resolveProject(project);
  const path = memoryContextPath(root, sessionId);
  return withLock(harnessPaths(root).locks, "control", async () => {
    if (!(await exists(join(agentPaths(root).sessions, `${sessionId}.json`)))) throw new Error(`Sesión inexistente: ${sessionId}`);
    await rm(path, { force: true });
    return { status: "reset", session_id: sessionId, effect: "la siguiente reanudación prepara de nuevo el índice completo" };
  });
}

/**
 * Los registros `<id>.json` de `path`. Con `includeArchived: false` salta los
 * marcados como archivados (N1, 1.0.25) sin abrirlos: lo que lee una decisión.
 */
export async function readDirectory(path, { includeArchived = true } = {}) {
  if (!(await exists(path))) return [];
  const names = await readdir(path);
  const archived = includeArchived ? new Set() : archivedIds(names);
  const values = [];
  const pending = names.filter((entry) => entry.endsWith(".json") && !archived.has(entry.slice(0, -5))).sort();
  for (let offset = 0; offset < pending.length; offset += 32) {
    values.push(...await Promise.all(pending.slice(offset, offset + 32).map(async (name) => JSON.parse(await scopedText(join(path, name))))));
  }
  return values;
}

/**
 * La initiative que trabaja una sesión (#79): la que guardó al abrirse, o, en una
 * sesión anterior a 7.1.0, la de su unit o su contexto de planificación. Una
 * sesión sin unit ni contexto no trabaja ninguna en concreto.
 */
export async function sessionInitiative(root, session) {
  if (!session) return null;
  if (session.initiative_id !== undefined) return session.initiative_id;
  if (session.work_item_id) return (await getWorkItem(root, session.work_item_id).catch(() => null))?.initiative_id ?? null;
  return session.planning_context ?? null;
}

/**
 * La sesión registrada con `sessionId`, o null si no hay o el id no es un nombre
 * de fichero válido. Una decisión pregunta por su sesión: leerla por su id no
 * paga las cientos que acumula un proyecto con historia (N1, 1.0.25).
 */
export async function readAgentSession(root, sessionId) {
  if (typeof sessionId !== "string" || !/^[A-Za-z0-9._-]+$/.test(sessionId) || /^\.+$/.test(sessionId)) return null;
  // Sólo la ausencia es «no hay»: un registro corrupto sube, no se convierte en ausencia.
  return readJson(join(agentPaths(root).sessions, `${sessionId}.json`))
    .catch((error) => (error?.code === "ENOENT" ? null : Promise.reject(error)));
}

/**
 * Las delegaciones del proyecto. Una decisión pasa `includeArchived: false`: sólo
 * necesita las abiertas (PREPARED, DISPATCHED), y las cerradas que el archivado
 * marcó no se abren (N1, 1.0.25). El listado completo es el de siempre.
 */
export async function listDelegations(project = ".", { includeArchived = true } = {}) {
  const root = await resolveProject(project);
  return readDirectory(agentPaths(root).delegations, { includeArchived });
}

const SETTLED_DELEGATION = new Set(["COMPLETED", "BLOCKED", "FAILED"]);

/** El agente terminó, no su encargo: las rondas futuras necesitan DISPATCHED. */
export async function markHolderDelegationsEnded(root, { agentIds = [], owners = [] } = {}) {
  return withLock(harnessPaths(root).locks, "control", async () => {
    for (const delegation of await listDelegations(root, { includeArchived: false })) {
      if (delegation.status !== "DISPATCHED" || delegation.agent_ended_at
        || !(agentIds.includes(delegation.runtime_agent_id) || owners.includes(delegation.agent_id))) continue;
      await writeJsonAtomic(join(agentPaths(root).delegations, `${delegation.delegation_id}.json`),
        { ...delegation, agent_ended_at: new Date().toISOString() });
    }
  });
}

/**
 * Marca como archivada cada delegación cerrada aún sin marca (N1, 1.0.25): un
 * cierre es definitivo y ninguna decisión lee una cerrada. Lo llama el
 * archivado del trabajo (`archiveSettledRecords`). Devuelve las marcadas.
 */
export async function archiveSettledDelegations(root) {
  const directory = agentPaths(root).delegations;
  const marked = [];
  for (const delegation of await readDirectory(directory, { includeArchived: false })) {
    if (!SETTLED_DELEGATION.has(delegation.status) || !/^[A-Za-z0-9._-]+$/.test(String(delegation.delegation_id))) continue;
    await markArchived(directory, delegation.delegation_id);
    marked.push(delegation.delegation_id);
  }
  return marked;
}

/** Registra la respuesta comunicada por quien llamó al host; no pretende verificarla por sí misma. */
export async function confirmDelegationLaunch({ project = ".", delegationId, sessionId, runtimeAgentId } = {}) {
  assertString(delegationId, "delegation-id");
  assertString(sessionId, "session-id");
  assertString(runtimeAgentId, "runtime-agent-id");
  if (!/^[A-Za-z0-9._-]+$/.test(delegationId)) throw new Error("delegation-id inválido");
  const root = await resolveProject(project);
  const withFollowup = (entry) => entry.launch?.tool === "collaboration.spawn_agent"
    ? { ...entry, followup: { tool: "collaboration.followup_task", arguments: { target: runtimeAgentId, message: entry.launch_prompt } } }
    : entry;
  return withLock(harnessPaths(root).locks, "control", async () => {
    const directory = agentPaths(root).delegations;
    const path = join(directory, `${delegationId}.json`);
    const current = await readJson(path);
    if (current.session_id !== sessionId) throw new Error("session no corresponde a la delegación");
    if (current.status === "DISPATCHED" && current.runtime_agent_id === runtimeAgentId) return withFollowup(current);
    if (current.status !== "PREPARED") throw new Error("la delegación no está preparada");
    const collision = (await readDirectory(directory, { includeArchived: false })).some((entry) => entry.delegation_id !== delegationId
      && entry.session_id === sessionId && entry.status === "DISPATCHED" && entry.runtime_agent_id === runtimeAgentId);
    if (collision) throw new Error("runtime-agent-id ya pertenece a otra delegación activa");
    const now = new Date().toISOString();
    const updated = { ...current, status: "DISPATCHED", runtime_agent_id: runtimeAgentId, dispatched_at: now,
      launch_evidence: { source: "caller_report", reported_at: now } };
    await writeJsonAtomic(path, updated);
    await recordDelegationTiming(root, updated);
    return withFollowup(updated);
  });
}

export async function completeDelegation({ project = ".", delegationId, outcome, evidence = [] } = {}) {
  assertString(delegationId, "delegation-id");
  if (!SETTLED_DELEGATION.has(outcome)) throw new Error("outcome debe ser COMPLETED, BLOCKED o FAILED");
  if (!Array.isArray(evidence) || evidence.some((entry) => typeof entry !== "string")) throw new Error("evidence debe ser una lista");
  const root = await resolveProject(project);
  if (!/^[A-Za-z0-9._-]+$/.test(delegationId)) throw new Error("delegation-id inválido");
  return withLock(harnessPaths(root).locks, "control", async () => {
    const path = join(agentPaths(root).delegations, `${delegationId}.json`);
    if (!(await exists(path))) throw new Error(`Delegación inexistente: ${delegationId}`);
    const current = await readJson(path);
    if (current.status !== "DISPATCHED" && !(current.status === "PREPARED" && outcome !== "COMPLETED")) throw new Error("La delegación ya fue completada o no fue lanzada");
    const next = { ...current, status: outcome, evidence, completed_at: new Date().toISOString() };
    await writeJsonAtomic(path, next);
    if (current.status === "PREPARED") await recordDelegationTiming(root, next);
    return next;
  });
}

/**
 * Cierra las delegaciones que una unit dejó abiertas.
 *
 * Nada las completaba: tras `DONE` seguían DISPATCHED para siempre. No pueden
 * cerrarse antes, porque `requireRoundActor` exige DISPATCHED en cada ronda
 * (reintento tras FAIL, debugger); el cierre de la unit es el primer momento en
 * que ninguna ronda posterior puede necesitarlas. Las del planner no se barren
 * aquí: cuelgan de un `planning_context`, no de una unit.
 */
export async function completeUnitDelegations({ project = ".", id, evidence = [] } = {}) {
  assertString(id, "id");
  const root = await resolveProject(project);
  const completed = [];
  for (const delegation of await listDelegations(root, { includeArchived: false })) {
    if (!delegationCovers(delegation, id) || delegation.status !== "DISPATCHED") continue;
    // La de un bloque sigue abierta mientras quede una unit suya sin cerrar: la
    // siguiente auditoría del bloque la necesita.
    const others = (delegation.work_item_ids ?? []).filter((unit) => unit !== id);
    let open = false;
    for (const unit of others) if (isOpenStatus((await getWorkItem(root, unit)).item.status)) open = true;
    if (open) continue;
    completed.push(await completeDelegation({ project: root, delegationId: delegation.delegation_id, outcome: "COMPLETED", evidence }));
  }
  return completed;
}
