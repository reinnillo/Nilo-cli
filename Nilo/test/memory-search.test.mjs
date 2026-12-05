import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, unlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { markStaleMemory, memoryStatus, removeMemory, renderMemoryEntry, searchMemory, showMemory, syncMemoryIndex, writeMemory } from "#knowledge/memory";

process.env.NILO_HOME = join(tmpdir(), `nilo-home-busqueda-${process.pid}`);
const CLI = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
const APPS = ["facturas", "nominas", "almacen", "ventas", "clientes"];
const memoryDir = (root) => join(root, ".Nilo", "memory");

async function fixture(t, count = 300) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-busqueda-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "ecosistema");
  await mkdir(created, { recursive: true });
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Ecosistema", scm: "none" }));
  for (const app of APPS) {
    await mkdir(join(created, app, ".git"), { recursive: true });
    await mkdir(join(created, app, "src"), { recursive: true });
    await writeFile(join(created, app, "src", "proxy.mjs"), `export const app = "${app}";\n`, "utf8");
  }
  const root = await resolveProject(created);
  await mkdir(memoryDir(root), { recursive: true });
  for (let index = 0; index < count; index += 1) {
    const app = APPS[index % APPS.length];
    const name = `hecho-${String(index).padStart(3, "0")}`;
    await writeFile(join(memoryDir(root), `${name}.md`), renderMemoryEntry({ name, description: `Dato ${index} de ${app}`, type: "project",
      sources: [{ path: `${app}/src/proxy.mjs`, sha256: "0".repeat(64) }], stale: null, body: `Algo que se sabe de ${app} número ${index}.` }), "utf8");
  }
  return root;
}

test("MEM1: la memoria se busca por lo que dice su cuerpo, por app y sin mayúsculas ni acentos", async (t) => {
  const root = await fixture(t);
  await writeFile(join(memoryDir(root), "despliegue-facturas.md"), renderMemoryEntry({ name: "despliegue-facturas", description: "Cómo se publica",
    type: "project", sources: [{ path: "facturas/src/proxy.mjs", sha256: "0".repeat(64) }], stale: null,
    body: "El proxy de facturas se despliega con la canalización de Zanahoria." }), "utf8");
  await writeFile(join(memoryDir(root), "zanahoria-nominas.md"), renderMemoryEntry({ name: "zanahoria-nominas", description: "Otra app con el mismo término",
    type: "reference", sources: [{ path: "nominas/src/proxy.mjs", sha256: "0".repeat(64) }], stale: null, body: "Nóminas también nombra la zanahoria." }), "utf8");

  const found = await searchMemory({ project: root, query: "ZANAHÓRIA" });
  assert.deepEqual(found.results.map((entry) => entry.name).sort(), ["despliegue-facturas", "zanahoria-nominas"]);
  assert.deepEqual(found.topics, { facturas: 1, nominas: 1 });
  assert.equal(found.results[0].name, "zanahoria-nominas", "nombre y descripción pesan más que el cuerpo");

  const filtered = await searchMemory({ project: root, query: "zanahoria", topic: "facturas" });
  assert.deepEqual(filtered.results.map((entry) => entry.name), ["despliegue-facturas"]);
  assert.equal(filtered.results[0].topic, "facturas");
  assert.match(filtered.results[0].line, /^- \[despliegue-facturas\]\(despliegue-facturas\.md\) — Cómo se publica$/);
  assert.deepEqual((await searchMemory({ project: root, query: "zanahoria", type: "reference" })).results.map((entry) => entry.name), ["zanahoria-nominas"]);
  assert.deepEqual((await searchMemory({ project: root, query: "nóminas" })).topics, { nominas: 61 });
  assert.equal((await searchMemory({ project: root, query: "inexistente" })).total, 0);

  const shown = await showMemory({ project: root, names: ["despliegue-facturas"] });
  assert.equal(shown.entries[0].body, "El proxy de facturas se despliega con la canalización de Zanahoria.");
  assert.equal(shown.entries[0].topic, "facturas");
  await assert.rejects(showMemory({ project: root, names: ["no-existe"] }), /MEMORY-NOT-FOUND/);
  assert.equal((await memoryStatus({ project: root })).topics.facturas, 61);
});

test("MEM1: añadir, reescribir, borrar, marcar obsoleta y lo hecho a mano se ven en la siguiente búsqueda", async (t) => {
  const root = await fixture(t, 40);
  await syncMemoryIndex({ project: root });
  const names = async (query, options = {}) => (await searchMemory({ project: root, query, ...options })).results.map((entry) => entry.name);

  await writeMemory({ project: root, name: "cola-pagos", description: "Cola de pagos", body: "Los pagos usan RabbitMQ.", paths: ["ventas/src/proxy.mjs"] });
  assert.deepEqual(await names("rabbitmq"), ["cola-pagos"]);
  assert.equal((await searchMemory({ project: root, query: "rabbitmq" })).results[0].topic, "ventas");
  await writeMemory({ project: root, name: "cola-pagos", description: "Cola de pagos", body: "Los pagos usan Kafka.", paths: ["ventas/src/proxy.mjs"], topic: "pagos" });
  assert.deepEqual(await names("rabbitmq"), []);
  assert.deepEqual(await names("kafka", { topic: "pagos" }), ["cola-pagos"]);

  await writeFile(join(root, "ventas", "src", "proxy.mjs"), "export const app = 'otra';\n", "utf8");
  await markStaleMemory(root, ["ventas/src/proxy.mjs"]);
  assert.equal((await searchMemory({ project: root, query: "kafka" })).results[0].stale, true);

  await removeMemory({ project: root, name: "cola-pagos" });
  assert.deepEqual(await names("kafka"), []);

  // El propietario edita, añade y borra a mano.
  const edited = join(memoryDir(root), "hecho-007.md");
  await writeFile(edited, renderMemoryEntry({ name: "hecho-007", description: "Editado a mano", type: "project", sources: [], stale: null, body: "Habla de Ornitorrinco." }), "utf8");
  await utimes(edited, new Date(), new Date(Date.now() + 5_000));
  await writeFile(join(memoryDir(root), "a-mano.md"), renderMemoryEntry({ name: "a-mano", description: "Escrito sin Nilo", type: "user", sources: [], stale: null, body: "Le gusta el Ornitorrinco." }), "utf8");
  await unlink(join(memoryDir(root), "hecho-008.md"));
  assert.deepEqual((await names("ornitorrinco")).sort(), ["a-mano", "hecho-007"]);
  assert.deepEqual(await names("dato 8"), (await names("dato 8")).filter((name) => name !== "hecho-008"));
  assert.ok(!(await names("dato 8", { max: 100 })).includes("hecho-008"));
});

test("MEM1: memory:search y memory:show por la CLI, y --topic se valida", async (t) => {
  const root = await fixture(t, 10);
  await syncMemoryIndex({ project: root });
  const run = (...args) => JSON.parse(execFileSync(process.execPath, [CLI, ...args, "--project", root], { encoding: "utf8" }));
  const added = run("memory:add", "--name", "puerto-api", "--description", "Puerto de la API", "--body", "La API escucha en el 8443.", "--topic", "api");
  assert.equal(added.entry.topic, "api");
  assert.deepEqual(run("memory:search", "8443").results.map((entry) => entry.name), ["puerto-api"]);
  assert.equal(run("memory:show", "puerto-api").entries[0].body, "La API escucha en el 8443.");
  assert.throws(() => run("memory:add", "--name", "x-y", "--description", "X", "--body", "Y", "--topic", "Con Mayúsculas"), /MEMORY-TOPIC-INVALID/);
});
