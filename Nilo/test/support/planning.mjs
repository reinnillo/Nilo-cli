import { createDelegation, startAgentSession } from "#agents/agents";
import { claimPlanningContext } from "#work/claims";
import { addWorkItem, correctWorkItemRisk, declareExecutionProfile, getWorkItem, placeWorkItem, updateWorkItem } from "#work/work-items";
import { writeWorkPlan } from "#work/work-plan";
import { amendWorkContract } from "#work/contract-amendment";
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
 * Ubicacion por defecto de los fixtures.
 *
 * Desde 5.0.0 `work:add` rechaza una unit sin fase, sesion y bloque, asi que un
 * fixture sin ubicacion ya no describe nada que el producto pueda hacer. El
 * default se aplica solo cuando el test no declara la suya; los tests que
 * verifican el rechazo llaman a `addWorkItem` directamente.
 */
export const FIXTURE_PLACEMENT = Object.freeze({
  initiativeId: "FIXTURE", phase: "FIXTURE-EJECUCION", phaseTitle: "Ejecución",
  session: "FIXTURE-TRAMO", sessionTitle: "Tramo de prueba",
  block: "FIXTURE-BLOQUE", blockTitle: "Bloque de prueba",
});

/**
 * Perfil semantico por defecto de los fixtures de codigo: rutina. Desde 5.5.0
 * una unit kind=code exige declararlo; los tests que verifican otra ruta (o el
 * rechazo) pasan su propio `executionProfile` o llaman a `addWorkItem`.
 */
export const FIXTURE_EXECUTION_PROFILE = Object.freeze({
  deterministic: true, ambiguity: "low", architecture_dependency: false,
  justification: "Fixture de prueba: cambio acotado con aceptacion por comando.",
});

export async function addAuthorizedWorkItem(input) {
  const { placed = true, ...raw } = input;
  const rest = raw.kind === "code" && raw.executionProfile === undefined ? { ...raw, executionProfile: FIXTURE_EXECUTION_PROFILE } : raw;
  // `placed: false` es como un test pide el camino que 5.0.0 rechaza: pasar por
  // la misma autoridad de planner y llegar a `work:add` sin ubicacion.
  const value = !placed || rest.phase ? rest : { ...FIXTURE_PLACEMENT, ...rest };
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

export async function amendAuthorizedContract(input) {
  const { initiative_id: context } = await getWorkItem(input.project, input.id);
  return withAuthority(input.project, context, (identity) => amendWorkContract({ ...input, ...identity, planningContext: context }));
}

export async function declareAuthorizedExecutionProfile(input) {
  const { initiative_id: context } = await getWorkItem(input.project, input.id);
  return withAuthority(input.project, context, (identity) => declareExecutionProfile({ ...input, ...identity, planningContext: context }));
}
