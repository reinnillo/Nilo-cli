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

  // Los wrappers instalan/seleccionan el paquete antes del comando. El primer
  // `project-harness` puede ser sólo el valor de `--package`; el segundo es el
  // entrypoint que debe juzgar el predicado.
  await assert.rejects(addQualityValidation({ project: root, id: "harness-validate", category: "integration",
    scope: ".", command: "npm exec --package project-harness -- project-harness validate", apply: true }),
  /QUALITY-VALIDATION-GLOBAL-HEALTH-NOT-BINDING/);
  await assert.rejects(addQualityValidation({ project: root, id: "harness-validate", category: "integration",
    scope: ".", command: "npx --package project-harness project-harness validate", apply: true }),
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

test("la escritura nativa de Windows de la salud global tampoco puede declararse vinculante", async (t) => {
  const { root, cleanup } = await fixture("global-health-windows");
  t.after(cleanup);
  // End-to-end por `addQualityValidation`, no sólo por el predicado: en Windows
  // -la plataforma de este proyecto- `node .\bin\project-harness.mjs validate`
  // ejecuta exactamente la misma salud global, así que el rechazo tiene que
  // ocurrir en el punto donde se declara la validación.
  await assert.rejects(addQualityValidation({ project: root, id: "harness-validate", category: "integration",
    scope: ".", command: "node .\\bin\\project-harness.mjs validate --project .", apply: true }),
  /QUALITY-VALIDATION-GLOBAL-HEALTH-NOT-BINDING/);

  // El `--scope` repetido es última-gana en `parseArgs`: la primera ocurrencia
  // no decide nada y declararla no puede blanquear el comando.
  await assert.rejects(addQualityValidation({ project: root, id: "harness-validate", category: "integration",
    scope: ".", command: "node .\\bin\\project-harness.mjs validate --project . --scope integrity --scope global-health",
    apply: true }),
  /QUALITY-VALIDATION-GLOBAL-HEALTH-NOT-BINDING/);

  // Y la simétrica sí se acepta, porque el comando ejecuta integrity de verdad.
  const added = await addQualityValidation({ project: root, id: "harness-validate", category: "integration",
    scope: ".", command: "node .\\bin\\project-harness.mjs validate --project . --scope global-health --scope integrity",
    apply: true });
  assert.equal(added.added.id, "harness-validate");
  assert.deepEqual(configDrift(await validateProject(root)), []);
});

/**
 * El predicado tiene que leer el comando igual que quien lo ejecuta: el argv de
 * `parseCommand` (spawn con `shell: false`) y la semántica de `parseArgs`
 * -subcomando posicional en argv[0], `--scope` última-gana-. Cada divergencia
 * es un fail-open: deja declarar como vinculante justo el comando prohibido.
 */
test("el predicado de salud global interpreta el comando como quien lo ejecuta", () => {
  const table = [
    // Salud global: rechazada.
    ["node ./bin/project-harness.mjs validate --project .", true],
    ["project-harness validate", true],
    ["npx project-harness validate --project .", true],
    ["npm exec --package project-harness -- project-harness validate", true],
    ["npx --package project-harness project-harness validate", true],
    ["npm exec --package project-harness -- project-harness validate --scope integrity", false],
    ["npx --package project-harness project-harness validate --scope integrity", false],
    // Separador nativo de Windows y ruta absoluta: la misma salud global.
    ["node .\\bin\\project-harness.mjs validate --project .", true],
    ["node C:\\repo\\bin\\project-harness.mjs validate", true],
    ["node \".\\bin\\project-harness.mjs\" validate", true],
    // El sistema de ficheros de Windows no distingue mayúsculas; el predicado tampoco.
    ["node .\\bin\\PROJECT-HARNESS.MJS validate", true],
    // `--scope` repetido: gana el último, como en `parseArgs`.
    ["node ./bin/project-harness.mjs validate --project . --scope integrity --scope global-health", true],
    ["node ./bin/project-harness.mjs validate --project . --scope global-health --scope integrity", false],
    // La forma vinculante.
    ["node ./bin/project-harness.mjs validate --project . --scope integrity", false],
    // `--scope=valor` no existe en la CLI (`arg === "--scope"` y si no, `Argumento
    // desconocido`). Como scope no declarado, el default es salud global: rechazado.
    ["node ./bin/project-harness.mjs validate --scope=integrity", true],
    // Falsos positivos que serían una regresión del tokenizado.
    ["node --test test/validate.test.mjs", false],
    ["node ./bin/project-harness.mjs roles:doctor --project .", false],
    ["npm test", false],
    ["npm exec --package project-harness -- node --test test/validate.test.mjs", false],
    ["npx --package project-harness node --test test/validate.test.mjs", false],
    // `parseArgs` toma el subcomando de argv[0]; en estas formas la CLI aborta
    // antes de ejecutar nada, así que fallan al correrlas, no al declararlas.
    ["node ./bin/project-harness.mjs work:list validate", false],
    ["node ./bin/project-harness.mjs --project . validate", false],
  ];
  for (const [command, expected] of table) {
    assert.equal(isGlobalHealthCommand(command), expected, command);
  }
});
