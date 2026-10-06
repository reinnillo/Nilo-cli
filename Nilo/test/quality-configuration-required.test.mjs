import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { buildQualityPlan, requiredQualityCategories, requiredQualityCategoryReasons } from "#quality/quality";
import { executeQualityPlan } from "#quality/quality-executor";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";
import { claimWorkItem, releaseClaim } from "#work/claims";
import { updateWorkItem } from "#work/work-items";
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

test("un plan al que no le falta ninguna categoría no lleva remediación ni estado", async (t) => {
  const { parent, root, base } = await fixture([
    { id: "unit-1", category: "unit", scope: ".", command: 'node -e "process.exit(0)"' },
  ]);
  t.after(() => rm(parent, { recursive: true, force: true }));
  await addAuthorizedWorkItem({ project: root, id: "WORK-001", goal: "Ajuste local medible del widget", risk: "low",
    readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["Sigue funcionando"], tests: ['node -e "process.exit(0)"'] });
  await commit(root, { "src/widget.js": "export const widget = 1;\n" }, "ajuste");

  const { plan } = await buildQualityPlan({ project: root, id: "WORK-001", base });
  assert.deepEqual(plan.missing_required_categories, []);
  assert.equal(plan.remediation, null, "sin categorías que falten no hay remediación");
  assert.equal(Object.hasOwn(plan, "status"), false);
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

const PASS = 'node -e "process.exit(0)"';

function hostFixtureRunner() {
  return {
    enforces_network: true, isolates_credentials: true, confines_workspace: true,
    run(operation, root) {
      return new Promise((resolve) => {
        const started_at = new Date().toISOString(); let stdout = ""; let stderr = "";
        const child = spawn(operation.executable, operation.args, { cwd: join(root, operation.cwd), shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
        child.stdout.on("data", (chunk) => { stdout += chunk; }); child.stderr.on("data", (chunk) => { stderr += chunk; });
        child.on("error", (error) => resolve({ exit_code: -1, stdout, stderr: error.message, started_at, finished_at: new Date().toISOString(), enforcement: { network_enforced: true } }));
        child.on("close", (code) => resolve({ exit_code: code ?? -1, stdout, stderr, started_at, finished_at: new Date().toISOString(), enforcement: { network_enforced: true } }));
      });
    },
  };
}

// E3 (9.0.0): una categoría sin validación es un dato del plan, no un estado que
// alguien lea como bloqueo. La unit toca authentication-authorization, es high y
// su aceptación pide end-to-end, visual y accesibilidad: exige las seis
// categorías. Falte la que falte, el plan la nombra, quality:run lo ejecuta y
// next no se detiene.
const CATEGORIAS = ["a11y", "e2e", "integration", "security", "unit", "visual"];
const declarada = (category) => ({ id: `${category}-1`, category, scope: ".", command: PASS });
const HUECOS = [
  { nombre: "ninguna declarada", faltan: CATEGORIAS },
  { nombre: "sólo unit declarada", faltan: CATEGORIAS.filter((category) => category !== "unit") },
  ...CATEGORIAS.map((category) => ({ nombre: `falta ${category}`, faltan: [category] })),
];

for (const hueco of HUECOS) {
  test(`una categoría sin validación no detiene nada: ${hueco.nombre}`, async (t) => {
    const { parent, root, base } = await fixture(CATEGORIAS.filter((category) => !hueco.faltan.includes(category)).map(declarada));
    t.after(() => rm(parent, { recursive: true, force: true }));
    await addAuthorizedWorkItem({ project: root, id: "WORK-AUTH", goal: "Endurecer la caducidad de sesiones", risk: "high",
      readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["La sesion caduca end-to-end, sin regresion visual y con a11y"],
      tests: [PASS] });
    const claim = await claimWorkItem({ project: root, id: "WORK-AUTH", owner: "dev", role: "developer", ttlSeconds: 120 });
    await commit(root, { "src/auth/session.js": "export const session = 1;\n" }, "sesiones");

    const { plan, path } = await buildQualityPlan({ project: root, id: "WORK-AUTH", base });
    assert.deepEqual(plan.missing_required_categories, hueco.faltan);
    assert.equal(Object.hasOwn(plan, "status"), false, "ningún estado del plan dice si se puede ejecutar");
    assert.deepEqual(plan.remediation.missing_categories.map((entry) => entry.category), hueco.faltan);
    for (const entry of plan.remediation.missing_categories) {
      assert.ok(entry.required_by.length, `${entry.category} nombra la regla que la exige`);
      assert.match(entry.declare_with, new RegExp(`^nilo quality:validation:add --id ${entry.category}-1 --category ${entry.category} `));
      for (const circuito of ["role_path", "owner_path", "waive_with", "waiver_rejected"]) assert.equal(Object.hasOwn(entry, circuito), false, `${entry.category}: ${circuito}`);
    }
    for (const entry of plan.remediation.missing_categories.filter((value) => ["e2e", "security", "integration"].includes(value.category))) {
      assert.deepEqual(entry.triggering_paths, ["src/auth/session.js"], `${entry.category} nombra la ruta que la dispara`);
    }

    const run = await executeQualityPlan({ project: root, qualityPlan: relative(root, path).replaceAll("\\", "/"), role: "developer",
      runId: "hueco", executionRunner: hostFixtureRunner(), claimId: claim.claim_id, owner: claim.owner });
    assert.deepEqual(run.results.map((entry) => entry.id).sort(), plan.required.map((entry) => entry.id).sort());

    await releaseClaim({ project: root, id: "WORK-AUTH", claimId: claim.claim_id, owner: claim.owner });
    await updateWorkItem(root, "WORK-AUTH", { status: "AWAITING_AUDIT" });
    const actual = await nextAction({ project: root });
    assert.deepEqual(actual.blockers.filter((entry) => /QUALITY/.test(entry.code ?? "")), []);
    assert.doesNotMatch(actual.next.command, /quality:validation:add|quality:waive|--role architect/);
    assert.match(actual.next.command, /^nilo delegation:add .*--id WORK-AUTH --role auditor /, "sigue la auditoría que esperaba");
  });
}
