import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildInstallPlan, applyInstallPlan } from "../src/install.mjs";
import { addWorkItem } from "../src/work-items.mjs";
import { readWorkPlan, setHierarchicalStatus, writeWorkPlan } from "../src/work-plan.mjs";

async function fixture() {
  const parent = await mkdtemp(join(tmpdir(), "project-harness-work-plan-"));
  const root = join(parent, "project");
  await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Work plan" }));
  await addWorkItem({ project: root, id: "UNIT-ONE", goal: "Implementar una unit jerárquica verificable", risk: "low", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["Funciona"], tests: ["node --test"] });
  await addWorkItem({ project: root, id: "UNIT-TWO", goal: "Implementar una segunda unit verificable", risk: "low", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["Funciona"], tests: ["node --test"] });
  return { root, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

test("work plan conserva units existentes en una jerarquía virtual", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const plan = await readWorkPlan(data.root);
  assert.equal(plan.phases[0].id, "LEGACY-PHASE");
  assert.equal(plan.phases[0].sessions[0].blocks[0].units.length, 2);
  assert.equal(plan.phases[0].status, "READY");
});

test("estado del padre se deriva de sus hijos y persiste sólo en la unit", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await writeWorkPlan({ project: data.root, plan: { $schema: "./schema/work-plan.schema.json", schema_version: "1.0.0", phases: [{ id: "PHASE-ONE", title: "Entrega de autenticación", status: "READY", sessions: [{ id: "SESSION-ONE", title: "Implementación", status: "READY", blocks: [{ id: "BLOCK-ONE", title: "Tokens", status: "READY", units: [
    { id: "NODE-ONE", title: "Primera unit", status: "READY", work_item_id: "UNIT-ONE" },
    { id: "NODE-TWO", title: "Segunda unit", status: "READY", work_item_id: "UNIT-TWO" },
  ] }] }] }] } });
  let plan = await setHierarchicalStatus({ project: data.root, id: "NODE-ONE", status: "ACTIVE" });
  assert.equal(plan.phases[0].status, "ACTIVE");
  plan = await setHierarchicalStatus({ project: data.root, id: "UNIT-TWO", status: "BLOCKED" });
  assert.equal(plan.phases[0].status, "BLOCKED");
  await setHierarchicalStatus({ project: data.root, id: "UNIT-ONE", status: "DONE" });
  plan = await setHierarchicalStatus({ project: data.root, id: "UNIT-TWO", status: "DONE" });
  assert.equal(plan.phases[0].status, "DONE");
});
