import { createDelegation, startAgentSession } from "#agents/agents";
import { claimPlanningContext } from "#work/claims";
import { addWorkItem, correctWorkItemRisk, getWorkItem, updateWorkItem } from "#work/work-items";
import { writeWorkPlan } from "#work/work-plan";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { harnessPaths } from "#core/paths";

const authorities = new Map();

async function authority(project, planningContext) {
  const key = `${project}\u0000${planningContext}`;
  if (!authorities.has(key)) {
    authorities.set(key, (async () => {
      const session = await startAgentSession({ project, provider: "codex", supportsSubagents: true, planningContext });
      const agentId = "test-planner";
      const delegation = await createDelegation({ project, sessionId: session.session_id, planningContext, role: "planner", agentId,
        mode: "sequential", objective: `Planificar contexto de prueba ${planningContext}`, skillDecision: { mode: "none", reason: "Fixture local sin capability adicional." } });
      return { agentId, delegationId: delegation.delegation_id, planningContext };
    })());
  }
  return authorities.get(key);
}

async function withAuthority(project, context, operation) {
  const base = await authority(project, context);
  const claim = await claimPlanningContext({ project, planningContext: context, owner: base.agentId });
  try { return await operation({ ...base, claimId: claim.claim_id }); }
  finally { await rm(join(harnessPaths(project).claims, `planning-${claim.claim_id}.json`), { force: true }); }
}

export async function addAuthorizedWorkItem(input) {
  const context = input.planningContext ?? input.initiativeId ?? "UNASSIGNED";
  return withAuthority(input.project, context, (identity) => addWorkItem({ ...input, ...identity, planningContext: context }));
}

export async function writeAuthorizedWorkPlan(input) {
  const context = input.planningContext ?? input.plan.initiatives[0]?.id;
  return withAuthority(input.project, context, (identity) => writeWorkPlan({ ...input, ...identity, planningContext: context }));
}

export async function correctAuthorizedWorkItemRisk(input) {
  const context = input.planningContext ?? "UNASSIGNED";
  return withAuthority(input.project, context, (identity) => correctWorkItemRisk({ ...input, ...identity, planningContext: context }));
}

export async function updateAuthorizedWorkItem(project, id, update) {
  const { initiative_id: context } = await getWorkItem(project, id);
  return withAuthority(project, context, (identity) => updateWorkItem(project, id, update, identity));
}
