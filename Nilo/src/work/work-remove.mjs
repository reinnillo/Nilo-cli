import { UNIT_REF, assertString } from "#core/json";
import { withLock } from "#core/lock";
import { harnessPaths, resolveProject } from "#core/paths";
import { planningActor, requirePlanningAuthority } from "#work/planning-authority";
import { getWorkItem, validateWorkItem } from "#work/work-items";
import { UNIT_REMOVE_EVENT, endRunByPlanner, findCodeRun } from "#execution/code-run";
import { DELIVERED_STATUSES, isClosed } from "#work/unit-states";
import { candidateWritePaths, dropReservation, liveUnitClaims, reservedChanges, unitReservation } from "#work/reservations";
import { unitLocation, unitLocations } from "#work/unit-storage";
import { assertInitiativeTree, readInitiativeTree, removeUnitFromTree } from "#work/unit-placement";
import { archiveRemovedUnit } from "#work/work-plan";

/**
 * `work:remove` (B1, 10.0.0): la D del CRUD de units. El planner con autoridad
 * sobre la initiative retira una unit que la replanificación dejó sin sentido y
 * que no entregó trabajo.
 *
 * Hasta 10.0.0 no había borrado: la unit se quedaba `READY` para siempre o se
 * borraba a mano, y dejaba colgando su run, su reserva y su nodo del árbol. Aquí
 * no se borra nada: la unit pasa a `REMOVED` —cerrada, pero no satisface a quien
 * depende de ella— con la constancia `removal`, sale del árbol vivo y se conserva
 * en el historial con su run, sus hallazgos y su historia, y la sigue encontrando
 * quien la busca por id. Lo entregado (`AWAITING_AUDIT` en adelante) ya está en el
 * árbol de trabajo y el bloque lo audita entero: lo que sobre va en otra unit.
 */

const TERMINAL_RUN_STATES = new Set(["COMPLETED", "FAILED"]);

/** Lo que todavía sostiene la unit: cada referencia abierta, con su remedio. Con una sola, no se retira. */
async function openReferences(root, item) {
  const references = [];
  for (const claim of (await liveUnitClaims(root)).filter((entry) => entry.work_item_id === item.id)) {
    references.push({ kind: "claim", ref: claim.claim_id, detail: `${claim.owner} tiene el claim vivo de ${claim.role}`,
      remedy: `que lo suelte: nilo release --id ${item.id} --claim-id ${claim.claim_id} --owner ${claim.owner}` });
  }
  return references;
}

/**
 * El árbol vivo sin la unit, validado antes de escribir nada, o null si la unit
 * no está en ninguno. Un bloque que se queda vacío desaparece; uno que se queda
 * con una unit se admite, como en un árbol que crece, y `next` lo retiene. Sin
 * fases es una initiative sin units vivas, y sale de `queue/`; si le quedan
 * units fuera del árbol, el validador lo rechaza.
 */
async function treeWithout(root, initiativeId, id) {
  const found = await readInitiativeTree(root, initiativeId);
  if (!found) return { tree: null, left: null };
  const left = structuredClone(found.tree);
  if (!removeUnitFromTree(left, id)) return { tree: found.tree, left: null };
  const items = new Map([...(await unitLocations(root)).values()].filter((entry) => entry.initiative_id === initiativeId && entry.item.id !== id)
    .map((entry) => [entry.item.id, entry.item]));
  if (left.phases.length || items.size) assertInitiativeTree(left, items);
  return { tree: found.tree, left };
}

export async function removeWorkUnit({ project = ".", id, reason, agentId, claimId, delegationId, planningContext } = {}) {
  const root = await resolveProject(project);
  // La autoridad va primero, como en work:add y work:update: quien no puede planificar no sondea la unit.
  const authority = await requirePlanningAuthority(root, { agentId, claimId, delegationId, planningContext, unitId: id });
  assertString(id, "id", { pattern: UNIT_REF });
  assertString(reason, "reason", { min: 12 });
  return withLock(harnessPaths(root).locks, "control", async () => {
    const { item, initiative_id: initiativeId } = await getWorkItem(root, id);
    if (DELIVERED_STATUSES.includes(item.status)) {
      throw new Error(`WORK-REMOVE-DELIVERED: ${id} está en ${item.status} y ya entregó su trabajo, que el bloque audita entero; `
        + "no se retira. Lo que sobre va en otra unit (nilo work:add --from FILE)");
    }
    if (isClosed(item.status)) throw new Error(`WORK-REMOVE-CLOSED: ${id} ya está ${item.status}; no hay nada que retirar`);
    const references = await openReferences(root, item);
    if (references.length) {
      const error = new Error(`WORK-REMOVE-REFERENCED: ${references.length} referencia(s) abiertas a ${id}; no se retiró nada:\n`
        + references.map((entry) => `  - ${entry.kind} ${entry.ref}: ${entry.detail}; ${entry.remedy}`).join("\n"));
      error.references = references;
      throw error;
    }
    const { tree, left } = await treeWithout(root, initiativeId, id);
    const run = item.kind === "code" ? await findCodeRun(root, id) : null;
    // Lo que la unit escribió y sigue sin commitear: Nilo no lo revierte, decide quien lo ve.
    const reservation = await unitReservation(root, id, run ? candidateWritePaths(run) : item.write_set ?? []);
    const changes = reservation.patterns.length ? reservedChanges(root, reservation).uncommitted : [];
    const actor = planningActor(authority);
    const removal = { reason: reason.trim(), agent_id: actor.agent_id, delegation_id: actor.delegation_id, removed_at: new Date().toISOString(),
      status_when_removed: item.status, run: run ? { run_id: run.run_id, state: run.state, round: run.round } : null, working_tree_changes: changes };
    // El run abierto audita una unit que deja de existir en el plan: se cierra antes de retirarla.
    if (run && !TERMINAL_RUN_STATES.has(run.state)) {
      await endRunByPlanner({ project: root, id, runId: run.run_id, actor: actor.agent_id, reason: `unit retirada: ${removal.reason}`, event: UNIT_REMOVE_EVENT });
    }
    await dropReservation(root, id);
    // Se relee: cerrar el run mueve el estado de la unit.
    const location = await unitLocation(root, id);
    const removed = validateWorkItem({ ...location.item, status: "REMOVED", removal, updated_at: removal.removed_at });
    const archive = await archiveRemovedUnit(root, { location, item: removed, tree, left });
    return { status: "removed", work_item_id: id, removal, item: removed, archived: archive.archived, queue_removed: archive.queue_removed,
      ...(changes.length ? { working_tree_changes: changes, next: `${changes.length} ruta(s) de su reserva siguen cambiadas sin commitear; `
        + "Nilo no las revierte: decide quien las ve (git restore o git checkout para descartarlas, o una unit que las asuma)" } : {}) };
  });
}
