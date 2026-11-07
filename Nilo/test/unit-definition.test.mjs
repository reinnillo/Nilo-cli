import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { addWorkItem, reviewWorkItems } from "#work/work-items";
import { DEFAULT_RISK, deriveRiskFromScope, reviewUnitDefinition, undeclaredRisk } from "#work/unit-definition";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

async function fixture() {
  const parent = await mkdtemp(join(tmpdir(), "harness-unit-definition-"));
  const root = join(parent, "p"); await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Definicion" }));
  return { root, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

const base = { risk: "medium", write_set: ["src/**"], acceptance: ["El cambio queda validado"], tests: ["npm test"] };

test("el riesgo del alcance se deriva por la regla mas especifica", () => {
  assert.equal(deriveRiskFromScope([".Nilo/config.json"]).level, "critical");
  assert.equal(deriveRiskFromScope(["src/auth/session.ts"]).level, "high");
  assert.equal(deriveRiskFromScope(["src/api/orders.ts"]).level, "high");
  assert.equal(deriveRiskFromScope(["src/ui/card.css"]).level, "low");
  // Código sin superficie identificable no fija suelo: no saber no endurece.
  assert.equal(deriveRiskFromScope(["src/reports/pdf.js"]).level, null);
  assert.equal(deriveRiskFromScope([]).level, null);
  // Documentación es documentación viva donde viva: poner el gobierno primero
  // hacía que `.Nilo/docs/**` derivara critical y forzara auditoría sobre
  // units que sólo escriben texto.
  assert.equal(deriveRiskFromScope([".Nilo/docs/README.md"]).level, "docs");
  // El glob no acaba en .md, asi que necesita su propia regla: sin ella
  // `.Nilo/docs/**` caeria en gobierno y derivaria critical.
  assert.equal(deriveRiskFromScope([".Nilo/docs/**"]).level, "docs");
  assert.equal(deriveRiskFromScope([".Nilo/work/queue"]).level, "medium");
  // Manda la ruta mas arriesgada del write-set.
  assert.equal(deriveRiskFromScope(["docs/x.md", "src/auth/y.ts"]).level, "high");
});

test("declarar por debajo del alcance bloquea; por encima solo avisa", () => {
  const bajo = reviewUnitDefinition({ ...base, risk: "medium", write_set: ["src/auth/session.ts"] });
  assert.equal(bajo.ok, false);
  assert.match(bajo.blocking[0], /por debajo de high/);
  // La salida no es una excepcion: es corregir el riesgo o acotar el alcance.
  assert.match(bajo.blocking[0], /el mínimo que exige el alcance: .*Declara risk "high" \(u omítelo y la unit lo toma\) o acota el write-set/);

  const alto = reviewUnitDefinition({ ...base, risk: "critical", write_set: ["src/ui/card.css"] });
  assert.equal(alto.ok, true, "sobredeclarar no puede bloquear: empujaria a declarar bajo");
  assert.match(alto.advisory[0], /por encima de low/);
  // Y un alcance sin superficie identificable no opina sobre el riesgo.
  assert.deepEqual(reviewUnitDefinition({ ...base, risk: "low", write_set: ["src/**"] }).advisory, []);

  assert.equal(reviewUnitDefinition({ ...base, risk: "high", write_set: ["src/auth/x.ts"] }).ok, true);
});

test("la exigencia de aceptacion y pruebas escala con el riesgo", () => {
  // docs/low/medium no exigen nada: los gates de este arnes ya se apagaron una
  // vez por friccion.
  const medio = reviewUnitDefinition({ ...base, risk: "medium", acceptance: [], tests: [] });
  assert.equal(medio.ok, true);
  assert.equal(medio.advisory.length, 2);

  const alto = reviewUnitDefinition({ ...base, risk: "high", write_set: ["src/auth/x.ts"], acceptance: [], tests: [] });
  assert.equal(alto.ok, false);
  assert.match(alto.blocking.join("; "), /sin criterios de aceptación; riesgo high los exige/);
  assert.match(alto.blocking.join("; "), /sin pruebas declaradas/);

  // Cadenas en blanco no cuentan como definicion.
  assert.equal(reviewUnitDefinition({ ...base, risk: "high", write_set: ["src/auth/x.ts"], acceptance: ["   "], tests: ["  "] }).ok, false);
});

test("crear una unit mal definida falla y no deja rastro", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await assert.rejects(() => addAuthorizedWorkItem({ project: data.root, id: "UNIT-BAJA",
    goal: "Cambiar la sesion declarando riesgo bajo", risk: "medium",
    readSet: ["src/**"], writeSet: ["src/auth/session.ts"], acceptance: ["ok"], tests: ["npm test"] }),
  /UNIT-DEFINITION-INCOMPLETE.*por debajo de high/s);
  // Si la creacion falla, la unit no existe.
  assert.deepEqual((await reviewWorkItems(data.root)).reviews.map((entry) => entry.id), []);

  // Corregir el riesgo la deja pasar.
  const item = await addAuthorizedWorkItem({ project: data.root, id: "UNIT-BAJA",
    goal: "Cambiar la sesion declarando el riesgo correcto", risk: "high",
    readSet: ["src/**"], writeSet: ["src/auth/session.ts"], acceptance: ["El login sigue funcionando"], tests: ["npm test"] });
  assert.equal(item.definition_review.ok, true);
  assert.equal(item.definition_review.derived_risk, "high");
});

test("work:review inspecciona lo ya existente sin tocarlo", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await addAuthorizedWorkItem({ project: data.root, id: "UNIT-LIMPIA", goal: "Unit correctamente definida",
    risk: "medium", readSet: ["src/**"], writeSet: ["src/reports/pdf.js"], acceptance: ["Genera el PDF"], tests: ["npm test"] });
  await addAuthorizedWorkItem({ project: data.root, id: "UNIT-AVISO", goal: "Unit con riesgo por encima del alcance",
    risk: "critical", readSet: ["src/**"], writeSet: ["src/ui/card.css"], acceptance: ["Genera el PDF"], tests: ["npm test"] });
  const report = await reviewWorkItems(data.root);
  assert.equal(report.units, 2);
  assert.equal(report.blocking, 0);
  assert.equal(report.advisory_only, 1);
  assert.equal(report.clean, 1);
  assert.equal(report.reviews.find((entry) => entry.id === "UNIT-AVISO").derived_risk, "low");
});

test("una unit sin riesgo declarado toma el mínimo que exige su alcance, nunca menos del de siempre (E2, 20.1.0)", () => {
  for (const [writeSet, expected] of [
    [["src/auth/session.ts"], "high"],
    [["src/api/clientes.mjs", "src/x.mjs"], "high"],
    [["migrations/001.sql"], "critical"],
    [["src/x.mjs"], DEFAULT_RISK],
    [["src/estilos.css"], DEFAULT_RISK],
    [["docs/guia.md"], DEFAULT_RISK],
    [[], DEFAULT_RISK],
  ]) {
    assert.equal(undeclaredRisk(writeSet), expected, writeSet.join(", "));
    // Lo que toma pasa su propia revisión: no nace rechazada por un riesgo que nadie declaró.
    assert.equal(reviewUnitDefinition({ ...base, risk: undeclaredRisk(writeSet), write_set: writeSet }).blocking
      .some((entry) => /por debajo/.test(entry)), false);
  }
});
