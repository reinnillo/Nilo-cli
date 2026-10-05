/**
 * Dueño del estado de una unit: el catálogo de estados y la tabla de quién la
 * mueve desde cada uno. Los demás módulos leen de aquí en vez de repetir listas;
 * cambiar un estado o quién lo toma se hace en un solo sitio.
 */

/** Todos los estados de una unit, en el orden en que se informan. */
export const UNIT_STATUSES = Object.freeze(["READY", "IN_PROGRESS", "AWAITING_AUDIT", "AWAITING_SECURITY_RETEST", "AWAITING_ORCHESTRATOR", "BLOCKED", "DONE"]);

/** Estados con trabajo en curso: alguien reclamó la unit y aún no se cerró ni se bloqueó. */
export const ACTIVE_STATUSES = Object.freeze(["IN_PROGRESS", "AWAITING_AUDIT", "AWAITING_SECURITY_RETEST", "AWAITING_ORCHESTRATOR"]);

/**
 * Estados a los que lleva un PASS del auditor: el retest de seguridad de una
 * unit L5 mitigation-retest, y después o en su lugar el cierre. La firma de ese
 * PASS (`pendingCertification`) sigue pendiente en todos ellos.
 */
export const AFTER_AUDITOR_PASS = Object.freeze(["AWAITING_SECURITY_RETEST", "AWAITING_ORCHESTRATOR"]);

/** Estados en los que el auditor certifica: el candidato por auditar y los posteriores a su PASS. */
export const CERTIFYING_STATUSES = Object.freeze(["AWAITING_AUDIT", ...AFTER_AUDITOR_PASS]);

/** Estados desde los que reclamar pone la unit en IN_PROGRESS; en los demás el claim no cambia la fase. */
export const CLAIM_STARTS = Object.freeze(["READY", "BLOCKED"]);

/** Orden en que se elige la unit actual del proyecto: primero lo más avanzado, al final lo bloqueado. */
export const CURRENT_PRIORITY = Object.freeze(["IN_PROGRESS", "AWAITING_AUDIT", "AWAITING_SECURITY_RETEST", "AWAITING_ORCHESTRATOR", "READY", "BLOCKED"]);

/** Roles que ejecutan una unit sin `assigned_role`. */
const UNASSIGNED_EXECUTORS = Object.freeze(["developer", "product-designer", "architect", "planner", "skill-curator"]);

/** Estados de un nodo del árbol (fase, bloque, unit en el plan). */
export const TREE_STATUSES = Object.freeze(["READY", "ACTIVE", "BLOCKED", "DONE"]);

export const isOpenStatus = (status) => status !== "DONE";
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

/** En una unit general el auditor puede ser el ejecutor asignado, no el certificador de un candidato. */
export function isAssignedGeneralAuditor(item) {
  return item.kind === "general" && item.assigned_role === "auditor";
}

/**
 * Quién puede reclamar la unit desde su estado: `true`, `false` o
 * `"certifying-auditor"` cuando además hace falta que ese auditor pueda
 * certificar (lo decide `certifyingAuditor`, que lee el historial).
 */
export function claimRule(item, role) {
  const status = item.status;
  if (status === "READY" || status === "IN_PROGRESS") {
    if (role === "security-adversary") return item.risk === "l5" && item.security?.phase === "discovery";
    if (item.assigned_role) return role === item.assigned_role;
    return UNASSIGNED_EXECUTORS.includes(role);
  }
  if (status === "AWAITING_AUDIT") return role === "auditor" ? "certifying-auditor" : false;
  if (status === "AWAITING_SECURITY_RETEST" && role === "security-adversary") return true;
  if (status === "AWAITING_ORCHESTRATOR" && role === "orchestrator") return true;
  // El auditor que dio el PASS vuelve a por su firma si su claim venció (#40),
  // antes o después del retest de seguridad (#60).
  if (AFTER_AUDITOR_PASS.includes(status)) return role === "auditor" ? "certifying-auditor" : false;
  if (status === "BLOCKED") return role === "debugger" || role === "orchestrator";
  return false;
}

/** Quién puede registrar un resultado sobre la unit desde su estado. */
export function recordRule(item, role) {
  const status = item.status;
  if (status === "IN_PROGRESS") return UNASSIGNED_EXECUTORS.includes(role) || role === "debugger" || role === "security-adversary"
    || (role === "auditor" && isAssignedGeneralAuditor(item));
  if (status === "AWAITING_AUDIT") return role === "auditor";
  if (status === "AWAITING_SECURITY_RETEST") return role === "security-adversary";
  if (status === "AWAITING_ORCHESTRATOR") return role === "orchestrator";
  if (status === "BLOCKED") return role === "debugger" || role === "orchestrator";
  return false;
}
