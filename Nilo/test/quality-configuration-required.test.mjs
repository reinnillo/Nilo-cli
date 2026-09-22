import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { configurationRequiredError } from "#core/errors";
import { buildQualityPlan, requiredQualityCategories, requiredQualityCategoryReasons } from "#quality/quality";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

function git(root, args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

async function fixture(validations = []) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-configreq-"));
  const root = join(parent, "project");
  await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Configuration Required" }));
  const configPath = join(root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.quality.validations = validations;
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
  git(root, ["init", "--initial-branch=main"]);
  git(root, ["config", "user.email", "harness@example.invalid"]);
  git(root, ["config", "user.name", "Harness Test"]);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-m", "base"]);
  return { parent, root, base: git(root, ["rev-parse", "HEAD"]) };
}

async function commit(root, files, message) {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(root, path, ".."), { recursive: true }).catch(() => {});
    await writeFile(join(root, path), content);
    // `-f`: la instalacion por defecto ignora `/.Nilo/`. Los proyectos que
    // versionan su gobierno son justo los que la regla critical debe cubrir.
    git(root, ["add", "-f", path]);
  }
  git(root, ["commit", "-m", message]);
  return git(root, ["rev-parse", "HEAD"]);
}

test("el riesgo derivado de `.Nilo/` coincide con el que exige el definidor de units", async (t) => {
  const { parent, root, base } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  await addAuthorizedWorkItem({ project: root, id: "WORK-001", goal: "Ajustar el gobierno del proyecto", risk: "critical",
    readSet: [".Nilo/**"], writeSet: [".Nilo/**"], acceptance: ["El gobierno queda coherente"], tests: ['node -e "process.exit(0)"'] });
  await commit(root, {
    ".Nilo/config.json": JSON.stringify({ quality: { validations: [] } }, null, 2),
    ".Nilo/docs/nota.md": "# nota",
    ".Nilo/work/queue/nota.json": '{"a":1}',
  }, "cambio de gobierno");

  const { plan } = await buildQualityPlan({ project: root, id: "WORK-001", base });
  const level = (path) => plan.impact_map.find((entry) => entry.path === path);

  // El patron se compara contra una ruta ya minusculizada: con `\.Nilo` la regla
  // de gobierno no casaba nunca y la configuracion caia al `medium` del final.
  assert.equal(level(".Nilo/config.json").level, "critical");
  assert.equal(level(".Nilo/config.json").reason, "datos, infraestructura o gobierno");
  assert.equal(plan.derived_risk, "critical");

  // Y los dos recortes que `scopeRisk` ya documentaba: sin ellos, el definidor
  // de units y el plan daban respuestas distintas sobre las mismas rutas.
  assert.equal(level(".Nilo/docs/nota.md").level, "docs");
  assert.equal(level(".Nilo/work/queue/nota.json").level, "medium");
  assert.equal(level(".Nilo/work/queue/nota.json").reason, "estado de plan del arnés");
});

test("las categorias obligatorias declaran su procedencia", () => {
  const reasons = requiredQualityCategoryReasons(["authentication-authorization", "security"], "high", ["Debe cubrirse end-to-end"]);
  const security = reasons.filter((entry) => entry.category === "security");
  assert.equal(security.length, 1);
  assert.equal(security[0].trigger, "surface");
  assert.deepEqual([...security[0].surfaces].sort(), ["authentication-authorization", "security"]);
  assert.ok(reasons.some((entry) => entry.category === "integration" && entry.trigger === "risk:high"));
  assert.ok(reasons.some((entry) => entry.category === "e2e" && entry.trigger === "acceptance"));

  // El envoltorio publico conserva su contrato: categorias unicas y ordenadas.
  assert.deepEqual(requiredQualityCategories(["authentication-authorization"], "high"), ["e2e", "integration", "security", "unit"]);
});

test("un plan CONFIGURATION_REQUIRED explica que falta, por que y como declararlo", async (t) => {
  const { parent, root, base } = await fixture([
    { id: "unit-1", category: "unit", scope: ".", command: 'node -e "process.exit(0)"' },
  ]);
  t.after(() => rm(parent, { recursive: true, force: true }));
  await addAuthorizedWorkItem({ project: root, id: "WORK-001", goal: "Endurecer la caducidad de sesiones", risk: "high",
    readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["La sesion caduca"], tests: ['node -e "process.exit(0)"'] });
  await commit(root, { "src/auth/session.js": "export const session = 1;\n" }, "sesiones");

  const { plan } = await buildQualityPlan({ project: root, id: "WORK-001", base });
  assert.equal(plan.status, "CONFIGURATION_REQUIRED");
  assert.ok(plan.missing_required_categories.includes("security"));

  const security = plan.remediation.missing_categories.find((entry) => entry.category === "security");
  assert.ok(security, "cada categoria faltante trae su bloque de remediacion");
  // Lo que antes habia que reconstruir a mano: la regla y el fichero del diff.
  assert.ok(security.required_by.length, "la categoria nombra la regla que la exige");
  assert.deepEqual(security.triggering_paths, ["src/auth/session.js"]);
  assert.match(security.declare_with, /quality:validation:add --id security-1 --category security/);

  // La remediacion viaja dentro del cuerpo firmado: el auditor lee lo mismo.
  assert.equal(typeof plan.plan_sha256, "string");

  const error = configurationRequiredError(plan);
  assert.match(error.message, /QUALITY-CONFIGURATION-REQUIRED/);
  assert.match(error.message, /security/);
  assert.match(error.message, /src\/auth\/session\.js/);
  assert.match(error.message, /quality:validation:add/);
});

test("un plan READY no arrastra remediacion y el riesgo divergente ofrece la correccion", async (t) => {
  const { parent, root, base } = await fixture([
    { id: "unit-1", category: "unit", scope: ".", command: 'node -e "process.exit(0)"' },
  ]);
  t.after(() => rm(parent, { recursive: true, force: true }));
  await addAuthorizedWorkItem({ project: root, id: "WORK-001", goal: "Ajuste local medible del widget", risk: "low",
    readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["Sigue funcionando"], tests: ['node -e "process.exit(0)"'] });
  await commit(root, { "src/widget.js": "export const widget = 1;\n" }, "ajuste");

  const { plan } = await buildQualityPlan({ project: root, id: "WORK-001", base });
  assert.equal(plan.status, "READY");
  assert.equal(plan.remediation, null, "un plan ejecutable no lleva remediacion");
});

test("un plan sin ninguna validacion declarada nombra el vacio en vez de callarse", async (t) => {
  const { parent, root, base } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  await addAuthorizedWorkItem({ project: root, id: "WORK-001", goal: "Ajuste local medible del widget", risk: "low",
    readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["Sigue funcionando"], tests: ['node -e "process.exit(0)"'] });
  await commit(root, { "src/widget.js": "export const widget = 1;\n" }, "ajuste");

  const { plan } = await buildQualityPlan({ project: root, id: "WORK-001", base });
  assert.equal(plan.status, "CONFIGURATION_REQUIRED");
  const error = configurationRequiredError(plan);
  assert.match(error.message, /unit/);
  assert.match(error.message, /quality:validation:add/);
});

// `code:run` acepta un candidato sin commitear, pero el plan mide base..HEAD: el
// error tiene que decir por qué no hay diff en vez de dejar creer que no hubo cambios.
test("quality:plan explica que el candidato está sin commitear en vez de decir sólo que no hay diff", async (t) => {
  const { parent, root, base } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  await addAuthorizedWorkItem({ project: root, id: "WORK-001", goal: "Añadir una función", risk: "medium",
    readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["Existe"], tests: ['node -e "process.exit(0)"'] });

  await assert.rejects(buildQualityPlan({ project: root, id: "WORK-001", base }), (error) => {
    assert.match(error.message, /^No hay diff entre /);
    assert.doesNotMatch(error.message, /sin commitear/);
    return true;
  });

  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, "src", "feature.mjs"), "export const value = 1;\n");
  await assert.rejects(buildQualityPlan({ project: root, id: "WORK-001", base }), /cambios sin commitear \(src\/feature\.mjs\).*commit del candidato/);

  git(root, ["add", "src/feature.mjs"]); git(root, ["commit", "-m", "feature"]);
  const { plan } = await buildQualityPlan({ project: root, id: "WORK-001", base });
  assert.ok(plan.impact_map.some((entry) => entry.path === "src/feature.mjs"));
});

test("quality:plan liga el diff de un repositorio hermano sin inferirlo", async (t) => {
  const { parent, root, base } = await fixture([
    { id: "unit-1", category: "unit", scope: ".", command: 'node -e "process.exit(0)"' },
  ]);
  t.after(() => rm(parent, { recursive: true, force: true }));
  const service = join(parent, "service");
  await mkdir(service); git(service, ["init", "--initial-branch=main"]);
  git(service, ["config", "user.email", "harness@example.invalid"]); git(service, ["config", "user.name", "Harness Test"]);
  await writeFile(join(service, "service.mjs"), "export const value = 0;\n");
  git(service, ["add", "service.mjs"]); git(service, ["commit", "-m", "base"]);
  const serviceBase = git(service, ["rev-parse", "HEAD"]);
  await writeFile(join(service, "service.mjs"), "export const value = 1;\n");
  git(service, ["add", "service.mjs"]); git(service, ["commit", "-m", "feature"]);
  const knowledgePath = join(root, ".Nilo", "knowledge", "config.json");
  const knowledge = JSON.parse(await readFile(knowledgePath, "utf8"));
  knowledge.mode = "ecosystem"; knowledge.ecosystem_root = ".."; knowledge.authority_root = ".";
  await writeFile(knowledgePath, `${JSON.stringify(knowledge, null, 2)}\n`);
  await addAuthorizedWorkItem({ project: root, id: "WORK-001", goal: "Cambiar el servicio hermano", risk: "low",
    readSet: ["../service/**"], writeSet: ["../service/**"], acceptance: ["Existe"], tests: ['node -e "process.exit(0)"'] });

  await assert.rejects(buildQualityPlan({ project: root, id: "WORK-001", base }), /No hay diff/);
  const { plan } = await buildQualityPlan({ project: root, diffProject: service, id: "WORK-001", base: serviceBase });
  assert.equal(plan.diff_project.root, service);
  assert.equal(plan.diff_project.governance_root, root);
  assert.deepEqual(plan.changed_files, [{ status: "M", path: "service.mjs" }]);
  await assert.rejects(buildQualityPlan({ project: root, diffProject: parent, id: "WORK-001", base: serviceBase }), /QUALITY-DIFF-PROJECT-INVALID/);
});

test("la CLI entrega --diff-project al planificador de un repositorio hermano", async (t) => {
  const { parent, root } = await fixture([
    { id: "unit-1", category: "unit", scope: ".", command: 'node -e "process.exit(0)"' },
  ]);
  t.after(() => rm(parent, { recursive: true, force: true }));
  const service = join(parent, "service");
  await mkdir(service); git(service, ["init", "--initial-branch=main"]);
  git(service, ["config", "user.email", "harness@example.invalid"]); git(service, ["config", "user.name", "Harness Test"]);
  await writeFile(join(service, "service.mjs"), "export const value = 0;\n");
  git(service, ["add", "service.mjs"]); git(service, ["commit", "-m", "base"]);
  const serviceBase = git(service, ["rev-parse", "HEAD"]);
  await writeFile(join(service, "service.mjs"), "export const value = 1;\n");
  git(service, ["add", "service.mjs"]); git(service, ["commit", "-m", "feature"]);
  const knowledgePath = join(root, ".Nilo", "knowledge", "config.json");
  const knowledge = JSON.parse(await readFile(knowledgePath, "utf8"));
  knowledge.mode = "ecosystem"; knowledge.ecosystem_root = ".."; knowledge.authority_root = ".";
  await writeFile(knowledgePath, `${JSON.stringify(knowledge, null, 2)}\n`);
  await addAuthorizedWorkItem({ project: root, id: "WORK-CLI", goal: "Cambiar el servicio hermano", risk: "low",
    readSet: ["../service/**"], writeSet: ["../service/**"], acceptance: ["Existe"], tests: ['node -e "process.exit(0)"'] });

  const binary = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [binary, "quality:plan", "--project", root, "--id", "WORK-CLI",
    "--base", serviceBase, "--diff-project", service], { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.plan.diff_project.root, service);
  assert.deepEqual(output.plan.changed_files, [{ status: "M", path: "service.mjs" }]);
});
