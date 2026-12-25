import { join } from "node:path";
import { readJson } from "#core/json";
import { harnessPaths } from "#core/paths";
import { p, t } from "#core/texts";
import { unitLocation } from "#work/unit-storage";

/**
 * La única puerta para escribir autoridad de planificación: la sesión del
 * orchestrator (P1, 20.0.0).
 *
 * Hasta 19.x planificar tenía dos autores. El planner, un subagente con su claim
 * de contexto y su delegación, escribía los árboles, el Human-Gate y las
 * decisiones; la sesión sólo escribía la unit de un pedido suelto (F1, 15.0.0).
 * El planner arrancaba sin la conversación y reconstruía lo que la sesión ya
 * sabía: en un proyecto real era el 35 % de todo el consumo. Ahora la sesión que
 * abrió el hook de SessionStart planifica cualquier initiative con su
 * `--session-id`, y las credenciales del planner se rechazan con su sustituto.
 *
 * La identidad se comprueba antes de leer ninguna unit ni árbol: quien no puede
 * planificar no sondea el estado del plan. `touches` es lo que la escritura toca
 * fuera de la ubicación de una unit (el destino de work:add o de work:update con
 * placement, los árboles que cambia work:plan:write); con `unitId`, también la
 * initiative donde vive la unit. Sólo dice qué initiative firma quien escribe.
 */
/** La variable con que el hook de SessionStart deja la sesión del orchestrator en el entorno de la sesión (E3, 20.1.0). */
export const SESSION_ENV = "NILO_SESSION_ID";

/**
 * Sin `--session-id`, el error nombra la sesión que abrió el hook si el entorno la
 * trae y es una sesión de orchestrator de este proyecto (E3, 20.1.0). Sólo la
 * nombra: el entorno de la sesión llega también a la Bash de sus subagentes y
 * nada en él los distingue, así que tomarla de ahí dejaría planificar a un
 * subagente sin que nadie lo decidiera. El flag la sigue dando la sesión
 * principal, y el hook PreToolUse lo completa en un comando simple (S2, 14.0.0).
 */
async function missingSessionMessage(root, env) {
  const base = t("PLANNING-AUTHORITY-SESSION-REQUIRED: falta --session-id; planifica la sesión del orchestrator con el suyo");
  const hinted = env?.[SESSION_ENV];
  if (typeof hinted !== "string" || !/^[A-Za-z0-9._-]+$/.test(hinted)) return base;
  const session = await readJson(join(harnessPaths(root).runtime, "agents", "sessions", `${hinted}.json`)).catch(() => null);
  if (session?.default_role !== "orchestrator" || session.project !== root) return base;
  return t(p`${base}. El hook abrió la sesión ${hinted}: si eres la sesión principal, repite el comando con --session-id ${hinted}; `,
    "un subagente no planifica y devuelve el cambio a la sesión");
}

export async function requirePlanningAuthority(root, { agentId, claimId, delegationId, planningContext, sessionId, unitId = null, touches = null,
  adds = null, env = process.env } = {}) {
  if ([agentId, claimId, delegationId, planningContext].some((value) => value !== undefined && value !== null)) {
    throw new Error(t("PLANNING-AUTHORITY-PLANNER-RETIRED: el planner ya no existe y --agent-id, --claim-id, --delegation-id y ",
      "--planning-context ya no planifican; planifica la sesión del orchestrator con --session-id"));
  }
  if (typeof sessionId !== "string" || !sessionId.trim()) throw new Error(await missingSessionMessage(root, env));
  const session = await readJson(join(harnessPaths(root).runtime, "agents", "sessions", `${sessionId}.json`)).catch(() => null);
  if (!session || session.default_role !== "orchestrator") throw new Error(t("PLANNING-AUTHORITY-SESSION-REQUIRED: --session-id no es una sesión de orchestrator de este proyecto"));
  if (session.project !== root) throw new Error("PLANNING-AUTHORITY-PROJECT-MISMATCH");
  const listed = typeof touches === "function" ? await touches() : touches ?? (typeof adds === "string" ? [adds] : []);
  const own = unitId !== null ? [await unitInitiative(root, unitId)] : [];
  return { session, initiatives: [...new Set([...own, ...listed].filter(Boolean))].sort() };
}

/** El `agent_id` con que el orchestrator firma lo que planifica: no es un subagente y no tiene otro. */
export const ORCHESTRATOR_ACTOR = "orchestrator";

/** Si la unit la escribió el orchestrator (F1, 15.0.0): su `created_by` nombra la sesión y no una delegación. */
export const writtenByOrchestrator = (item) => typeof item?.created_by?.session_id === "string";

/**
 * Quién escribe, según la autoridad que `requirePlanningAuthority` acaba de
 * comprobar: el orchestrator con su sesión y la initiative que planifica. Es lo
 * que la unit guarda de quien la creó (`created_by`) y lo que firman sus
 * constancias, sacado de lo comprobado y no de lo que declara quien llama.
 */
export const planningActor = ({ session, initiatives }) => ({ agent_id: ORCHESTRATOR_ACTOR, delegation_id: null, session_id: session.session_id,
  planning_context: initiatives[0] ?? null });

/** Lo que `created_by` guarda del actor: la sesión del orchestrator o, en una unit de antes de 20.0.0, la delegación del planner. */
export const creatorOf = ({ delegation_id: delegationId, session_id: sessionId, ...actor }) => (sessionId
  ? { ...actor, session_id: sessionId } : { ...actor, delegation_id: delegationId });

/** La initiative de una unit es la de su ubicación: el fichero de la unit no la guarda. */
async function unitInitiative(root, id) {
  const location = await unitLocation(root, id, { archived: true });
  if (!location) throw new Error(t`Work-item inexistente: ${id}`);
  return location.initiative_id;
}
