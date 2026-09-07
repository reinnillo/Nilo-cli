import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "../src/install.mjs";
import { initializeKnowledge } from "../src/knowledge.mjs";
import { applyUpgrade, rollbackUpgrade, verifyBackup } from "../src/migrations.mjs";
import { sha256 } from "../src/json.mjs";
import { addWorkItem } from "../src/work-items.mjs";
import { inspectInitiativesWorkspace, validateInitiativesWorkspace, writeWorkPlan } from "../src/work-plan.mjs";
import { validateProject } from "../src/validate.mjs";
import { roleMatrixDoctor } from "../src/agents.mjs";

async function installed(prefix, mode = "standalone") {
  const parent = await mkdtemp(join(tmpdir(), prefix));
  const root = mode === "ecosystem" ? join(parent, "service") : parent;
  if (mode === "ecosystem") {
    await mkdir(root);
    await initializeKnowledge({ project: parent, mode: "ecosystem", ecosystemId: "fixture", governanceRoot: "_governance" });
  }
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Migration Fixture", mode, docsProfile: "minimal" }));
  return { parent, root, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

for (const version of ["1.5.0", "1.6.0", "1.7.0"]) {
  test(`migración ${version} tiene preview puro, backup verificable, rollback e idempotencia`, async (t) => {
    const data = await installed(`harness-migration-${version.replaceAll(".", "-")}-`); t.after(data.cleanup);
    const configPath = join(data.root, ".harness", "config.json");
    const legacy = JSON.parse(await readFile(configPath, "utf8"));
    legacy.schema_version = version; delete legacy.execution; delete legacy.connectors;
    const legacyBytes = `${JSON.stringify(legacy, null, 2)}\n`;
    await writeFile(configPath, legacyBytes);
    const preview = await applyUpgrade({ project: data.root });
    assert.equal(preview.applied, false);
    assert.equal(await readFile(configPath, "utf8"), legacyBytes);
    const applied = await applyUpgrade({ project: data.root, apply: true });
    assert.equal((await verifyBackup(applied.backup)).ok, true);
    assert.equal(JSON.parse(await readFile(configPath, "utf8")).schema_version, "2.1.0");
    assert.equal((await applyUpgrade({ project: data.root, apply: true })).idempotent, true);
    const rollbackPreview = await rollbackUpgrade({ project: data.root, backup: applied.backup });
    assert.equal(rollbackPreview.applied, false);
    await rollbackUpgrade({ project: data.root, backup: applied.backup, apply: true });
    assert.equal(await readFile(configPath, "utf8"), legacyBytes);
  });
}

test("migración ecosystem reconcilia autoridad y proyecto sin mezclar pertenencia", async (t) => {
  const data = await installed("harness-migration-ecosystem-", "ecosystem"); t.after(data.cleanup);
  const configPath = join(data.root, ".harness", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8")); config.schema_version = "1.7.0";
  delete config.execution; delete config.connectors; await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
  const preview = await applyUpgrade({ project: data.root });
  assert.equal(preview.mode, "ecosystem");
  assert.ok(preview.actions.some((entry) => entry.label === "authority" && entry.path === ".harness/connectors/catalog.json"));
  const applied = await applyUpgrade({ project: data.root, apply: true });
  assert.equal((await verifyBackup(applied.backup)).ok, true);
  const authorityCatalog = JSON.parse(await readFile(join(data.parent, "_governance", ".harness", "connectors", "catalog.json"), "utf8"));
  const projectCatalog = JSON.parse(await readFile(join(data.root, ".harness", "connectors", "catalog.json"), "utf8"));
  assert.equal(authorityCatalog.scope, "ECOSYSTEM");
  assert.equal(projectCatalog.scope, "PROJECT");
});

test("backup alterado se rechaza antes de restaurar", async (t) => {
  const data = await installed("harness-migration-corrupt-"); t.after(data.cleanup);
  const configPath = join(data.root, ".harness", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8")); config.schema_version = "1.7.0";
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
  const applied = await applyUpgrade({ project: data.root, apply: true });
  const backupManifestPath = join(applied.backup, "backup-manifest.json");
  const manifest = JSON.parse(await readFile(backupManifestPath, "utf8"));
  const entry = manifest.entries.find((candidate) => candidate.existed && candidate.relative_path === ".harness/config.json");
  await writeFile(join(applied.backup, entry.backup_path), "corrupt\n");
  await assert.rejects(verifyBackup(applied.backup), /backup corrupto/);
  await assert.rejects(rollbackUpgrade({ project: data.root, backup: applied.backup, apply: true }), /backup corrupto/);
  assert.equal(JSON.parse(await readFile(configPath, "utf8")).schema_version, "2.1.0");
});

test("rollback rechaza traversal y target_root ajeno aunque el atacante recalcule el hash", async (t) => {
  const data = await installed("harness-migration-traversal-"); t.after(data.cleanup);
  const configPath = join(data.root, ".harness", "config.json");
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
  const configPath = join(first.root, ".harness", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8")); config.schema_version = "2.0.0";
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
  const applied = await applyUpgrade({ project: first.root, apply: true });
  await assert.rejects(rollbackUpgrade({ project: second.root, backup: applied.backup }), /fuera del directorio|otro proyecto/);
});

test("rollback rechaza escape físico mediante symlink", async (t) => {
  const data = await installed("harness-migration-symlink-"); t.after(data.cleanup);
  const configPath = join(data.root, ".harness", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8")); config.schema_version = "2.0.0";
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
  const applied = await applyUpgrade({ project: data.root, apply: true });
  const outside = await mkdtemp(join(tmpdir(), "harness-rollback-outside-")); t.after(() => rm(outside, { recursive: true, force: true }));
  const link = join(data.root, ".harness", "escape-link");
  try { await symlink(outside, link, process.platform === "win32" ? "junction" : "dir"); }
  catch (error) { if (error.code === "EPERM") { t.skip("host no permite symlink/junction"); return; } throw error; }
  const manifestPath = join(applied.backup, "backup-manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.entries[0].relative_path = ".harness/escape-link/escaped.txt";
  const { manifest_sha256: ignored, ...body } = manifest; manifest.manifest_sha256 = sha256(body);
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  await assert.rejects(rollbackUpgrade({ project: data.root, backup: applied.backup }), /symlink|fuera de la raíz/);
});

test("migración añade lifecycle OPEN firmado a findings runtime sin alterar body y es idempotente", async (t) => {
  const data = await installed("harness-migration-findings-"); t.after(data.cleanup);
  const directory = join(data.root, ".harness", "runtime", "findings", "WORK-001");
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
  assert.ok(preview.actions.some((entry) => entry.path === ".harness/runtime/findings/WORK-001/DIRECT-001.json" && entry.action === "update"));
  assert.deepEqual(JSON.parse(await readFile(findingPath, "utf8")), legacy);
  await applyUpgrade({ project: data.root, apply: true });
  const migrated = JSON.parse(await readFile(findingPath, "utf8"));
  assert.equal(migrated.body_sha256, legacy.body_sha256);
  assert.deepEqual(migrated.lifecycle, { status: "OPEN", resolution: null });
  assert.equal(migrated.lifecycle_sha256, sha256(migrated.lifecycle));
  const manifest = JSON.parse(await readFile(join(data.root, ".harness", "manifest.json"), "utf8"));
  assert.equal(manifest.managed.some((entry) => entry.path.startsWith(".harness/runtime/findings/")), false);
  assert.equal((await applyUpgrade({ project: data.root, apply: true })).idempotent, true);
});

test("upgrade genera initiatives desde un snapshot estable y conserva queue", async (t) => {
  const data = await installed("harness-migration-initiatives-"); t.after(data.cleanup);
  await addWorkItem({ project: data.root, id: "UNIT-MIGRATE-ONE", goal: "Migrar una unit al workspace de iniciativas", risk: "low", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["Conserva contenido"], tests: ["node --test"] });
  await addWorkItem({ project: data.root, id: "UNIT-MIGRATE-TWO", goal: "Migrar una segunda unit con dependencia", risk: "low", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["Conserva relaciones"], tests: ["node --test"], dependsOn: ["UNIT-MIGRATE-ONE"] });
  const preview = await applyUpgrade({ project: data.root });
  assert.ok(preview.actions.some((entry) => entry.path.endsWith("initiatives/UNASSIGNED/units/UNIT-MIGRATE-ONE.md")));
  const applied = await applyUpgrade({ project: data.root, apply: true });
  const markdown = await readFile(join(data.root, ".harness", "work", "initiatives", "UNASSIGNED", "units", "UNIT-MIGRATE-TWO.md"), "utf8");
  assert.match(markdown, /depends_on: \["UNIT-MIGRATE-ONE"\]/);
  assert.ok(JSON.parse(await readFile(join(data.root, ".harness", "queue", "UNIT-MIGRATE-ONE.json"), "utf8")));
  const index = JSON.parse(await readFile(join(data.root, ".harness", "work", "index.json"), "utf8"));
  assert.deepEqual(Object.keys(index.units).sort(), ["UNIT-MIGRATE-ONE", "UNIT-MIGRATE-TWO"]);
  assert.equal((await verifyBackup(applied.backup)).ok, true);
  assert.equal((await applyUpgrade({ project: data.root, apply: true })).idempotent, true);
  await writeWorkPlan({ project: data.root, plan: { $schema: "../schema/work-plan.schema.json", schema_version: "2.0.0", initiatives: [{ id: "INIT-POST-UPGRADE", title: "Plan posterior al upgrade", status: "READY", phases: [{ id: "PHASE-POST-UPGRADE", title: "Fase posterior", status: "READY", sessions: [{ id: "SESSION-POST-UPGRADE", title: "Sesión posterior", status: "READY", blocks: [{ id: "BLOCK-POST-UPGRADE", title: "Bloque posterior", status: "READY", units: [{ id: "NODE-MIGRATE-ONE", title: "Primera unit", status: "READY", work_item_id: "UNIT-MIGRATE-ONE" }, { id: "NODE-MIGRATE-TWO", title: "Segunda unit", status: "READY", work_item_id: "UNIT-MIGRATE-TWO" }] }] }] }] }] } });
  assert.equal((await validateInitiativesWorkspace(data.root)).ok, true);
  const rewritten = JSON.parse(await readFile(join(data.root, ".harness", "work", "index.json"), "utf8"));
  assert.equal(rewritten.schema_version, "2.0.0");
  assert.ok(rewritten.blocks["BLOCK-POST-UPGRADE"]);
});

test("upgrade crea el índice v2 una sola vez si falta work/work-plan.json", async (t) => {
  const data = await installed("harness-migration-missing-work-plan-"); t.after(data.cleanup);
  await rm(join(data.root, ".harness", "work"), { recursive: true, force: true });
  const preview = await applyUpgrade({ project: data.root });
  assert.equal(preview.actions.filter((entry) => entry.path === ".harness/work/index.json").length, 1);
  const applied = await applyUpgrade({ project: data.root, apply: true });
  assert.equal(applied.applied, true);
  const index = JSON.parse(await readFile(join(data.root, ".harness", "work", "index.json"), "utf8"));
  assert.equal(index.schema_version, "2.0.0");
  assert.deepEqual(Object.keys(index).filter((key) => ["initiatives", "phases", "sessions", "blocks", "units"].includes(key)).sort(), ["blocks", "initiatives", "phases", "sessions", "units"]);
});

test("upgrade preserva byte a byte un workspace curado con index existente", async (t) => {
  const data = await installed("harness-migration-preserve-curated-index-"); t.after(data.cleanup);
  const initiative = join(data.root, ".harness", "work", "initiatives", "UNASSIGNED", "initiative.md");
  await mkdir(join(initiative, ".."), { recursive: true });
  const curated = "---\nid: \"UNASSIGNED\"\napproved_by: \"Alexander Reina P\"\n---\n\nDecisión curada.\n";
  await writeFile(initiative, curated);
  await writeFile(join(data.root, ".harness", "work", "index.json"), "{\"schema_version\":\"2.0.0\",\"curated\":true}\n");
  const preview = await applyUpgrade({ project: data.root });
  assert.equal(preview.actions.some((entry) => entry.path.startsWith(".harness/work/")), false);
  await applyUpgrade({ project: data.root, apply: true });
  assert.equal(await readFile(initiative, "utf8"), curated);
});

test("upgrade preserva un workspace curado aunque todavía no tenga index", async (t) => {
  const data = await installed("harness-migration-preserve-curated-directory-"); t.after(data.cleanup);
  const initiative = join(data.root, ".harness", "work", "initiatives", "UNASSIGNED", "initiative.md");
  await rm(join(data.root, ".harness", "work", "index.json"));
  await mkdir(join(initiative, ".."), { recursive: true });
  const curated = "---\nid: \"UNASSIGNED\"\n---\n\nWorkspace curado sin índice.\n";
  await writeFile(initiative, curated);
  const preview = await applyUpgrade({ project: data.root });
  assert.equal(preview.actions.some((entry) => entry.path.startsWith(".harness/work/")), false);
  await applyUpgrade({ project: data.root, apply: true });
  assert.equal(await readFile(initiative, "utf8"), curated);
  await assert.rejects(readFile(join(data.root, ".harness", "work", "index.json"), "utf8"), { code: "ENOENT" });
});

test("upgrade conserva la jerarquía work-plan legacy y rechaza frontmatter alterado", async (t) => {
  const data = await installed("harness-migration-legacy-hierarchy-"); t.after(data.cleanup);
  await addWorkItem({ project: data.root, id: "UNIT-LEGACY-HIER", goal: "Conservar jerarquía legacy durante el upgrade", risk: "low", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["Respeta fase"], tests: ["node --test"] });
  const legacy = { schema_version: "1.0.0", phases: [{ id: "PHASE-LEGACY", title: "Fase histórica", status: "READY", sessions: [{ id: "SESSION-LEGACY", title: "Sesión histórica", status: "READY", blocks: [{ id: "BLOCK-LEGACY", title: "Bloque histórico", status: "READY", units: [{ id: "NODE-LEGACY", title: "Unit histórica", status: "READY", work_item_id: "UNIT-LEGACY-HIER" }] }] }] }] };
  await writeFile(join(data.root, ".harness", "work-plan.json"), `${JSON.stringify(legacy, null, 2)}\n`);
  await applyUpgrade({ project: data.root, apply: true });
  const index = JSON.parse(await readFile(join(data.root, ".harness", "work", "index.json"), "utf8"));
  assert.equal(index.units["UNIT-LEGACY-HIER"].phase_id, "PHASE-LEGACY");
  assert.deepEqual(index.initiatives["LEGACY-INITIATIVE"].phase_ids, ["PHASE-LEGACY"]);
  const markdownPath = join(data.root, ".harness", "work", "initiatives", "LEGACY-INITIATIVE", "units", "UNIT-LEGACY-HIER.md");
  const modified = (await readFile(markdownPath, "utf8")).replace('risk: "low"', 'risk: "high"'); await writeFile(markdownPath, modified);
  index.units["UNIT-LEGACY-HIER"].sha256 = sha256(modified); await writeFile(join(data.root, ".harness", "work", "index.json"), `${JSON.stringify(index, null, 2)}\n`);
  await assert.rejects(validateInitiativesWorkspace(data.root), /frontmatter no conserva/);
});

test("migrar un config sin agent_runtime ni skills produce uno que validate acepta", async (t) => {
  const data = await installed("harness-migration-defaults-"); t.after(data.cleanup);
  const configPath = join(data.root, ".harness", "config.json");
  const legacy = JSON.parse(await readFile(configPath, "utf8"));
  // Un 2.0.2 real puede no traer ninguno de los dos bloques.
  legacy.schema_version = "1.7.0";
  delete legacy.agent_runtime; delete legacy.skills; delete legacy.execution; delete legacy.connectors;
  await writeFile(configPath, `${JSON.stringify(legacy, null, 2)}\n`);

  await applyUpgrade({ project: data.root, apply: true });
  const migrated = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(migrated.agent_runtime.default_role, "orchestrator");
  assert.equal(migrated.agent_runtime.preflight_acknowledgement, "HARNESS-READY");
  assert.equal(migrated.agent_runtime.skill_decision_required, true);
  assert.equal(migrated.skills.canonical_authority, "harness-only");

  const report = await validateProject(data.root);
  const agentErrors = report.errors.filter((entry) => entry.startsWith("agent-"));
  assert.deepEqual(agentErrors, [], report.errors.join("\n"));
});

test("la migración conserva un agent_runtime ya elegido por el proyecto", async (t) => {
  const data = await installed("harness-migration-keep-"); t.after(data.cleanup);
  const configPath = join(data.root, ".harness", "config.json");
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
  assert.equal(migrated.agent_runtime.skill_decision_required, true);
});

test("retirar un rol reasigna sus units sobre un workspace curado sin romper el espejo", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "harness-retire-")); t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, "consumidor"); await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Consumidor" }));
  await addWorkItem({ project: root, id: "UNIT-UI", goal: "Implementar la pantalla de inventario",
    risk: "medium", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["La pantalla lista items"], tests: ["npm test"] });
  await addWorkItem({ project: root, id: "UNIT-PLAN", goal: "Mantener el plan del trimestre",
    risk: "low", readSet: [".harness/**"], writeSet: [".harness/**"], acceptance: ["Plan al dia"], tests: ["npm test"] });

  // Primer upgrade: deja el workspace de iniciativas materializado, que es el
  // estado real de los proyectos ya migrados.
  await applyUpgrade({ project: root, apply: true });
  await validateInitiativesWorkspace(root);

  // Estado 2.1.6: roles retirados en disco y units asignadas a ellos.
  for (const [id, role] of [["UNIT-UI", "frontend-developer"], ["UNIT-PLAN", "plan-maintainer"]]) {
    const path = join(root, ".harness", "queue", `${id}.json`);
    const item = JSON.parse(await readFile(path, "utf8"));
    await writeFile(path, `${JSON.stringify({ ...item, assigned_role: role }, null, 2)}\n`);
    await writeFile(join(root, ".harness", "prompts", `${role}.md`), `# ${role}\n`);
    for (const provider of ["claude", "codex"]) {
      await writeFile(join(root, ".harness", "profiles", provider, `${role}.md`), `# ${role}\n`);
    }
  }

  const preview = await applyUpgrade({ project: root });
  const deletes = preview.actions.filter((entry) => entry.action === "delete").map((entry) => entry.path).sort();
  assert.deepEqual(deletes, [
    ".harness/profiles/claude/frontend-developer.md", ".harness/profiles/claude/plan-maintainer.md",
    ".harness/profiles/codex/frontend-developer.md", ".harness/profiles/codex/plan-maintainer.md",
    ".harness/prompts/frontend-developer.md", ".harness/prompts/plan-maintainer.md",
  ]);

  await applyUpgrade({ project: root, apply: true });
  // El workspace espeja el queue campo a campo y guarda el hash de ambos: si la
  // reasignación no tocara el frontmatter y el índice, esto fallaría.
  await validateInitiativesWorkspace(root);
  assert.equal(JSON.parse(await readFile(join(root, ".harness", "queue", "UNIT-UI.json"), "utf8")).assigned_role, "developer");
  assert.equal(JSON.parse(await readFile(join(root, ".harness", "queue", "UNIT-PLAN.json"), "utf8")).assigned_role, "planner");
  assert.equal((await roleMatrixDoctor(root)).ok, true);
  assert.equal((await applyUpgrade({ project: root, apply: true })).idempotent, true);
});

test("si el retiro falla a mitad, el rollback devuelve los ficheros del rol", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "harness-retire-rb-")); t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, "p"); await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Rollback" }));
  const prompt = join(root, ".harness", "prompts", "frontend-developer.md");
  await writeFile(prompt, "# frontend-developer\n");
  for (const provider of ["claude", "codex"]) {
    await writeFile(join(root, ".harness", "profiles", provider, "frontend-developer.md"), "# frontend-developer\n");
  }
  const applied = await applyUpgrade({ project: root, apply: true });
  assert.ok(applied.backup);
  // Lo borrado quedó respaldado: el rollback tiene que poder devolverlo.
  await rollbackUpgrade({ project: root, backup: applied.backup, apply: true });
  assert.equal(await readFile(prompt, "utf8"), "# frontend-developer\n");
});

test("deriva previa del espejo se informa y no bloquea el upgrade", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "harness-drift-")); t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, "p"); await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Drift" }));
  await addWorkItem({ project: root, id: "UNIT-A", goal: "Implementar la primera parte del modulo",
    risk: "medium", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["npm test"] });
  await applyUpgrade({ project: root, apply: true });
  await validateInitiativesWorkspace(root);

  // Deriva real observada en produccion: la unit avanza y el espejo se queda,
  // y aparecen units nuevas que el indice nunca vio.
  const path = join(root, ".harness", "queue", "UNIT-A.json");
  const item = JSON.parse(await readFile(path, "utf8"));
  await writeFile(path, `${JSON.stringify({ ...item, status: "DONE", assigned_role: "frontend-developer" }, null, 2)}\n`);
  await addWorkItem({ project: root, id: "UNIT-B", goal: "Implementar la segunda parte del modulo",
    risk: "medium", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["npm test"] });
  const drifted = await inspectInitiativesWorkspace(root);
  assert.equal(drifted.ok, false);
  assert.ok(drifted.drift.some((entry) => entry.includes("UNIT-B") && entry.includes("ausente del índice")), drifted.drift.join("; "));
  assert.ok(drifted.drift.some((entry) => entry.includes("UNIT-A.status")), drifted.drift.join("; "));

  // El upgrade sigue adelante: la reasignacion no puede responder por deriva
  // ajena, y bloquear dejaria al proyecto sin poder actualizarse nunca.
  const applied = await applyUpgrade({ project: root, apply: true });
  assert.equal(applied.applied, true);
  assert.equal(JSON.parse(await readFile(path, "utf8")).assigned_role, "developer");
  // Pero no se calla: la deriva queda en el recibo.
  assert.ok(applied.workspace_drift.length > 0);
  assert.deepEqual(applied.receipt.workspace_drift, applied.workspace_drift);
});
