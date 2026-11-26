import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildInstallPlan, applyInstallPlan } from "#install/install";
import { addWorkItem, reportWorkDefinition, listWorkItems, getWorkItem } from "#work/work-items";
import { readJson, writeJsonAtomic } from "#core/json";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

async function fixture() {
  const parent = await mkdtemp(join(tmpdir(), "nilo-work-definition-"));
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
  await addAuthorizedWorkItem({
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
  const created = await addAuthorizedWorkItem({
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
  await addAuthorizedWorkItem({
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
  await addAuthorizedWorkItem({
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
  await addAuthorizedWorkItem({
    project: data.root,
    id: "UNIT-ONE",
    goal: "Primera unit",
    risk: "medium",
    readSet: ["src/**"],
    writeSet: ["src/a.mjs"],
    acceptance: ["OK"],
    tests: ["npm test"],
  });

  await addAuthorizedWorkItem({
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
  // Crear unit conforme con riesgo medium sobre .Nilo/work (que exige medium)
  await addAuthorizedWorkItem({
    project: data.root,
    id: "RISK-TOO-LOW",
    goal: "Unit con riesgo medium sobre infraestructura de plan",
    risk: "medium",
    readSet: ["src/**"],
    writeSet: [".Nilo/work/queue/INIT/units/test.json"],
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

test("unit con write-set desproporcionado emite advisory pero se crea y es conforme", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  // Crear una unit "low risk" que toca 4 archivos existentes (desproporcionado: límite es 2).
  // Los que la unit crearía no cuentan (T1, 22.8.0): partir no agranda la unit.
  await mkdir(join(data.root, "src"), { recursive: true });
  for (const name of ["a", "b", "c", "d"]) await writeFile(join(data.root, "src", `${name}.mjs`), `export const ${name} = 1;\n`);
  const created = await addAuthorizedWorkItem({
    project: data.root,
    id: "OVERSIZE-WRITESET",
    goal: "Unit low risk tocando muchos archivos",
    risk: "low",
    readSet: ["src/**"],
    writeSet: ["src/a.mjs", "src/b.mjs", "src/c.mjs", "src/d.mjs"],
    acceptance: ["Funciona"],
    tests: ["npm test"],
  });
  // Verificar que se creó (no fue bloqueado)
  assert.equal(created.id, "OVERSIZE-WRITESET");
  // Verificar que está conforme (advisory no bloquea)
  assert.equal(created.definition_review.ok, true);
  // Verificar que tiene advisory sobre write-set
  assert.equal(created.definition_review.advisory.length > 0, true);
  assert.match(created.definition_review.advisory[0], /write-set.*excede/);

  // Verificar que aparece conforme en el reporte
  const report = await reportWorkDefinition(data.root);
  assert.equal(report.conform, 1);
  assert.equal(report.non_conform, 0);
  assert.equal(report.definitions[0].conform, true);
});

test("unit con muchas aceptaciones emite advisory pero se crea y es conforme", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  // Crear una unit con 5 aceptaciones (>= 5 genera advisory)
  const created = await addAuthorizedWorkItem({
    project: data.root,
    id: "MANY-ACCEPTANCE",
    goal: "Unit con muchos criterios de aceptación",
    risk: "high",
    readSet: ["src/**"],
    writeSet: ["src/feature.mjs"],
    acceptance: [
      "Criterio uno funciona",
      "Criterio dos funciona",
      "Criterio tres funciona",
      "Criterio cuatro funciona",
      "Criterio cinco funciona",
    ],
    tests: ["npm test"],
  });
  // Verificar que se creó (no fue bloqueado)
  assert.equal(created.id, "MANY-ACCEPTANCE");
  // Verificar que está conforme (advisory no bloquea)
  assert.equal(created.definition_review.ok, true);
  // Verificar que tiene advisory sobre aceptaciones
  assert.equal(created.definition_review.advisory.length > 0, true);
  assert.match(created.definition_review.advisory[0], /criterios de aceptación.*verifica/);

  // Verificar que aparece conforme en el reporte
  const report = await reportWorkDefinition(data.root);
  assert.equal(report.conform, 1);
  assert.equal(report.non_conform, 0);
  assert.equal(report.definitions[0].conform, true);
});

test("unit pequeña bien dimensionada no emite advisory de sobredimensión", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  // Crear una unit bien dimensionada: low risk, 1 archivo, 1 aceptación
  const created = await addAuthorizedWorkItem({
    project: data.root,
    id: "WELL-SIZED",
    goal: "Unit bien dimensionada",
    risk: "low",
    readSet: ["src/**"],
    writeSet: ["src/small.mjs"],
    acceptance: ["Funciona"],
    tests: ["npm test"],
  });
  // Verificar que se creó
  assert.equal(created.id, "WELL-SIZED");
  // Verificar que NO tiene advisory sobre sobredimensión
  const oversizeAdvisories = created.definition_review.advisory.filter(
    (msg) => msg.includes("write-set") || msg.includes("criterios de aceptación")
  );
  assert.equal(oversizeAdvisories.length, 0);

  // Verificar que aparece conforme en el reporte
  const report = await reportWorkDefinition(data.root);
  assert.equal(report.conform, 1);
  assert.equal(report.non_conform, 0);
});

test("advertencias de sobredimensión aparecen en el informe de definicion", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  // Crear una unit sobredimensionada (low risk, 4 archivos)
  await addAuthorizedWorkItem({
    project: data.root,
    id: "REPORT-WARNINGS-TEST",
    goal: "Unit para verificar warnings en informe",
    risk: "low",
    readSet: ["src/**"],
    writeSet: ["src/a.mjs", "src/b.mjs", "src/c.mjs", "src/d.mjs"],
    acceptance: ["Funciona"],
    tests: ["npm test"],
  });

  // Ejecutar el informe
  const report = await reportWorkDefinition(data.root);

  // Verificar que la unit aparece en el informe
  assert.equal(report.units, 1);
  assert.equal(report.conform, 1);
  assert.equal(report.non_conform, 0);

  // Verificar que aparece en definitions con warnings
  const unit = report.definitions.find((d) => d.id === "REPORT-WARNINGS-TEST");
  assert.ok(unit, "Unit debe aparecer en el informe");
  assert.equal(unit.conform, true, "Debe ser conforme (advisory no bloquea)");
  assert.equal(unit.reasons.length, 0, "No debe tener razones de no conformidad");
  assert.equal(unit.warnings.length > 0, true, "Debe tener warnings");
  assert.match(unit.warnings[0], /write-set.*excede/, "Warning debe ser sobre write-set desproporcionado");
});
