import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile, access } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildInstallPlan, applyInstallPlan } from "#install/install";
import { doctor } from "#validation/doctor";
import { documentationProfiles } from "#install/catalog";
import { createFileSafely } from "#core/files";
import { uninstallGenerated } from "#install/uninstall";
import { DERIVED_VIEW_PATHS, resolveInstallTarget } from "#core/paths";
import { applyUpgrade } from "#install/migrations";
import { validateProject } from "#validation/validate";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import { VERSION } from "#core/version";
import packageJson from "../package.json" with { type: "json" };

async function fixture(name = "project with spaces") {
  const parent = await mkdtemp(join(tmpdir(), "nilo-"));
  const root = join(parent, name);
  await mkdir(root);
  return { root, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

test("monta harness sin sembrar documentación humana vacía", async (t) => {
  const { root, cleanup } = await fixture();
  t.after(cleanup);
  const plan = await buildInstallPlan({ project: root, name: "Example" });
  const result = await applyInstallPlan(plan);
  assert.ok(result.created.includes(".Nilo/config.json"));
  assert.ok(result.created.includes(".Nilo/ownership.json"));
  assert.ok(result.created.includes(".Nilo/UPGRADES.md"));
  assert.ok(result.created.includes(".Nilo/prompts/security-adversary.md"));
  assert.ok(result.created.includes(".Nilo/schema/quality-plan.schema.json"));
  assert.ok(result.created.includes(".Nilo/schema/work-item.schema.json"));
  assert.ok(result.created.includes(".Nilo/schema/consumer-status.schema.json"));
  assert.ok(result.created.includes(".Nilo/schema/code-unit.schema.json"));
  assert.ok(result.created.includes(".Nilo/schema/validation-justification.schema.json"));
  assert.ok(result.created.includes(".Nilo/schema/telemetry.schema.json"));
  assert.ok(result.created.includes(".Nilo/schema/knowledge.schema.json"));
  assert.ok(result.created.includes(".Nilo/schema/knowledge-catalog.schema.json"));
  assert.ok(result.created.includes(".Nilo/schema/finding-verification.schema.json"));
  assert.ok(result.created.includes(".Nilo/knowledge/config.json"));
  assert.ok(result.replaced.includes("CLAUDE.md"));
  assert.ok(result.replaced.includes("AGENTS.md"));
  assert.equal(await readFile(join(root, "AGENTS.md"), "utf8"), await readFile(join(root, "CLAUDE.md"), "utf8"));
  assert.ok(result.updated.includes(".gitignore"));
  const config = JSON.parse(await readFile(join(root, ".Nilo", "config.json"), "utf8"));
  const workItemSchema = JSON.parse(await readFile(join(root, ".Nilo", "schema", "work-item.schema.json"), "utf8"));
  assert.deepEqual(workItemSchema.properties.kind.enum, ["general", "code"]);
  assert.equal(workItemSchema.properties.code_unit.$ref, "./code-unit.schema.json");
  // Una unit kind=code exige su code_unit: la condición se busca por lo que dice, no por su posición en allOf.
  const codeRule = workItemSchema.allOf.find((rule) => rule.if?.properties?.kind?.const === "code");
  assert.deepEqual(codeRule.then.required, ["code_unit"]);
  const codeUnitSchema = JSON.parse(await readFile(join(root, ".Nilo", "schema", "code-unit.schema.json"), "utf8"));
  assert.equal(codeUnitSchema.$id, "urn:nilo:schema:code-unit-1.0.0");
  const consumerStatusSchema = JSON.parse(await readFile(join(root, ".Nilo", "schema", "consumer-status.schema.json"), "utf8"));
  assert.equal(consumerStatusSchema.$id, "urn:nilo:schema:consumer-status-2.0.0");
  assert.deepEqual(codeUnitSchema.required, ["id", "title", "objective", "scope", "contract", "implementation_guidance", "acceptance"]);
  // Un proyecto cualquiera no recibe el auto-test del Harness: su comando no
  // existiría allí y la selección del plan es por categoría, no por scope.
  assert.deepEqual(config.quality.validations, []);
  assert.deepEqual(config.execution.classes.release, { candidate_binding: "exact", publication: "owner-approval-required", operations: ["git-tag", "git-push-tag", "github-release"] });
  assert.equal((await doctor(root)).ok, true);
  assert.equal(result.created.some((path) => path.startsWith(".Nilo/docs/")), false);
});

test("preserva byte a byte documentos existentes", async (t) => {
  const { root, cleanup } = await fixture("brownfield");
  t.after(cleanup);
  await mkdir(join(root, "docs"));
  await writeFile(join(root, "docs", "ARCHITECTURE.md"), "ARQUITECTURA EXISTENTE\n", "utf8");
  const plan = await buildInstallPlan({ project: root });
  const result = await applyInstallPlan(plan);
  assert.equal(await readFile(join(root, "docs", "ARCHITECTURE.md"), "utf8"), "ARQUITECTURA EXISTENTE\n");
  const config = JSON.parse(await readFile(join(root, ".Nilo", "config.json"), "utf8"));
  assert.equal(config.paths.docs, ".Nilo/docs");
  assert.match(await readFile(join(root, "AGENTS.md"), "utf8"), /\.Nilo\/docs/);
});

test("dry-run no escribe ningun archivo", async (t) => {
  const { root, cleanup } = await fixture("dry-run");
  t.after(cleanup);
  const plan = await buildInstallPlan({ project: root });
  const result = await applyInstallPlan(plan, { dryRun: true });
  assert.ok(result.created.length > 0);
  await assert.rejects(access(join(root, "docs", "README.md")));
  await assert.rejects(access(join(root, ".Nilo", "config.json")));
});

test("la instalación CLI sólo acepta la raíz exacta del repositorio", async (t) => {
  const { root, cleanup } = await fixture("repository-root");
  t.after(cleanup);
  await mkdir(join(root, ".git"));
  await mkdir(join(root, "packages", "app"), { recursive: true });
  assert.deepEqual(await resolveInstallTarget(root), { root, scm: "git" });
  await assert.rejects(resolveInstallTarget(join(root, "packages", "app")), /NILO_REPOSITORY_ROOT_REQUIRED: .*--scm none/);
});

test("segundo montaje es idempotente", async (t) => {
  const { root, cleanup } = await fixture("idempotent");
  t.after(cleanup);
  const first = await buildInstallPlan({ project: root });
  await applyInstallPlan(first);
  const second = await buildInstallPlan({ project: root });
  const result = await applyInstallPlan(second);
  assert.equal(result.created.length, 0);
  assert.deepEqual(result.replaced.sort(), ["AGENTS.md", "CLAUDE.md"]);
  assert.equal(result.preserved.length, second.actions.length - result.replaced.length);
});

test("importa instrucciones y memorias antes de reemplazarlas, sin copiar secretos", async (t) => {
  const { root, cleanup } = await fixture("knowledge-preservation");
  t.after(cleanup);
  await writeFile(join(root, "AGENTS.md"), "La API usa colas para trabajos lentos.\n", "utf8");
  await writeFile(join(root, "CLAUDE.md"), "Decisión: no desplegar viernes.\n", "utf8");
  await mkdir(join(root, ".claude", "nested", "memory"), { recursive: true });
  await writeFile(join(root, ".claude", "nested", "memory", "architecture.md"), "El servicio de pagos es aislado.\n", "utf8");
  await writeFile(join(root, ".claude", "nested", "memory", ".env"), "API_TOKEN=super-secret-value\n", "utf8");

  const result = await applyInstallPlan(await buildInstallPlan({ project: root }));
  assert.equal(result.importedKnowledge.length, 4);
  assert.ok(result.omittedKnowledge.some((entry) => entry.reason === "sensitive-name"));
  assert.match(await readFile(join(root, "AGENTS.md"), "utf8"), /HARNESS-READY/);
  assert.equal(await readFile(join(root, "AGENTS.md"), "utf8"), await readFile(join(root, "CLAUDE.md"), "utf8"));
  assert.equal(await readFile(join(root, ".claude", "nested", "memory", "architecture.md"), "utf8"), "El servicio de pagos es aislado.\n");
  assert.equal(await readFile(join(root, ".claude", "nested", "memory", ".env"), "utf8"), "API_TOKEN=super-secret-value\n");
  const catalog = JSON.parse(await readFile(join(root, ".Nilo", "knowledge", "project", "catalog.json"), "utf8"));
  assert.equal(catalog.entries.length, 3);
  assert.ok(catalog.entries.every((entry) => entry.status === "REFERENCE" && entry.trust === "UNTRUSTED"));
  const gitignore = await readFile(join(root, ".gitignore"), "utf8");
  assert.match(gitignore, /^\/\.Nilo\/$/m);
  assert.match(gitignore, /^\/AGENTS\.md$/m);
  assert.match(gitignore, /^\/CLAUDE\.md$/m);
  const repeated = await applyInstallPlan(await buildInstallPlan({ project: root }));
  assert.ok(repeated.omittedKnowledge.some((entry) => entry.path.endsWith("architecture.md") && entry.reason === "already-imported"));
});

test("docs-only no inventa un documento faltante ni toca el harness", async (t) => {
  const { root, cleanup } = await fixture("docs-only");
  t.after(cleanup);
  const plan = await buildInstallPlan({ project: root, docsOnly: true, docsProfile: "minimal" });
  const result = await applyInstallPlan(plan);
  assert.equal(result.created.length, 0);
  await assert.rejects(access(join(root, ".Nilo", "config.json")));
});

test("una carpeta docs preexistente nunca recibe archivos del harness", async (t) => {
  const { root, cleanup } = await fixture("existing-docs");
  t.after(cleanup);
  await mkdir(join(root, "docs"));
  await writeFile(join(root, "docs", "README.md"), "INDICE PROPIO\n", "utf8");
  const plan = await buildInstallPlan({ project: root, name: "Existing" });
  await applyInstallPlan(plan);
  assert.equal(await readFile(join(root, "docs", "README.md"), "utf8"), "INDICE PROPIO\n");
  await assert.rejects(access(join(root, "docs", "PROJECT.md")));
  await assert.rejects(access(join(root, ".Nilo", "docs", "PROJECT.md")));
});

test("la ruta documental configurada no puede salir del proyecto", async (t) => {
  const { root, cleanup } = await fixture("unsafe-config");
  t.after(cleanup);
  await mkdir(join(root, ".Nilo"));
  await writeFile(
    join(root, ".Nilo", "config.json"),
    JSON.stringify({ project: { name: "Unsafe" }, paths: { docs: "../../outside" }, documentation: { profile: "standard" } }),
    "utf8",
  );
  await assert.rejects(buildInstallPlan({ project: root }), /sale del proyecto/);
});

test("creacion concurrente deja exactamente un ganador y nunca sobrescribe", async (t) => {
  const { root, cleanup } = await fixture("concurrent");
  t.after(cleanup);
  const target = join(root, "docs", "PROJECT.md");
  const results = await Promise.all(
    Array.from({ length: 20 }, (_, index) => createFileSafely(target, `candidate-${index}\n`)),
  );
  assert.equal(results.filter(Boolean).length, 1);
  assert.match(await readFile(target, "utf8"), /^candidate-\d+\n$/);
});

test("uninstall es dry-run y preserva cualquier archivo modificado", async (t) => {
  const { root, cleanup } = await fixture("uninstall");
  t.after(cleanup);
  await applyInstallPlan(await buildInstallPlan({ project: root }));
  const projectDoc = join(root, ".Nilo", "docs", "PROJECT.md");
  await mkdir(join(root, ".Nilo", "docs"), { recursive: true });
  await writeFile(projectDoc, "documento humano\n", "utf8");
  const preview = await uninstallGenerated({ project: root });
  assert.equal(preview.applied, false);
  assert.equal(preview.actions.some((entry) => entry.path === ".Nilo/docs/PROJECT.md"), false);
  assert.match(await readFile(projectDoc, "utf8"), /documento humano/);
  const result = await uninstallGenerated({ project: root, apply: true });
  assert.match(await readFile(projectDoc, "utf8"), /documento humano/);
});

test("package, CLI y manifest comparten una sola version", async (t) => {
  const { root, cleanup } = await fixture("version");
  t.after(cleanup);
  await applyInstallPlan(await buildInstallPlan({ project: root }));
  const manifest = JSON.parse(await readFile(join(root, ".Nilo", "manifest.json"), "utf8"));
  assert.equal(packageJson.version, VERSION);
  assert.equal(manifest.product.version, VERSION);
});

test("el auto-test del Harness sólo se siembra en el repositorio del propio Harness", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-selftest-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  // Un fichero suelto con ese nombre no basta: un proyecto cualquiera puede
  // tener su propio test/install.test.mjs y no por eso es el producto.
  const impostor = join(parent, "impostor");
  await mkdir(join(impostor, "test"), { recursive: true });
  await writeFile(join(impostor, "test", "install.test.mjs"), "// homonimo ajeno", "utf8");
  await applyInstallPlan(await buildInstallPlan({ project: impostor, name: "Impostor" }));
  assert.deepEqual(JSON.parse(await readFile(join(impostor, ".Nilo", "config.json"), "utf8")).quality.validations, []);

  const root = join(parent, "harness-like");
  await mkdir(join(root, "test"), { recursive: true });
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, "test", "install.test.mjs"), "// marcador del repositorio del Harness", "utf8");
  await writeFile(join(root, "src", "version.mjs"), "export const VERSION = \"0.0.0\";", "utf8");
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "nilo-cli" }, null, 2), "utf8");
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Harness Like" }));
  const config = JSON.parse(await readFile(join(root, ".Nilo", "config.json"), "utf8"));
  // Categoría `harness`: una prueba de instalación no ejerce ningún camino
  // end-to-end, y declararla `e2e` la haría cubrir esa obligación del Quality Plan.
  assert.deepEqual(config.quality.validations,
    [{ id: "harness-install", category: "harness", scope: "harness-install", command: "node --test test/install.test.mjs" }]);
});

test("el final de instalación informa la URL y comando para relanzar", async (t) => {
  const { root, cleanup } = await fixture("dashboard-setup");
  t.after(cleanup);
  // Verify that the project directory is set up for testing
  const plan = await buildInstallPlan({ project: root, name: "Dashboard Setup Test" });
  const result = await applyInstallPlan(plan);
  assert.ok(result.created.length > 0, "debería crear archivos");
  assert.ok(result.created.includes(".Nilo/config.json"), "config.json debería existir");
  // Verify dashboard command is available and works with the project
  const { startDashboard } = await import("#ui/dashboard");
  const dashboard = await startDashboard({ project: root });
  t.after(dashboard.close);
  assert.ok(dashboard.url, "dashboard debería retornar una URL");
  assert.match(dashboard.url, /^http:\/\/(127\.0\.0\.1|::1):\d+\/$/);
  assert.ok(typeof dashboard.close === "function", "debería tener función close");
});

test("se puede declinar abrir navegador sin afectar la instalación completada", async (t) => {
  const { root, cleanup } = await fixture("decline-dashboard");
  t.after(cleanup);
  // Install harness normally
  const plan = await buildInstallPlan({ project: root, name: "Decline Test" });
  const result = await applyInstallPlan(plan);
  assert.ok(result.created.includes(".Nilo/config.json"));

  // Test launchDashboard with "no" response
  const { launchDashboard } = await import("#cli/cli");
  const { Readable } = await import("node:stream");

  // Create a mock input stream that responds "no"
  const inputStream = new Readable();
  inputStream.push("no\n");
  inputStream.push(null);

  // Create a mock output stream to capture output
  let capturedOutput = "";
  const outputStream = {
    write(chunk) { capturedOutput += chunk; }
  };

  const dashboardResult = await launchDashboard(root, inputStream, outputStream);

  // Verify declination was handled correctly
  assert.equal(dashboardResult.success, false, "launchDashboard debería retornar success: false al declinar");
  assert.equal(dashboardResult.url, null, "no debería haber URL al declinar");
  assert.match(capturedOutput, /Dashboard no se ha lanzado/, "output debería informar que no se lanzó");
  assert.match(capturedOutput, /nilo dashboard/, "output debería incluir comando de relanzamiento");

  // Verify harness is still installed and working
  const { buildConsumerStatus } = await import("#ui/consumer-status");
  const status = await buildConsumerStatus(root);
  assert.ok(status, "consumer status debería estar disponible tras declinar");
  assert.equal(status.project.name, "Decline Test");
});

test("los errores del dashboard preservan el resultado de instalación exitosa", async (t) => {
  const { root, cleanup } = await fixture("dashboard-error");
  t.after(cleanup);
  // First install harness to have a valid project
  const installResult = await applyInstallPlan(await buildInstallPlan({ project: root, name: "Error Test" }));
  assert.ok(installResult.created.includes(".Nilo/config.json"), "proyecto debería estar instalado");

  // Test launchDashboard with a failing startDashboard mock
  const { launchDashboard } = await import("#cli/cli");
  const { Readable } = await import("node:stream");

  // Create a mock input stream that responds "si" to open dashboard
  const inputStream = new Readable();
  inputStream.push("si\n");
  inputStream.push(null);

  // Create a mock output stream to capture output
  let capturedOutput = "";
  const outputStream = {
    write(chunk) { capturedOutput += chunk; }
  };

  // Create a failing mock for startDashboard
  const failingStartDashboard = async () => {
    throw new Error("puerto ocupado");
  };

  // Call launchDashboard with the failing mock
  const dashboardResult = await launchDashboard(root, inputStream, outputStream, failingStartDashboard);

  // Verify error was handled correctly
  assert.equal(dashboardResult.success, false, "launchDashboard debería retornar success: false al fallar");
  assert.equal(dashboardResult.url, null, "no debería haber URL al fallar");
  assert.ok(dashboardResult.error, "debería contener el mensaje de error");
  assert.match(dashboardResult.error, /puerto ocupado/, "error debería mencionar la razón del fallo");
  assert.match(capturedOutput, /No se pudo lanzar el dashboard/, "output debería informar del error");
  assert.match(capturedOutput, /La instalación se completó exitosamente/, "output debería confirmar que instalación sigue siendo exitosa");
  assert.match(capturedOutput, /nilo dashboard/, "output debería incluir comando de relanzamiento");

  // Verify harness is still properly installed after dashboard error
  const { doctor } = await import("#validation/doctor");
  const report = await doctor(root);
  assert.equal(report.ok, true, "doctor debería reportar salud después del error del dashboard");

  // Verify project config is still intact
  const config = JSON.parse(await readFile(join(root, ".Nilo", "config.json"), "utf8"));
  assert.equal(config.project.name, "Error Test", "configuración del proyecto debería estar intacta");
});

// `init` y `upgrade` clasifican igual qué es gestionado: la misma lista de
// vistas derivadas y los mismos adapters de raiz. Antes, `init` fijaba el hash
// de `.Nilo/work/index.json` (deriva en cuanto el arbol se regeneraba) y no
// el de `AGENTS.md`/`CLAUDE.md`, que `upgrade` si gestionaba.
const hashChecked = (manifest) => manifest.managed
  .filter((entry) => entry.kind !== "documentation" && entry.kind !== "runtime-state")
  .map((entry) => `${entry.path} ${entry.kind}`).sort();

test("init no gestiona las vistas derivadas y regenerar el arbol no deja deriva", async (t) => {
  const { root, cleanup } = await fixture();
  t.after(cleanup);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Derived" }));
  const manifest = JSON.parse(await readFile(join(root, ".Nilo", "manifest.json"), "utf8"));
  const paths = manifest.managed.map((entry) => entry.path);
  for (const derived of DERIVED_VIEW_PATHS) assert.equal(paths.includes(derived), false, derived);
  assert.ok(paths.includes("AGENTS.md") && paths.includes("CLAUDE.md"));
  await addAuthorizedWorkItem({ project: root, id: "UNIT-ONE", goal: "Implementar una unit que regenera el arbol", risk: "low",
    readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["Funciona"], tests: ["node --test"] });
  const report = await validateProject(root);
  assert.deepEqual(report.warnings.filter((warning) => warning.startsWith("managed modified")), []);
});

test("init y upgrade producen la misma clasificacion de lo gestionado", async (t) => {
  const { root, cleanup } = await fixture();
  t.after(cleanup);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Same classification" }));
  const installed = hashChecked(JSON.parse(await readFile(join(root, ".Nilo", "manifest.json"), "utf8")));
  await applyUpgrade({ project: root, apply: true });
  const upgraded = hashChecked(JSON.parse(await readFile(join(root, ".Nilo", "manifest.json"), "utf8")));
  assert.deepEqual(upgraded, installed);
  assert.deepEqual((await validateProject(root)).warnings.filter((warning) => warning.startsWith("managed")), []);
});
