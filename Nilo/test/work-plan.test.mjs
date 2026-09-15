import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildInstallPlan, applyInstallPlan } from "#install/install";
import { addWorkItem } from "#work/work-items";
import { migrateWorkPlan, readWorkPlan, searchWork, setHierarchicalStatus, writeWorkPlan } from "#work/work-plan";

async function fixture() {
  const parent = await mkdtemp(join(tmpdir(), "nilo-work-plan-"));
  const root = join(parent, "project");
  await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Work plan" }));
  await addWorkItem({ project: root, id: "UNIT-ONE", goal: "Implementar una unit jerárquica verificable", risk: "low", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["Funciona"], tests: ["node --test"] });
  await addWorkItem({ project: root, id: "UNIT-TWO", goal: "Implementar una segunda unit verificable", risk: "low", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["Funciona"], tests: ["node --test"] });
  return { root, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

test("los schemas distribuidos fijan un manifiesto phase-centric sin iniciativa superior", async () => {
  const manifest = JSON.parse(await readFile(new URL("../templates/nilo/work-plan.schema.json", import.meta.url), "utf8"));
  const phase = JSON.parse(await readFile(new URL("../templates/nilo/initiative-plan.schema.json", import.meta.url), "utf8"));
  assert.equal(manifest.properties.schema_version.const, "4.0.0");
  assert.deepEqual(manifest.required, ["$schema", "schema_version", "phases"]);
  assert.equal(manifest.properties.phases.uniqueItems, true);
  assert.equal(manifest.properties.initiatives, undefined);
  assert.equal(phase.properties.schema_version.const, "2.0.0");
  assert.deepEqual(phase.required, ["$schema", "schema_version", "id", "title", "status", "sessions"]);
  assert.equal(phase.properties.phases, undefined);
});

test("el workspace se genera del arbol y no crea copias de la unit", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const result = await migrateWorkPlan({ project: data.root });
  assert.equal(result.plan.initiatives[0].id, "LEGACY-INITIATIVE");
  assert.equal(Object.keys(result.index.units).length, 2);
  // El indice apunta al fichero que ES la unit; no hay markdown espejo.
  const unit = result.index.units["UNIT-ONE"];
  assert.match(unit.path, /^queue\/[A-Z-]+\/units\/unit-one\.json$/);
  const stored = JSON.parse(await readFile(join(data.root, ".Nilo", "work", unit.path), "utf8"));
  assert.equal(stored.id, "UNIT-ONE");
  assert.deepEqual(stored.depends_on, []);
});

test("estado del padre se deriva de sus hijos y persiste sólo en la unit", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await writeWorkPlan({ project: data.root, plan: { $schema: "../schema/work-plan.schema.json", schema_version: "2.0.0", initiatives: [{ id: "INIT-ONE", title: "Entrega de autenticación", status: "READY", phases: [{ id: "PHASE-ONE", title: "Entrega de autenticación", status: "READY", sessions: [{ id: "SESSION-ONE", title: "Implementación", status: "READY", blocks: [{ id: "BLOCK-ONE", title: "Tokens", status: "READY", units: [
    { id: "NODE-ONE", title: "Primera unit", status: "READY", work_item_id: "UNIT-ONE" },
    { id: "NODE-TWO", title: "Segunda unit", status: "READY", work_item_id: "UNIT-TWO" },
  ] }] }] }] }] } });
  let plan = await setHierarchicalStatus({ project: data.root, id: "NODE-ONE", status: "ACTIVE" });
  assert.equal(plan.initiatives[0].status, "ACTIVE");
  plan = await setHierarchicalStatus({ project: data.root, id: "UNIT-TWO", status: "BLOCKED" });
  assert.equal(plan.initiatives[0].status, "BLOCKED");
  await setHierarchicalStatus({ project: data.root, id: "UNIT-ONE", status: "DONE" });
  plan = await setHierarchicalStatus({ project: data.root, id: "UNIT-TWO", status: "DONE" });
  assert.equal(plan.initiatives[0].status, "DONE");
  const found = await searchWork({ project: data.root, query: "Primera" });
  assert.equal(found.matches[0].id, "UNIT-ONE");
});
