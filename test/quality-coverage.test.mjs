import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildInstallPlan, applyInstallPlan } from "../src/install.mjs";
import { addQualityValidation, listQualityValidations, parseCoverageRequires } from "../src/quality-validations.mjs";
import { clearCoverageReceipt, coverageDeclaration, verifyCoverage } from "../src/quality-coverage.mjs";

async function fixture(name) {
  const parent = await mkdtemp(join(tmpdir(), "project-harness-coverage-"));
  const root = join(parent, name);
  await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Coverage" }));
  return { root, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

const RECEIPT = ".harness/runtime/evidence/coverage/e2e-web.json";
const VALIDATION = {
  id: "e2e-web", category: "e2e", scope: "apps/web", command: "./tooling/e2e.sh test web",
  coverage: { receipt: RECEIPT, requires: { onscreen_steps: 1 } },
};

async function writeReceipt(root, body) {
  const path = join(root, ".harness", "runtime", "evidence", "coverage", "e2e-web.json");
  await mkdir(join(root, ".harness", "runtime", "evidence", "coverage"), { recursive: true });
  await writeFile(path, `${JSON.stringify(body, null, 2)}\n`, "utf8");
  return path;
}

test("una validación sin coverage se comporta como antes", async (t) => {
  const { root, cleanup } = await fixture("sin-coverage"); t.after(cleanup);
  const plain = { id: "unit", category: "unit", scope: ".", command: "npm test" };
  assert.equal(coverageDeclaration(plain), null);
  assert.equal(await verifyCoverage(root, plain), null);
  assert.equal(await clearCoverageReceipt(root, plain), null);
});

test("sin recibo, salir con 0 no prueba cobertura", async (t) => {
  const { root, cleanup } = await fixture("sin-recibo"); t.after(cleanup);
  const result = await verifyCoverage(root, VALIDATION);
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /no dejó recibo de cobertura/);
});

test("un recibo que reporta cobertura suficiente aprueba, y uno insuficiente no", async (t) => {
  const { root, cleanup } = await fixture("suficiente"); t.after(cleanup);
  await writeReceipt(root, { validation_id: "e2e-web", counters: { onscreen_steps: 22 } });
  const good = await verifyCoverage(root, VALIDATION);
  assert.equal(good.ok, true, good.errors?.join("\n"));
  assert.deepEqual(good.counters, { onscreen_steps: 22 });

  // Exactamente el fallo real: el barrido nunca alcanzó su objetivo.
  await writeReceipt(root, { validation_id: "e2e-web", counters: { onscreen_steps: 0 } });
  const vacuous = await verifyCoverage(root, VALIDATION);
  assert.equal(vacuous.ok, false);
  assert.match(vacuous.errors.join("\n"), /onscreen_steps observado 0, mínimo exigido 1/);
});

test("un recibo ajeno o incompleto no satisface el gate", async (t) => {
  const { root, cleanup } = await fixture("ajeno"); t.after(cleanup);
  await writeReceipt(root, { validation_id: "otra-validacion", counters: { onscreen_steps: 22 } });
  const foreign = await verifyCoverage(root, VALIDATION);
  assert.equal(foreign.ok, false);
  assert.match(foreign.errors.join("\n"), /declara validation_id otra-validacion/);

  await writeReceipt(root, { validation_id: "e2e-web", counters: { otro: 5 } });
  const missing = await verifyCoverage(root, VALIDATION);
  assert.equal(missing.ok, false);
  assert.match(missing.errors.join("\n"), /no reporta el contador onscreen_steps/);
});

test("el recibo anterior se borra antes de ejecutar: uno viejo nunca satisface el gate", async (t) => {
  const { root, cleanup } = await fixture("recibo-viejo"); t.after(cleanup);
  await writeReceipt(root, { validation_id: "e2e-web", counters: { onscreen_steps: 22 } });
  assert.equal((await verifyCoverage(root, VALIDATION)).ok, true);

  await clearCoverageReceipt(root, VALIDATION);
  const afterClear = await verifyCoverage(root, VALIDATION);
  assert.equal(afterClear.ok, false);
  assert.match(afterClear.errors.join("\n"), /no dejó recibo de cobertura/);
});

test("una declaración de cobertura inválida se rechaza al declararla, no en mitad de un Quality Run", async (t) => {
  const { root, cleanup } = await fixture("declaracion"); t.after(cleanup);
  assert.deepEqual(parseCoverageRequires(["onscreen_steps=3", "fine_steps=10"]), { onscreen_steps: 3, fine_steps: 10 });
  assert.throws(() => parseCoverageRequires(["onscreen_steps"]), /espera contador=N/);
  assert.throws(() => coverageDeclaration({ id: "x", coverage: { receipt: "a.json", requires: {} } }), /al menos un contador/);
  assert.throws(() => coverageDeclaration({ id: "x", coverage: { receipt: "a.json", requires: { a: 0 } } }), /entero >= 1/);
  assert.throws(() => coverageDeclaration({ id: "x", coverage: { requires: { a: 1 } } }), /requiere receipt/);

  await assert.rejects(addQualityValidation({ project: root, ...VALIDATION, coverage: undefined,
    coverageRequires: ["onscreen_steps=1"], apply: true }), /exige tambien --coverage-receipt/);
  await assert.rejects(addQualityValidation({ project: root, ...VALIDATION, coverage: undefined,
    coverageReceipt: RECEIPT, apply: true }), /al menos un --coverage-requires/);
});

test("la cobertura se declara por el comando gobernado y queda en el config", async (t) => {
  const { root, cleanup } = await fixture("declarada"); t.after(cleanup);
  const added = await addQualityValidation({
    project: root, id: "e2e-web", category: "e2e", scope: "apps/web", command: "./tooling/e2e.sh test web",
    coverageReceipt: RECEIPT, coverageRequires: ["onscreen_steps=1"], costClass: "high", apply: true,
  });
  assert.deepEqual(added.added.coverage, { receipt: RECEIPT, requires: { onscreen_steps: 1 } });
  const listed = (await listQualityValidations(root)).validations.find((entry) => entry.id === "e2e-web");
  assert.deepEqual(listed.coverage.requires, { onscreen_steps: 1 });
});
