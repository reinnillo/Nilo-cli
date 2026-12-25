import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { harnessPaths, resolveProject } from "#core/paths";
import { archivedUnitLocations, unitFileName, unitLocation, unitLocations } from "#work/unit-storage";
import { getWorkItem, updateWorkItem } from "#work/work-items";
import { archiveDoneWork } from "#work/work-plan";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

/**
 * Buscar una unit por su id (S2, 9.0.0). Una referencia se lee de su fichero
 * canónico en vez de leer todas, pero la identidad sigue siendo el `id` de
 * dentro: para toda unit, viva, archivada, legada, renombrada o con otro
 * fichero ocupando su nombre, la búsqueda da lo mismo que recorrerlas todas.
 */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-unit-location-${process.pid}`);

const unit = (goal, write) => ({ goal: `Unit que ${goal} de forma verificable`, kind: "general", assignedRole: "orchestrator", risk: "low",
  readSet: [write], writeSet: [write], acceptance: ["Queda escrito"], tests: ["node --version"], deliverable: "report" });

async function todas(root, id) {
  return (await unitLocations(root)).get(id) ?? (await archivedUnitLocations(root)).get(id) ?? null;
}

test("S2: la búsqueda por id da la misma unit que recorrerlas todas, en cada forma de estar guardada", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-unit-location-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "busqueda");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Busqueda" }));
  const root = await resolveProject(created);
  const placement = { initiativeId: "busqueda", phaseTitle: "Planeación", phaseKind: "planeacion", phaseDeliverable: "El plan",
    phaseExitCriteria: "El plan revisado", blockTitle: "Bloque del plan", blockScope: ["docs/**"] };
  const canonica = await addAuthorizedWorkItem({ project: root, ...placement, ...unit("queda en su fichero", "docs/a.md") });
  const renombrada = await addAuthorizedWorkItem({ project: root, initiativeId: "busqueda", phase: "P-000", block: "B-000", ...unit("cambia de fichero", "docs/b.md") });
  const ocupada = await addAuthorizedWorkItem({ project: root, initiativeId: "busqueda", phase: "P-000", block: "B-000", ...unit("pierde su nombre", "docs/c.md") });
  const archivada = await addAuthorizedWorkItem({ project: root, initiativeId: "busqueda", phase: "P-000", block: "B-000", ...unit("se archiva", "docs/d.md") });
  const legada = await addAuthorizedWorkItem({ project: root, id: "UNIT-LEGADA", goal: "Unit legada sin referencia de initiative", risk: "low",
    readSet: ["lib/**"], writeSet: ["lib/**"], acceptance: ["ok"], tests: ["node --version"] });

  const units = join(harnessPaths(root).queue, "busqueda", "units");
  await rename(join(units, unitFileName(renombrada.id)), join(units, "otro-nombre.json"));
  // El fichero canónico de `ocupada` lo ocupa otra unit: su id de dentro no es el que se busca.
  await rename(join(units, unitFileName(ocupada.id)), join(units, "movida.json"));
  await writeFile(join(units, unitFileName(ocupada.id)), (await readFile(join(units, unitFileName(canonica.id)), "utf8"))
    .replace(canonica.id, "busqueda/U-900"), "utf8");
  await updateWorkItem(root, archivada.id, { status: "DONE" });
  await archiveDoneWork({ project: root });

  for (const id of [canonica.id, renombrada.id, ocupada.id, archivada.id, legada.ref, "busqueda/U-900", "busqueda/U-777", "UNIT-INEXISTENTE"]) {
    const esperada = await todas(root, id);
    const vista = await unitLocation(root, id, { archived: true });
    assert.equal(vista?.path ?? null, esperada?.path ?? null, `${id}: otra ubicación que la de recorrerlas todas`);
    assert.equal(vista?.item.id ?? null, esperada?.item.id ?? null, `${id}: otra unit`);
    assert.equal(vista?.initiative_id ?? null, esperada?.initiative_id ?? null);
    assert.equal(Boolean(vista?.archived), Boolean(esperada?.archived), `${id}: archivada o viva`);
    // Sin `archived`, sólo las vivas, como `unitLocations`.
    assert.equal((await unitLocation(root, id))?.path ?? null, (await unitLocations(root)).get(id)?.path ?? null, `${id}: viva`);
  }
  assert.equal((await getWorkItem(root, archivada.id)).item.status, "DONE");
  await assert.rejects(getWorkItem(root, "busqueda/U-777"), /Work-item inexistente: busqueda\/U-777/);
});
