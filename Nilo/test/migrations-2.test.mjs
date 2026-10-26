import { UNIT_SCHEMA_VERSION } from "#work/unit-fields";
import test from "node:test";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { applyUpgrade, rollbackUpgrade, verifyBackup, versionAtLeast } from "#install/migrations";
import { sha256 } from "#core/json";
import { addWorkItem, getWorkItem, listWorkItems } from "#work/work-items";
import { inspectInitiativesWorkspace, reconcileWorkTree, validateInitiativesWorkspace, verifyWorkTree, writeWorkPlan } from "#work/work-plan";
import { validateProject } from "#validation/validate";
import { exists, isDerivedView } from "#core/paths";
import { roleMatrixDoctor } from "#agents/agents";
import { createFinding, verifyFindings } from "#governance/findings";
import { addAuthorizedWorkItem, withoutJournal, writeAuthorizedWorkPlan } from "./support/planning.mjs";

async function installed(prefix) {
  const parent = await mkdtemp(join(tmpdir(), prefix));
  const root = parent;
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Migration Fixture", docsProfile: "minimal" }));
  return { parent, root, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

for (const version of ["1.5.0", "1.6.0", "1.7.0"]) {
  test(`migración ${version} tiene preview puro, backup verificable, rollback e idempotencia`, async (t) => {
    const data = await installed(`harness-migration-${version.replaceAll(".", "-")}-`); t.after(data.cleanup);
    const configPath = join(data.root, ".Nilo", "config.json");
    const legacy = JSON.parse(await readFile(configPath, "utf8"));
    legacy.schema_version = version; delete legacy.execution; delete legacy.connectors;
    const legacyBytes = `${JSON.stringify(legacy, null, 2)}\n`;
    await writeFile(configPath, legacyBytes);
    const preview = await applyUpgrade({ project: data.root });
    assert.equal(preview.applied, false);
    assert.equal(await readFile(configPath, "utf8"), legacyBytes);
    const applied = await applyUpgrade({ project: data.root, apply: true });
    assert.equal((await verifyBackup(applied.backup)).ok, true);
    assert.equal(JSON.parse(await readFile(configPath, "utf8")).schema_version, "3.0.0");
    assert.equal((await applyUpgrade({ project: data.root, apply: true })).idempotent, true);
    const rollbackPreview = await rollbackUpgrade({ project: data.root, backup: applied.backup });
    assert.equal(rollbackPreview.applied, false);
    await rollbackUpgrade({ project: data.root, backup: applied.backup, apply: true });
    assert.equal(await readFile(configPath, "utf8"), legacyBytes);
  });
}

test("upgrade archiva el localizador de conocimiento y saca knowledge del config (U1, 16.0.0)", async (t) => {
  const data = await installed("harness-migration-knowledge-"); t.after(data.cleanup);
  const configPath = join(data.root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  await writeFile(configPath, `${JSON.stringify({ ...config, knowledge: { mode: "standalone", discovery: "project-only" } }, null, 2)}\n`);
  const locator = `${JSON.stringify({ schema_version: "3.0.0", mode: "standalone", id: "fixture", ecosystem_root: ".", authority_root: ".", discovery: "project-only" }, null, 2)}\n`;
  await mkdir(join(data.root, ".Nilo", "knowledge"), { recursive: true });
  await writeFile(join(data.root, ".Nilo", "knowledge", "config.json"), locator);
  await writeFile(join(data.root, ".Nilo", "schema", "knowledge.schema.json"), "{}\n");
  const preview = await applyUpgrade({ project: data.root });
  assert.equal(preview.mode, "installation");
  const applied = await applyUpgrade({ project: data.root, apply: true });
  assert.equal((await verifyBackup(applied.backup)).ok, true);
  assert.equal(JSON.parse(await readFile(configPath, "utf8")).knowledge, undefined);
  assert.equal(await exists(join(data.root, ".Nilo", "knowledge", "config.json")), false);
  assert.equal(await readFile(join(data.root, ".Nilo", "runtime", "legacy-16", "knowledge", "config.json"), "utf8"), locator);
  assert.equal(await exists(join(data.root, ".Nilo", "schema", "knowledge.schema.json")), false);
  assert.equal((await applyUpgrade({ project: data.root })).idempotent, true);
});

test("upgrade instala el schema referenciado por work-item para code_unit", async (t) => {
  const data = await installed("harness-migration-code-unit-schema-"); t.after(data.cleanup);
  const schema = join(data.root, ".Nilo", "schema", "code-unit.schema.json");
  await unlink(schema);
  const configPath = join(data.root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8")); config.schema_version = "2.0.2";
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
  const preview = await applyUpgrade({ project: data.root });
  assert.ok(preview.actions.some((entry) => entry.path === ".Nilo/schema/code-unit.schema.json" && entry.action === "create"));
  await applyUpgrade({ project: data.root, apply: true });
  assert.equal(JSON.parse(await readFile(schema, "utf8")).$id, "urn:nilo:schema:code-unit-1.0.0");
});

test("backup alterado se rechaza antes de restaurar", async (t) => {
  const data = await installed("harness-migration-corrupt-"); t.after(data.cleanup);
  const configPath = join(data.root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8")); config.schema_version = "1.7.0";
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
  const applied = await applyUpgrade({ project: data.root, apply: true });
  const backupManifestPath = join(applied.backup, "backup-manifest.json");
  const manifest = JSON.parse(await readFile(backupManifestPath, "utf8"));
  const entry = manifest.entries.find((candidate) => candidate.existed && candidate.relative_path === ".Nilo/config.json");
  await writeFile(join(applied.backup, entry.backup_path), "corrupt\n");
  await assert.rejects(verifyBackup(applied.backup), /backup corrupto/);
  await assert.rejects(rollbackUpgrade({ project: data.root, backup: applied.backup, apply: true }), /backup corrupto/);
  assert.equal(JSON.parse(await readFile(configPath, "utf8")).schema_version, "3.0.0");
});

test("rollback rechaza traversal y target_root ajeno aunque el atacante recalcule el hash", async (t) => {
  const data = await installed("harness-migration-traversal-"); t.after(data.cleanup);
  const configPath = join(data.root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8")); config.schema_version = "2.0.0";
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
  const applied = await applyUpgrade({ project: data.root, apply: true });
  const manifestPath = join(applied.backup, "backup-manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const outside = join(data.parent, "outside"); await mkdir(outside);
  manifest.authority_roots.push(outside);
  manifest.entries[0].target_root = outside;
  manifest.entries[0].relative_path = "../escaped.txt";
  const { manifest_sha256: ignored, ...body } = manifest;
  manifest.manifest_sha256 = sha256(body);
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  await assert.rejects(rollbackUpgrade({ project: data.root, backup: applied.backup, apply: true }), /autoridad|relative_path|sale de la raíz/);
  await assert.rejects(readFile(join(data.parent, "escaped.txt"), "utf8"));
});

test("rollback liga manifest y backupRoot al proyecto invocante", async (t) => {
  const first = await installed("harness-migration-bound-a-"); const second = await installed("harness-migration-bound-b-");
  t.after(first.cleanup); t.after(second.cleanup);
  const configPath = join(first.root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8")); config.schema_version = "2.0.0";
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
  const applied = await applyUpgrade({ project: first.root, apply: true });
  await assert.rejects(rollbackUpgrade({ project: second.root, backup: applied.backup }), /fuera del directorio|otro proyecto/);
});

test("rollback rechaza escape físico mediante symlink", async (t) => {
  const data = await installed("harness-migration-symlink-"); t.after(data.cleanup);
  const configPath = join(data.root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8")); config.schema_version = "2.0.0";
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
  const applied = await applyUpgrade({ project: data.root, apply: true });
  const outside = await mkdtemp(join(tmpdir(), "harness-rollback-outside-")); t.after(() => rm(outside, { recursive: true, force: true }));
  const link = join(data.root, ".Nilo", "escape-link");
  try { await symlink(outside, link, process.platform === "win32" ? "junction" : "dir"); }
  catch (error) { if (error.code === "EPERM") { t.skip("host no permite symlink/junction"); return; } throw error; }
  const manifestPath = join(applied.backup, "backup-manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.entries[0].relative_path = ".Nilo/escape-link/escaped.txt";
  const { manifest_sha256: ignored, ...body } = manifest; manifest.manifest_sha256 = sha256(body);
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  await assert.rejects(rollbackUpgrade({ project: data.root, backup: applied.backup }), /symlink|fuera de la raíz/);
});

test("migración añade lifecycle OPEN firmado a findings runtime sin alterar body y es idempotente", async (t) => {
  const data = await installed("harness-migration-findings-"); t.after(data.cleanup);
  const directory = join(data.root, ".Nilo", "runtime", "findings", "WORK-001");
  await mkdir(directory, { recursive: true });
  const body = {
    schema_version: "1.2.0", finding_id: "DIRECT-001", source_work_item_id: "WORK-001",
    classification: "DIRECT-CANDIDATE", summary: "Hallazgo directo histórico sin lifecycle",
    causality: "El candidato histórico produjo una regresión reproducible", paths: ["src/feature.js"],
    evidence: [{ path: "src/feature.js", sha256: "a".repeat(64) }], target_work_item_id: null,
    candidate: { commit_sha: "b".repeat(40), tree_sha: "c".repeat(40) }, candidate_effect: "local",
    actor_role: "auditor", created_at: "2026-08-31T00:00:00.000Z",
  };
  const legacy = { body, body_sha256: sha256(body) };
  const findingPath = join(directory, "DIRECT-001.json");
  await writeFile(findingPath, `${JSON.stringify(legacy, null, 2)}\n`);
  const preview = await applyUpgrade({ project: data.root });
  assert.equal(preview.applied, false);
  assert.ok(preview.actions.some((entry) => entry.path === ".Nilo/runtime/findings/WORK-001/DIRECT-001.json" && entry.action === "update"));
  assert.deepEqual(JSON.parse(await readFile(findingPath, "utf8")), legacy);
  await applyUpgrade({ project: data.root, apply: true });
  const migrated = JSON.parse(await readFile(findingPath, "utf8"));
  assert.equal(migrated.body_sha256, legacy.body_sha256);
  assert.deepEqual(migrated.lifecycle, { status: "OPEN", resolution: null });
  assert.equal(migrated.lifecycle_sha256, sha256(migrated.lifecycle));
  const manifest = JSON.parse(await readFile(join(data.root, ".Nilo", "manifest.json"), "utf8"));
  assert.equal(manifest.managed.some((entry) => entry.path.startsWith(".Nilo/runtime/findings/")), false);
  assert.equal((await applyUpgrade({ project: data.root, apply: true })).idempotent, true);
});

test("migrar un config sin agent_runtime ni skills produce uno que validate acepta", async (t) => {
  const data = await installed("harness-migration-defaults-"); t.after(data.cleanup);
  const configPath = join(data.root, ".Nilo", "config.json");
  const legacy = JSON.parse(await readFile(configPath, "utf8"));
  // Un 2.0.2 real puede no traer ninguno de los dos bloques.
  legacy.schema_version = "1.7.0";
  delete legacy.agent_runtime; delete legacy.skills; delete legacy.execution; delete legacy.connectors;
  await writeFile(configPath, `${JSON.stringify(legacy, null, 2)}\n`);

  await applyUpgrade({ project: data.root, apply: true });
  const migrated = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(migrated.agent_runtime.default_role, "orchestrator");
  assert.equal(migrated.agent_runtime.preflight_acknowledgement, undefined, "sin preflight que recitar desde 14.0.0 (S1)");
  assert.equal("skill_decision_required" in migrated.agent_runtime, false, "13.0.0 retira la decisión de skills");
  assert.equal("skills" in migrated, false);

  const report = await validateProject(data.root);
  const agentErrors = report.errors.filter((entry) => entry.startsWith("agent-"));
  assert.deepEqual(agentErrors, [], report.errors.join("\n"));
});

test("la migración conserva un agent_runtime ya elegido por el proyecto", async (t) => {
  const data = await installed("harness-migration-keep-"); t.after(data.cleanup);
  const configPath = join(data.root, ".Nilo", "config.json");
  const legacy = JSON.parse(await readFile(configPath, "utf8"));
  legacy.schema_version = "1.7.0";
  legacy.agent_runtime = { default_role: "orchestrator", preflight_acknowledgement: "HARNESS-READY",
    unavailable_subagents: "DELEGATION-BLOCKED", delegation_for_mutations: "required-when-supported",
    truthful_delegation_receipts: false };
  delete legacy.execution; delete legacy.connectors;
  await writeFile(configPath, `${JSON.stringify(legacy, null, 2)}\n`);

  await applyUpgrade({ project: data.root, apply: true });
  const migrated = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(migrated.agent_runtime.truthful_delegation_receipts, false);
  assert.equal("skill_decision_required" in migrated.agent_runtime, false);
});

test("retirar un rol reasigna sus units alli donde viven", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "harness-retire-")); t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, "consumidor"); await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Consumidor" }));
  await addAuthorizedWorkItem({ project: root, id: "UNIT-UI", goal: "Implementar la pantalla de inventario",
    risk: "medium", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["La pantalla lista items"], tests: ["npm test"] });
  await applyUpgrade({ project: root, apply: true });

  // Estado 2.1.x: rol retirado en la unit y sus ficheros de rol en disco.
  const location = await getWorkItem(root, "UNIT-UI");
  await writeFile(location.path, `${JSON.stringify({ ...location.item, assigned_role: "frontend-developer" }, null, 2)}
`);
  for (const role of ["frontend-developer", "plan-maintainer"]) {
    await writeFile(join(root, ".Nilo", "prompts", `${role}.md`), `# ${role}
`);
  }

  await withoutJournal(root);
  const preview = await applyUpgrade({ project: root });
  const deletes =preview.actions.filter((entry) => entry.action === "delete").map((entry) => entry.path).sort();
  assert.deepEqual(deletes, [
    ".Nilo/prompts/frontend-developer.md", ".Nilo/prompts/plan-maintainer.md",
  ]);

  await applyUpgrade({ project: root, apply: true });
  // La unit se reescribe donde ya vive: no hay segunda copia que mantener.
  assert.equal((await getWorkItem(root, "UNIT-UI")).item.assigned_role, "developer");
  assert.equal((await validateInitiativesWorkspace(root)).ok, true);
  assert.equal((await roleMatrixDoctor(root)).ok, true);
  assert.equal((await applyUpgrade({ project: root, apply: true })).idempotent, true);
});

test("si el retiro falla a mitad, el rollback devuelve los ficheros del rol", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "harness-retire-rb-")); t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, "p"); await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Rollback" }));
  const prompt = join(root, ".Nilo", "prompts", "frontend-developer.md");
  await writeFile(prompt, "# frontend-developer\n");
  const applied = await applyUpgrade({ project: root, apply: true });
  assert.ok(applied.backup);
  // Lo borrado quedó respaldado: el rollback tiene que poder devolverlo.
  await rollbackUpgrade({ project: root, backup: applied.backup, apply: true });
  assert.equal(await readFile(prompt, "utf8"), "# frontend-developer\n");
});

test("el indice desalineado se informa y el upgrade lo reconstruye", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "harness-drift-")); t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, "p"); await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Drift" }));
  await addAuthorizedWorkItem({ project: root, id: "UNIT-A", goal: "Implementar la primera parte del modulo",
    risk: "medium", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["npm test"] });
  await applyUpgrade({ project: root, apply: true });
  assert.equal((await inspectInitiativesWorkspace(root)).ok, true);

  // Antes de 2.2.0 esto era deriva irreparable entre dos copias del dato. Ahora
  // el indice es una vista: solo puede quedarse atras, y se reconstruye.
  await addAuthorizedWorkItem({ project: root, id: "UNIT-B", goal: "Implementar la segunda parte del modulo",
    risk: "medium", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["npm test"] });
  const drifted = await inspectInitiativesWorkspace(root);
  assert.equal(drifted.ok, false);
  assert.ok(drifted.drift.some((entry) => entry.includes("UNIT-B")), drifted.drift.join("; "));

  const applied = await applyUpgrade({ project: root, apply: true });
  assert.equal(applied.applied, true);
  assert.deepEqual(applied.workspace_drift, []);
  assert.equal((await inspectInitiativesWorkspace(root)).ok, true);
});

test("las vistas derivadas dejan de estar gestionadas por el manifest", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "harness-derived-")); t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, "p"); await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Derived" }));
  // Estado que dejo 2.1.0: index y snapshot gestionados con su sha256 fijado.
  const manifestPath = join(root, ".Nilo", "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.managed.push({ path: ".Nilo/work/index.json", sha256: "0".repeat(64), kind: "harness" });
  manifest.managed.push({ path: ".Nilo/work/snapshot.json", sha256: "0".repeat(64), kind: "harness" });
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  await addAuthorizedWorkItem({ project: root, id: "UNIT-DERIVED", goal: "Una unit cualquiera medible",
    risk: "low", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["npm test"] });

  await applyUpgrade({ project: root, apply: true });

  // Se regeneran del arbol en cada upgrade: fijar su hash garantizaba un
  // `WARN managed modified` permanente que nadie podia resolver.
  const after = JSON.parse(await readFile(manifestPath, "utf8"));
  const managed = after.managed.map((entry) => entry.path);
  assert.equal(managed.includes(".Nilo/work/index.json"), false);
  assert.equal(managed.includes(".Nilo/work/snapshot.json"), false);
  const report = await validateProject(root);
  assert.deepEqual((report.warnings ?? []).filter((warning) => String(warning).includes("managed modified")), []);
});

test("la migracion actualiza paths.queue a la ubicacion nueva", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "harness-paths-")); t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, "p"); await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Paths" }));
  const configPath = join(root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.paths.queue = ".Nilo/queue";
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);

  await applyUpgrade({ project: root, apply: true });

  // Un proyecto migrado no puede quedarse apuntando a un directorio que la
  // propia migracion elimina, mientras una instalacion nueva apunta bien.
  assert.equal(JSON.parse(await readFile(configPath, "utf8")).paths.queue, ".Nilo/work/queue");
});

test("una vista derivada no puede fijarse como evidencia ni bloquear por deriva", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "harness-derived-evidence-")); t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, "p"); await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Evidencia" }));
  const git = (args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(["init"]); git(["config", "user.email", "h@example.invalid"]); git(["config", "user.name", "H"]);
  git(["add", "."]); git(["commit", "-m", "baseline"]);
  await addAuthorizedWorkItem({ project: root, id: "UNIT-E", goal: "Unit con un finding de evidencia derivada",
    risk: "low", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["npm test"] });
  // Fijarla al crear se rechaza: se regenera sola, asi que no prueba nada.
  await assert.rejects(() => createFinding({ project: root, id: "UNIT-E", findingId: "UNIT-E-DERIVED",
    classification: "UNRELATED-EVIDENCE", summary: "Intento de fijar una vista derivada como evidencia",
    evidence: [".Nilo/work/index.json"] }), /DERIVED-VIEW-NOT-EVIDENCE/);
  assert.equal(isDerivedView(".Nilo/work/index.json"), true);
  assert.equal(isDerivedView(".Nilo/work/snapshot.json"), true);
  assert.equal(isDerivedView("src/app.ts"), false);

  // Y una ya fijada por una version anterior deja de bloquear: es el caso real de
  // products/audit, que quedo en FAIL permanente por una evidencia que el propio
  // Harness regenera. Se sigue diciendo, pero como warning.
  const directory = join(root, ".Nilo", "runtime", "findings", "UNIT-E");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "UNIT-E-LEGACY.json"), `${JSON.stringify({ body: {
    schema_version: "1.0.0", finding_id: "UNIT-E-LEGACY", work_item_id: "UNIT-E", classification: "UNRELATED-EVIDENCE",
    summary: "Finding heredado que fijo una vista derivada", causality: "", paths: [],
    evidence: [{ path: ".Nilo/work/index.json", sha256: "0".repeat(64) }], created_at: "2026-01-01T00:00:00.000Z",
  } }, null, 2)}
`);
  const report = await verifyFindings(root, "UNIT-E");
  assert.equal(report.errors.some((entry) => String(entry).includes("index.json")), false, report.errors.join("; "));
  assert.ok(report.warnings.some((entry) => String(entry).includes("no verificable por ser una vista derivada")), report.warnings.join("; "));
});


test("la versión mínima de upgrade se compara por partes, y una ilegible no la cumple", () => {
  assert.equal(versionAtLeast("10.1.0", "10.1.0"), true);
  assert.equal(versionAtLeast("10.10.0", "10.1.0"), true);
  assert.equal(versionAtLeast("11.0.0", "10.1.0"), true);
  assert.equal(versionAtLeast("10.0.9", "10.1.0"), false);
  assert.equal(versionAtLeast("9.9.9", "10.1.0"), false);
  assert.equal(versionAtLeast(null, "10.1.0"), false);
  assert.equal(versionAtLeast("x", "10.1.0"), false);
});
