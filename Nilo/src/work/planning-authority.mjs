import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { assertString, readJson } from "#core/json";
import { exists, harnessPaths } from "#core/paths";

// Esta es la única puerta para escribir autoridad de planificación. No llama a
// `listClaims`: esa lectura recupera claims vencidos y podría mutar estado antes
// de rechazar una solicitud no autorizada.
export async function requirePlanningAuthority(root, { agentId, claimId, delegationId, planningContext, unitId = null } = {}) {
  assertString(agentId, "agent-id");
  assertString(claimId, "claim-id");
  assertString(delegationId, "delegation-id");
  assertString(planningContext, "planning-context");
  const paths = harnessPaths(root);
  if (!(await exists(paths.claims))) throw new Error("PLANNING-AUTHORITY-CLAIM-REQUIRED");
  let claim = null;
  for (const name of await readdir(paths.claims)) {
    if (!name.endsWith(".json")) continue;
    const candidate = await readJson(join(paths.claims, name)).catch(() => null);
    if (candidate?.claim_id === claimId) { claim = candidate; break; }
  }
  if (!claim || !Number.isFinite(Date.parse(claim.expires_at)) || Date.parse(claim.expires_at) <= Date.now()) {
    throw new Error("PLANNING-AUTHORITY-CLAIM-REQUIRED");
  }
  if (claim.owner !== agentId || claim.role !== "planner") throw new Error("PLANNING-AUTHORITY-CLAIM-IDENTITY-MISMATCH");
  if (claim.planning_context !== planningContext && claim.work_item_id !== unitId) {
    throw new Error("PLANNING-AUTHORITY-CLAIM-CONTEXT-MISMATCH");
  }
  const delegationPath = join(paths.runtime, "agents", "delegations", `${delegationId}.json`);
  const delegation = await readJson(delegationPath).catch(() => null);
  if (!delegation || delegation.status !== "DISPATCHED") throw new Error("PLANNING-AUTHORITY-DELEGATION-REQUIRED");
  if (delegation.from_role !== "orchestrator" || delegation.to_role !== "planner" || delegation.agent_id !== agentId) {
    throw new Error("PLANNING-AUTHORITY-DELEGATION-IDENTITY-MISMATCH");
  }
  if (delegation.planning_context !== planningContext && delegation.work_item_id !== unitId) {
    throw new Error("PLANNING-AUTHORITY-DELEGATION-CONTEXT-MISMATCH");
  }
  const session = await readJson(join(paths.runtime, "agents", "sessions", `${delegation.session_id}.json`)).catch(() => null);
  if (!session || session.project !== root || session.default_role !== "orchestrator") {
    throw new Error("PLANNING-AUTHORITY-PROJECT-MISMATCH");
  }
  return { claim, delegation };
}
