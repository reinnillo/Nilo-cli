import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rename, rm } from "node:fs/promises";
import { join, relative } from "node:path";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { addWorkItem, getWorkItem, listWorkItems } from "#work/work-items";
import { moveUnit, removeUnitFile, storeContent, unitFileName, writeTree, writeUnit } from "#work/unit-storage";
import { storeDrift } from "#work/store-journal";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

async function fixture() {
  const parent = await mkdtemp(join(tmpdir(), "harness-unit-storage-"));
  const root = join(parent, "p"); await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Storage" }));
  return { root, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

test("el nombre del fichero es literal pero resumido y estable", () => {
  assert.equal(unitFileName("PATCH-2.0.1"), "patch-2-0-1.json");
  assert.equal(unitFileName("AI-PANEL-ADMIN-API-CUTOVER"), "ai-panel-admin-api-cutover.json");
  // Un id largo se corta en frontera de segmento y se desambigua de forma
  // determinista, no arbitraria.
  const long = "AI-HARNESS-INITIATIVES-V5-DRAFT-RECORD-GATE-B-DECISION";
  const name = unitFileName(long);
  assert.ok(name.length < `${long.toLowerCase()}.json`.length);
  assert.ok(name.startsWith("ai-harness-initiatives-v5-draft-record-"));
  assert.equal(unitFileName(long), name, "debe ser estable entre llamadas");
  // Dos ids que se acortan igual no colisionan.
  const sibling = unitFileName("AI-HARNESS-INITIATIVES-V5-DRAFT-RECORD-GATE-C-DECISION");
  assert.notEqual(sibling, name);
});

test("la identidad es el campo id, no el nombre del fichero", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await addAuthorizedWorkItem({ project: data.root, id: "AI-PANEL-CUTOVER", goal: "Retirar el camino legacy del panel",
    risk: "high", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["npm test"] });
  const before = await getWorkItem(data.root, "AI-PANEL-CUTOVER");
  assert.equal(relative(data.root, before.path).replaceAll("\\", "/"),
    ".Nilo/work/queue/fixture/units/ai-panel-cutover.json");

  // Renombrar el fichero no pierde la unit: el nombre es una etiqueta.
  const renamed = join(before.path, "..", "otro-nombre.json");
  await rename(before.path, renamed);
  const after = await getWorkItem(data.root, "AI-PANEL-CUTOVER");
  assert.equal(after.path, renamed);
  assert.deepEqual((await listWorkItems(data.root)).map((entry) => entry.id), ["AI-PANEL-CUTOVER"]);
});

test("la unit vive dentro de su iniciativa y el listado recorre el arbol", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await addAuthorizedWorkItem({ project: data.root, id: "UNIT-PANEL", goal: "Trabajo agrupado en la iniciativa panel",
    risk: "low", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["npm test"], initiativeId: "panel" });
  await addAuthorizedWorkItem({ project: data.root, id: "UNIT-OTRA", goal: "Trabajo agrupado en otra iniciativa",
    risk: "low", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["npm test"], initiativeId: "otra" });
  assert.equal((await getWorkItem(data.root, "UNIT-PANEL")).initiative_id, "panel");
  assert.equal((await getWorkItem(data.root, "UNIT-OTRA")).initiative_id, "otra");
  // Desde 5.0.0 no existe la unit fuera de una iniciativa: el listado recorre
  // el arbol y cada unit cuelga de la suya.
  assert.deepEqual((await listWorkItems(data.root)).map((entry) => entry.id), ["UNIT-OTRA", "UNIT-PANEL"]);
});

test("el almacén de trabajo sólo se escribe en sus rutas, y con los bytes de storeContent", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "harness-store-writer-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const work = join(root, ".Nilo", "work");
  const item = { id: "demo/U-001", status: "READY" };
  const tree = { $schema: "otro", schema_version: "0.9.0", id: "demo", phases: [] };
  const record = { event: "prueba", actor: "agente-de-prueba" };
  for (const scope of ["queue", "history"]) {
    const unit = join(work, scope, "demo", "units", "demo-u-001.json");
    await writeUnit(root, unit, item, record);
    assert.equal(await readFile(unit, "utf8"), storeContent(item));
    const treePath = join(work, scope, "demo", "initiative.json");
    await writeTree(root, treePath, tree, record);
    assert.deepEqual(JSON.parse(await readFile(treePath, "utf8")),
      { $schema: "../../../schema/initiative-plan.schema.json", schema_version: "1.0.0", id: "demo", phases: [] });
  }
  await moveUnit(root, join(work, "queue", "demo", "units", "demo-u-001.json"), join(work, "history", "demo", "units", "other.json"), record);
  await removeUnitFile(root, join(work, "history", "demo", "units", "other.json"), record);
  // Fuera del almacén, cada escritor se niega y no escribe nada.
  const outside = [join(work, "queue", "demo", "human-gate.json"), join(work, "index.json"), join(work, "queue", "demo", "units", "nested", "x.json"),
    join(root, ".Nilo", "runtime", "x.json"), join(work, "history", "events", "x.json")];
  for (const path of outside) {
    await assert.rejects(writeUnit(root, path, item, record), /^Error: WORK-STORE-PATH: /);
    await assert.rejects(writeTree(root, path, tree, record), /^Error: WORK-STORE-PATH: /);
    await assert.rejects(removeUnitFile(root, path, record), /^Error: WORK-STORE-PATH: /);
    assert.equal(existsSync(path), false, path);
  }
  // Una escritura que no dice qué comando la hace no escribe nada (I1, 10.0.0).
  const unnamed = join(work, "queue", "demo", "units", "sin-evento.json");
  await assert.rejects(writeUnit(root, unnamed, item), /^Error: WORK-STORE-EVENT: /);
  assert.equal(existsSync(unnamed), false);
  // Cada escritura quedó en el diario de su initiative, y el almacén es lo que dice.
  const journal = (await readFile(join(work, "journal", "demo.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(journal.map(({ path, event, actor }) => [path, event, actor]), [
    ["queue/demo/units/demo-u-001.json", "prueba", "agente-de-prueba"], ["queue/demo/initiative.json", "prueba", "agente-de-prueba"],
    ["history/demo/units/demo-u-001.json", "prueba", "agente-de-prueba"], ["history/demo/initiative.json", "prueba", "agente-de-prueba"],
    ["queue/demo/units/demo-u-001.json", "prueba", "agente-de-prueba"], ["history/demo/units/other.json", "prueba", "agente-de-prueba"],
    ["history/demo/units/other.json", "prueba", "agente-de-prueba"]]);
  assert.deepEqual(journal.map((entry) => entry.sha256 === null), [false, false, false, false, true, false, true]);
  assert.deepEqual(await storeDrift(root), []);
});
