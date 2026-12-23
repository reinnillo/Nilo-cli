import assert from "node:assert/strict";
import test from "node:test";
import { access, readFile, readdir, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const legacy = ["project", "harness"].join("-");
const legacyProduct = ["Project", "Harness"].join(" ");

async function filesBelow(path) {
  const entries = await readdir(path, { withFileTypes: true });
  const nested = await Promise.all(entries.map(async (entry) => {
    const target = join(path, entry.name);
    return entry.isDirectory() ? filesBelow(target) : [target];
  }));
  return nested.flat();
}

test("el paquete mayor sólo distribuye nilo-cli y el bin nilo", async () => {
  const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  assert.equal(pkg.name, "nilo-cli");
  assert.deepEqual(pkg.bin, { nilo: "./bin/nilo.mjs" });
  assert.ok(pkg.files.includes("assets"));
  await access(join(root, "bin", "nilo.mjs"), constants.F_OK);
  await assert.rejects(access(join(root, "bin", `${legacy}.mjs`), constants.F_OK));
});

test("la imagen de Nilo es el ajolote elegido y está distribuida", async () => {
  const png = await readFile(join(root, "assets", "nilo-ajolote.png"));
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  for (const [readme, image] of [["README.md", "nilo-portada-en.png"], ["README.es.md", "nilo-portada.png"]]) {
    const banner = await readFile(join(root, "assets", image));
    assert.deepEqual([...banner.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    assert.ok((await readFile(join(root, readme), "utf8")).includes(`assets/${image})`), readme);
  }
});

test("las superficies activas no conservan la identidad heredada", async () => {
  const roots = ["AGENTS.md", "CLAUDE.md", "README.md", "package.json", "package-lock.json", "bin", "src", "templates", "skills"];
  const files = (await Promise.all(roots.map(async (entry) => {
    const path = join(root, entry);
    try { return (await stat(path)).isDirectory() ? filesBelow(path) : [path]; }
    catch { return []; }
  }))).flat();
  const violations = [];
  for (const path of files) {
    const text = await readFile(path, "utf8");
    for (const [index, line] of text.split(/\r?\n/).entries()) {
      if (!line.includes(legacy) && !line.includes(legacyProduct)) continue;
      violations.push(`${relative(root, path)}:${index + 1}`);
    }
  }
  assert.deepEqual(violations, []);
});

test("los IDs de schemas usan URN Nilo y conservan cada nombre y version", async () => {
  const schemaDir = join(root, "templates", "nilo");
  const expected = {
    "agent-session.schema.json": "agent-session-1.1.0",
    "architecture-contract.schema.json": "architecture-contract-1.0.0",
    "backup-manifest.schema.json": "backup-manifest-2.0.1",
    "code-unit.schema.json": "code-unit-1.0.0",
    "config.schema.json": "config-3.0.0",
    "current.schema.json": "current-1.0.0",
    "delegation.schema.json": "delegation-1.0.0",
    "external-service-contract.schema.json": "external-service-contract-1.0.0",
    "execution-approval.schema.json": "execution-approval-2.0.1",
    "execution-proposal.schema.json": "execution-proposal-2.0.0",
    "finding-verification.schema.json": "finding-verification-1.0.0",
    "finding.schema.json": "finding-1.4.0",
    "initiative-plan.schema.json": "initiative-plan-1.0.0",
    "role-catalog.schema.json": "role-catalog-2.0.0",
    "work-item.schema.json": "work-item-1.7.0",
    "work-plan.schema.json": "work-plan-3.0.0",
  };
  const schemaFiles = (await readdir(schemaDir)).filter((name) => name.endsWith(".schema.json")).sort();
  assert.deepEqual(schemaFiles, Object.keys(expected).sort());

  const ids = [];
  for (const name of schemaFiles) {
    const schema = JSON.parse(await readFile(join(schemaDir, name), "utf8"));
    const id = `urn:nilo:schema:${expected[name]}`;
    assert.equal(schema.$id, id, name);
    assert.ok(!id.endsWith(".json"), name);
    assert.ok(!id.includes("://"), name);
    ids.push(id);
  }
  assert.equal(new Set(ids).size, ids.length);
});

test("init y upgrade instalan cada schema de las plantillas: un proyecto actualizado recibe el que le falta", async (t) => {
  const { mkdtemp, mkdir, rm, unlink } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { applyInstallPlan, buildInstallPlan } = await import("#install/install");
  const { applyUpgrade } = await import("#install/migrations");
  const { resolveProject } = await import("#core/paths");
  const templates = (await readdir(join(root, "templates", "nilo"))).filter((name) => name.endsWith(".schema.json")).sort();
  const parent = await mkdtemp(join(tmpdir(), "nilo-schemas-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "proyecto");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Schemas" }));
  const project = await resolveProject(created);
  const installed = async () => (await readdir(join(project, ".Nilo", "schema"))).filter((name) => name.endsWith(".schema.json")).sort();
  assert.deepEqual(await installed(), templates, "init");
  // Un proyecto de antes de un schema nuevo: upgrade se lo da, de la misma lista que init.
  await unlink(join(project, ".Nilo", "schema", "architecture-contract.schema.json"));
  await unlink(join(project, ".Nilo", "schema", "current.schema.json"));
  await applyUpgrade({ project, apply: true });
  assert.deepEqual(await installed(), templates, "upgrade");
});
