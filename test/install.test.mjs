import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile, access } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildInstallPlan, applyInstallPlan } from "../src/install.mjs";
import { doctor } from "../src/doctor.mjs";
import { documentationProfiles } from "../src/catalog.mjs";
import { createFileSafely } from "../src/files.mjs";
import { uninstallGenerated } from "../src/uninstall.mjs";
import { VERSION } from "../src/version.mjs";
import packageJson from "../package.json" with { type: "json" };

async function fixture(name = "project with spaces") {
  const parent = await mkdtemp(join(tmpdir(), "project-harness-"));
  const root = join(parent, name);
  await mkdir(root);
  return { root, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

test("monta harness y documentacion estandar en un proyecto vacio", async (t) => {
  const { root, cleanup } = await fixture();
  t.after(cleanup);
  const plan = await buildInstallPlan({ project: root, name: "Example" });
  const result = await applyInstallPlan(plan);
  assert.ok(result.created.includes(".harness/docs/ARCHITECTURE.md"));
  assert.ok(result.created.includes(".harness/docs/adr/README.md"));
  assert.ok(result.created.includes(".harness/config.json"));
  assert.ok(result.created.includes(".harness/ownership.json"));
  assert.ok(result.created.includes(".harness/UPGRADES.md"));
  assert.ok(result.created.includes(".harness/prompts/security-adversary.md"));
  assert.ok(result.created.includes(".harness/profiles/claude/security-adversary.md"));
  assert.ok(result.created.includes(".harness/profiles/codex/security-adversary.md"));
  assert.ok(result.created.includes(".harness/schema/quality-plan.schema.json"));
  assert.ok(result.created.includes(".harness/schema/work-item.schema.json"));
  assert.ok(result.created.includes(".harness/schema/consumer-status.schema.json"));
  assert.ok(result.created.includes(".harness/schema/code-unit.schema.json"));
  assert.ok(result.created.includes(".harness/schema/validation-justification.schema.json"));
  assert.ok(result.created.includes(".harness/schema/telemetry.schema.json"));
  assert.ok(result.created.includes(".harness/schema/knowledge.schema.json"));
  assert.ok(result.created.includes(".harness/schema/knowledge-catalog.schema.json"));
  assert.ok(result.created.includes(".harness/schema/finding-verification.schema.json"));
  assert.ok(result.created.includes(".harness/knowledge/config.json"));
  assert.ok(result.created.includes(".harness/docs/UPGRADE-2.0.1-EXECUTION-ROLLBACK-STORAGE.md"));
  assert.ok(result.created.includes("CLAUDE.md"));
  const config = JSON.parse(await readFile(join(root, ".harness", "config.json"), "utf8"));
  const workItemSchema = JSON.parse(await readFile(join(root, ".harness", "schema", "work-item.schema.json"), "utf8"));
  assert.deepEqual(workItemSchema.properties.kind.enum, ["general", "code"]);
  assert.equal(workItemSchema.properties.code_unit.$ref, "./code-unit.schema.json");
  assert.deepEqual(workItemSchema.allOf[0].then.required, ["code_unit"]);
  const codeUnitSchema = JSON.parse(await readFile(join(root, ".harness", "schema", "code-unit.schema.json"), "utf8"));
  assert.equal(codeUnitSchema.$id, "https://project-harness.dev/schema/code-unit-1.0.0.json");
  const consumerStatusSchema = JSON.parse(await readFile(join(root, ".harness", "schema", "consumer-status.schema.json"), "utf8"));
  assert.equal(consumerStatusSchema.$id, "https://project-harness.dev/schema/consumer-status-1.0.0.json");
  assert.deepEqual(codeUnitSchema.required, ["id", "title", "objective", "scope", "contract", "implementation_guidance", "acceptance"]);
  // Un proyecto cualquiera no recibe el auto-test del Harness: su comando no
  // existiría allí y la selección del plan es por categoría, no por scope.
  assert.deepEqual(config.quality.validations, []);
  assert.deepEqual(config.execution.classes.release, { candidate_binding: "exact", publication: "owner-approval-required", operations: ["git-tag", "git-push-tag", "github-release"] });
  assert.match(await readFile(join(root, ".harness", "docs", "PROJECT.md"), "utf8"), /Example/);
  assert.equal((await doctor(root)).ok, true);
  assert.equal(
    result.created.filter((path) => path.startsWith(".harness/docs/")).length,
    documentationProfiles.standard.length + 1,
  );
  for (const document of documentationProfiles.standard) {
    const source = await readFile(join(root, ".harness", "docs", document), "utf8");
    assert.match(source, /DOC-ID:/, document);
    assert.match(source, /## Navegacion/, document);
    assert.match(source, /rg -n/, document);
  }
  const index = await readFile(join(root, ".harness", "docs", "README.md"), "utf8");
  for (const document of documentationProfiles.standard) {
    assert.ok(index.includes(document), `${document} debe aparecer en el indice`);
  }
});

test("preserva byte a byte documentos existentes", async (t) => {
  const { root, cleanup } = await fixture("brownfield");
  t.after(cleanup);
  await mkdir(join(root, "docs"));
  await writeFile(join(root, "docs", "ARCHITECTURE.md"), "ARQUITECTURA EXISTENTE\n", "utf8");
  const plan = await buildInstallPlan({ project: root });
  const result = await applyInstallPlan(plan);
  assert.ok(result.created.includes(".harness/docs/ARCHITECTURE.md"));
  assert.equal(await readFile(join(root, "docs", "ARCHITECTURE.md"), "utf8"), "ARQUITECTURA EXISTENTE\n");
  const config = JSON.parse(await readFile(join(root, ".harness", "config.json"), "utf8"));
  assert.equal(config.paths.docs, ".harness/docs");
  assert.match(await readFile(join(root, "AGENTS.md"), "utf8"), /\.harness\/docs\/STATUS\.md/);
});

test("dry-run no escribe ningun archivo", async (t) => {
  const { root, cleanup } = await fixture("dry-run");
  t.after(cleanup);
  const plan = await buildInstallPlan({ project: root });
  const result = await applyInstallPlan(plan, { dryRun: true });
  assert.ok(result.created.length > 0);
  await assert.rejects(access(join(root, "docs", "README.md")));
  await assert.rejects(access(join(root, ".harness", "config.json")));
});

test("segundo montaje es idempotente", async (t) => {
  const { root, cleanup } = await fixture("idempotent");
  t.after(cleanup);
  const first = await buildInstallPlan({ project: root });
  await applyInstallPlan(first);
  const second = await buildInstallPlan({ project: root });
  const result = await applyInstallPlan(second);
  assert.equal(result.created.length, 0);
  assert.equal(result.preserved.length, second.actions.length);
});

test("docs-only reconstruye un documento faltante sin tocar el harness", async (t) => {
  const { root, cleanup } = await fixture("docs-only");
  t.after(cleanup);
  const plan = await buildInstallPlan({ project: root, docsOnly: true, docsProfile: "minimal" });
  const result = await applyInstallPlan(plan);
  assert.ok(result.created.includes(".harness/docs/STATUS.md"));
  await assert.rejects(access(join(root, ".harness", "config.json")));
});

test("una carpeta docs preexistente nunca recibe archivos del harness", async (t) => {
  const { root, cleanup } = await fixture("existing-docs");
  t.after(cleanup);
  await mkdir(join(root, "docs"));
  await writeFile(join(root, "docs", "README.md"), "INDICE PROPIO\n", "utf8");
  const plan = await buildInstallPlan({ project: root, name: "Existing" });
  await applyInstallPlan(plan);
  assert.equal(await readFile(join(root, "docs", "README.md"), "utf8"), "INDICE PROPIO\n");
  await assert.rejects(access(join(root, "docs", "STATUS.md")));
  assert.match(await readFile(join(root, ".harness", "docs", "STATUS.md"), "utf8"), /DOC-STATUS/);
});

test("la ruta documental configurada no puede salir del proyecto", async (t) => {
  const { root, cleanup } = await fixture("unsafe-config");
  t.after(cleanup);
  await mkdir(join(root, ".harness"));
  await writeFile(
    join(root, ".harness", "config.json"),
    JSON.stringify({ project: { name: "Unsafe" }, paths: { docs: "../../outside" }, documentation: { profile: "standard" } }),
    "utf8",
  );
  await assert.rejects(buildInstallPlan({ project: root }), /sale del proyecto/);
});

test("creacion concurrente deja exactamente un ganador y nunca sobrescribe", async (t) => {
  const { root, cleanup } = await fixture("concurrent");
  t.after(cleanup);
  const target = join(root, "docs", "STATUS.md");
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
  const projectDoc = join(root, ".harness", "docs", "PROJECT.md");
  await writeFile(projectDoc, "documento humano\n", "utf8");
  const preview = await uninstallGenerated({ project: root });
  assert.equal(preview.applied, false);
  assert.ok(preview.actions.some((entry) => entry.path === ".harness/docs/PROJECT.md" && entry.action === "preserve_modified"));
  assert.match(await readFile(projectDoc, "utf8"), /documento humano/);
  const result = await uninstallGenerated({ project: root, apply: true });
  assert.ok(result.preserved.includes(".harness/docs/PROJECT.md"));
  assert.match(await readFile(projectDoc, "utf8"), /documento humano/);
});

test("package, CLI y manifest comparten una sola version", async (t) => {
  const { root, cleanup } = await fixture("version");
  t.after(cleanup);
  await applyInstallPlan(await buildInstallPlan({ project: root }));
  const manifest = JSON.parse(await readFile(join(root, ".harness", "manifest.json"), "utf8"));
  assert.equal(packageJson.version, VERSION);
  assert.equal(manifest.product.version, VERSION);
});

test("el auto-test del Harness sólo se siembra en el repositorio del propio Harness", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "project-harness-selftest-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  // Un fichero suelto con ese nombre no basta: un proyecto cualquiera puede
  // tener su propio test/install.test.mjs y no por eso es el producto.
  const impostor = join(parent, "impostor");
  await mkdir(join(impostor, "test"), { recursive: true });
  await writeFile(join(impostor, "test", "install.test.mjs"), "// homonimo ajeno", "utf8");
  await applyInstallPlan(await buildInstallPlan({ project: impostor, name: "Impostor" }));
  assert.deepEqual(JSON.parse(await readFile(join(impostor, ".harness", "config.json"), "utf8")).quality.validations, []);

  const root = join(parent, "harness-like");
  await mkdir(join(root, "test"), { recursive: true });
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, "test", "install.test.mjs"), "// marcador del repositorio del Harness", "utf8");
  await writeFile(join(root, "src", "version.mjs"), "export const VERSION = \"0.0.0\";", "utf8");
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "portable-project-harness" }, null, 2), "utf8");
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Harness Like" }));
  const config = JSON.parse(await readFile(join(root, ".harness", "config.json"), "utf8"));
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
  assert.ok(result.created.includes(".harness/config.json"), "config.json debería existir");
  // Verify dashboard command is available and works with the project
  const { startDashboard } = await import("../src/dashboard.mjs");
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
  assert.ok(result.created.includes(".harness/config.json"));

  // Test launchDashboard with "no" response
  const { launchDashboard } = await import("../src/cli.mjs");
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
  assert.match(capturedOutput, /project-harness dashboard/, "output debería incluir comando de relanzamiento");

  // Verify harness is still installed and working
  const { buildConsumerStatus } = await import("../src/consumer-status.mjs");
  const status = await buildConsumerStatus(root);
  assert.ok(status, "consumer status debería estar disponible tras declinar");
  assert.equal(status.project.name, "Decline Test");
});

test("los errores del dashboard preservan el resultado de instalación exitosa", async (t) => {
  const { root, cleanup } = await fixture("dashboard-error");
  t.after(cleanup);
  // First install harness to have a valid project
  const installResult = await applyInstallPlan(await buildInstallPlan({ project: root, name: "Error Test" }));
  assert.ok(installResult.created.includes(".harness/config.json"), "proyecto debería estar instalado");

  // Test launchDashboard with a failing startDashboard mock
  const { launchDashboard } = await import("../src/cli.mjs");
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
  assert.match(capturedOutput, /project-harness dashboard/, "output debería incluir comando de relanzamiento");

  // Verify harness is still properly installed after dashboard error
  const { doctor } = await import("../src/doctor.mjs");
  const report = await doctor(root);
  assert.equal(report.ok, true, "doctor debería reportar salud después del error del dashboard");

  // Verify project config is still intact
  const config = JSON.parse(await readFile(join(root, ".harness", "config.json"), "utf8"));
  assert.equal(config.project.name, "Error Test", "configuración del proyecto debería estar intacta");
});
