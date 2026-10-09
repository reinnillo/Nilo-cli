import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { assertString, readJson } from "#core/json";
import { exists, harnessPaths } from "#core/paths";
import { unitLocation } from "#work/unit-storage";

// Esta es la única puerta para escribir autoridad de planificación. No llama a
// `listClaims`: esa lectura recupera claims vencidos y podría mutar estado antes
// de rechazar una solicitud no autorizada.
//
// El claim de planificación es el cerrojo de su initiative (7.1.0): cada
// initiative que la escritura toca tiene que ser la del claim y la de la
// delegación. Lo tocado lo declara quien escribe fuera de la ubicación de una
// unit (`touches`: el destino de work:add o de work:update con placement, los árboles que cambia
// work:plan:write); si no declara nada, es la initiative donde vive la unit
// (`unitId`), que se lee aquí de su ubicación. Reubicar una unit legada en otra
// initiative sólo toca el destino: el árbol de origen únicamente la pierde, y
// eso no puede romper su estándar. Antes se comparaba el `planningContext` que
// declaraba quien llamaba, sin mirar qué escribía: con un claim de `a` se
// enmendaban units de `b`, y cada llamador calculaba el contexto a su manera.
// `planningContext` ya no elige nada: si llega, tiene que ser lo tocado.
//
// La identidad se comprueba antes de leer ninguna unit ni árbol: quien no puede
// planificar no sondea el estado del plan.
export async function requirePlanningAuthority(root, { agentId, claimId, delegationId, planningContext, unitId = null, touches = null } = {}) {
  assertString(agentId, "agent-id");
  assertString(claimId, "claim-id");
  assertString(delegationId, "delegation-id");
  if (planningContext !== undefined && planningContext !== null) assertString(planningContext, "planning-context");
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
  const delegationPath = join(paths.runtime, "agents", "delegations", `${delegationId}.json`);
  const delegation = await readJson(delegationPath).catch(() => null);
  if (!delegation || delegation.status !== "DISPATCHED") throw new Error("PLANNING-AUTHORITY-DELEGATION-REQUIRED");
  if (delegation.from_role !== "orchestrator" || delegation.to_role !== "planner" || delegation.agent_id !== agentId) {
    throw new Error("PLANNING-AUTHORITY-DELEGATION-IDENTITY-MISMATCH");
  }
  const session = await readJson(join(paths.runtime, "agents", "sessions", `${delegation.session_id}.json`)).catch(() => null);
  if (!session || session.project !== root || session.default_role !== "orchestrator") {
    throw new Error("PLANNING-AUTHORITY-PROJECT-MISMATCH");
  }
  const touched = new Set(typeof touches === "function" ? await touches()
    : touches ?? (unitId !== null ? [await unitInitiative(root, unitId)] : []));
  // Un claim o una delegación sobre la propia unit la cubre, y sólo a ella.
  const ownsUnit = (holder) => unitId !== null && holder.work_item_id === unitId;
  for (const initiative of [...touched].filter(Boolean).sort()) {
    if (planningContext !== undefined && planningContext !== null && planningContext !== initiative) {
      throw new Error(`PLANNING-AUTHORITY-CONTEXT-MISMATCH: la escritura toca ${initiative} y declara el contexto ${planningContext}; `
        + `planificar ${initiative} exige su propio claim y su delegación (--planning-context ${initiative})`);
    }
    if (claim.planning_context !== initiative && !ownsUnit(claim)) throw new Error(`PLANNING-AUTHORITY-CLAIM-CONTEXT-MISMATCH: el claim cubre ${claim.planning_context ?? claim.work_item_id} y la escritura toca ${initiative}`);
    if (delegation.planning_context !== initiative && !ownsUnit(delegation)) {
      throw new Error(`PLANNING-AUTHORITY-DELEGATION-CONTEXT-MISMATCH: la delegación cubre ${delegation.planning_context ?? delegation.work_item_id} y la escritura toca ${initiative}`);
    }
  }
  return { claim, delegation, initiatives: [...touched].filter(Boolean).sort() };
}

/**
 * Quién escribe, según la autoridad que `requirePlanningAuthority` acaba de
 * comprobar: el agente del claim, su delegación y la initiative que planifica.
 * Es lo que la unit guarda de quien la creó (`created_by`), sacado de lo
 * comprobado y no de lo que declara quien llama.
 */
export const planningActor = ({ claim, delegation }) => ({ agent_id: claim.owner, delegation_id: delegation.delegation_id,
  planning_context: claim.planning_context });

/** La initiative de una unit es la de su ubicación: el fichero de la unit no la guarda. */
async function unitInitiative(root, id) {
  const location = await unitLocation(root, id, { archived: true });
  if (!location) throw new Error(`Work-item inexistente: ${id}`);
  return location.initiative_id;
}
