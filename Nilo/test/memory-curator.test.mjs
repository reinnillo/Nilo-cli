import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { MEMORY_INDEX_BUDGET, memoryStatus, parseMemoryEntry, readMemory, renderMemoryEntry, writeMemory } from "#knowledge/memory";

const CLI = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
const hash = (text) => createHash("sha256").update(text).digest("hex");

async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-memoria-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "proyecto");
  await mkdir(join(created, "src"), { recursive: true });
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Memoria", scm: "none" }));
  await writeFile(join(created, "src", "deploy.mjs"), "export const target = 'fly';\n", "utf8");
  await writeFile(join(created, "package.json"), "{\"name\":\"memoria\"}\n", "utf8");
  return resolveProject(created);
}

const memoryDir = (root) => join(root, ".Nilo", "memory");

/**
 * El formato de la memoria (M2, 17.0.0): un hecho por fichero con el
 * frontmatter de la memoria nativa y sus fuentes con hash, y un MEMORY.md de
 * una línea por entrada que cabe en lo que el proveedor carga.
 */
test("memory:add escribe un hecho por fichero con sus fuentes y su hash, y una línea por entrada en MEMORY.md", async (t) => {
  const root = await fixture(t);
  const written = await writeMemory({ project: root, name: "despliegue", description: "Cómo se despliega: fly desde src/deploy.mjs",
    type: "project", body: "El servicio se despliega en Fly con `npm run deploy`.", paths: ["src/deploy.mjs", "./package.json"] });
  assert.equal(written.status, "created");
  assert.deepEqual(written.entry.sources, [{ path: "src/deploy.mjs", sha256: hash("export const target = 'fly';\n") },
    { path: "package.json", sha256: hash("{\"name\":\"memoria\"}\n") }]);

  const text = await readFile(join(memoryDir(root), "despliegue.md"), "utf8");
  assert.match(text, /^---\nname: despliegue\ndescription: "Cómo se despliega: fly desde src\/deploy\.mjs"\nmetadata:\n {2}type: project\n {2}sources:\n/);
  const [entry] = await readMemory(root);
  assert.deepEqual({ name: entry.name, type: entry.type, sources: entry.sources, stale: entry.stale },
    { name: "despliegue", type: "project", sources: written.entry.sources, stale: null });
  assert.equal(renderMemoryEntry(entry), text, "leer y volver a escribir no cambia el fichero");

  const index = await readFile(join(memoryDir(root), "MEMORY.md"), "utf8");
  assert.match(index, /^- \[despliegue\]\(despliegue\.md\) — Cómo se despliega: fly desde src\/deploy\.mjs$/m);
  assert.equal(index.split("\n").filter((line) => line.startsWith("- ")).length, 1);

  // Reescribirla con el mismo nombre la actualiza: un solo fichero, una sola línea.
  const again = await writeMemory({ project: root, name: "despliegue", description: "Cómo se despliega el servicio", body: "Con Fly.", paths: [] });
  assert.equal(again.status, "updated");
  assert.deepEqual((await readdir(memoryDir(root))).sort(), ["MEMORY.md", "despliegue.md"]);
  assert.equal((await readFile(join(memoryDir(root), "MEMORY.md"), "utf8")).split("\n").filter((line) => line.startsWith("- ")).length, 1);
});

test("una entrada escrita por el proveedor, sin fuentes ni frontmatter de Nilo, se lee igual y entra en el índice", async (t) => {
  const root = await fixture(t);
  await mkdir(memoryDir(root), { recursive: true });
  await writeFile(join(memoryDir(root), "preferencias.md"), "---\nname: preferencias\ndescription: El propietario prefiere commits pequeños\ntype: feedback\n---\n\nCommits pequeños.\n", "utf8");
  await writeFile(join(memoryDir(root), "suelta.md"), "Notas sin frontmatter\nmás texto\n", "utf8");
  await writeMemory({ project: root, name: "pruebas", description: "Las pruebas corren con node --test", body: "npm test" });
  const entries = await readMemory(root);
  assert.deepEqual(entries.map((entry) => [entry.name, entry.type, entry.description]), [
    ["preferencias", "feedback", "El propietario prefiere commits pequeños"],
    ["pruebas", "project", "Las pruebas corren con node --test"],
    ["suelta", null, "Notas sin frontmatter"]]);
  const index = await readFile(join(memoryDir(root), "MEMORY.md"), "utf8");
  assert.match(index, /\[preferencias\]\(preferencias\.md\)/);
  assert.match(index, /\[suelta\]\(suelta\.md\) — Notas sin frontmatter/);
});

test("el frontmatter se lee con listas bajo metadata y bajo la raíz", () => {
  const entry = parseMemoryEntry([
    "---", "name: x", "description: 'una: dos'", "metadata:", "  type: reference", "  sources:", "    - \"a.mjs sha256:" + "a".repeat(64) + "\"",
    "    - b.md", "  stale_since: \"2026-10-26T00:00:00.000Z\"", "  stale_sources:", "    - a.mjs", "tags:", "  - uno", "---", "cuerpo"].join("\n"), "x.md");
  assert.equal(entry.description, "una: dos");
  assert.deepEqual(entry.sources, [{ path: "a.mjs", sha256: "a".repeat(64) }, { path: "b.md", sha256: null }]);
  assert.deepEqual(entry.stale, { since: "2026-10-26T00:00:00.000Z", sources: ["a.mjs"] });
  assert.equal(entry.body, "cuerpo");
});

test("memory:add rechaza secretos, fuentes sensibles o ajenas, descripciones repetidas y lo que no cabe en el índice", async (t) => {
  const root = await fixture(t);
  const base = { project: root, name: "uno", description: "Primera entrada", body: "texto" };
  await assert.rejects(writeMemory({ ...base, body: "password=supersecreto123" }), /MEMORY-SENSITIVE/);
  await writeFile(join(root, ".env"), "X=1\n", "utf8");
  await assert.rejects(writeMemory({ ...base, paths: [".env"] }), /MEMORY-SOURCE-SENSITIVE/);
  await assert.rejects(writeMemory({ ...base, paths: ["no-existe.mjs"] }), /MEMORY-SOURCE-MISSING/);
  await assert.rejects(writeMemory({ ...base, paths: ["../fuera.mjs"] }), /sale del proyecto/);
  await assert.rejects(writeMemory({ ...base, name: "Con Mayusculas" }), /MEMORY-NAME-INVALID/);
  await assert.rejects(writeMemory({ ...base, description: "dos\nlíneas" }), /MEMORY-DESCRIPTION-INVALID/);
  await assert.rejects(writeMemory({ ...base, type: "otro" }), /MEMORY-TYPE-INVALID/);
  await writeMemory(base);
  await assert.rejects(writeMemory({ ...base, name: "otra", description: "  primera ENTRADA " }), /MEMORY-DUPLICATE: uno ya dice lo mismo/);

  // El índice no pasa de lo que el proveedor carga: la entrada que lo desbordaría se rechaza.
  const lines = MEMORY_INDEX_BUDGET.lines;
  let added = 1;
  let full = null;
  for (; added < lines; added += 1) {
    try { await writeMemory({ project: root, name: `e-${added}`, description: `Entrada ${added}`, body: "x" }); }
    catch (error) { full = error; break; }
  }
  assert.match(full?.message ?? "", /MEMORY-INDEX-FULL/);
  const status = await memoryStatus({ project: root });
  assert.equal(status.budget.within, true);
  assert.ok(status.budget.lines <= lines);
  assert.equal(status.budget.lines, lines, "se llena hasta el último renglón que carga");
});

test("memory:list dice qué fuentes cambiaron, las entradas duplicadas y el presupuesto; el CLI escribe y lista", async (t) => {
  const root = await fixture(t);
  const cli = (args) => JSON.parse(execFileSync(process.execPath, [CLI, ...args, "--project", root], { encoding: "utf8", env: { ...process.env, NILO_AGENT: "" } }));
  const added = cli(["memory:add", "--name", "despliegue", "--description", "Cómo se despliega", "--body", "Con Fly", "--path", "src/deploy.mjs"]);
  assert.equal(added.status, "created");
  await writeFile(join(root, "src", "deploy.mjs"), "export const target = 'render';\n", "utf8");
  await mkdir(memoryDir(root), { recursive: true });
  await writeFile(join(memoryDir(root), "copia.md"), "---\nname: copia\ndescription: Cómo se despliega\n---\nIgual\n", "utf8");
  const listed = cli(["memory:list"]);
  assert.deepEqual(listed.entries.find((entry) => entry.name === "despliegue").changed, ["src/deploy.mjs"]);
  assert.deepEqual(listed.duplicates, [["copia", "despliegue"]]);
  assert.equal(listed.index, ".Nilo/memory/MEMORY.md");
  assert.equal(listed.budget.max_lines, 200);
});
