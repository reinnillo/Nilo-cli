import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { assertString, readJson, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { getWorkItem } from "#work/work-items";
import { delegationCovers } from "#agents/delegation-scope";
import { isOpenStatus } from "#work/unit-states";
import { withLock } from "#core/lock";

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
    delegations: join(runtime, "agents", "delegations"),
  };
}

export async function readDirectory(path) {
  if (!(await exists(path))) return [];
  const values = [];
  for (const name of (await readdir(path)).filter((entry) => entry.endsWith(".json")).sort()) {
    values.push(await readJson(join(path, name)));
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

export async function listDelegations(project = ".") {
  const root = await resolveProject(project);
  return readDirectory(agentPaths(root).delegations);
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
    const collision = (await readDirectory(directory)).some((entry) => entry.delegation_id !== delegationId
      && entry.session_id === sessionId && entry.status === "DISPATCHED" && entry.runtime_agent_id === runtimeAgentId);
    if (collision) throw new Error("runtime-agent-id ya pertenece a otra delegación activa");
    const now = new Date().toISOString();
    const updated = { ...current, status: "DISPATCHED", runtime_agent_id: runtimeAgentId, dispatched_at: now,
      launch_evidence: { source: "caller_report", reported_at: now } };
    await writeJsonAtomic(path, updated);
    return withFollowup(updated);
  });
}

export async function completeDelegation({ project = ".", delegationId, outcome, evidence = [] } = {}) {
  assertString(delegationId, "delegation-id");
  if (!new Set(["COMPLETED", "BLOCKED", "FAILED"]).has(outcome)) throw new Error("outcome debe ser COMPLETED, BLOCKED o FAILED");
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
  for (const delegation of await listDelegations(root)) {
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
