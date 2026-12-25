import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CLAUDE_IMPORT, applyInstallPlan, buildInstallPlan } from "#install/install";
import { applyUpgrade } from "#install/migrations";
import { resolveProject } from "#core/paths";
import { sha256 } from "#core/json";

/**
 * Una sola fuente de instrucciones (I1, 17.0.0): AGENTS.md lleva el adaptador y
 * CLAUDE.md sólo lo importa. Vale para todo lo que escribe los adaptadores:
 * `init`, el segundo `init` y `upgrade`, también sobre un proyecto que traía
 * dos copias.
 */
async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-instrucciones-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "proyecto");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Instrucciones" }));
  return resolveProject(created);
}

async function assertSingleSource(root) {
  const agents = await readFile(join(root, "AGENTS.md"), "utf8");
  assert.equal(await readFile(join(root, "CLAUDE.md"), "utf8"), CLAUDE_IMPORT, "CLAUDE.md sólo importa AGENTS.md");
  assert.equal(CLAUDE_IMPORT, "@AGENTS.md\n");
  assert.match(agents, /## Your role/, "AGENTS.md lleva el adaptador entero");
  assert.doesNotMatch(agents, /@AGENTS\.md/, "AGENTS.md no se importa a sí mismo");
}

test("init escribe AGENTS.md como única fuente y CLAUDE.md sólo con su import", async (t) => {
  const root = await fixture(t);
  await assertSingleSource(root);
  const manifest = JSON.parse(await readFile(join(root, ".Nilo", "manifest.json"), "utf8"));
  const managed = manifest.managed.filter((entry) => ["AGENTS.md", "CLAUDE.md"].includes(entry.path));
  assert.equal(managed.length, 2, "los dos adaptadores siguen gestionados");
  assert.notEqual(managed[0].sha256, managed[1].sha256, "no son dos copias");
});

test("un segundo init y upgrade reponen la fuente única", async (t) => {
  const root = await fixture(t);
  await applyInstallPlan(await buildInstallPlan({ project: root }));
  await assertSingleSource(root);
  await applyUpgrade({ project: root, apply: true });
  await assertSingleSource(root);
});

test("upgrade de un proyecto con dos copias del adaptador deja CLAUDE.md como import", async (t) => {
  const root = await fixture(t);
  const copy = await readFile(join(root, "AGENTS.md"), "utf8");
  await writeFile(join(root, "CLAUDE.md"), copy, "utf8");
  const manifestPath = join(root, ".Nilo", "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.managed.find((entry) => entry.path === "CLAUDE.md").sha256 = sha256(copy);
  await writeFile(manifestPath, JSON.stringify(manifest));
  await applyUpgrade({ project: root, apply: true });
  await assertSingleSource(root);
});
