import { relative } from "node:path";
import { harnessPaths, resolveProject } from "#core/paths";
import { findCodeRun } from "#execution/code-run";
import { liveReservation, liveUnitClaims } from "#work/reservations";
import { locateUnitInTree, readArchivedTree, readInitiativeTree } from "#work/unit-placement";
import { dependencyResolver } from "#work/dependency-graph";
import { dependencyRefs } from "#work/dependency-refs";
import { archivedUnitLocations, unitLocation, unitLocations } from "#work/unit-storage";
import { getWorkItem } from "#work/work-items";

/**
 * `work:show --id` (C2, 10.0.0): la R del CRUD de units. La unit entera —con
 * `created_by` y su registro de cambios, que viven en ella— y lo que la rodea:
 * dónde está en el árbol, de qué depende y en qué estado, qué depende de ella, su
 * run, su claim y su reserva vivos. Antes, la lectura era `work:list` (todas, sin
 * nada de eso) o el JSON a mano, y para replanificar el planner tiene que ver qué
 * depende de una unit antes de cambiarla o retirarla.
 *
 * Es de lectura y la puede pedir cualquier rol: no comprueba autoridad ni escribe
 * nada, tampoco la recuperación de claims vencidos que hace `claims` al leerlos.
 * Una unit archivada se lee igual que una viva.
 */
export async function showWorkItem({ project = ".", id } = {}) {
  const root = await resolveProject(project);
  const { path, item, initiative_id: initiativeId, archived } = await getWorkItem(root, id);
  const tree = archived ? await readArchivedTree(root, initiativeId) : (await readInitiativeTree(root, initiativeId))?.tree;
  const position = tree ? locateUnitInTree(tree, item.id) : null;
  const claims = await liveUnitClaims(root);
  const run = item.kind === "code" ? await findCodeRun(root, item.id) : null;
  return {
    schema_version: "1.0.0",
    unit: item,
    location: { initiative_id: initiativeId, archived, path: relative(harnessPaths(root).work, path).replaceAll("\\", "/"),
      phase: position?.phase ?? null, block: position?.block ?? null },
    dependencies: await dependencies(root, item),
    dependents: await dependents(root, item.id),
    run: run && { run_id: run.run_id, state: run.state, round: run.round, max_rounds: run.max_rounds },
    claim: claims.find((claim) => claim.work_item_id === item.id) ?? null,
    reservation: await liveReservation(root, item, claims),
  };
}

/** Cada dependencia con su estado y si ya la satisface; una que no existe lleva `status: null`. */
async function dependencies(root, item) {
  const found = [];
  const dependency = dependencyResolver(root);
  for (const ref of (await dependencyRefs(root))(item)) {
    const { status, satisfied } = await dependency(ref, item);
    const location = await unitLocation(root, ref, { archived: true });
    found.push({ id: ref, status, satisfied, archived: location?.archived === true, ...((item.depends_on ?? []).includes(ref) ? {} : { through: "interface" }) });
  }
  return found;
}

/** Las units, vivas o archivadas, que esperan a `id`: por su `depends_on` o porque usan una interfaz suya con prueba. */
async function dependents(root, id) {
  const refs = await dependencyRefs(root);
  const all = [...(await unitLocations(root)).values(), ...(await archivedUnitLocations(root)).values()];
  return all.filter((entry) => refs(entry.item).includes(id))
    .map((entry) => ({ id: entry.item.id, initiative_id: entry.initiative_id, status: entry.item.status, archived: entry.archived === true }))
    .sort((left, right) => left.id.localeCompare(right.id));
}
