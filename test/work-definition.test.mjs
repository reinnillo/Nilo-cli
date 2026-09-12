import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildInstallPlan, applyInstallPlan } from "../src/install.mjs";
import { addWorkItem, reportWorkDefinition, listWorkItems, getWorkItem } from "../src/work-items.mjs";
import { readJson, writeJsonAtomic } from "../src/json.mjs";

async function fixture() {
  const parent = await mkdtemp(join(tmpdir(), "project-harness-work-definition-"));
  const root = join(parent, "project");
  await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Work definition" }));
  return { root, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

function stateSnapshot(items) {
  return JSON.stringify(items.map((item) => ({ id: item.id, status: item.status, acceptance: item.acceptance, tests: item.tests, write_set: item.write_set })).sort((a, b) => a.id.localeCompare(b.id)));
}

test("unit conforme se reporta como conforme", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await addWorkItem({
    project: data.root,
    id: "CONFORM-UNIT",
    goal: "Una unit bien definida",
    risk: "low",
    readSet: ["src/**"],
    writeSet: ["src/features.mjs"],
    acceptance: ["Funciona"],
    tests: ["node --test"],
  });
  const report = await reportWorkDefinition(data.root);
  assert.equal(report.units, 1);
  assert.equal(report.conform, 1);
  assert.equal(report.non_conform, 0);
  assert.equal(report.definitions[0].id, "CONFORM-UNIT");
  assert.equal(report.definitions[0].conform, true);
  assert.deepEqual(report.definitions[0].reasons, []);
});

test("unit sin acceptance en riesgo high se reporta no conforme con razón", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  // Crear unit conforme primero
  const created = await addWorkItem({
    project: data.root,
    id: "MISSING-ACCEPTANCE",
    goal: "Unit de alto riesgo sin acceptance",
    risk: "high",
    readSet: ["src/**"],
    writeSet: ["test/security-boundary.test.mjs"],
    acceptance: ["Dummy"],
    tests: ["node --test"],
  });
  // Luego modificar directamente el archivo para quitarle la aceptación
  const { path } = await getWorkItem(data.root, "MISSING-ACCEPTANCE");
  const item = await readJson(path);
  item.acceptance = [];
  await writeJsonAtomic(path, item);

  const report = await reportWorkDefinition(data.root);
  assert.equal(report.non_conform, 1);
  assert.equal(report.definitions[0].conform, false);
  assert.equal(report.definitions[0].reasons.length > 0, true);
  assert.match(report.definitions[0].reasons[0], /criterios de aceptación/);
});

test("unit sin tests en riesgo high se reporta no conforme con razón", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  // Crear unit conforme primero
  await addWorkItem({
    project: data.root,
    id: "MISSING-TESTS",
    goal: "Unit de alto riesgo sin tests",
    risk: "high",
    readSet: ["src/**"],
    writeSet: ["src/auth.mjs"],
    acceptance: ["Funciona"],
    tests: ["dummy"],
  });
  // Luego modificar directamente el archivo para quitarle los tests
  const { path } = await getWorkItem(data.root, "MISSING-TESTS");
  const item = await readJson(path);
  item.tests = [];
  await writeJsonAtomic(path, item);

  const report = await reportWorkDefinition(data.root);
  assert.equal(report.non_conform, 1);
  assert.equal(report.definitions[0].conform, false);
  assert.match(report.definitions[0].reasons[0], /pruebas declaradas/);
});

test("unit DONE no aparece en el informe", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await addWorkItem({
    project: data.root,
    id: "DONE-UNIT",
    goal: "Unit cerrada",
    risk: "low",
    readSet: ["src/**"],
    writeSet: ["src/done.mjs"],
    acceptance: ["Funciona"],
    tests: ["node --test"],
  });
  // Cambiar status a DONE modificando directamente el archivo
  const { path } = await getWorkItem(data.root, "DONE-UNIT");
  const item = await readJson(path);
  item.status = "DONE";
  await writeJsonAtomic(path, item);

  const report = await reportWorkDefinition(data.root);
  assert.equal(report.units, 0, "DONE units no deben aparecer en el reporte");
});

test("el informe no muta nada: captura estado antes y después idéntico", async (t) => {
  const data = await fixture(); t.after(data.cleanup);

  // Crear varias units
  await addWorkItem({
    project: data.root,
    id: "UNIT-ONE",
    goal: "Primera unit",
    risk: "medium",
    readSet: ["src/**"],
    writeSet: ["src/a.mjs"],
    acceptance: ["OK"],
    tests: ["npm test"],
  });

  await addWorkItem({
    project: data.root,
    id: "UNIT-TWO",
    goal: "Segunda unit",
    risk: "docs",
    readSet: ["src/**"],
    writeSet: ["docs/guide.md"],
    acceptance: ["dummy"],
    tests: ["dummy"],
  });

  // Capturar estado antes
  let stateBefore = stateSnapshot(await listWorkItems(data.root));

  // Ejecutar reporte dos veces
  const report1 = await reportWorkDefinition(data.root);
  const report2 = await reportWorkDefinition(data.root);

  // Capturar estado después
  let stateAfter = stateSnapshot(await listWorkItems(data.root));

  // Verificar que los reportes son idénticos
  assert.deepEqual(report1, report2, "Ejecutar el reporte dos veces debe dar el mismo resultado");

  // Verificar que el árbol no ha sido mutado
  assert.equal(stateBefore, stateAfter, "El reporte no debe mutar ninguna unit");
});

test("unit con riesgo por debajo del que el alcance exige se reporta no conforme", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  // Crear unit conforme con riesgo medium sobre .harness/work (que exige medium)
  await addWorkItem({
    project: data.root,
    id: "RISK-TOO-LOW",
    goal: "Unit con riesgo medium sobre infraestructura de plan",
    risk: "medium",
    readSet: ["src/**"],
    writeSet: [".harness/work/queue/INIT/units/test.json"],
    acceptance: ["OK"],
    tests: ["npm test"],
  });
  // Modificar para bajar el riesgo a low
  const { path } = await getWorkItem(data.root, "RISK-TOO-LOW");
  const item = await readJson(path);
  item.risk = "low";
  await writeJsonAtomic(path, item);

  const report = await reportWorkDefinition(data.root);
  assert.equal(report.non_conform, 1);
  assert.equal(report.definitions[0].conform, false);
  assert.match(report.definitions[0].reasons[0], /por debajo/);
});
