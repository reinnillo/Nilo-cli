import { UNIT_REF, assertString } from "#core/json";
import { harnessPaths, resolveProject } from "#core/paths";
import { withLock } from "#core/lock";
import { t } from "#core/texts";
import { getWorkItem, updateWorkItem } from "#work/work-items";
import { ORCHESTRATOR_ACTOR, requirePlanningAuthority } from "#work/planning-authority";
import { retiredRoleError } from "#agents/roles";

/**
 * Decisiones del flujo que no son del propietario (F1, 8.0.0).
 *
 * Hasta 7.1.2 una escalación por requisito ambiguo, conflicto de arquitectura o
 * alcance esperaba una decisión del propietario (`await:owner`), y el debugger
 * no entraba hasta tenerla. Esas decisiones son de planificación: qué entrega
 * la unit y cómo encaja en la arquitectura. Se registran con motivo y queda la
 * prueba de por qué el trabajo siguió; lo que de verdad sólo decide el
 * propietario va al Human-Gate de la initiative.
 *
 * Las registra la sesión del orchestrator, que planifica (P1, 20.0.0). Hasta
 * 19.x las registraba el planner con una delegación abierta sobre la unit: un
 * subagente que arrancaba sin la conversación para escribir una frase. Las
 * decisiones de entonces (`role: "planner"`) se siguen leyendo igual.
 */
export async function recordDecision({ project = ".", id, sessionId, decision, role, ...credentials } = {}) {
  assertString(id, "id", { pattern: UNIT_REF });
  if (role !== undefined && role !== null && role !== ORCHESTRATOR_ACTOR) {
    throw retiredRoleError(role)
      ?? new Error(t`ROLE-DECISION-SESSION: la decisión la registra la sesión del orchestrator con --session-id; --role ${role} ya no decide`);
  }
  if (typeof decision !== "string" || decision.trim().length < 12) throw new Error(t("ROLE-DECISION-REQUIRED: --decision dice qué se decidió y por qué"));
  const root = await resolveProject(project);
  const { session } = await requirePlanningAuthority(root, { ...credentials, sessionId, unitId: id });
  return withLock(harnessPaths(root).locks, "control", async () => {
    const { item } = await getWorkItem(root, id);
    const entry = { role: ORCHESTRATOR_ACTOR, agent_id: ORCHESTRATOR_ACTOR, session_id: session.session_id, decision: decision.trim(),
      decided_at: new Date().toISOString() };
    return updateWorkItem(root, id, { decisions: [...(item.decisions ?? []), entry] }, null, { event: "decision-record", actor: ORCHESTRATOR_ACTOR });
  });
}
