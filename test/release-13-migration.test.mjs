import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { applyUpgrade, rollbackUpgrade } from "#install/migrations";
import { validateProject } from "#validation/validate";
import { exists } from "#core/paths";

/**
 * M1 (13.0.0): upgrade archiva byte a byte el estado de lo retirado en
 * `.Nilo/runtime/legacy-13/`, con el `config.json` de antes, y deja el config en
 * su forma de 13.0.0. Un proyecto en Docker vuelve al host y el informe lo dice.
 */

/** El estado que un proyecto 12.2.1 podía tener de cada subsistema que 13.0.0 retira. */
const ESTADO = Object.freeze({
  ".Nilo/storage/index/records.json": "{\"records\":[{\"id\":\"SIG-1\"}]}\n",
  ".Nilo/storage/records/SIG-1.json": "{\"summary\":\"una señal\"}\n",
  ".Nilo/connectors/catalog.json": "{\"entries\":[{\"id\":\"logs\"}]}\n",
  ".Nilo/capabilities/catalog.json": "{\"entries\":[]}\n",
  ".Nilo/capabilities/policy.json": "{\"owner_approval_required\":true}\n",
  ".Nilo/runtime/capabilities/installations/ui-review.json": "{}\n",
  ".Nilo/runtime/telemetry/U-001.json": "{\"events\":[]}\n",
  ".Nilo/runtime/usage/activity.json": "{\"events\":[]}\n",
  ".Nilo/runtime/context/CONTEXT.md": "# Contexto efectivo\n",
  ".Nilo/runtime/knowledge-proposals/p-1/proposal.json": "{}\n",
  ".Nilo/knowledge/project/catalog.json": "{\"entries\":[{\"id\":\"deploy\"}]}\n",
  ".Nilo/knowledge/imports/install-claude/manifest.json": "{}\n",
  ".Nilo/knowledge/facts.json": "{\"facts\":[{\"key\":\"service.port\"}]}\n",
  ".Nilo/knowledge/README.md": "# Harness Knowledge Registry\n",
  ".Nilo/context.lock.json": "{\"context_sha256\":\"x\"}\n",
});
/** Lo que el producto instalaba para esos subsistemas: se retira sin archivar. */
const DEL_PRODUCTO = Object.freeze([".Nilo/schema/quality-plan.schema.json", ".Nilo/schema/skill-catalog.schema.json",
  ".Nilo/guides/certification.md", ".Nilo/guides/provisioning.md"]);

/** Un proyecto como lo dejaba 12.2.1: el config 2.1.0 con sus secciones, Docker activo y el estado de cada subsistema. */
async function proyecto12(t) {
  const root = await mkdtemp(join(tmpdir(), "nilo-release-13-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Proyecto 12", scm: "none" }));
  const configPath = join(root, ".Nilo", "config.json");
  const actual = JSON.parse(await readFile(configPath, "utf8"));
  const legacy = { ...actual, schema_version: "2.1.0",
    paths: { ...actual.paths, storage: ".Nilo/storage", connectors: ".Nilo/connectors" },
    knowledge: { ...actual.knowledge, memory_policy: "harness-only", external_provider_memory: "forbidden",
      facts: { registry: ".Nilo/knowledge/facts.json", replacement: "atomic-versioned" } },
    agent_runtime: { ...actual.agent_runtime, skill_decision_required: true, autonomy: { enabled: true, presence_minutes: 15 } },
    skills: { canonical_authority: "harness-only", installation_approval: "owner-required" },
    signal_storage: { authority: "harness-only", local_path: ".Nilo/storage" },
    observability: { logs: { discovery: "local-config-and-registered-connectors", sources: [] }, usage: { imports: "explicit-local-files-only" } },
    connectors: { authority: "harness-only", unknown: "blocked", drift: "blocked" },
    execution: { ...actual.execution, isolation: "docker",
      runners: { docker: { executable: "docker", image: `nilo@sha256:${"a".repeat(64)}`, extra_mounts: [{ host_path: "../otro", read_only: true }] } } },
    quality: { validations: [{ id: "suite", category: "unit", scope: ".", command: "node --version", estimated_cost_class: "low",
      depends_on: ["build"], coverage: { receipt: "coverage.json", requires: { lines: 80 } } },
    { id: "build", category: "build", scope: ".", cwd: ".", command: "node --version" }],
      scheduler: { max_concurrency: 4 }, evidence: { environment_allowlist: [] }, commands: { low: [] } } };
  const legacyBytes = `${JSON.stringify(legacy, null, 2)}\n`;
  await writeFile(configPath, legacyBytes, "utf8");
  for (const [path, content] of [...Object.entries(ESTADO), ...DEL_PRODUCTO.map((path) => [path, "{}\n"])]) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content, "utf8");
  }
  const manifestPath = join(root, ".Nilo", "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.product = { name: manifest.product.name, version: "12.2.1" }; // como lo escribía 12.x: sin línea
  manifest.managed.push({ path: ".Nilo/schema/quality-plan.schema.json", sha256: "x", kind: "harness" });
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return { root, configPath, legacyBytes };
}

test("upgrade a 13.0.0 archiva byte a byte el estado de lo retirado, deja el config de 13.0.0 y dice que Docker vuelve al host", async (t) => {
  const { root, configPath, legacyBytes } = await proyecto12(t);
  const preview = await applyUpgrade({ project: root });
  assert.equal(preview.applied, false);
  assert.deepEqual([...preview.legacy_13.project].sort(), [...Object.keys(ESTADO), ".Nilo/config.json"].sort());
  assert.deepEqual([preview.isolation.from, preview.isolation.to], ["docker", "host"]);
  assert.match(preview.isolation.detail, /legacy-13\/config\.json/);
  assert.deepEqual(preview.validations_trimmed, [{ id: "suite", fields: ["coverage", "depends_on", "estimated_cost_class"] }]);
  assert.equal(await readFile(configPath, "utf8"), legacyBytes, "la preview no escribe");
  assert.ok(await exists(join(root, ".Nilo", "storage")));

  const applied = await applyUpgrade({ project: root, apply: true });
  for (const [path, content] of Object.entries(ESTADO)) {
    assert.equal(await exists(join(root, path)), false, `${path} sale de su sitio`);
    assert.equal(await readFile(join(root, ".Nilo", "runtime", "legacy-13", path.replace(/^\.Nilo\//, "")), "utf8"), content, `${path} se archiva tal cual`);
  }
  for (const directory of [".Nilo/storage", ".Nilo/connectors", ".Nilo/capabilities", ".Nilo/knowledge/project", ".Nilo/runtime/telemetry"]) {
    assert.equal(await exists(join(root, directory)), false, `${directory} no queda vacío en pie`);
  }
  assert.equal(await readFile(join(root, ".Nilo", "runtime", "legacy-13", "config.json"), "utf8"), legacyBytes, "el config de antes, byte a byte");
  for (const path of DEL_PRODUCTO) assert.equal(await exists(join(root, path)), false, `${path} se retira`);
  const manifest = JSON.parse(await readFile(join(root, ".Nilo", "manifest.json"), "utf8"));
  assert.equal(manifest.managed.some((entry) => DEL_PRODUCTO.includes(entry.path)), false, "el manifest no gestiona lo retirado");

  const config = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(config.schema_version, "3.0.0");
  for (const section of ["skills", "signal_storage", "observability", "connectors"]) assert.equal(section in config, false, section);
  assert.deepEqual(Object.keys(config.execution).filter((key) => ["isolation", "runners"].includes(key)), []);
  assert.deepEqual(config.paths.storage ?? config.paths.connectors, undefined);
  assert.equal(config.knowledge, undefined, "sin modo desde 16.0.0 (U1)");
  assert.deepEqual(config.agent_runtime.autonomy, { enabled: true, presence_minutes: 15 }, "la autonomía es del proyecto y se conserva");
  assert.equal("skill_decision_required" in config.agent_runtime, false);
  assert.deepEqual(config.quality, { validations: [{ id: "suite", category: "unit", scope: ".", command: "node --version" },
    { id: "build", category: "build", scope: ".", command: "node --version", cwd: "." }] });
  const report = await validateProject(root);
  assert.equal(report.ok, true, report.errors.join("\n"));

  assert.equal((await applyUpgrade({ project: root })).idempotent, true, "un segundo upgrade no archiva ni cambia nada");
  await rollbackUpgrade({ project: root, backup: applied.backup, apply: true });
  assert.equal(await readFile(configPath, "utf8"), legacyBytes);
  for (const [path, content] of Object.entries(ESTADO)) assert.equal(await readFile(join(root, path), "utf8"), content, `${path} vuelve con el rollback`);
});

test("validate rechaza un config anterior a 13.0.0 y dice cómo subirlo", async (t) => {
  const { root } = await proyecto12(t);
  const report = await validateProject(root);
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((error) => /^config-version: 2\.1\.0 no es 3\.0\.0; súbelo con nilo upgrade --apply$/.test(error)), report.errors.join("\n"));
});

// M2 (13.0.0): las conversiones de 8.x, 9.x y 10.x salen; un proyecto anterior a 11.0.0 sube primero a 12.x.
test("upgrade rechaza un proyecto anterior a 11.0.0, sin escribir nada, y nombra la versión intermedia", async (t) => {
  const { root, configPath, legacyBytes } = await proyecto12(t);
  const manifestPath = join(root, ".Nilo", "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  for (const version of ["8.1.0", "9.0.0", "10.1.0", undefined]) {
    await writeFile(manifestPath, `${JSON.stringify({ ...manifest, product: { name: manifest.product.name, version } }, null, 2)}\n`, "utf8");
    await assert.rejects(applyUpgrade({ project: root, apply: true }), (error) => {
      assert.match(error.message, new RegExp(`^UPGRADE-FROM-TOO-OLD: el proyecto está en ${version ? `una versión de la numeración anterior \\(${version}\\)` : "una versión sin número"} .*sólo sube desde una versión de la numeración anterior \\(11\.0\.0\\)`));
      assert.match(error.message, /tarball de la numeración anterior \(12\.x\) .*upgrade --apply/);
      return true;
    }, String(version));
    assert.equal(await readFile(configPath, "utf8"), legacyBytes, `${version}: nada se escribe`);
  }
  await writeFile(manifestPath, `${JSON.stringify({ ...manifest, product: { name: manifest.product.name, version: "11.0.0" } }, null, 2)}\n`, "utf8");
  assert.equal((await applyUpgrade({ project: root })).applied, false, "desde 11.0.0 sí");
});
