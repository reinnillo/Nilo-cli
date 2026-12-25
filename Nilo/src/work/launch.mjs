import { unitPosition } from "#work/unit-placement";
import { readUnitCodeRun } from "#work/candidate";
import { liveReservations, reservationOverlaps, retainingReservation } from "#work/reservations";
import { isOpenStatus } from "#work/unit-states";
import { dependencyResolver } from "#work/dependency-graph";
import { dependencyRefs } from "#work/dependency-refs";
import { blockSiblings } from "#work/blocks";
import { sharesAcceptance } from "#work/plan-lint";
import { externalCause, waitCause } from "#work/wait-cause";

/**
 * El lote lanzable (L4, 9.0.0): las units que el orchestrator puede delegar a
 * la vez ahora mismo, y las que esperan con su motivo.
 *
 * `next` elegía una unit y daba un paso, así que con varios developers el
 * orchestrator lanzaba de una en una o adivinaba qué podía ir en paralelo. El
 * lote es de una initiative (la del foco de `next`) y de su fase abierta: la
 * que dice `phaseGate` (A2), que retiene las units de las fases posteriores. De
 * ella entran las units
 * `READY` sin claim cuyas dependencias se cumplen (`dependencyResolver`: en
 * `DONE` o, dentro de su bloque, entregadas), que el Human-Gate no
 * retiene y cuyo write-set no pisa ninguna reserva viva que la retenga
 * (`retainingReservation`) ni la de otra unit ya elegida. La elección es voraz
 * en orden del árbol: dos units que se pisan nunca salen juntas, y la segunda
 * espera a que la primera se cierre.
 * Tampoco salen juntas, ni con una ya en curso, dos units que se juzgan con el
 * mismo comando de aceptación (`sharesAcceptance`, PL1 1.5.0): cada una fallaría
 * por lo que la otra cambia a la vez. La segunda espera con `acceptance-overlap`,
 * salvo que una declare su aceptación aislada.
 *
 * `items` son las units del proyecto, `order` su rango en el árbol
 * (`workTreeOrder`), `initiativeOf` su initiative, `claims` los claims vivos,
 * `holds` las units que retiene el Human-Gate (`id → preguntas`), `planHeld` las que
 * esperan la auditoría del plan de su initiative (AU1, 1.5.0), `phases` las
 * que retiene el orden de las fases (`phaseGate`) y `outside` las que escriben
 * fuera de su repo (`id → problema`, G1 11.0.0), que esperan al planner, y `external`
 * las que esperan lo que necesitan de otro proveedor (`externalNeedStep`, W2 21.3.0).
 * `beside` son las units (`{ unit, item, write_set }`) que `next` ya propone o que
 * están delegadas sin claim todavía, de cualquier initiative (VF6, 1.7.0): cuentan
 * como ya elegidas. `heldCause(id)` da la causa (`waitCause`, F0 1.8.0) de lo que
 * `next` ya decidió retener; la de lo que decide el lote se pone aquí.
 */
export async function launchBatch(root, { initiative, items, order, initiativeOf, claims = [], holds = new Map(), planHeld = new Set(), phases, outside = new Map(), external = new Map(), reservations: known = null, beside = [], heldCause = () => null }) {
  if (!initiative) return null;
  const rank = (item) => order.get(item.id) ?? Infinity;
  const own = items.filter((item) => initiativeOf.get(item.id) === initiative && isOpenStatus(item.status) && order.has(item.id))
    .sort((left, right) => rank(left) - rank(right));
  if (!own.length) return null;
  const placements = new Map();
  for (const item of own) placements.set(item.id, (await unitPosition(root, initiative, item.id)).placement);
  const phase = placements.get(own[0].id)?.phase ?? null;
  if (!phase) return null;

  const dependency = dependencyResolver(root, { units: items });
  const refs = await dependencyRefs(root, { initiatives: [initiative] });
  const claimed = new Set(claims.filter((claim) => !claim.expired).map((claim) => claim.work_item_id));
  // Las reservas vivas, si quien llama ya las leyó (la decisión de `next`).
  const reservations = known ?? await liveReservations(root);
  const siblings = blockSiblings(root);
  // Las que trabajan ahora, con su claim vivo. Una ya entregada no cambia nada más.
  const inFlight = items.filter((item) => claimed.has(item.id) && isOpenStatus(item.status));
  const units = [];
  const waiting = [];
  const proposed = new Set(beside.map((entry) => entry.unit));
  for (const item of own.filter((entry) => !phases.has(entry.id) && entry.status === "READY" && !claimed.has(entry.id) && !proposed.has(entry.id))) {
    const run = item.kind === "code" ? await readUnitCodeRun(root, item.id).catch(() => null) : null;
    // Una unit de código con su run en otro estado va por su propio camino (debugger, decisión, enmienda).
    if (run && run.state !== "DEVELOPING") continue;
    const open = [];
    for (const ref of refs(item)) if (!(await dependency(ref, item)).satisfied) open.push(ref);
    if (open.length) { waiting.push({ unit: item.id, reason: "depends_on", on: open, cause: waitCause("dependency-open", { on: open }) }); continue; }
    if (outside.has(item.id)) { waiting.push({ unit: item.id, reason: "write-outside-project", detail: outside.get(item.id), cause: waitCause("outside-writes") }); continue; }
    if (holds.has(item.id)) { waiting.push({ unit: item.id, reason: "human-gate", questions: holds.get(item.id),
      cause: heldCause(item.id) ?? waitCause("human-gate", { questions: holds.get(item.id) }) }); continue; }
    if (planHeld.has(item.id)) { waiting.push({ unit: item.id, reason: "plan-audit", cause: heldCause(item.id) ?? waitCause("plan-audit", { initiative }) }); continue; }
    // Antes de delegarla, lo que necesita de otro proveedor (W2, 21.3.0): su paso es el run, o esperar.
    if (external.has(item.id) && external.get(item.id).state !== "without") { waiting.push({ unit: item.id, reason: "external-input", state: external.get(item.id).state,
      cause: externalCause(external.get(item.id)) }); continue; }
    const writeSet = item.write_set ?? [];
    const reserved = await retainingReservation(root, item, writeSet, { reservations, siblings });
    if (reserved) { waiting.push({ unit: item.id, reason: "reservation", with: reserved.unit_id, cause: waitCause("reservation-conflict", { with: reserved.unit_id }) }); continue; }
    const chosen = [...beside, ...units];
    const sibling = chosen.find((entry) => reservationOverlaps({ patterns: entry.write_set }, writeSet));
    if (sibling) { waiting.push({ unit: item.id, reason: "reservation", with: sibling.unit, cause: waitCause("reservation-conflict", { with: sibling.unit }) }); continue; }
    const sharing = chosen.find((entry) => sharesAcceptance(entry.item, item)) ?? inFlight.find((other) => sharesAcceptance(other, item));
    if (sharing) { waiting.push({ unit: item.id, reason: "acceptance-overlap", with: sharing.unit ?? sharing.id,
      cause: waitCause("acceptance-overlap", { with: sharing.unit ?? sharing.id }) }); continue; }
    units.push({ unit: item.id, item, role: item.assigned_role ?? null, block: placements.get(item.id).block, write_set: writeSet,
      ...(item.kind === "code" && !run ? { opens: true } : {}) });
  }
  return { initiative, phase, units: units.map(({ item, ...entry }) => entry), waiting };
}
