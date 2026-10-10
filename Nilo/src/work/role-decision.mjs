import { join } from "node:path";
import { UNIT_REF, assertString, readJson } from "#core/json";
import { harnessPaths, resolveProject } from "#core/paths";
import { withLock } from "#core/lock";
import { getWorkItem, updateWorkItem } from "#work/work-items";
import { retiredRoleError } from "#agents/roles";

/**
 * Decisiones del flujo que toma un rol, no el propietario (F1, 8.0.0).
 *
 * Hasta 7.1.2 una escalación por requisito ambiguo, conflicto de arquitectura o
 * alcance esperaba una decisión del propietario (`await:owner`), y el debugger
 * no entraba hasta tenerla. Esas decisiones son del planner, qué entrega la
 * unit y cómo encaja en la arquitectura (desde 9.0.0 también lo que decidía el
 * architect): el flujo las delega, el rol las registra con motivo y queda la
 * prueba de por qué el trabajo siguió. Lo que de verdad sólo decide el
 * propietario lo lleva el planner al Human-Gate de la initiative.
 *
 * La autoridad es la delegación: quien registra es el agente al que el
 * orchestrator delegó ese rol sobre esa unit, con la delegación abierta.
 */

export const DECISION_ROLES = Object.freeze(["planner"]);

async function openDelegation(root, { id, role, agentId, delegationId }) {
  const delegation = await readJson(join(harnessPaths(root).runtime, "agents", "delegations", `${delegationId}.json`)).catch(() => null);
  if (!delegation || delegation.status !== "DISPATCHED") {
    throw new Error(`ROLE-DECISION-DELEGATION-REQUIRED: la decisión la registra el ${role} con su delegación abierta sobre ${id}`);
  }
  if (delegation.from_role !== "orchestrator" || delegation.to_role !== role || delegation.agent_id !== agentId || delegation.work_item_id !== id) {
    throw new Error(`ROLE-DECISION-DELEGATION-MISMATCH: la delegación ${delegationId} es de ${delegation.agent_id} (${delegation.to_role}) `
      + `sobre ${delegation.work_item_id ?? delegation.planning_context}, no de ${agentId} (${role}) sobre ${id}`);
  }
  return delegation;
}

/** `nilo decision:record`: el rol delegado registra su decisión en la unit. */
export async function recordRoleDecision({ project = ".", id, role, agentId, delegationId, decision } = {}) {
  assertString(id, "id", { pattern: UNIT_REF });
  if (!DECISION_ROLES.includes(role)) throw retiredRoleError(role) ?? new Error(`ROLE-DECISION-ROLE-INVALID: decide ${DECISION_ROLES.join(" o ")}, no ${role}`);
  assertString(agentId, "agent-id");
  assertString(delegationId, "delegation-id");
  if (typeof decision !== "string" || decision.trim().length < 12) throw new Error("ROLE-DECISION-REQUIRED: --decision dice qué se decidió y por qué");
  const root = await resolveProject(project);
  return withLock(harnessPaths(root).locks, "control", async () => {
    await openDelegation(root, { id, role, agentId, delegationId });
    const { item } = await getWorkItem(root, id);
    const entry = { role, agent_id: agentId, delegation_id: delegationId, decision: decision.trim(), decided_at: new Date().toISOString() };
    return updateWorkItem(root, id, { decisions: [...(item.decisions ?? []), entry] }, null, { event: "decision-record", actor: agentId });
  });
}
