import test from "node:test";
import assert from "node:assert/strict";
import fsp, { mkdtemp, mkdir, readFile, rm, unlink, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join, sep } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { exists, resolveProject } from "#core/paths";
import { markStaleMemory, memoryEntries, memorySnapshot, memoryStatus, readMemory, renderMemoryEntry, syncMemoryIndex, writeMemory } from "#knowledge/memory";
import { nextAction } from "#work/next";

process.env.NILO_HOME = join(tmpdir(), `nilo-home-catalogo-${process.pid}`);

const memoryDir = (root) => join(root, ".Nilo", "memory");
const catalogFile = (root) => join(root, ".Nilo", "runtime", "memory", "catalog.json");

async function fixture(t, count) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-catalogo-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "proyecto");
  await mkdir(join(created, "src"), { recursive: true });
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Catalogo", scm: "none" }));
  await writeFile(join(created, "src", "deploy.mjs"), "export const target = 'fly';\n", "utf8");
  const root = await resolveProject(created);
  await mkdir(memoryDir(root), { recursive: true });
  for (let index = 0; index < count; index += 1) {
    const name = `hecho-${String(index).padStart(3, "0")}`;
    await writeFile(join(memoryDir(root), `${name}.md`), renderMemoryEntry({ name, description: `Hecho ${index}`, type: "project", sources: [], stale: null, body: `Cuerpo del hecho ${index}.` }), "utf8");
  }
  await syncMemoryIndex({ project: root });
  return root;
}

/** Cuenta los ficheros de entrada de la memoria que se leen mientras dura `operation`. */
async function entryReads(root, operation) {
  const original = fsp.readFile;
  const prefix = `${memoryDir(root)}${sep}`;
  const opened = [];
  fsp.readFile = function counted(path, ...rest) {
    const text = String(path);
    if (text.startsWith(prefix) && text.endsWith(".md") && !text.endsWith(`${sep}MEMORY.md`)) opened.push(text.slice(prefix.length));
    return original.call(this, path, ...rest);
  };
  syncBuiltinESMExports();
  try { await operation(); }
  finally { fsp.readFile = original; syncBuiltinESMExports(); }
  return opened;
}

test("next, memory:add y markStaleMemory no abren los ficheros de entrada que no necesitan", async (t) => {
  const root = await fixture(t, 150);
  await writeMemory({ project: root, name: "despliegue", description: "Destino del despliegue", body: "Se despliega en Fly.", paths: ["src/deploy.mjs"] });
  await memoryEntries(root);

  assert.deepEqual(await entryReads(root, () => nextAction({ project: root })), []);
  assert.deepEqual(await entryReads(root, () => writeMemory({ project: root, name: "nuevo", description: "Un hecho nuevo", body: "Algo." })), ["nuevo.md"]);

  await writeFile(join(root, "src", "deploy.mjs"), "export const target = 'otro';\n", "utf8");
  let marked;
  const opened = await entryReads(root, async () => { marked = await markStaleMemory(root, ["src/deploy.mjs"]); });
  assert.deepEqual(marked, ["despliegue"]);
  assert.deepEqual([...new Set(opened)], ["despliegue.md"]);
  assert.match((await memorySnapshot(root)).context, /despliegue\.md\) — Destino del despliegue · OBSOLETA/);
});

test("lo que cambia fuera de Nilo se ve en la siguiente lectura, y un catálogo perdido o roto se rehace", async (t) => {
  const root = await fixture(t, 20);
  await memoryEntries(root);
  const file = join(memoryDir(root), "hecho-005.md");
  await writeFile(file, renderMemoryEntry({ name: "hecho-005", description: "Editado a mano por el propietario", type: "project", sources: [], stale: null, body: "Otro cuerpo." }), "utf8");
  await utimes(file, new Date(), new Date(Date.now() + 5_000));
  await writeFile(join(memoryDir(root), "a-mano.md"), renderMemoryEntry({ name: "a-mano", description: "Escrito sin Nilo", type: "user", sources: [], stale: null, body: "Hola." }), "utf8");
  await unlink(join(memoryDir(root), "hecho-010.md"));

  const listed = await memoryEntries(root);
  const names = listed.map((entry) => entry.name);
  assert.equal(listed.find((entry) => entry.name === "hecho-005").description, "Editado a mano por el propietario");
  assert.ok(names.includes("a-mano"));
  assert.ok(!names.includes("hecho-010"));
  assert.deepEqual(listed.map(({ size: _size, mtime_ms: _mtime, sha256: _hash, topic: _topic, ...entry }) => entry),
    (await readMemory(root)).map(({ body: _body, ...entry }) => entry));

  await writeFile(catalogFile(root), "{ roto", "utf8");
  assert.equal((await memoryStatus({ project: root })).entries.length, 20);
  await rm(catalogFile(root));
  assert.equal((await memoryEntries(root)).length, 20);
  assert.equal(JSON.parse(await readFile(catalogFile(root), "utf8")).entries.length, 20);

  // La decisión de `next` no escribe (V1, 22.4.1): sin catálogo concilia en memoria y no lo guarda; con él no abre las entradas.
  await rm(catalogFile(root));
  await nextAction({ project: root });
  assert.equal(await exists(catalogFile(root)), false);
  await memoryEntries(root);
  assert.deepEqual(await entryReads(root, () => nextAction({ project: root })), []);
});
