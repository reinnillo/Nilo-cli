import { REQUEST_REF, UNIT_REF, assertString } from "#core/json";
import { withLock } from "#core/lock";
import { harnessPaths, resolveProject } from "#core/paths";
import { creatorOf, planningActor, requirePlanningAuthority } from "#work/planning-authority";
import { getWorkItem, validateWorkItem } from "#work/work-items";
import { UNIT_REMOVE_EVENT, endRunByPlanner, findCodeRun } from "#execution/code-run";
import { DELIVERED_STATUSES, isClosed, isOpenStatus } from "#work/unit-states";
import { candidateWritePaths, dropReservation, liveUnitClaims, reservedChanges, unitReservation } from "#work/reservations";
import { unitLocation, unitLocations } from "#work/unit-storage";
import { assertInitiativeTree, readInitiativeTree, removeUnitFromTree } from "#work/unit-placement";
import { archiveRemovedUnit } from "#work/work-plan";
import { assertStoreIntegrity } from "#work/store-journal";
import { openRequestsFor } from "#work/request-graph";
import { listFindings } from "#governance/findings";
import { openBlockFollowUps } from "#work/block-follow-ups";
import { pendingQuestions, readHumanGate } from "#work/human-gate";
import { listDelegations } from "#agents/delegation-store";
import { delegationCovers } from "#agents/delegation-scope";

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

/**
 * Lo que todavía sostiene la unit (B2, 10.0.0): cada referencia abierta que
 * guarda otro módulo, con su remedio. Con una sola, no se retira: retirarla
 * dejaría una referencia que lanza o que cambia de sentido —un dependiente que
 * no se lanzaría nunca, una deuda sin quien la asuma, una pregunta que pasa a
 * retener toda la initiative—, y quitarla en cascada cambiaría lo ajeno sin
 * decisión. Las cerradas se quedan como evidencia: la unit sigue existiendo.
 */
async function openReferences(root, item, initiativeId) {
  const references = [];
  const add = (kind, ref, detail, remedy) => references.push({ kind, ref, detail, remedy });
  const live = [...(await unitLocations(root)).values()];
  for (const { item: dependent } of live.filter((entry) => isOpenStatus(entry.item.status) && (entry.item.depends_on ?? []).includes(item.id))) {
    const rest = dependent.depends_on.filter((dependency) => dependency !== item.id);
    add("dependiente", dependent.id, `está ${dependent.status} y depende de ${item.id}`,
      `quita la dependencia: nilo work:update --id ${dependent.id} --from FILE --reason TEXT, con FILE ${JSON.stringify({ depends_on: rest })}`);
  }
  for (const { finding } of await listFindings(root, item.id)) {
    if (finding?.body?.classification !== "DIRECT-CANDIDATE" || finding.lifecycle?.status !== "OPEN") continue;
    add("hallazgo", finding.body.finding_id, `DIRECT-CANDIDATE abierto con origen en ${item.id}`,
      `que el auditor lo resuelva (nilo finding:resolve) o acepte su límite (nilo finding:accept-limitation --id ${item.id} --finding-id ${finding.body.finding_id} ...)`);
  }
  for (const relation of (item.relations ?? []).filter((entry) => entry.direction === "inbound")) {
    const found = (await listFindings(root, relation.work_item_id)).find(({ finding }) => finding?.body?.finding_id === relation.finding_id);
    if (found && found.finding.lifecycle?.status !== "OPEN") continue;
    add("hallazgo", relation.finding_id, `${relation.type} de ${relation.work_item_id} con destino en ${item.id}: la unit asumió esa deuda y se cierra al terminarla`,
      `lleva ${item.id} a DONE con ese trabajo o, si el plan cambió, cambia su contrato con nilo work:update en vez de retirarla`);
  }
  for (const followUp of (await openBlockFollowUps(root)).filter((entry) => (entry.units ?? []).includes(item.id))) {
    const source = followUp.units.find((unit) => unit !== item.id) ?? item.id;
    add("seguimiento", followUp.id, `abierto en el bloque ${followUp.block} sobre ${followUp.units.join(", ")}: ${followUp.detail}`,
      followUp.kind === "missing-validation" ? `registra la validación: nilo quality:validation:add --category ${followUp.category} ...`
        : `crea la unit que lo asume y enlázalo: nilo finding:add --id ${source} --finding-id ${followUp.id} --classification RELATED-FOLLOW-UP ... --target-id UNIT`);
  }
  // Una pregunta sin `affects` retiene toda la initiative: sostiene la unit si es la última que le queda en queue/.
  const last = !live.some((entry) => entry.initiative_id === initiativeId && entry.item.id !== item.id);
  for (const question of pendingQuestions(await readHumanGate(root, initiativeId))) {
    const named = question.affects.includes(item.id);
    if (!named && !(last && !question.affects.length)) continue;
    add("pregunta", question.id, named ? `del Human-Gate de ${initiativeId}, pendiente y la nombra en affects`
      : `del Human-Gate de ${initiativeId}, pendiente sobre toda la initiative, y ${item.id} es su última unit viva`,
    `que el propietario la responda: nilo human-gate:answer --initiative ${initiativeId} --question ${question.id} (--choice LABEL | --other TEXT)`);
  }
  for (const claim of (await liveUnitClaims(root)).filter((entry) => entry.work_item_id === item.id)) {
    add("claim", claim.claim_id, `${claim.owner} tiene el claim vivo de ${claim.role}`,
      `que lo suelte: nilo release --id ${item.id} --claim-id ${claim.claim_id} --owner ${claim.owner}`);
  }
  for (const delegation of (await listDelegations(root)).filter((entry) => entry.status === "DISPATCHED" && delegationCovers(entry, item.id))) {
    add("delegación", delegation.delegation_id, `DISPATCHED a ${delegation.agent_id} (${delegation.to_role})`,
      `espera a que termine o ciérrala: nilo delegation:complete --delegation-id ${delegation.delegation_id} --outcome FAILED`);
  }
  // Una petición abierta que la unit espera o que envió para ella (E1, 10.1.0): otro servicio
  // está trabajando para esta unit. Retirarla sin cancelar dejaría ese trabajo sin quien lo use.
  const waited = new Set((item.depends_on ?? []).filter((ref) => REQUEST_REF.test(ref)));
  for (const request of await openRequestsFor(root, item.id, waited)) {
    add("petición", request.ref, `${request.status} en ${request.to}, ${waited.has(request.ref) ? "y la unit la espera" : "enviada para la unit"}`,
      `cancélala si ya no hace falta: nilo request:cancel --id ${request.id} --reason TEXT`);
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

export async function removeWorkUnit({ project = ".", id, reason, agentId, claimId, delegationId, planningContext, sessionId } = {}) {
  const root = await resolveProject(project);
  // La autoridad va primero, como en work:add y work:update: quien no puede planificar no sondea la unit.
  const authority = await requirePlanningAuthority(root, { agentId, claimId, delegationId, planningContext, sessionId, unitId: id });
  assertString(id, "id", { pattern: UNIT_REF });
  assertString(reason, "reason", { min: 12 });
  return withLock(harnessPaths(root).locks, "control", async () => {
    const { item, initiative_id: initiativeId } = await getWorkItem(root, id);
    // Retirar escribe varios ficheros de la initiative: ninguno puede estar cambiado por fuera.
    await assertStoreIntegrity(root, { initiatives: [initiativeId] });
    if (DELIVERED_STATUSES.includes(item.status)) {
      throw new Error(`WORK-REMOVE-DELIVERED: ${id} está en ${item.status} y ya entregó su trabajo, que el bloque audita entero; `
        + "no se retira. Lo que sobre va en otra unit (nilo work:add --from FILE)");
    }
    if (isClosed(item.status)) throw new Error(`WORK-REMOVE-CLOSED: ${id} ya está ${item.status}; no hay nada que retirar`);
    const references = await openReferences(root, item, initiativeId);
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
    const { planning_context: _context, ...signed } = creatorOf(actor);
    const removal = { reason: reason.trim(), ...signed, removed_at: new Date().toISOString(),
      status_when_removed: item.status, run: run ? { run_id: run.run_id, state: run.state, round: run.round } : null, working_tree_changes: changes };
    // El run abierto audita una unit que deja de existir en el plan: se cierra antes de retirarla.
    if (run && !TERMINAL_RUN_STATES.has(run.state)) {
      await endRunByPlanner({ project: root, id, runId: run.run_id, actor: actor.agent_id, reason: `unit retirada: ${removal.reason}`, event: UNIT_REMOVE_EVENT });
    }
    await dropReservation(root, id);
    // Se relee: cerrar el run mueve el estado de la unit.
    const location = await unitLocation(root, id);
    const removed = validateWorkItem({ ...location.item, status: "REMOVED", removal, updated_at: removal.removed_at });
    const archive = await archiveRemovedUnit(root, { location, item: removed, tree, left, actor: actor.agent_id });
    return { status: "removed", work_item_id: id, removal, item: removed, archived: archive.archived, queue_removed: archive.queue_removed,
      ...(changes.length ? { working_tree_changes: changes, next: `${changes.length} ruta(s) de su reserva siguen cambiadas sin commitear; `
        + "Nilo no las revierte: decide quien las ve (descartarlas o una unit que las asuma)" } : {}) };
  });
}
