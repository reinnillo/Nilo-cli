import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile, access } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildInstallPlan, applyInstallPlan } from "#install/install";
import { exploreAndDocument } from "#knowledge/exploration";
import { migrateLegacyHarness, rollbackLegacyHarnessMigration } from "#install/legacy-migration";

async function fixture(name) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-gap-"));
  const root = join(parent, name); await mkdir(root);
  return { root, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

test("fallo documentado: una instalación limpia no siembra documentación humana vacía", async (t) => {
  const data = await fixture("clean"); t.after(data.cleanup);
  const result = await applyInstallPlan(await buildInstallPlan({ project: data.root }));
  assert.equal(result.created.some((path) => path.startsWith(".Nilo/docs/")), false);
  await assert.rejects(access(join(data.root, ".Nilo", "docs", "PROJECT.md")));
});

test("exploración registra evidencia y sólo deriva vistas justificadas sin sobrescribir humanas", async (t) => {
  const data = await fixture("explore"); t.after(data.cleanup);
  await writeFile(join(data.root, "package.json"), JSON.stringify({ dependencies: { express: "4" } }));
  await writeFile(join(data.root, "Dockerfile"), "FROM node:20\n");
  await applyInstallPlan(await buildInstallPlan({ project: data.root }));
  const result = await exploreAndDocument(data.root);
  assert.ok(result.created.includes(".Nilo/docs/PROJECT.md"));
  assert.ok(result.created.includes(".Nilo/docs/ARCHITECTURE.md"));
  assert.ok(result.created.includes(".Nilo/docs/DEPLOYMENT.md"));
  const project = await readFile(join(data.root, ".Nilo", "docs", "PROJECT.md"), "utf8");
  assert.match(project, /\.Nilo\/knowledge\/exploration\//);
  await writeFile(join(data.root, ".Nilo", "docs", "PROJECT.md"), "texto humano\n");
  const second = await exploreAndDocument(data.root);
  assert.ok(second.preserved.includes(".Nilo/docs/PROJECT.md"));
  assert.equal(await readFile(join(data.root, ".Nilo", "docs", "PROJECT.md"), "utf8"), "texto humano\n");
});

test("exploración sin evidencia positiva no inventa vistas humanas", async (t) => {
  const data = await fixture("no-evidence"); t.after(data.cleanup);
  await writeFile(join(data.root, "README.md"), "texto sin marcadores de stack\n");
  await applyInstallPlan(await buildInstallPlan({ project: data.root }));
  const result = await exploreAndDocument(data.root);
  assert.deepEqual(result.created, []);
  await assert.rejects(access(join(data.root, ".Nilo", "docs", "PROJECT.md")));
});

test("la compatibilidad legacy no vuelve a introducir otro directorio de estado", async () => {
  const preview = await migrateLegacyHarness({ project: ".", apply: true });
  const rollback = await rollbackLegacyHarnessMigration({ project: ".", apply: true });
  assert.equal(preview.code, "LEGACY_STATE_UNSUPPORTED");
  assert.equal(rollback.code, "LEGACY_STATE_UNSUPPORTED");
  assert.deepEqual(preview.actions, []);
});
