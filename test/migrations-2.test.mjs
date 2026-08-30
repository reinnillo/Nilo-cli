import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "../src/install.mjs";
import { initializeKnowledge } from "../src/knowledge.mjs";
import { applyUpgrade, rollbackUpgrade, verifyBackup } from "../src/migrations.mjs";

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
    assert.equal(JSON.parse(await readFile(configPath, "utf8")).schema_version, "2.0.0");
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
  assert.equal(JSON.parse(await readFile(configPath, "utf8")).schema_version, "2.0.0");
});
