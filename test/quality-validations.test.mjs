import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildInstallPlan, applyInstallPlan } from "../src/install.mjs";
import { addQualityValidation, isGlobalHealthCommand, listQualityValidations, removeQualityValidation } from "../src/quality-validations.mjs";
import { validateProject } from "../src/validate.mjs";
import { readJson } from "../src/json.mjs";

async function fixture(name) {
  const parent = await mkdtemp(join(tmpdir(), "project-harness-validations-"));
  const root = join(parent, name);
  await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Validations" }));
  return { root, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

function configDrift(report) {
  return report.warnings.filter((warning) => warning === "managed modified: .harness/config.json");
}

const E2E = { category: "e2e", scope: "apps/web", command: "./tooling/e2e.sh test web" };

test("declarar una validacion no deja el config gestionado en deriva", async (t) => {
  const { root, cleanup } = await fixture("no-drift");
  t.after(cleanup);
  assert.deepEqual(configDrift(await validateProject(root)), []);

  const added = await addQualityValidation({ project: root, id: "e2e-web", ...E2E, costClass: "high", apply: true });
  assert.equal(added.added.id, "e2e-web");
  assert.equal(added.added.estimated_cost_class, "high");
  assert.match(added.config_sha256, /^[a-f0-9]{64}$/);

  // La propiedad que hace gobernado al cambio: el manifest vuelve a coincidir
  // con los bytes del archivo, así que validate no reporta deriva inexplicada.
  const report = await validateProject(root);
  assert.deepEqual(configDrift(report), [], report.warnings.join("\n"));

  const manifest = await readJson(join(root, ".harness", "manifest.json"));
  const entry = manifest.managed.find((candidate) => candidate.path === ".harness/config.json");
  assert.equal(entry.sha256, added.config_sha256);

  const listed = await listQualityValidations(root);
  assert.equal(listed.validations.filter((entry_) => entry_.id === "e2e-web").length, 1);
});

test("una validacion declarada a mano sí queda como deriva, y el comando la repara", async (t) => {
  const { root, cleanup } = await fixture("hand-edit");
  t.after(cleanup);
  const configPath = join(root, ".harness", "config.json");
  const config = await readJson(configPath);
  config.quality.validations = [...(config.quality.validations ?? []), { id: "e2e-hand", ...E2E }];
  const { writeJsonAtomic } = await import("../src/json.mjs");
  await writeJsonAtomic(configPath, config);
  assert.deepEqual(configDrift(await validateProject(root)), ["managed modified: .harness/config.json"]);

  await removeQualityValidation({ project: root, id: "e2e-hand", apply: true });
  assert.deepEqual(configDrift(await validateProject(root)), []);
});

test("el comando rechaza categoria, duplicado y mutacion sin --apply", async (t) => {
  const { root, cleanup } = await fixture("rejections");
  t.after(cleanup);
  await assert.rejects(addQualityValidation({ project: root, id: "e2e-web", ...E2E }), /requiere --apply/);
  await assert.rejects(addQualityValidation({ project: root, id: "e2e-web", ...E2E, category: "smoke", apply: true }),
    /Categoria desconocida/);
  await assert.rejects(addQualityValidation({ project: root, id: "E2E-Web", ...E2E, apply: true }), /formato invalido/);
  await assert.rejects(addQualityValidation({ project: root, id: "e2e-web", ...E2E, costClass: "enorme", apply: true }),
    /estimated_cost_class desconocido/);

  await addQualityValidation({ project: root, id: "e2e-web", ...E2E, apply: true });
  await assert.rejects(addQualityValidation({ project: root, id: "e2e-web", ...E2E, apply: true }), /Ya existe una validacion/);
  await assert.rejects(removeQualityValidation({ project: root, id: "e2e-web" }), /requiere --apply/);
  await assert.rejects(removeQualityValidation({ project: root, id: "inexistente", apply: true }), /No existe una validacion/);
});

test("depends_on debe existir y protege contra quitar una dependencia en uso", async (t) => {
  const { root, cleanup } = await fixture("depends");
  t.after(cleanup);
  await assert.rejects(addQualityValidation({ project: root, id: "visual-web", ...E2E, category: "visual",
    dependsOn: ["build-web"], apply: true }), /depends_on referencia validaciones inexistentes/);

  await addQualityValidation({ project: root, id: "build-web", category: "build", scope: "apps/web",
    command: "pnpm build", apply: true });
  const added = await addQualityValidation({ project: root, id: "visual-web", ...E2E, category: "visual",
    dependsOn: ["build-web"], apply: true });
  assert.deepEqual(added.added.depends_on, ["build-web"]);

  await assert.rejects(removeQualityValidation({ project: root, id: "build-web", apply: true }),
    /visual-web depende de ella/);
  await removeQualityValidation({ project: root, id: "visual-web", apply: true });
  await removeQualityValidation({ project: root, id: "build-web", apply: true });
  const remaining = (await listQualityValidations(root)).validations.map((entry) => entry.id);
  assert.equal(remaining.includes("build-web"), false);
  assert.equal(remaining.includes("visual-web"), false);
  assert.deepEqual(configDrift(await validateProject(root)), []);
});

test("una validacion no puede declarar la salud global del arnes como gate vinculante", async (t) => {
  const { root, cleanup } = await fixture("global-health");
  t.after(cleanup);
  // El candado circular: `project-harness validate` falla por el propio finding
  // que la unit quiere resolver, así que exigirlo en PASS hace irresoluble la
  // resolución. Se rechaza al declararlo, no al ejecutarlo.
  await assert.rejects(addQualityValidation({ project: root, id: "harness-validate", category: "integration",
    scope: ".", command: "node ./bin/project-harness.mjs validate --project .", apply: true }),
  /QUALITY-VALIDATION-GLOBAL-HEALTH-NOT-BINDING/);

  const added = await addQualityValidation({ project: root, id: "harness-validate", category: "integration",
    scope: ".", command: "node ./bin/project-harness.mjs validate --project . --scope integrity", apply: true });
  assert.equal(added.added.command, "node ./bin/project-harness.mjs validate --project . --scope integrity");

  // Caso negativo: la detección es sobre argv, no sobre subcadenas. Una suite
  // que se llama `validate.test.mjs` no es salud global y no puede rechazarse.
  const suite = await addQualityValidation({ project: root, id: "validate-suite", category: "unit",
    scope: ".", command: "node --test test/validate.test.mjs", apply: true });
  assert.equal(suite.added.id, "validate-suite");
  assert.deepEqual(configDrift(await validateProject(root)), []);
});

test("el predicado de salud global distingue el subcomando del nombre de un fichero", () => {
  assert.equal(isGlobalHealthCommand("node ./bin/project-harness.mjs validate --project ."), true);
  assert.equal(isGlobalHealthCommand("project-harness validate"), true);
  assert.equal(isGlobalHealthCommand("npx project-harness validate --project ."), true);
  assert.equal(isGlobalHealthCommand("node ./bin/project-harness.mjs validate --project . --scope integrity"), false);
  assert.equal(isGlobalHealthCommand("node ./bin/project-harness.mjs validate --scope=integrity"), false);
  assert.equal(isGlobalHealthCommand("node --test test/validate.test.mjs"), false);
  assert.equal(isGlobalHealthCommand("node ./bin/project-harness.mjs roles:doctor --project ."), false);
  assert.equal(isGlobalHealthCommand("npm test"), false);
});
