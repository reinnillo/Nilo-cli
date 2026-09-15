import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile, access } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildInstallPlan, applyInstallPlan } from "../src/install.mjs";
import { exploreAndDocument } from "../src/exploration.mjs";
import { migrateLegacyHarness, rollbackLegacyHarnessMigration } from "../src/legacy-migration.mjs";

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

test("migración legacy: preview, apply, coexistencia, idempotencia y rollback", async (t) => {
  const data = await fixture("legacy"); t.after(data.cleanup);
  await mkdir(join(data.root, ".harness", "knowledge"), { recursive: true });
  await writeFile(join(data.root, ".harness", "knowledge", "note.md"), "evidencia legada\n");
  await writeFile(join(data.root, ".harness", "runtime-token.txt"), "secret=do-not-copy\n");
  await applyInstallPlan(await buildInstallPlan({ project: data.root }));
  const preview = await migrateLegacyHarness({ project: data.root });
  assert.equal(preview.applied, false); assert.ok(preview.actions.some((x) => x.path.endsWith("knowledge/note.md")));
  assert.equal(await readFile(join(data.root, ".harness", "knowledge", "note.md"), "utf8"), "evidencia legada\n");
  const applied = await migrateLegacyHarness({ project: data.root, apply: true });
  assert.ok(applied.backup); assert.equal(await readFile(join(data.root, ".harness", "knowledge", "note.md"), "utf8"), "evidencia legada\n");
  assert.equal(await readFile(join(data.root, ".Nilo", "knowledge", "legacy", "knowledge", "note.md"), "utf8"), "evidencia legada\n");
  await assert.rejects(access(join(data.root, ".Nilo", "knowledge", "legacy", "runtime-token.txt")));
  assert.equal((await migrateLegacyHarness({ project: data.root, apply: true })).idempotent, true);
  await rollbackLegacyHarnessMigration({ project: data.root, backup: applied.backup, apply: true });
  await assert.rejects(access(join(data.root, ".Nilo", "knowledge", "legacy", "knowledge", "note.md")));
});
