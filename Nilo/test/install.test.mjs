import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile, access } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildInstallPlan, applyInstallPlan } from "#install/install";
import { doctor } from "#validation/doctor";
import { createFileSafely } from "#core/files";
import { uninstallGenerated } from "#install/uninstall";
import { DERIVED_VIEW_PATHS, exists, resolveInstallTarget } from "#core/paths";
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

test("doctor no acredita el adaptador de Nilo por un AGENTS.md ajeno", async (t) => {
  const { root, cleanup } = await fixture("foreign-instructions");
  t.after(cleanup);
  await applyInstallPlan(await buildInstallPlan({ project: root }));
  await writeFile(join(root, "AGENTS.md"), "Instrucciones de otro proyecto.\n", "utf8");
  const check = (await doctor(root)).checks.find((entry) => entry.id === "agents");
  assert.notEqual(check.status, "PASS", "un archivo ajeno no demuestra que Codex descubra Nilo");
  assert.match(check.detail, /difiere.*no verificadas/i);
});

test("doctor distingue adaptador instalado, ausente y manifiesto ilegible sin afirmar carga por el host", async (t) => {
  const { root, cleanup } = await fixture("adapter-diagnostic");
  t.after(cleanup);
  await applyInstallPlan(await buildInstallPlan({ project: root }));
  const check = async () => (await doctor(root)).checks.find((entry) => entry.id === "agents");
  assert.match((await check()).detail, /instalado.*no verificada/i);
  await rm(join(root, "AGENTS.md"));
  assert.match((await check()).detail, /ausente/i);
  await writeFile(join(root, "AGENTS.md"), "ajeno");
  await writeFile(join(root, ".Nilo", "manifest.json"), "{");
  assert.match((await check()).detail, /manifiesto.*no verific/i);
});

test("doctor señala AGENTS.override.md que puede desplazar el adaptador raíz en Codex", async (t) => {
  const { root, cleanup } = await fixture("override");
  t.after(cleanup);
  await applyInstallPlan(await buildInstallPlan({ project: root }));
  await writeFile(join(root, "AGENTS.override.md"), "Instrucciones propias.\n");
  const check = (await doctor(root)).checks.find((entry) => entry.id === "agents");
  assert.match(check.detail, /AGENTS\.override\.md.*Codex/i);
});

test("init y upgrade conservan activas instrucciones ajenas y no duplican su adaptador", async (t) => {
  const { root, cleanup } = await fixture("active-instructions");
  t.after(cleanup);
  const foreign = "# Reglas propias\nNo modificar contratos externos.\n";
  const claude = "# Instrucciones de Claude\nConservar decisiones.\n";
  await writeFile(join(root, "AGENTS.md"), foreign);
  await writeFile(join(root, "CLAUDE.md"), claude);
  await applyInstallPlan(await buildInstallPlan({ project: root }));
  const check = async () => {
    const agents = await readFile(join(root, "AGENTS.md"), "utf8");
    const content = await readFile(join(root, "CLAUDE.md"), "utf8");
    assert.ok(agents.includes(foreign));
    assert.ok(content.includes(claude));
    assert.equal((agents.match(/Nilo abre tu sesión al arrancar/g) ?? []).length, 1);
    assert.equal((content.match(/@AGENTS\.md/g) ?? []).length, 1);
  };
  await check();
  assert.match((await doctor(root)).checks.find((entry) => entry.id === "agents").detail, /instrucciones ajenas.*conflicto/i);
  const ignore = await readFile(join(root, ".gitignore"), "utf8");
  assert.doesNotMatch(ignore, /^\/AGENTS\.md$/m, "no oculta instrucciones ajenas a Git");
  assert.doesNotMatch(ignore, /^\/CLAUDE\.md$/m, "no oculta instrucciones ajenas a Git");
  await applyInstallPlan(await buildInstallPlan({ project: root }));
  await check();
  await applyUpgrade({ project: root, apply: true });
  await check();
});

test("init rechaza marcadores ambiguos o un adaptador legado modificado sin sobrescribirlos", async (t) => {
  const { root, cleanup } = await fixture("ambiguous-instructions");
  t.after(cleanup);
  await applyInstallPlan(await buildInstallPlan({ project: root }));
  const path = join(root, "AGENTS.md");
  const changed = (await readFile(path, "utf8")) + "\nRegla propia.\n";
  await writeFile(path, changed);
  await assert.rejects(buildInstallPlan({ project: root }), /gestionado fue modificado/);
  assert.equal(await readFile(path, "utf8"), changed);
  const ambiguous = "<!-- NILO:START -->\npropio\n";
  await writeFile(path, ambiguous);
  await assert.rejects(buildInstallPlan({ project: root }), /Marcadores Nilo ambiguos/);
  assert.equal(await readFile(path, "utf8"), ambiguous);
});

test("init no pisa instrucciones que cambian después de crear el plan", async (t) => {
  const { root, cleanup } = await fixture("concurrent-instructions");
  t.after(cleanup);
  const path = join(root, "AGENTS.md");
  await writeFile(path, "Primera regla.\n");
  const plan = await buildInstallPlan({ project: root });
  await writeFile(path, "Regla nueva.\n");
  await assert.rejects(applyInstallPlan(plan), /AGENTS\.md.*cambi/);
  assert.equal(await readFile(path, "utf8"), "Regla nueva.\n");
});

test("los marcadores sólo autorizan sustituir el bloque que acredita el manifiesto", async (t) => {
  const { root, cleanup } = await fixture("unowned-markers");
  t.after(cleanup);
  const path = join(root, "AGENTS.md");
  const foreign = "<!-- NILO:START -->\nRegla ajena.\n<!-- NILO:END -->\n";
  await writeFile(path, foreign);
  await assert.rejects(buildInstallPlan({ project: root }), /bloque.*no verific/i);
  assert.equal(await readFile(path, "utf8"), foreign);
});

test("upgrade preserva cambios fuera del bloque y rechaza cambios dentro", async (t) => {
  const { root, cleanup } = await fixture("block-integrity");
  t.after(cleanup);
  const path = join(root, "AGENTS.md");
  await writeFile(path, "Regla original.\n");
  await applyInstallPlan(await buildInstallPlan({ project: root }));
  const original = await readFile(path, "utf8");
  await writeFile(path, original.replace("Regla original.", "Regla actualizada."));
  assert.doesNotMatch((await validateProject(root)).warnings.join("\n"), /managed modified: AGENTS\.md/);
  assert.match((await doctor(root)).checks.find((entry) => entry.id === "agents").detail, /adaptador instalado/);
  await applyUpgrade({ project: root, apply: true });
  const updated = await readFile(path, "utf8");
  assert.match(updated, /Regla actualizada/);
  const modified = updated.replace("Nilo abre tu sesión", "Nilo nunca abre tu sesión");
  await writeFile(path, modified);
  assert.match((await validateProject(root)).warnings.join("\n"), /managed modified: AGENTS\.md/);
  assert.match((await doctor(root)).checks.find((entry) => entry.id === "agents").detail, /difiere/);
  await assert.rejects(applyUpgrade({ project: root, apply: true }), /bloque.*no verific/i);
  assert.equal(await readFile(path, "utf8"), modified);
});

test("uninstall conserva archivos de instrucciones mixtos aunque coincidan con el manifiesto", async (t) => {
  const { root, cleanup } = await fixture("mixed-uninstall");
  t.after(cleanup);
  const path = join(root, "AGENTS.md");
  await writeFile(path, "Reglas del propietario.\n");
  await applyInstallPlan(await buildInstallPlan({ project: root }));
  await uninstallGenerated({ project: root, apply: true });
  const after = await readFile(path, "utf8");
  assert.ok(after.includes("Reglas del propietario.\n"));
  assert.doesNotMatch(after, /NILO:START|Nilo abre tu sesión/);
});

test("uninstall quita sólo el bloque verificado aunque el propietario haya cambiado su contenido externo", async (t) => {
  const { root, cleanup } = await fixture("changed-mixed-uninstall");
  t.after(cleanup);
  const path = join(root, "AGENTS.md");
  await writeFile(path, "Regla original.\n");
  await applyInstallPlan(await buildInstallPlan({ project: root }));
  const content = await readFile(path, "utf8");
  await writeFile(path, content.replace("Regla original", "Regla actualizada"));
  await uninstallGenerated({ project: root, apply: true });
  const remaining = await readFile(path, "utf8");
  assert.match(remaining, /Regla actualizada/);
  assert.doesNotMatch(remaining, /NILO:START/);
});

test("un archivo ajeno idéntico al adaptador no se ignora ni se elimina", async (t) => {
  const { root, cleanup } = await fixture("identical-foreign-instructions");
  t.after(cleanup);
  const path = join(root, "CLAUDE.md");
  await writeFile(path, "@AGENTS.md\n");
  await applyInstallPlan(await buildInstallPlan({ project: root }));
  await applyInstallPlan(await buildInstallPlan({ project: root }));
  await applyUpgrade({ project: root, apply: true });
  assert.doesNotMatch(await readFile(join(root, ".gitignore"), "utf8"), /^\/CLAUDE\.md$/m);
  await uninstallGenerated({ project: root, apply: true });
  assert.equal(await readFile(path, "utf8"), "@AGENTS.md\n");
});

test("monta harness sin sembrar documentación humana vacía", async (t) => {
  const { root, cleanup } = await fixture();
  t.after(cleanup);
  const plan = await buildInstallPlan({ project: root, name: "Example" });
  const result = await applyInstallPlan(plan);
  assert.ok(result.created.includes(".Nilo/config.json"));
  assert.ok(result.created.includes(".Nilo/ownership.json"));
  assert.ok(result.created.includes(".Nilo/UPGRADES.md"));
  assert.ok(result.created.includes(".Nilo/prompts/hack.md"));
  assert.ok(result.created.includes(".Nilo/schema/work-item.schema.json"));
  assert.ok(result.created.includes(".Nilo/schema/code-unit.schema.json"));
  assert.ok(result.created.includes(".Nilo/schema/finding-verification.schema.json"));
  // Un solo modo (U1, 16.0.0): sin localizador de conocimiento ni modo en el config.
  assert.ok(!result.created.some((path) => path.startsWith(".Nilo/knowledge/") || path === ".Nilo/schema/knowledge.schema.json"));
  assert.equal(JSON.parse(await readFile(join(root, ".Nilo", "config.json"), "utf8")).knowledge, undefined);
  assert.ok(result.replaced.includes("CLAUDE.md"));
  assert.ok(result.replaced.includes("AGENTS.md"));
  assert.equal(await readFile(join(root, "CLAUDE.md"), "utf8"), "@AGENTS.md\n");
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

// 13.0.0 (R6): sin catálogo de conocimiento, las instrucciones que init reemplaza se guardan byte a byte en
// .Nilo/runtime/replaced-instructions/, y la memoria del proveedor se queda donde está, sin copiarse.
test("guarda byte a byte las instrucciones que reemplaza y no toca la memoria del proveedor", async (t) => {
  const { root, cleanup } = await fixture("knowledge-preservation");
  t.after(cleanup);
  const agents = "La API usa colas para trabajos lentos.\n";
  const claude = "Decisión: no desplegar viernes.\r\n";
  await writeFile(join(root, "AGENTS.md"), agents, "utf8");
  await writeFile(join(root, "CLAUDE.md"), claude, "utf8");
  await mkdir(join(root, ".claude", "nested", "memory"), { recursive: true });
  await writeFile(join(root, ".claude", "nested", "memory", "architecture.md"), "El servicio de pagos es aislado.\n", "utf8");

  const result = await applyInstallPlan(await buildInstallPlan({ project: root }));
  assert.deepEqual(result.preservedInstructions.map((entry) => entry.path).sort(), ["AGENTS.md", "CLAUDE.md"]);
  for (const [path, content] of [["AGENTS.md", agents], ["CLAUDE.md", claude]]) {
    const entry = result.preservedInstructions.find((value) => value.path === path);
    assert.match(entry.preserved_at, new RegExp(`^\\.Nilo/runtime/replaced-instructions/[0-9a-f]{12}-${path.replace(".", "\\.")}$`));
    assert.equal(await readFile(join(root, entry.preserved_at), "utf8"), content, `${path} se guarda tal cual`);
  }
  assert.match(await readFile(join(root, "AGENTS.md"), "utf8"), /Nilo abre tu sesión al arrancar/);
  assert.ok((await readFile(join(root, "CLAUDE.md"), "utf8")).startsWith(claude));
  assert.match(await readFile(join(root, "CLAUDE.md"), "utf8"), /@AGENTS\.md/);
  assert.equal(await readFile(join(root, ".claude", "nested", "memory", "architecture.md"), "utf8"), "El servicio de pagos es aislado.\n");
  assert.equal(await exists(join(root, ".Nilo", "knowledge", "project", "catalog.json")), false, "no hay catálogo");
  const gitignore = await readFile(join(root, ".gitignore"), "utf8");
  assert.match(gitignore, /^\/\.Nilo\/$/m);
  assert.doesNotMatch(gitignore, /^\/AGENTS\.md$/m);
  assert.doesNotMatch(gitignore, /^\/CLAUDE\.md$/m);
  // Las instrucciones ya son las de Nilo: un segundo init no guarda nada.
  assert.deepEqual((await applyInstallPlan(await buildInstallPlan({ project: root }))).preservedInstructions, []);
});

// I2 (17.0.0): la memoria nativa es la memoria del proyecto; ninguna instrucción instalada la veta.
// UPGRADES.md no es instrucción sino historia: cada sección nueva deja atrás lo que dicen las de abajo.
test("ni el config ni las instrucciones instaladas prohíben la memoria del proveedor", async (t) => {
  const { root, cleanup } = await fixture("memoria-nativa");
  t.after(cleanup);
  const result = await applyInstallPlan(await buildInstallPlan({ project: root }));
  const config = await readFile(join(root, ".Nilo", "config.json"), "utf8");
  assert.doesNotMatch(config, /memory_policy|harness-only|external_provider_memory/);
  const instructions = [...result.created, ...result.replaced]
    .filter((path) => path === "AGENTS.md" || /^\.Nilo\/(?:prompts|guides)\/.+\.md$/.test(path));
  assert.ok(instructions.includes("AGENTS.md") && instructions.some((path) => path.startsWith(".Nilo/prompts/"))
    && instructions.some((path) => path.startsWith(".Nilo/guides/")));
  for (const path of instructions) {
    assert.doesNotMatch(await readFile(join(root, path), "utf8"), /memorias? (?:privadas|paralelas)|ni memorias|memorias?[^.\n]*prohibid/i, path);
  }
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
    JSON.stringify({ project: { name: "Unsafe" }, paths: { docs: "../../outside" } }),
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
  // end-to-end ni es la suite de un candidato: la auditoría no la corre por riesgo.
  assert.deepEqual(config.quality.validations,
    [{ id: "harness-install", category: "harness", scope: "harness-install", command: "node --test test/install.test.mjs" }]);
});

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
