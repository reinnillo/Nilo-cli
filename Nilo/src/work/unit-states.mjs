import { CODE_ROLES, RETIRED_ROLE_IDS, RETIRED_ROLE_REPLACEMENT } from "#agents/roles";
import { decisionRecorded } from "#execution/failure-taxonomy";

/**
 * Dueño del estado de una unit: el catálogo de estados y la tabla de quién la
 * mueve desde cada uno. Los demás módulos leen de aquí en vez de repetir listas;
 * cambiar un estado o quién lo toma se hace en un solo sitio.
 */

/**
 * Todos los estados de una unit, en el orden en que se informan. `REMOVED`
 * (10.0.0) es la unit que el planner retiró sin trabajo entregado
 * (`work:remove`): cerrada, fuera del árbol y conservada en el histórico.
 */
export const UNIT_STATUSES = Object.freeze(["READY", "IN_PROGRESS", "AWAITING_AUDIT", "AWAITING_SECURITY_RETEST", "BLOCKED", "DONE", "REMOVED"]);

/** Estados con trabajo en curso: alguien reclamó la unit y aún no se cerró ni se bloqueó. */
export const ACTIVE_STATUSES = Object.freeze(["IN_PROGRESS", "AWAITING_AUDIT", "AWAITING_SECURITY_RETEST"]);

/** Estados de una unit que ya entregó su trabajo: a auditoría, a su retest o cerrada. */
export const DELIVERED_STATUSES = Object.freeze(["AWAITING_AUDIT", "AWAITING_SECURITY_RETEST", "DONE"]);

/** Estados desde los que reclamar pone la unit en IN_PROGRESS; en los demás el claim no cambia la fase. */
export const CLAIM_STARTS = Object.freeze(["READY", "BLOCKED"]);

/** Orden en que se elige la unit actual del proyecto: primero lo más avanzado, al final lo bloqueado. */
export const CURRENT_PRIORITY = Object.freeze(["IN_PROGRESS", "AWAITING_AUDIT", "AWAITING_SECURITY_RETEST", "READY", "BLOCKED"]);

/** Roles que ejecutan una unit sin `assigned_role`. */
const UNASSIGNED_EXECUTORS = Object.freeze(["developer", "ui-ux", "orchestrator"]);

/** Estados de un nodo del árbol (fase, bloque, unit en el plan). */
export const TREE_STATUSES = Object.freeze(["READY", "ACTIVE", "BLOCKED", "DONE"]);

/** Riesgos que exigen auditor aunque la unit no sea de código. */
export const AUDITED_RISKS = new Set(["high", "critical", "l5"]);

/**
 * ¿Pasa la entrega de la unit por un juicio antes de `DONE`? Todo `kind=code`,
 * y cualquier unit de riesgo alto o mayor.
 */
export function requiresAudit(item) {
  return item?.kind === "code" || AUDITED_RISKS.has(item?.risk);
}

/**
 * ¿Lo juzga un auditor, un agente aparte (A1, 20.0.0)? Sólo con riesgo alto o
 * mayor. Una unit de código por debajo la cierra su aceptación, que corre Nilo
 * con la sesión del orchestrator (`code:block:accept`): hasta 19.x cada bloque
 * lanzaba un auditor Opus aunque su aceptación fuera un comando, y era la
 * cuarta parte de todo el consumo. Única regla para el bloque, sus claims y su
 * historial.
 */
export const auditedByAgent = (item) => AUDITED_RISKS.has(item?.risk);

/**
 * Roles que producen un candidato auditable: los que entregan código o diseño,
 * y los retirados cuyo sucesor es uno de ellos. Una propuesta o un plan no lo son.
 */
const PRODUCERS = new Set(CODE_ROLES);
export const CANDIDATE_ROLES = new Set([...PRODUCERS,
  ...RETIRED_ROLE_IDS.filter((role) => PRODUCERS.has(RETIRED_ROLE_REPLACEMENT[role]))]);

/**
 * Tres preguntas distintas sobre el final de una unit; quien decide algo
 * pregunta por lo que significa, no por `"DONE"`. Una unit retirada está
 * cerrada, pero ni satisface a quien depende de ella ni terminó su trabajo.
 */

/** La unit está cerrada: nadie la reclama ni la cambia, y se archiva. */
export const isClosed = (status) => status === "DONE" || status === "REMOVED";

/** La unit cuenta como cumplida para quien depende de ella. */
export const satisfiesDependency = (status) => status === "DONE";

/** La unit terminó su trabajo y pasó su cierre (auditoría incluida si la exigía). */
export const isCompleted = (status) => status === "DONE";

export const isOpenStatus = (status) => !isClosed(status);

/** La unit sigue en el plan: todas salvo la retirada, que salió del árbol. */
export const isPlanned = (status) => status !== "REMOVED";

/** Los estados de una unit del plan, los que informa la proyección del plan. */
export const PLANNED_STATUSES = Object.freeze(UNIT_STATUSES.filter(isPlanned));
export const isActiveStatus = (status) => ACTIVE_STATUSES.includes(status);

/** Estado del nodo del árbol (fase, bloque, unit) que corresponde al de la unit. */
export const treeStatus = (status) => isActiveStatus(status) ? "ACTIVE" : status;

/** La unit actual: la primera según `CURRENT_PRIORITY`, o null si no hay ninguna abierta. */
export function selectCurrent(items) {
  for (const status of CURRENT_PRIORITY) {
    const item = items.find((candidate) => candidate.status === status);
    if (item) return item;
  }
  return null;
}

/** En una unit general el auditor puede ser el ejecutor asignado, no el juez de un candidato. */
export function isAssignedGeneralAuditor(item) {
  return item.kind === "general" && item.assigned_role === "auditor";
}

/** ¿Ejecuta este rol la unit? El que la reclama en READY: su rol asignado o, sin él, un ejecutor general. */
function executes(item, role) {
  if (role === "hack") return item.risk === "l5" && item.security?.phase === "discovery";
  if (item.assigned_role) return role === item.assigned_role;
  return UNASSIGNED_EXECUTORS.includes(role);
}

/**
 * ¿Está decidido el bloqueo de una unit BLOCKED que ningún run gobierna? Lo
 * está si el planner (o el rol que decide) registró una decisión después del
 * último evento que la llevó a BLOCKED; una anterior responde a otra pregunta.
 * Con un run abierto o FAILED la vía la dicta el run, no esta regla. Es la
 * condición con que `next` devuelve la unit a su ejecutor y con la que la tabla
 * le admite el claim: una sola, para que el paso que se propone sea ejecutable.
 */
export function blockDecided(item, history, run = null) {
  if (item.status !== "BLOCKED" || (run && run.state !== "COMPLETED")) return false;
  const blocked = [...(history?.events ?? [])].reverse().find((event) => event.to === "BLOCKED");
  return Boolean(blocked) && decisionRecorded(item, blocked.recorded_at);
}

/**
 * Quién puede reclamar la unit desde su estado: `true`, `false` o
 * `"independent-auditor"` cuando además hace falta que ese auditor no haya
 * entregado parte del candidato (lo decide `auditorIndependence`, que lee el run
 * y el historial). Desde BLOCKED, el debugger y el orchestrator; con el bloqueo
 * decidido (`blockDecided`), también quien la ejecuta.
 */
export function claimRule(item, role, { decided = false } = {}) {
  const status = item.status;
  if (status === "READY" || status === "IN_PROGRESS") return executes(item, role);
  if (status === "AWAITING_AUDIT") return role === "auditor" ? "independent-auditor" : role === "orchestrator" && !auditedByAgent(item);
  if (status === "AWAITING_SECURITY_RETEST") return role === "hack";
  if (status === "BLOCKED") return role === "debugger" || role === "orchestrator" || (decided && executes(item, role));
  return false;
}

/**
 * Quién puede registrar un resultado sobre la unit desde su estado. `returned`: una
 * entrega que Nilo devuelve sin juzgarla (CT1, 1.8.0), que la sesión puede devolver
 * también en riesgo alto.
 */
export function recordRule(item, role, { returned = false } = {}) {
  const status = item.status;
  // Quien la ejecuta registra su entrega: su rol asignado (el explorer, E1 de 20.0.0) o un ejecutor general.
  if (status === "IN_PROGRESS") return executes(item, role) || UNASSIGNED_EXECUTORS.includes(role) || role === "debugger" || role === "hack"
    || (role === "auditor" && isAssignedGeneralAuditor(item));
  if (status === "AWAITING_AUDIT") return role === "auditor" || (role === "orchestrator" && (returned || !auditedByAgent(item)));
  if (status === "AWAITING_SECURITY_RETEST") return role === "hack";
  if (status === "BLOCKED") return role === "debugger" || role === "orchestrator";
  return false;
}
