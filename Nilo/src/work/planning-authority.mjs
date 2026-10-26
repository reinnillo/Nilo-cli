import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { assertString, readJson } from "#core/json";
import { exists, harnessPaths } from "#core/paths";
import { unitLocation, unitLocations } from "#work/unit-storage";
import { treeUnits } from "#work/unit-placement";
import { isOpenStatus } from "#work/unit-states";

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
//
// Con `sessionId` quien escribe es el orchestrator (F1, 15.0.0), no el planner:
// ver `requireOrchestratorAuthority`. `adds` es la initiative donde `work:add`
// crea la unit.
export async function requirePlanningAuthority(root, { agentId, claimId, delegationId, planningContext, sessionId, unitId = null, touches = null,
  adds = null } = {}) {
  if (sessionId !== undefined && sessionId !== null) {
    return requireOrchestratorAuthority(root, { sessionId, agentId, claimId, delegationId, planningContext, unitId, touches, adds });
  }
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

/** El `agent_id` con que el orchestrator firma lo que planifica: no es un subagente y no tiene otro. */
export const ORCHESTRATOR_ACTOR = "orchestrator";

/** Si la unit la escribió el orchestrator (F1, 15.0.0): su `created_by` nombra la sesión y no una delegación. */
export const writtenByOrchestrator = (item) => typeof item?.created_by?.session_id === "string";

/**
 * Un pedido de una sola unit no pasa por el planner (F1, 15.0.0). Hasta 14.x
 * el orchestrator delegaba al planner incluso una unit que no había que partir:
 * un salto de subagente, su claim y su delegación para escribir un JSON que el
 * orchestrator ya tenía. Con su sesión (la que abrió el hook de SessionStart),
 * el orchestrator tiene autoridad de planner sobre la unit que escribe, y sólo
 * sobre ella:
 *
 *   - `work:add` crea una unit sola en su bloque (`assertOrchestratorScope`), en
 *     una initiative donde no tiene otra unit abierta. Un pedido que necesita una
 *     segunda unit es un árbol, y el árbol es del planner;
 *   - `work:update` y `work:remove` cambian o retiran una unit que escribió él,
 *     sin sacarla de un bloque de una unit;
 *   - `work:plan:write` y el Human-Gate siguen siendo del planner: no llegan aquí.
 *
 * Mezclar la sesión con credenciales del planner es un error: cada escritura
 * tiene un solo autor.
 */
async function requireOrchestratorAuthority(root, { sessionId, agentId, claimId, delegationId, planningContext, unitId, touches, adds }) {
  assertString(sessionId, "session-id");
  if ([agentId, claimId, delegationId].some((value) => value !== undefined && value !== null)) {
    throw new Error("PLANNING-AUTHORITY-MIXED: --session-id es la autoridad del orchestrator y --agent-id, --claim-id y --delegation-id la del "
      + "planner; una escritura tiene un solo autor");
  }
  const session = await readJson(join(harnessPaths(root).runtime, "agents", "sessions", `${sessionId}.json`)).catch(() => null);
  if (!session || session.default_role !== "orchestrator") throw new Error("PLANNING-AUTHORITY-SESSION-REQUIRED: --session-id no es una sesión de orchestrator de este proyecto");
  if (session.project !== root) throw new Error("PLANNING-AUTHORITY-PROJECT-MISMATCH");
  let initiatives;
  if (unitId !== null) {
    const location = await unitLocation(root, unitId, { archived: true });
    if (!location) throw new Error(`Work-item inexistente: ${unitId}`);
    if (!writtenByOrchestrator(location.item)) {
      throw new Error(`PLANNING-AUTHORITY-ORCHESTRATOR-UNIT: ${unitId} la escribió el planner; cambiarla o retirarla es suyo `
        + `(delegation:add --planning-context ${location.initiative_id} --role planner)`);
    }
    const moved = typeof touches === "function" ? await touches() : touches ?? [];
    initiatives = [...new Set([location.initiative_id, ...moved.filter(Boolean)])].sort();
  } else {
    if (typeof adds !== "string") throw new Error("PLANNING-AUTHORITY-ORCHESTRATOR-SCOPE: el orchestrator sólo crea, cambia o retira units sueltas");
    const open = [...(await unitLocations(root)).values()].filter((entry) => entry.initiative_id === adds && isOpenStatus(entry.item.status)
      && writtenByOrchestrator(entry.item)).map((entry) => entry.item.id).sort();
    if (open.length) {
      throw new Error(`PLANNING-AUTHORITY-ORCHESTRATOR-SECOND: ${adds} ya tiene abierta la unit suelta ${open.join(", ")} que escribiste; `
        + `una segunda unit en esa initiative es un árbol y lo planifica el planner (delegation:add --planning-context ${adds} --role planner). `
        + "Si es otro pedido sin relación, va en su propia initiative");
    }
    initiatives = [adds];
  }
  if (planningContext !== undefined && planningContext !== null && initiatives.some((initiative) => initiative !== planningContext)) {
    throw new Error(`PLANNING-AUTHORITY-CONTEXT-MISMATCH: la escritura toca ${initiatives.join(", ")} y declara el contexto ${planningContext}`);
  }
  return { session, initiatives };
}

/**
 * Lo que el orchestrator escribe queda solo en su bloque: un bloque con más
 * units es un árbol, y es del planner. Se comprueba sobre el árbol que la
 * escritura deja (`tree`), no sobre las flags que la pidieron. Con la autoridad
 * del planner no hay nada que comprobar.
 */
export function assertOrchestratorScope(authority, tree, unitId) {
  if (!authority?.session) return;
  const found = treeUnits(tree).find(({ unit }) => unit.work_item_id === unitId);
  const units = (found?.block.units ?? []).length;
  if (units !== 1) {
    throw new Error(`PLANNING-AUTHORITY-ORCHESTRATOR-BLOCK: el orchestrator escribe la unit de un pedido suelto en un bloque nuevo, sola; `
      + `${found ? `el bloque ${found.block.id} tendría ${units} units` : `${unitId} no queda en ningún bloque`}. Ábrelo con --block-title TEXT `
      + "--block-scope PATH; sumar units a un bloque es del planner");
  }
}

/**
 * Quién escribe, según la autoridad que `requirePlanningAuthority` acaba de
 * comprobar: el agente del claim, su delegación y la initiative que planifica,
 * o el orchestrator con su sesión. Es lo que la unit guarda de quien la creó
 * (`created_by`) y lo que firman sus constancias, sacado de lo comprobado y no
 * de lo que declara quien llama.
 */
export const planningActor = ({ claim, delegation, session, initiatives }) => (session
  ? { agent_id: ORCHESTRATOR_ACTOR, delegation_id: null, session_id: session.session_id, planning_context: initiatives[0] }
  : { agent_id: claim.owner, delegation_id: delegation.delegation_id, planning_context: claim.planning_context });

/** Lo que `created_by` guarda del actor: la delegación del planner o la sesión del orchestrator, no las dos. */
export const creatorOf = ({ delegation_id: delegationId, session_id: sessionId, ...actor }) => (sessionId
  ? { ...actor, session_id: sessionId } : { ...actor, delegation_id: delegationId });

/** La initiative de una unit es la de su ubicación: el fichero de la unit no la guarda. */
async function unitInitiative(root, id) {
  const location = await unitLocation(root, id, { archived: true });
  if (!location) throw new Error(`Work-item inexistente: ${id}`);
  return location.initiative_id;
}
