import test from "node:test";
import { adoptWorkStore } from "#work/store-journal";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { harnessPaths, resolveProject } from "#core/paths";
import { getWorkItem } from "#work/work-items";
import { addAuthorizedWorkItem, placeAuthorizedUnit, updateAuthorizedUnit } from "./support/planning.mjs";

/**
 * La ubicación se cambia con `work:update` y `placement` (A3, 10.0.0), con la
 * forma de `work:add --from`. Antes de escribir se validan el árbol de destino
 * con la unit dentro y, si cambia de initiative, el de origen sin ella: hasta
 * 10.0.0 `work:place` escribía el de origen sin validarlo.
 */

const PHASE = { phaseTitle: "Planeación", phaseKind: "planeacion", phaseDeliverable: "El plan", phaseExitCriteria: "El plan revisado" };
const unit = (goal, write, extra = {}) => ({ goal: `Unit que ${goal} de forma verificable`, kind: "general", assignedRole: "orchestrator", risk: "low",
  readSet: [write], writeSet: [write], acceptance: ["Queda escrito"], tests: ["node --version"], ...extra });

async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-work-place-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "p");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Ubicación" }));
  return resolveProject(created);
}

/** El almacén de trabajo, byte a byte. */
async function snapshot(root) {
  const files = {};
  const walk = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else files[path] = await readFile(path, "utf8");
    }
  };
  await walk(harnessPaths(root).work);
  return files;
}

const treePath = (root, initiative) => join(harnessPaths(root).queue, initiative, "initiative.json");

test("mover una unit que deja inválido el árbol de origen se rechaza sin escribir ninguno de los dos", async (t) => {
  const root = await fixture(t);
  await addAuthorizedWorkItem({ project: root, id: "LEGADA-1", initiativeId: "origen", ...PHASE, blockTitle: "Bloque", blockScope: ["docs/**"],
    ...unit("se mueve", "docs/a.md") });
  await addAuthorizedWorkItem({ project: root, initiativeId: "origen", phase: "P-000", block: "B-000", ...unit("se queda", "docs/b.md") });
  await addAuthorizedWorkItem({ project: root, initiativeId: "destino", ...PHASE, blockTitle: "Bloque", blockScope: ["docs/**"], ...unit("ya vive allí", "docs/c.md") });
  // El árbol de origen quedó mal por otra vía: a su fase le falta lo que declara.
  const origin = JSON.parse(await readFile(treePath(root, "origen"), "utf8"));
  delete origin.phases[0].exit_criteria;
  await writeFile(treePath(root, "origen"), JSON.stringify(origin, null, 2));
  // Un árbol que escribió una versión anterior: el diario lo adopta, como `upgrade` con el almacén que encuentra (I1, 10.0.0).
  await adoptWorkStore(root);
  const before = await snapshot(root);

  await assert.rejects(placeAuthorizedUnit({ project: root, id: "LEGADA-1", initiativeId: "destino", phase: "P-000", block: "B-000" }), (error) => {
    assert.equal(error.code, "WORK-TREE-INVALID", error.message);
    assert.match(error.errors.join("\n"), /no declara exit_criteria/);
    return true;
  });
  assert.deepEqual(await snapshot(root), before, "ni la unit, ni el árbol de origen, ni el de destino");
});

test("una unit legada cambia de initiative: su fichero y su nodo se mueven, el origen se valida y queda constancia", async (t) => {
  const root = await fixture(t);
  await addAuthorizedWorkItem({ project: root, id: "LEGADA-2", initiativeId: "origen", ...PHASE, blockTitle: "Bloque", blockScope: ["docs/**"],
    ...unit("se mueve", "docs/a.md") });
  const stays = await addAuthorizedWorkItem({ project: root, initiativeId: "origen", phase: "P-000", block: "B-000", ...unit("se queda", "docs/b.md") });
  await addAuthorizedWorkItem({ project: root, initiativeId: "destino", ...PHASE, blockTitle: "Bloque", blockScope: ["docs/**"], ...unit("ya vive allí", "docs/c.md") });

  const { change, placement, item } = await placeAuthorizedUnit({ project: root, id: "LEGADA-2", initiativeId: "destino", phase: "P-000", block: "B-000" });
  assert.deepEqual(change.fields, ["placement"]);
  assert.deepEqual(change.previous, { placement: { initiative: "origen", phase: "P-000", block: "B-000" } });
  assert.deepEqual(placement, { initiative: "destino", phase: "P-000", block: "B-000" });
  assert.deepEqual(item.changes, [change]);
  const located = await getWorkItem(root, "LEGADA-2");
  assert.equal(located.initiative_id, "destino");
  assert.match(located.path.replaceAll("\\", "/"), /\/queue\/destino\/units\//);
  const origin = JSON.parse(await readFile(treePath(root, "origen"), "utf8"));
  assert.deepEqual(origin.phases[0].blocks[0].units.map((entry) => entry.work_item_id), [stays.id], "el origen sólo pierde la unit");
});

test("la ubicación se revisa con las reglas de work:add --from y sus errores salen juntos", async (t) => {
  const root = await fixture(t);
  const created = await addAuthorizedWorkItem({ project: root, initiativeId: "forma", ...PHASE, blockTitle: "Bloque", blockScope: ["docs/**"],
    ...unit("se queda", "docs/a.md") });
  const before = await snapshot(root);
  const update = (placement) => updateAuthorizedUnit({ project: root, id: created.id, spec: { placement }, reason: "El planner reubica la unit" });
  await assert.rejects(update({ initiative: "forma", phase: "fase-1", block: { scope: ["docs/**"] }, extra: 1 }), (error) => {
    assert.equal(error.code, "WORK-UPDATE-INVALID");
    assert.deepEqual(error.errors.map((entry) => entry.field), ["placement.extra", "placement.phase", "placement.block.title"]);
    return true;
  });
  await assert.rejects(update("P-000"), /WORK-UPDATE-INVALID: .*\n  - placement: debe ser un objeto/);
  await assert.rejects(update({ initiative: "forma", phase: "P-000", block: "B-000" }), /WORK-UPDATE-UNCHANGED/);
  // Con la autoridad del destino, como pide reubicar: la referencia lleva su initiative dentro.
  await assert.rejects(placeAuthorizedUnit({ project: root, id: created.id, initiativeId: "otra", phase: "P-000", block: "B-000" }), /UNIT-PLACE-CROSS-INITIATIVE/);
  assert.deepEqual(await snapshot(root), before);
});

test("work:place se retiró en 10.0.0 y nombra work:update con placement", () => {
  const cli = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
  const help = spawnSync(process.execPath, [cli, "help", "--all"], { encoding: "utf8" }).stdout;
  assert.doesNotMatch(help, /nilo work:place\b(?!ment)/);
  const result = spawnSync(process.execPath, [cli, "work:place"], { encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /work:place se retiró en 10\.0\.0: .*nilo work:update --id ID --from FILE .*"placement"/);
});
