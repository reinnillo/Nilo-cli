import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { MEMORY_INDEX_BUDGET, memoryContext, memoryCuration, rebuildMemoryViews, renderMemoryEntry, searchMemory, writeMemory } from "#knowledge/memory";

process.env.NILO_HOME = join(tmpdir(), `nilo-home-vista-${process.pid}`);
const memoryDir = (root) => join(root, ".Nilo", "memory");

async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-vista-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "proyecto");
  await mkdir(created, { recursive: true });
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Vista", scm: "none" }));
  const root = await resolveProject(created);
  await mkdir(memoryDir(root), { recursive: true });
  return root;
}

const description = (index) => `Hecho ${index} del proyecto, con una descripción de casi doscientos caracteres ${"·".repeat(120)}`;

test("MEM2: la memoria guarda mil entradas sin tope y cada sesión recibe el núcleo y el mapa dentro del presupuesto", async (t) => {
  const root = await fixture(t);
  for (let index = 0; index < 1000; index += 1) {
    const name = `hecho-${String(index).padStart(4, "0")}`;
    await writeFile(join(memoryDir(root), `${name}.md`), renderMemoryEntry({ name, description: description(index), type: index % 50 ? "project" : "reference",
      sources: [], stale: null, body: index === 777 ? "El puerto del panel es el 9443." : "Detalle." }), "utf8");
  }
  // Hasta 1.3.0 esto fallaba con MEMORY-INDEX-FULL: el índice ya pasaba de 25.000 bytes.
  const added = await writeMemory({ project: root, name: "preferencia", description: "El propietario quiere respuestas en español", type: "feedback", body: "Siempre en español." });
  assert.equal(added.status, "created");
  await writeMemory({ project: root, name: "antigua", description: "Una preferencia vieja sin fecha", type: "feedback", body: "x" });
  await writeMemory({ project: root, name: "fijada", description: "Lo que toda sesión debe saber del despliegue", type: "project", body: "Se despliega con fly.", core: true });

  const view = await readFile(join(memoryDir(root), "MEMORY.md"), "utf8");
  assert.ok(view.split("\n").length - 1 <= MEMORY_INDEX_BUDGET.lines);
  assert.ok(Buffer.byteLength(view, "utf8") <= MEMORY_INDEX_BUDGET.bytes);
  assert.match(view, /^1003 entradas en 1 tema\./m);
  const core = view.split("## Núcleo")[1].split("## Temas")[0].split("\n").filter((line) => line.startsWith("- ["));
  // Lo fijado con --core va primero; las dos preferencias son del mismo día, así que van por nombre.
  assert.deepEqual(core.map((line) => /\[([^\]]+)\]/.exec(line)[1]), ["fijada", "antigua", "preferencia"]);
  assert.match(view, /^- general: 1003 entradas$/m);
  assert.match(view, /^Fuera de esta vista: \d+ entradas más\. Búscalas con `nilo memory:search "consulta"`\.$/m);
  assert.doesNotMatch(view, /\[hecho-0777\]/, "una entrada que no es del núcleo y no cabe no va en la vista");
  assert.deepEqual((await searchMemory({ project: root, query: "puerto panel" })).results.map((entry) => entry.name), ["hecho-0777"]);
  assert.match(await memoryContext(root), /Memoria del proyecto/);
  assert.equal(await memoryCuration(root, { scanChanged: false }), null, "el tamaño no es trabajo pendiente");
});

test("MEM2: el núcleo va fijadas, preferencias y propietario, las más recientes primero; upgrade rehace la vista con esta forma", async (t) => {
  const root = await fixture(t);
  const day = (date) => () => new Date(`${date}T12:00:00Z`);
  await writeMemory({ project: root, name: "usuario", description: "Quién es el propietario", type: "user", body: "x", now: day("2026-12-03") });
  await writeMemory({ project: root, name: "pref-vieja", description: "Preferencia vieja", type: "feedback", body: "x", now: day("2026-12-01") });
  await writeMemory({ project: root, name: "pref-nueva", description: "Preferencia nueva", type: "feedback", body: "x", now: day("2026-12-04") });
  await writeMemory({ project: root, name: "fijada", description: "Fijada al núcleo", type: "reference", body: "x", core: true, now: day("2026-11-01") });
  await writeMemory({ project: root, name: "suelta", description: "Un dato del proyecto", type: "project", body: "x", now: day("2026-12-05") });
  const view = await readFile(join(memoryDir(root), "MEMORY.md"), "utf8");
  const names = (section) => view.split(`## ${section}`)[1].split("## ")[0].split("\n").filter((line) => line.startsWith("- [")).map((line) => /\[([^\]]+)\]/.exec(line)[1]);
  assert.deepEqual(names("Núcleo"), ["fijada", "pref-nueva", "pref-vieja", "usuario"]);
  assert.deepEqual(names("Otras entradas"), ["suelta"]);
  assert.match(await readFile(join(memoryDir(root), "fijada.md"), "utf8"), /\n {2}core: true\n(?:[\s\S]*\n)? {2}updated: "2026-11-01"\n---/);

  // Una instalación de 1.3.0 tenía MEMORY.md con una línea por entrada: upgrade la rehace con la vista.
  await writeFile(join(memoryDir(root), "MEMORY.md"), "# Memoria del proyecto\n\nUna línea por entrada; el detalle está en su fichero. Lo escribe `nilo memory:add`.\n\n- [suelta](suelta.md) — Un dato del proyecto\n", "utf8");
  await rm(join(root, ".Nilo", "runtime", "memory"), { recursive: true, force: true });
  const rebuilt = await rebuildMemoryViews(root);
  assert.equal(rebuilt.status, "synced");
  assert.equal(await readFile(join(memoryDir(root), "MEMORY.md"), "utf8"), view);
  assert.deepEqual((await searchMemory({ project: root, query: "dato proyecto" })).results.map((entry) => entry.name), ["suelta"]);
});
