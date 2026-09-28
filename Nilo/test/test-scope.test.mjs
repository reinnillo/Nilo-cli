import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { reviewWorkItems } from "#work/work-items";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

// #75: en un rediseño de UI, el planner creó dos units de línea base con 124
// tests sobre utils que estaban en los forbidden_paths de todas las siguientes.
// Una unit que sólo escribe pruebas se justifica por lo que prueba.

const AVISO = /sólo escribe pruebas, y ninguna otra unit abierta de fixture escribe lo que prueban/;

async function project(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-test-scope-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, "project");
  await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Superficie de prueba" }));
  return root;
}

function codeUnit(title, { reads, writes, forbidden = [], command = "node --version" }) {
  return { title, objective: { outcome: `${title} queda hecho y verificado`, non_goals: ["Tocar otros módulos"] },
    scope: { read_paths: reads, write_paths: writes, forbidden_paths: forbidden, max_files_changed: 4 },
    contract: { inputs: ["El módulo actual"], outputs: ["El cambio verificado"], invariants: ["La API pública no cambia"], edge_cases: ["Entrada vacía"] },
    implementation_guidance: { required: ["Seguir el estilo del módulo"], forbidden: ["Añadir dependencias"], references: [reads[0]] },
    acceptance: { checks: [`${title}: la prueba pasa`], test_command: command } };
}

const add = (root, id, unit) => addAuthorizedWorkItem({ project: root, id, goal: `${unit.title} de forma verificable`, risk: "medium",
  kind: "code", codeUnit: unit, assignedRole: "developer", readSet: unit.scope.read_paths, writeSet: unit.scope.write_paths,
  acceptance: unit.acceptance.checks, tests: [unit.acceptance.test_command] });

const lineaBase = codeUnit("Caracterizar los filtros", { reads: ["src/utils/filtros.js"], writes: ["src/utils/filtros.test.js"] });

test("una unit que sólo prueba código que ninguna otra unit cambia recibe el aviso; si otra lo cambia, no", async (t) => {
  // Sólo el rediseño de páginas: los utils están prohibidos, nadie los cambia.
  const rediseno = await project(t);
  await add(rediseno, "UI-001", codeUnit("Rediseñar la página de gastos", { reads: ["src/pages/**"], writes: ["src/pages/**"], forbidden: ["src/utils/**"] }));
  const avisada = await add(rediseno, "BASE-001", lineaBase);
  assert.ok(avisada.definition_review.advisory.some((entry) => AVISO.test(entry)), avisada.definition_review.advisory.join(" | "));
  assert.ok(avisada.definition_review.ok, "avisa, no bloquea");

  // Otra unit cambia los utils: caracterizarlos antes protege ese cambio.
  const refactor = await project(t);
  await add(refactor, "UTIL-001", codeUnit("Reescribir los filtros", { reads: ["src/utils/**"], writes: ["src/utils/**"] }));
  const justificada = await add(refactor, "BASE-001", lineaBase);
  assert.ok(!justificada.definition_review.advisory.some((entry) => AVISO.test(entry)));

  // Una unit que cambia producto y trae su prueba no es una línea base.
  const conPrueba = await add(rediseno, "UI-002", codeUnit("Añadir el filtro por fecha", { reads: ["src/utils/fechas.js"],
    writes: ["src/utils/fechas.js", "src/utils/fechas.test.js"] }));
  assert.ok(!conPrueba.definition_review.advisory.some((entry) => AVISO.test(entry)));
});

test("work:review vuelve a mirarlo con el plan completo: la línea base creada antes que el cambio deja de avisar", async (t) => {
  const root = await project(t);
  const base = await add(root, "BASE-001", lineaBase);
  assert.ok(base.definition_review.advisory.some((entry) => AVISO.test(entry)), "al crearla, nada cambia todavía los filtros");
  const aviso = async () => (await reviewWorkItems(root)).reviews.find((entry) => entry.id === "BASE-001").advisory.some((entry) => AVISO.test(entry));
  assert.equal(await aviso(), true);
  await add(root, "UTIL-001", codeUnit("Reescribir los filtros", { reads: ["src/utils/**"], writes: ["src/utils/filtros.js"] }));
  assert.equal(await aviso(), false, "con la unit que los cambia, la línea base se justifica");
});
