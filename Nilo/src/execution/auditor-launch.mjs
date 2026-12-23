import { randomUUID } from "node:crypto";
import { withLock } from "#core/lock";
import { harnessPaths } from "#core/paths";
import { createDelegation } from "#agents/agents";
import { readAgentSession } from "#agents/delegation-store";
import { startRoleRun } from "#agents/external-agents";
import { observeDetached } from "#agents/role-executor";
import { freeAuditorUnits } from "#work/auditor-runs";

/**
 * El auditor que lanza Nilo (VF5, 1.7.0).
 *
 * Lo de riesgo alto lo juzga un agente aparte, y a un subagente sólo lo arranca
 * su sesión: con ella ocupada o cerrada, la entrega esperaba horas a que alguien
 * lo delegara. Quien sabe que ya se puede juzgar es la entrega, así que lo lanza
 * ella: la misma delegación de siempre (`createDelegation`), firmada por la
 * sesión que delegó la unit, con el auditor como run de rol de una CLI. La
 * admisión, la pausa de la cuenta y el presupuesto mandan igual, y el
 * presupuesto cuenta aunque la sesión sea atendida: a este nadie lo pidió.
 *
 * Lo que lo impida se devuelve como `reason` y no toca la entrega: `next` propone
 * delegarlo desde la sesión, con el motivo. No se reintenta: vuelve a probarse
 * con la entrega siguiente del bloque.
 */
export async function launchAuditor({ root, block, sessionId, env = process.env, startRun = startRoleRun, observe } = {}) {
  try {
    if (!(await freeAuditorUnits(root, block)).length) return null;
    const session = await readAgentSession(root, sessionId);
    if (!session) return { launched: false, reason: `no hay sesión ${sessionId} que firme su delegación` };
    // Arranca la CLI para observarla, como mucho una vez al día; fuera del candado.
    await observeDetached(root, { role: "auditor", principal: session.provider, env, ...(observe ? { observe } : {}) });
    // De una en una por bloque: la segunda entrega ve lo que ya encargó la primera y no lanza otro auditor para lo mismo.
    return await withLock(harnessPaths(root).runtime, `auditor-launch-${block.replaceAll("/", "-")}`, async () => {
      const units = await freeAuditorUnits(root, block);
      if (!units.length) return null;
      const delegation = await createDelegation({ project: root, sessionId, block, role: "auditor", detached: true, env, startRun,
        agentId: `auditor-${block.split("/").at(-1)}-${randomUUID().slice(0, 8)}`,
        objective: `Juzgar lo entregado de riesgo alto del bloque ${block}: ${units.join(", ")}` });
      return { launched: true, agent_id: delegation.agent_id, delegation_id: delegation.delegation_id, units: delegation.work_item_ids,
        run_id: delegation.external_run, next: delegation.launch.status_command };
    }, { timeoutMs: 20_000 });
  } catch (error) {
    return { launched: false, reason: error.message };
  }
}
