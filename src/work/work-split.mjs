import { join } from "node:path";
import { UNIT_REF, assertString } from "#core/json";
import { withLock } from "#core/lock";
import { harnessPaths, resolveProject } from "#core/paths";
import { t } from "#core/texts";
import { findCodeRun } from "#execution/code-run";
import { assertNoCrossInitiativeWait } from "#work/initiative-dependencies";
import { creatorOf, planningActor, requirePlanningAuthority } from "#work/planning-authority";
import { assertStoreIntegrity } from "#work/store-journal";
import { assertInitiativeTree, initiativeTreeFor, locateUnitInTree, normalizePlacement, placeUnitInTree, readArchivedTree, readInitiativeTree,
  removeUnitFromTree, reviewUnitPlacement } from "#work/unit-placement";
import { assertInitiativeAvailable, ensureInitiative, registerInitiativeUnit, removeUnitFile, unitFileName, unitLocation, unitLocations,
  writeUnit } from "#work/unit-storage";
import { CLAIM_STARTS, isOpenStatus } from "#work/unit-states";
import { getWorkItem, validateWorkItem } from "#work/work-items";
import { archiveRemovedUnit } from "#work/work-plan";
import { openReferences, treeWithout } from "#work/work-remove";

/**
 * `nilo work:split` (PL2, 1.4.1): partir una initiative que ya tiene trabajo
 * hecho. Lo que falta pasa a una initiative nueva, con su propósito y su
 * publicación; lo cerrado se queda donde está.
 *
 * La identidad de una unit lleva dentro su initiative (`<initiative>/U-000`) y la
 * usan sus recibos, claims, delegaciones y el diario, así que una unit no cambia
 * de initiative (`UNIT-PLACE-CROSS-INITIATIVE`): partir recrea cada unit en la
 * nueva, con su contenido, su fase y su bloque equivalentes y la constancia
 * `moved_from`, y retira la original a `REMOVED` con `removal.moved_to`, como
 * `work:remove`, para que quien la busque por su id la encuentre y sepa adónde fue.
 *
 * Sólo pasa lo que no ha empezado (READY o BLOCKED), sin run abierto y sin nada
 * vivo que la sostenga (claim, delegación, pregunta, hallazgo, seguimiento). Una
 * dependencia que quedaría esperando entre las dos initiatives se rechaza
 * (`WORK-DEPENDENCY-CROSS-INITIATIVE`). Todo se valida antes de escribir: los dos
 * árboles, las units nuevas y el grafo. Es todo o nada.
 */

const TERMINAL_RUN_STATES = new Set(["COMPLETED", "FAILED"]);
const EVENT = "work-split";

/** El id de la initiative nueva, de su título: minúsculas, sin acentos y con guiones. */
export function initiativeSlug(title) {
  return String(title ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80).replace(/-+$/, "");
}

/** Las units pedidas, por su referencia o por su número en la initiative de origen (`U-003`). */
function requestedUnits(originId, units) {
  const list = (Array.isArray(units) ? units : String(units ?? "").split(",")).map((entry) => String(entry).trim()).filter(Boolean);
  if (!list.length) throw new Error(t("WORK-SPLIT-UNITS-REQUIRED: --units nombra las units que pasan a la initiative nueva (U-000,U-001 o su referencia)"));
  const ids = [...new Set(list.map((entry) => (/^U-\d{3,}$/.test(entry) ? `${originId}/${entry}` : entry)))];
  for (const id of ids) assertString(id, "units", { pattern: UNIT_REF });
  return ids;
}

/** Por qué no puede pasar una unit, o null: lo empezado, lo cerrado y lo que algo vivo sostiene. */
async function blockers(root, item, originId, moving) {
  const problems = [];
  if (!CLAIM_STARTS.includes(item.status)) {
    problems.push(t`está ${item.status}: sólo pasa lo que no ha empezado (${CLAIM_STARTS.join(t(" o "))}); lo cerrado o entregado se queda donde está`);
  }
  const run = item.kind === "code" ? await findCodeRun(root, item.id) : null;
  if (run && !TERMINAL_RUN_STATES.has(run.state)) problems.push(t`tiene el run ${run.run_id} abierto (${run.state}): termínalo o ciérralo antes`);
  // Lo que sostiene a la unit, con la regla de work:remove. Quien depende de ella se juzga con el grafo resultante.
  for (const reference of await openReferences(root, item, originId, { leaving: moving })) {
    if (reference.kind !== "dependiente") problems.push(`${reference.kind} ${reference.ref}: ${reference.detail}; ${reference.remedy}`);
  }
  return problems;
}

/** El lugar de la unit en el árbol de origen: su fase y su bloque, con lo que declaran. */
function originNodes(tree, id) {
  for (const phase of tree.phases ?? []) {
    for (const block of phase.blocks ?? []) if ((block.units ?? []).some((unit) => unit.work_item_id === id)) return { phase, block };
  }
  return null;
}

/**
 * La ubicación equivalente en la initiative nueva: la fase y el bloque que ya
 * se crearon para otra unit del mismo nodo, o unos nuevos con lo que declaraban.
 */
function equivalentPlacement(nodes, created) {
  const phase = created.phases.get(nodes.phase.id);
  const block = created.blocks.get(`${nodes.phase.id}/${nodes.block.id}`);
  // `created` guarda los números que el árbol nuevo asignó a cada nodo de origen.
  if (phase && block) return normalizePlacement({ phase, block });
  const blockDeclaration = { blockTitle: nodes.block.title, blockScope: nodes.block.scope };
  if (phase) return normalizePlacement({ phase, ...blockDeclaration });
  return normalizePlacement({ phaseTitle: nodes.phase.title, phaseKind: nodes.phase.kind, phaseDeliverable: nodes.phase.deliverable,
    phaseExitCriteria: nodes.phase.exit_criteria, ...blockDeclaration });
}

export async function splitInitiative({ project = ".", initiative: originId, units, title, initiativePurpose, initiativeRelease, reason, sessionId,
  ...identity } = {}) {
  const root = await resolveProject(project);
  assertString(originId, "initiative");
  assertString(title, "title", { min: 3 });
  const targetId = initiativeSlug(title);
  const authority = await requirePlanningAuthority(root, { ...identity, sessionId, touches: [originId, targetId] });
  const why = (reason ?? t`partida de ${originId}: ${title.trim()}`).trim();
  assertString(why, "reason", { min: 12 });
  const ids = requestedUnits(originId, units);
  return withLock(harnessPaths(root).locks, "control", async () => {
    await assertStoreIntegrity(root, { initiatives: [originId] });
    const origin = await readInitiativeTree(root, originId);
    if (!origin) throw new Error(t`INITIATIVE-UNKNOWN: no hay initiative activa ${originId}`);
    await assertInitiativeAvailable(root, targetId);
    const locations = [...(await unitLocations(root)).values()];
    const items = new Map(locations.filter((entry) => entry.initiative_id === originId).map((entry) => [entry.item.id, entry.item]));
    const moving = new Set(ids);
    const refused = [];
    for (const id of ids) {
      const item = items.get(id);
      if (!item) { refused.push(t`${id}: no es una unit viva de ${originId}`); continue; }
      for (const problem of await blockers(root, item, originId, moving)) refused.push(`${id}: ${problem}`);
    }
    if (refused.length) {
      const error = new Error(t`WORK-SPLIT-REFUSED: ${refused.length} motivo(s); no se partió nada:\n${refused.map((entry) => `  - ${entry}`).join("\n")}`);
      error.errors = refused;
      throw error;
    }

    // El árbol nuevo, en memoria y en el orden del de origen: cada unit en su fase y su bloque equivalentes.
    const order = new Map(locateOrder(origin.tree).map((id, index) => [id, index]));
    const sorted = [...ids].sort((left, right) => order.get(left) - order.get(right));
    // Lo que declara la initiative nueva: su título, y su propósito y su publicación, que valida el árbol.
    const declared = { title: title.trim(), ...Object.fromEntries(Object.entries({ purpose: initiativePurpose, release: initiativeRelease })
      .filter(([, value]) => typeof value === "string").map(([field, value]) => [field, value.trim()])) };
    const opening = { initiative: declared, ...(origin.tree.stream ? { stream: origin.tree.stream } : {}) };
    const tree = initiativeTreeFor(targetId, null, await readArchivedTree(root, targetId), opening);
    const created = { phases: new Map(), blocks: new Map() };
    const placements = new Map();
    const renamed = new Map();
    for (const id of sorted) {
      const nodes = originNodes(origin.tree, id);
      const placement = equivalentPlacement(nodes, created);
      const { id: _id, ...content } = items.get(id);
      const node = placeUnitInTree(tree, content, placement);
      const where = locateUnitInTree(tree, node.work_item_id);
      created.phases.set(nodes.phase.id, where.phase.id);
      created.blocks.set(`${nodes.phase.id}/${nodes.block.id}`, where.block.id);
      placements.set(id, placement);
      renamed.set(id, node.work_item_id);
    }
    const now = new Date().toISOString();
    const moved = sorted.map((id) => {
      const item = items.get(id);
      const ref = renamed.get(id);
      return validateWorkItem({ ...item, id: ref, ...(item.code_unit ? { code_unit: { ...item.code_unit, id: ref } } : {}),
        depends_on: (item.depends_on ?? []).map((dependency) => renamed.get(dependency) ?? dependency),
        moved_from: { work_item_id: id, initiative_id: originId, reason: why, moved_at: now }, updated_at: now });
    });
    assertInitiativeTree(tree, new Map(moved.map((item) => [item.id, item])));
    // El de origen sin las que se van: si le quedan units vivas, sigue siendo válido.
    const remaining = new Map([...items].filter(([id]) => !moving.has(id)));
    const left = structuredClone(origin.tree);
    for (const id of ids) removeUnitFromTree(left, id);
    if (left.phases.length || remaining.size) assertInitiativeTree(left, remaining);
    // Lo que queda y depende de lo que se va pasaría a esperar a otra initiative, y al revés.
    const dependents = locations.filter((entry) => !moving.has(entry.item.id) && isOpenStatus(entry.item.status)
      && (entry.item.depends_on ?? []).some((dependency) => moving.has(dependency)))
      .map((entry) => ({ id: entry.item.id, initiative: entry.initiative_id,
        item: { ...entry.item, depends_on: entry.item.depends_on.map((dependency) => renamed.get(dependency) ?? dependency) } }));
    // Lo que se va está abierto: quien siga dependiendo de ello esperaría a otra initiative, y se rechaza aquí.
    await assertNoCrossInitiativeWait(root, [...moved.map((item) => ({ id: item.id, initiative: targetId, item })), ...dependents]);

    // Escribir: las units nuevas en su árbol, con la vía de work:add, y las originales retiradas, con la de work:remove.
    const actor = planningActor(authority);
    const record = { event: EVENT, actor: actor.agent_id };
    const directory = await ensureInitiative(root, targetId);
    const taken = new Set(locations.map((entry) => entry.file.replace(/\.json$/, "")));
    for (const item of moved) {
      const file = unitFileName(item.id, taken);
      taken.add(file.replace(/\.json$/, ""));
      const path = join(directory, file);
      await writeUnit(root, path, item, record);
      const source = item.moved_from.work_item_id;
      const placement = { ...placements.get(source), ...(item === moved[0] ? opening : {}) };
      try {
        const registered = await registerInitiativeUnit(root, targetId, item, placement, record);
        if (registered.node.work_item_id !== item.id) throw new Error(t`UNIT-PLACEMENT-FAILED: el árbol asignó ${registered.node.work_item_id} y la unit es ${item.id}`);
      } catch (error) {
        await removeUnitFile(root, path, record);
        throw error;
      }
    }
    const { planning_context: _context, ...signed } = creatorOf(actor);
    for (const item of retirementOrder(moved)) {
      const source = item.moved_from.work_item_id;
      const location = await unitLocation(root, source);
      const removal = { reason: why, ...signed, removed_at: now, status_when_removed: location.item.status, run: null, working_tree_changes: [],
        moved_to: item.id };
      const retired = validateWorkItem({ ...location.item, status: "REMOVED", removal, updated_at: now });
      const { tree: current, left: rest } = await treeWithout(root, originId, source);
      await archiveRemovedUnit(root, { location, item: retired, tree: current, left: rest, actor: actor.agent_id });
    }
    for (const item of moved) {
      const review = await reviewUnitPlacement(root, targetId, item.id);
      if (!review.ok) throw new Error(`UNIT-PLACEMENT-FAILED: ${review.reason}`);
    }
    return { status: "split", from: originId, initiative: targetId, title: tree.title,
      moved: moved.map((item) => ({ from: item.moved_from.work_item_id, to: item.id })),
      stayed: [...remaining.keys()].sort(),
      next: `nilo work:show --id ${moved[0].id}` };
  });
}

/**
 * En qué orden se retiran las originales: antes quien depende que de quien
 * depende, porque una unit viva no puede apuntar a una ya archivada. Las nuevas
 * llevan la dependencia remapeada; el grafo ya se comprobó sin ciclos.
 */
function retirementOrder(moved) {
  const pending = new Map(moved.map((item) => [item.moved_from.work_item_id, item]));
  const order = [];
  while (pending.size) {
    const needed = new Set([...pending.values()].flatMap((item) => item.depends_on.map((id) => [...pending.values()].find((entry) => entry.id === id)?.moved_from.work_item_id)));
    const free = [...pending.keys()].filter((id) => !needed.has(id));
    if (!free.length) throw new Error(t`WORK-SPLIT-CYCLE: ${[...pending.keys()].join(", ")} dependen entre sí en ciclo`);
    for (const id of free) { order.push(pending.get(id)); pending.delete(id); }
  }
  return order;
}

/** Las units del árbol en su orden: fase, bloque y posición. */
function locateOrder(tree) {
  return (tree.phases ?? []).flatMap((phase) => (phase.blocks ?? []).flatMap((block) => (block.units ?? []).map((unit) => unit.work_item_id)));
}
