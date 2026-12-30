import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { usageError } from "#core/error-class";
import { assertString, readJson, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { t } from "#core/texts";
import { getWorkItem } from "#work/work-items";
import { delegationCovers } from "#agents/delegation-scope";
import { isOpenStatus } from "#work/unit-states";
import { unitLocation } from "#work/unit-storage";
import { withControl } from "#work/control";
import { confirmCapability } from "#agents/session-capability";
import { rolloutMeta } from "#agents/codex-host";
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
  if (typeof sessionId !== "string" || !/^[A-Za-z0-9._-]+$/.test(sessionId)) throw new Error(t("session-id inválido"));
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
        || Object.values(record.recalled).some((value) => typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value))))) throw usageError(t("formato inválido"));
    return record;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    const detail = error instanceof SyntaxError ? t("JSON inválido") : error.message;
    const failure = new Error(t`MEMORY-CONTEXT-INVALID: no se puede leer la huella de la sesión ${sessionId}: ${detail}`);
    failure.code = "MEMORY-CONTEXT-INVALID";
    failure.sessionId = sessionId;
    throw failure;
  }
}

/** Descarta sólo una huella derivada; la siguiente reanudación vuelve a preparar el índice completo. */
export async function resetMemoryContext({ project = ".", sessionId } = {}) {
  const root = await resolveProject(project);
  const path = memoryContextPath(root, sessionId);
  return withControl(root, async () => {
    if (!(await exists(join(agentPaths(root).sessions, `${sessionId}.json`)))) throw new Error(t`Sesión inexistente: ${sessionId}`);
    await rm(path, { force: true });
    return { status: "reset", session_id: sessionId, effect: t("la siguiente reanudación prepara de nuevo el índice completo") };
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

/** Los agentes del host cuyos encargos están todos cerrados: ya no trabajan (UP1, 1.8.0). */
export async function settledAgents(root) {
  const delegations = (await listDelegations(root)).filter((entry) => entry.runtime_agent_id);
  const open = new Set(delegations.filter((entry) => !SETTLED_DELEGATION.has(entry.status)).map((entry) => entry.runtime_agent_id));
  return new Set(delegations.map((entry) => entry.runtime_agent_id).filter((id) => !open.has(id)));
}

const SETTLED_DELEGATION = new Set(["COMPLETED", "BLOCKED", "FAILED"]);

/** El agente terminó, no su encargo: las rondas futuras necesitan DISPATCHED. */
export async function holderDelegations(root, { agentIds = [], owners = [] } = {}) {
  return (await listDelegations(root, { includeArchived: false })).filter((delegation) => delegation.status === "DISPATCHED" && !delegation.agent_ended_at
    && (agentIds.includes(delegation.runtime_agent_id) || owners.includes(delegation.agent_id)));
}

/** Las marca, con `control` ya tomado. `at`: cuándo terminó, que puede ser antes (CA1, 1.8.5). */
export async function markHolderDelegationsEnded(root, holders, at = new Date().toISOString()) {
  for (const delegation of await holderDelegations(root, holders)) await writeJsonAtomic(join(agentPaths(root).delegations, `${delegation.delegation_id}.json`), { ...delegation, agent_ended_at: at });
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

/**
 * La delegación que lanza un prompt: el `launch_prompt` lleva su
 * `delegation_id`, así que se busca ese identificador y no se deduce del rol ni
 * del orden, que con varios agentes a la vez no dicen cuál es cuál.
 */
export function delegationOfPrompt(delegations, prompt) {
  if (typeof prompt !== "string" || !prompt) return null;
  return delegations.find((delegation) => delegation.delegation_id && prompt.includes(delegation.delegation_id)) ?? null;
}

const LAUNCH_TOOLS = new Set(["Agent", "Task"]);

/**
 * `nilo delegation:hook` (VF3, 1.7.0): el PostToolUse de `Agent` trae el prompt
 * que se lanzó y el id real del agente (`tool_response.agentId`, contrastado con
 * Claude Code 2.1.355), que es lo que la sesión copiaba a `delegation:started`.
 * Un prompt sin delegación de este proyecto o un host que no da el id no
 * registran nada: el comando sigue valiendo.
 */
export async function launchHook({ project = ".", input = {} } = {}) {
  if (input.hook_event_name !== "PostToolUse" || !LAUNCH_TOOLS.has(input.tool_name)) return { confirmed: null };
  const runtimeAgentId = input.tool_response?.agentId;
  if (typeof runtimeAgentId !== "string" || !runtimeAgentId || typeof input.session_id !== "string") return { confirmed: null };
  const root = await resolveProject(project);
  const delegation = delegationOfPrompt(await listDelegations(root, { includeArchived: false }), input.tool_input?.prompt);
  if (!delegation || delegation.session_id !== input.session_id) return { confirmed: null };
  const confirmed = await confirmDelegationLaunch({ project: root, delegationId: delegation.delegation_id, sessionId: input.session_id, runtimeAgentId, source: "host_hook",
    // En primer plano la herramienta vuelve cuando el agente ya terminó: su SubagentStop pasó antes de que constara.
    ended: input.tool_response.status === "completed" });
  return { confirmed: confirmed.delegation_id };
}

/** El nombre con que Codex abre al agente de una delegación: lleva su id, así que dice de cuál es sin deducirlo. */
export const launchTaskName = (delegationId) => `nilo_${delegationId.replaceAll("-", "")}`;
const namedTask = (delegation, name) => String(name).split("/").at(-1) === launchTaskName(delegation.delegation_id);

/**
 * El arranque de un agente que Codex abrió por su cuenta (HK2, 1.8.6): su aviso trae el `agent_id` de verdad, el que ven los
 * demás hooks, y no el nombre que devuelve la herramienta y que la sesión copiaba. De qué delegación es lo dice el nombre de su
 * tarea, que está en su registro (`SubagentStart`), o, en la herramienta anterior, que no lo guarda, el prompt que recibe
 * (`UserPromptSubmit`). Sin una de las dos no se liga nada: dos pueden arrancar a la vez. Contrastado con 0.180.0.
 */
export async function codexLaunchHook({ project = ".", input = {} } = {}) {
  if (typeof input.agent_id !== "string" || !input.agent_id || typeof input.session_id !== "string") return { confirmed: null };
  const root = await resolveProject(project);
  const own = (await listDelegations(root, { includeArchived: false })).filter((entry) => entry.session_id === input.session_id && !entry.external_run && !SETTLED_DELEGATION.has(entry.status));
  if (!own.length) return { confirmed: null };
  const path = input.hook_event_name === "SubagentStart" ? (await rolloutMeta(input.transcript_path))?.source?.subagent?.thread_spawn?.agent_path : null;
  const delegation = path ? own.find((entry) => namedTask(entry, path)) : delegationOfPrompt(own, input.prompt);
  if (!delegation) return { confirmed: null };
  const confirmed = await confirmDelegationLaunch({ project: root, delegationId: delegation.delegation_id, sessionId: input.session_id, runtimeAgentId: input.agent_id, source: "host_hook" });
  return { confirmed: confirmed.delegation_id };
}

/** Una delegación que ya cerró no arranca: cómo acabó y la orden para encargarlo otra vez. */
function settledError(delegation) {
  const target = delegation.block ? `--block ${delegation.block}` : delegation.plan ? `--plan ${delegation.plan}` : `--id ${delegation.work_item_id}`;
  return new Error(t`la delegación ${delegation.delegation_id} no está preparada: terminó ${delegation.status}${delegation.evidence?.length ? ` (${delegation.evidence.join("; ")})` : ""}. Para encargarlo otra vez: nilo delegation:add --session-id ${delegation.session_id} ${target} --role ${delegation.to_role} --agent-id ${delegation.agent_id}`);
}

/**
 * Escribe que el agente de una delegación arrancó, con el candado `control` tomado por quien llama. La única vía (DG1, 1.8.2):
 * la usan el hook del host, `delegation:started` y el claim, y repetirla deja lo mismo. `runtimeAgentId` es null mientras sólo
 * se sepa que alguien tomó su claim: el id llega después, con el hook que lo ata.
 */
async function writeLaunch(root, current, { runtimeAgentId = null, source, ended = false }) {
  const relaunched = current.status === "DISPATCHED" && Boolean(current.agent_ended_at) && !(ended && current.runtime_agent_id === runtimeAgentId);
  const known = runtimeAgentId ?? current.runtime_agent_id;
  if (current.status === "DISPATCHED" && !relaunched && current.runtime_agent_id === known && (!ended || current.agent_ended_at)) return current;
  const now = new Date().toISOString();
  const { agent_ended_at: _ended, ...open } = current;
  const updated = { ...open, status: "DISPATCHED", ...(known ? { runtime_agent_id: known } : {}), dispatched_at: current.dispatched_at ?? now,
    ...(relaunched ? { relaunched_at: now } : {}), ...(ended ? { agent_ended_at: now } : {}),
    launch_evidence: current.status === "DISPATCHED" && !relaunched ? current.launch_evidence : { source, reported_at: now } };
  await writeJsonAtomic(join(agentPaths(root).delegations, `${current.delegation_id}.json`), updated);
  if (current.status === "PREPARED") await recordDelegationTiming(root, updated);
  if (!current.external_run) await confirmCapability(agentPaths(root).sessions, current);
  return updated;
}

/**
 * Tomar el claim confirma la delegación (DG1, 1.8.2): prueba que el agente trabaja mejor que la vuelta de la herramienta que lo
 * lanzó, que en primer plano llega cuando ya terminó y con un mensaje a un agente que ya existe no llega nunca. Es la abierta
 * del mismo agente, rol y bloque o unit; con más de una preparada no se elige. Una ronda anterior del mismo agente sobre lo
 * mismo queda sustituida. Quien llama tiene el candado `control`. Devuelve la confirmada, o null.
 */
export async function confirmFromClaim(root, { owner, role, units, block = null, runtimeAgentId = null }) {
  const own = (await listDelegations(root, { includeArchived: false })).filter((entry) => ["PREPARED", "DISPATCHED"].includes(entry.status)
    && entry.agent_id === owner && entry.to_role === role && (entry.block ?? null) === block && units.length && units.every((unit) => delegationCovers(entry, unit)));
  const prepared = own.filter((entry) => entry.status === "PREPARED");
  const candidates = prepared.length ? prepared : own;
  if (candidates.length !== 1) return null;
  // La de un run de Nilo ya consta con su run desde que se lanzó.
  if (candidates[0].external_run) return candidates[0];
  const confirmed = await writeLaunch(root, candidates[0], { runtimeAgentId, source: "claim" });
  for (const entry of own.filter((other) => other !== candidates[0])) {
    await writeCompletion(root, entry, { outcome: "COMPLETED", evidence: [...(entry.evidence ?? []), t`la sustituye ${confirmed.delegation_id}, del mismo agente`] });
  }
  return confirmed;
}

/**
 * Registra el arranque de una delegación: lo dice el hook del host o, donde no lo
 * hay, quien lanzó al agente. No lo verifica por sí misma. Una delegación cuyo
 * agente terminó sin entregar admite el que la relanza; con uno trabajando, no.
 * Lo que dice el host manda sobre lo que alguien declaró, y declarar después el
 * nombre de la tarea no cambia el id que ya consta (HK2, 1.8.6).
 */
export async function confirmDelegationLaunch({ project = ".", delegationId, sessionId, runtimeAgentId, source = "caller_report", ended = false } = {}) {
  assertString(delegationId, "delegation-id");
  assertString(sessionId, "session-id");
  assertString(runtimeAgentId, "runtime-agent-id");
  if (!/^[A-Za-z0-9._-]+$/.test(delegationId)) throw new Error(t("delegation-id inválido"));
  const root = await resolveProject(project);
  return withControl(root, async () => {
    const directory = agentPaths(root).delegations;
    const path = join(directory, `${delegationId}.json`);
    const current = await readJson(path);
    if (current.session_id !== sessionId) throw new Error(t("session no corresponde a la delegación"));
    // Lo mismo dicho otra vez, también si su encargo ya cerró: un auditor en primer plano juzga antes de que vuelva la herramienta.
    if (current.runtime_agent_id === runtimeAgentId && current.status !== "PREPARED") {
      return current.status === "DISPATCHED" && ended ? writeLaunch(root, current, { runtimeAgentId, source, ended }) : current;
    }
    if (SETTLED_DELEGATION.has(current.status)) throw settledError(current);
    const working = current.status === "DISPATCHED" && Boolean(current.runtime_agent_id) && !current.agent_ended_at;
    if (working && source === "caller_report" && namedTask(current, runtimeAgentId)) return current;
    if (working && !(source === "host_hook" && current.launch_evidence?.source === "caller_report")) {
      throw new Error(t`la delegación no está preparada: ya consta lanzada con ${current.runtime_agent_id}`);
    }
    const collision = (await readDirectory(directory, { includeArchived: false })).some((entry) => entry.delegation_id !== delegationId
      && entry.session_id === sessionId && entry.status === "DISPATCHED" && entry.runtime_agent_id === runtimeAgentId);
    if (collision) throw new Error(t("runtime-agent-id ya pertenece a otra delegación activa"));
    return writeLaunch(root, current, { runtimeAgentId, source, ended });
  });
}

export async function completeDelegation({ project = ".", delegationId, outcome, evidence = [] } = {}) {
  assertString(delegationId, "delegation-id");
  if (!SETTLED_DELEGATION.has(outcome)) throw new Error(t("outcome debe ser COMPLETED, BLOCKED o FAILED"));
  if (!Array.isArray(evidence) || evidence.some((entry) => typeof entry !== "string")) throw usageError(t("evidence debe ser una lista"));
  const root = await resolveProject(project);
  if (!/^[A-Za-z0-9._-]+$/.test(delegationId)) throw new Error(t("delegation-id inválido"));
  return withControl(root, async () => {
    const path = join(agentPaths(root).delegations, `${delegationId}.json`);
    if (!(await exists(path))) throw new Error(t`Delegación inexistente: ${delegationId}`);
    const current = await readJson(path);
    if (current.status !== "DISPATCHED" && !(current.status === "PREPARED" && outcome !== "COMPLETED")) throw new Error(t("La delegación ya fue completada o no fue lanzada"));
    return writeCompletion(root, current, { outcome, evidence });
  });
}

/** Escribe el cierre de una delegación, con el candado `control` tomado por quien llama. */
async function writeCompletion(root, current, { outcome, evidence }) {
  const next = { ...current, status: outcome, evidence, completed_at: new Date().toISOString() };
  await writeJsonAtomic(join(agentPaths(root).delegations, `${current.delegation_id}.json`), next);
  if (current.status === "PREPARED") await recordDelegationTiming(root, next);
  return next;
}

/**
 * El juicio de un auditor o el diagnóstico de un debugger termina su encargo
 * (VF3, 1.7.0): soltó el claim al darlo y el siguiente juicio es otro encargo,
 * sobre otras entregas. Hasta 1.6.1 quedaba abierta y la sesión la cerraba a mano.
 * Una que ya cerró la unit al llegar a `DONE` se queda como está.
 */
export async function settleDelegation(root, delegationId, { outcome = "COMPLETED", evidence = [] } = {}) {
  const current = await readJson(join(agentPaths(root).delegations, `${delegationId}.json`));
  return current.status === "DISPATCHED" ? completeDelegation({ project: root, delegationId, outcome, evidence }) : current;
}

/**
 * Un ciclo de código que termina sin arreglo termina el encargo de quienes lo
 * trabajaban (VF3, 1.7.0): el siguiente es otro ciclo, con otro contrato o con su
 * decisión, y se delega de nuevo. Las de un bloque cubren otras units y no se tocan.
 * `controlHeld`: quien planifica termina el ciclo con el candado `control` ya
 * tomado, y pedirlo otra vez lo esperaría hasta agotar el plazo.
 */
export async function settleCycleDelegations(root, unitId, { evidence = [], controlHeld = false } = {}) {
  const settle = async () => {
    for (const delegation of await listDelegations(root, { includeArchived: false })) {
      if (delegation.work_item_id === unitId && delegation.status === "DISPATCHED") await writeCompletion(root, delegation, { outcome: "BLOCKED", evidence });
    }
  };
  return controlHeld ? settle() : withControl(root, settle);
}

/**
 * Si el trabajo de una delegación ya se cerró: consta cerrada cada una de sus units. Una unit que no se encuentra no lo
 * dice, ni la delegación de un plan, que no tiene ninguna. `closing` es la que está cerrando quien pregunta.
 */
export async function closedWork(root, delegation, { closing = null } = {}) {
  const units = [delegation.work_item_id, ...(delegation.work_item_ids ?? [])].filter(Boolean);
  for (const id of units.filter((unit) => unit !== closing)) {
    const status = (await unitLocation(root, id, { archived: true }))?.item.status;
    if (!status || isOpenStatus(status)) return false;
  }
  return units.length > 0;
}

/**
 * Cierra las delegaciones que una unit dejó abiertas al llegar a `DONE`, y las que quedaran de trabajo ya cerrado
 * (VA1, 1.8.2): una de antes, o cuyo final nadie anotó, no la cerraba nadie.
 *
 * La del rol que implementa no puede cerrarse antes, porque `requireRoundActor`
 * exige DISPATCHED en cada ronda y un FAIL se la devuelve; el cierre de la unit
 * es el primer momento en que ninguna ronda posterior puede necesitarla. Las del
 * planner no se barren aquí: cuelgan de un `planning_context`, no de una unit.
 * La de un bloque sigue abierta mientras quede una unit suya sin cerrar: la
 * siguiente auditoría del bloque la necesita.
 */
export async function completeUnitDelegations({ project = ".", id, evidence = [] } = {}) {
  assertString(id, "id");
  const root = await resolveProject(project);
  return withControl(root, async () => {
    const completed = [];
    for (const delegation of await listDelegations(root, { includeArchived: false })) {
      if (delegation.status !== "DISPATCHED" || !(await closedWork(root, delegation, { closing: id }))) continue;
      completed.push(await writeCompletion(root, delegation, { outcome: "COMPLETED",
        evidence: delegationCovers(delegation, id) ? evidence : [...(delegation.evidence ?? []), t("su trabajo ya estaba cerrado y nadie había anotado su final")] }));
    }
    return completed;
  });
}
