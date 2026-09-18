import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rename, rm } from "node:fs/promises";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { addWorkItem, getWorkItem, listWorkItems } from "#work/work-items";
import { unitFileName } from "#work/unit-storage";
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
    ".Nilo/work/queue/FIXTURE/units/ai-panel-cutover.json");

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
    risk: "low", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["npm test"], initiativeId: "PANEL" });
  await addAuthorizedWorkItem({ project: data.root, id: "UNIT-OTRA", goal: "Trabajo agrupado en otra iniciativa",
    risk: "low", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["npm test"], initiativeId: "OTRA" });
  assert.equal((await getWorkItem(data.root, "UNIT-PANEL")).initiative_id, "PANEL");
  assert.equal((await getWorkItem(data.root, "UNIT-OTRA")).initiative_id, "OTRA");
  // Desde 5.0.0 no existe la unit fuera de una iniciativa: el listado recorre
  // el arbol y cada unit cuelga de la suya.
  assert.deepEqual((await listWorkItems(data.root)).map((entry) => entry.id), ["UNIT-OTRA", "UNIT-PANEL"]);
});
