import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "../src/install.mjs";
import { initializeKnowledge } from "../src/knowledge.mjs";
import { applyUpgrade, rollbackUpgrade, verifyBackup } from "../src/migrations.mjs";
import { sha256 } from "../src/json.mjs";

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
    assert.equal(JSON.parse(await readFile(configPath, "utf8")).schema_version, "2.0.1");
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
  assert.equal(JSON.parse(await readFile(configPath, "utf8")).schema_version, "2.0.1");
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
