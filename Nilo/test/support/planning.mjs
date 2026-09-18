import { createDelegation, startAgentSession } from "#agents/agents";
import { claimPlanningContext } from "#work/claims";
import { addWorkItem, correctWorkItemRisk, getWorkItem, placeWorkItem, updateWorkItem } from "#work/work-items";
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

/**
 * Ubicacion explicita, opcional en el helper.
 *
 * El default NO se aplica solo: cambiar la initiative de todo fixture movia los
 * ficheros de directorio y rompia los tests que verifican precisamente el
 * layout del arbol. Cada test que necesita una unit cerrable pide `placed:
 * true`; los demas siguen ejerciendo la ventana de migracion, que es un camino
 * que esta version sigue admitiendo y que tambien hay que probar.
 */
export const FIXTURE_PLACEMENT = Object.freeze({
  initiativeId: "FIXTURE", phase: "FIXTURE-EJECUCION", phaseTitle: "Ejecución",
  session: "FIXTURE-TRAMO", sessionTitle: "Tramo de prueba",
  block: "FIXTURE-BLOQUE", blockTitle: "Bloque de prueba",
});

export async function addAuthorizedWorkItem(input) {
  const { placed = false, ...rest } = input;
  const value = placed ? { ...FIXTURE_PLACEMENT, ...rest } : rest;
  const context = value.planningContext ?? value.initiativeId ?? "UNASSIGNED";
  return withAuthority(value.project, context, (identity) => addWorkItem({ ...value, ...identity, planningContext: context }));
}

export async function placeAuthorizedWorkItem(input) {
  const context = input.planningContext ?? input.initiativeId ?? "UNASSIGNED";
  return withAuthority(input.project, context, (identity) => placeWorkItem({ ...input, ...identity, planningContext: context }));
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
