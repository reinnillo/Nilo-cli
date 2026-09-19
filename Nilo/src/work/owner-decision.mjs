import { join } from "node:path";
import { readJson } from "#core/json";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { withLock } from "#core/lock";
import { getWorkItem, updateWorkItem } from "#work/work-items";

/**
 * "Esto está esperando una decisión tuya", dicho en voz alta.
 *
 * El TTL de un claim mide cuánto lleva alguien trabajando sin dar señales, y
 * por eso vence: un claim que no caduca nunca es un claim que nadie puede
 * recuperar. Pero una unit parada porque su propietario todavía no ha decidido
 * no está en esa situación, y el arnés no tenía forma de distinguir las dos:
 * un auditor callado porque espera una decisión y uno callado porque se colgó
 * se ven exactamente igual desde fuera.
 *
 * `human_gate` no servía para esto. Lo declara el planner al definir la unit
 * -"esta unit necesita una decisión humana antes de cerrar"- y es campo de
 * planificación, así que cambiarlo exige autoridad de planificación que quien
 * está preguntando no tiene. Esto es otra cosa: el estado de ahora mismo.
 *
 * Declararlo es del rol que está bloqueado, y sólo puede hacerlo quien tiene el
 * claim vivo de la unit: si no, cualquiera podría congelar el reloj de un
 * trabajo ajeno.
 */

function usefulText(value, min) {
  return typeof value === "string" && value.trim().length >= min;
}

async function ownedUnit(root, id, { claimId, owner }) {
  const claimPath = join(harnessPaths(root).claims, `${id}.json`);
  if (!(await exists(claimPath))) throw new Error(`OWNER-DECISION-CLAIM-REQUIRED: ${id} no tiene claim activo`);
  const claim = await readJson(claimPath);
  if (claim.claim_id !== claimId || claim.owner !== owner) {
    throw new Error(`OWNER-DECISION-CLAIM-MISMATCH: el claim activo de ${id} es de ${claim.owner}`);
  }
  if (Date.parse(claim.expires_at) <= Date.now()) throw new Error("OWNER-DECISION-CLAIM-EXPIRED");
  return claim;
}

export async function askOwnerDecision({ project = ".", id, claimId, owner, question } = {}) {
  if (!usefulText(question, 12)) throw new Error("OWNER-DECISION-QUESTION-REQUIRED: --question dice qué tiene que decidir");
  const root = await resolveProject(project);
  return withLock(harnessPaths(root).locks, "control", async () => {
    const claim = await ownedUnit(root, id, { claimId, owner });
    const { item } = await getWorkItem(root, id);
    if (item.awaiting_owner) throw new Error(`OWNER-DECISION-ALREADY-OPEN: ${id} ya espera "${item.awaiting_owner.question}"`);
    return updateWorkItem(root, id, {
      awaiting_owner: { question: question.trim(), asked_by: claim.role, asked_at: new Date().toISOString() },
    });
  });
}

export async function resolveOwnerDecision({ project = ".", id, claimId, owner, decision } = {}) {
  if (!usefulText(decision, 12)) throw new Error("OWNER-DECISION-REQUIRED: --decision dice qué decidió el propietario");
  const root = await resolveProject(project);
  return withLock(harnessPaths(root).locks, "control", async () => {
    await ownedUnit(root, id, { claimId, owner });
    const { item } = await getWorkItem(root, id);
    if (!item.awaiting_owner) throw new Error(`OWNER-DECISION-NOT-OPEN: ${id} no está esperando ninguna decisión`);
    // La decisión se conserva: es la única prueba de por qué el trabajo siguió
    // por donde siguió, y el motivo suele sobrevivir a la unit.
    const decisions = [...(item.owner_decisions ?? []), {
      question: item.awaiting_owner.question,
      asked_by: item.awaiting_owner.asked_by,
      asked_at: item.awaiting_owner.asked_at,
      decision: decision.trim(),
      decided_at: new Date().toISOString(),
    }];
    return updateWorkItem(root, id, { awaiting_owner: null, owner_decisions: decisions });
  });
}
