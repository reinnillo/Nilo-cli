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
import { MEMORY_INDEX_BUDGET, indexBudget, markStaleMemory, memoryCuration, memoryStatus, parseMemoryEntry, readMemory, removeMemory, renderMemoryEntry, writeMemory } from "#knowledge/memory";
import { memoryMaintenanceStatus } from "#knowledge/memory-maintenance-status";
import { scanChangedSources } from "#knowledge/entry-files";
import { getWorkItem } from "#work/work-items";
import { blockOf } from "#work/blocks";
import { readBlockRecord } from "#work/block-record";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";
import { UNIT, auditar, entregar, proyecto } from "./support/code-cycle.mjs";

process.env.NILO_HOME = join(tmpdir(), `nilo-home-memoria-${process.pid}`);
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

test("el curador detecta cambios externos en las fuentes sin esperar al PASS de un bloque", async (t) => {
  const root = await fixture(t);
  await writeMemory({ project: root, name: "despliegue", description: "Destino del despliegue", body: "Se despliega en Fly.", paths: ["src/deploy.mjs"] });
  await writeFile(join(root, "src", "deploy.mjs"), "export const target = 'otro';\n", "utf8");
  const curation = await memoryCuration(root);
  assert.ok(curation, "el cambio externo debe proponer revisión");
  assert.ok(JSON.stringify(curation).includes("despliegue"));
});

test("la revisión de fuentes respeta el presupuesto y declara lo que no alcanzó a revisar", async (t) => {
  const root = await fixture(t);
  await writeMemory({ project: root, name: "despliegue", description: "Destino del despliegue", body: "Fly", paths: ["src/deploy.mjs", "package.json"] });
  const result = await scanChangedSources(root, await readMemory(root), { maxSources: 1, maxBytes: 1024 });
  assert.equal(result.checked, 1);
  assert.equal(result.unchecked, 1);
  const next = await scanChangedSources(root, await readMemory(root), { maxSources: 1, maxBytes: 1024, cursor: result.next_cursor });
  assert.equal(next.checked, 1);
  assert.equal(next.next_cursor, 0);
  const noBytes = await scanChangedSources(root, await readMemory(root), { maxSources: 10, maxBytes: 0 });
  assert.equal(noBytes.checked, 0);
  assert.equal(noBytes.unchecked, 2);
  const unknown = await scanChangedSources(root, [{ name: "ajena", sources: [{ path: "src/deploy.mjs", sha256: null }] }]);
  assert.equal(unknown.checked, 0);
  assert.equal(unknown.unchecked, 1, "una fuente sin huella no se presenta como revisada");
});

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
  assert.equal(index.split("\n").filter((line) => line.startsWith("- [")).length, 1);

  // Reescribirla con el mismo nombre la actualiza: un solo fichero, una sola línea.
  const again = await writeMemory({ project: root, name: "despliegue", description: "Cómo se despliega el servicio", body: "Con Fly.", paths: [] });
  assert.equal(again.status, "updated");
  assert.deepEqual((await readdir(memoryDir(root))).sort(), ["MEMORY.md", "despliegue.md"]);
  assert.equal((await readFile(join(memoryDir(root), "MEMORY.md"), "utf8")).split("\n").filter((line) => line.startsWith("- [")).length, 1);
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

test("memory:add rechaza secretos, fuentes sensibles o ajenas y descripciones repetidas, pero no por tamaño: la memoria no tiene tope", async (t) => {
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
  await assert.rejects(writeMemory({ ...base, name: "otra", description: "  primera ENTRADA " }), /MEMORY-DUPLICATE: la descripción coincide con uno/);

  // MEM2 (1.4.0): hasta 1.3.0 la entrada que desbordaba el índice se rechazaba (MEMORY-INDEX-FULL). Ahora se guarda,
  // y la vista que se entrega sigue cabiendo en lo que el proveedor carga, con lo que no cabe contado.
  for (let added = 1; added <= MEMORY_INDEX_BUDGET.lines + 50; added += 1) {
    await writeMemory({ project: root, name: `e-${added}`, description: `Entrada ${added} con una descripción larga para llenar la vista ${"x".repeat(120)}`, body: "x" });
  }
  const status = await memoryStatus({ project: root });
  assert.equal(status.entries.length, MEMORY_INDEX_BUDGET.lines + 51);
  assert.equal(status.budget.within, true);
  assert.ok(status.budget.lines <= MEMORY_INDEX_BUDGET.lines && status.budget.bytes <= MEMORY_INDEX_BUDGET.bytes);
  assert.ok(status.budget.omitted.entries > 0, "lo que no cabe se cuenta, no se pierde");
  // LM1 (1.8.0): llena es lo normal, y el dato lo dice en vez de parecer una cuota al límite.
  assert.deepEqual([status.budget.state, /es lo normal.*No hay que hacer nada/.test(status.budget.means)], ["full", true]);
  assert.match(await readFile(join(memoryDir(root), "MEMORY.md"), "utf8"), /Fuera de esta vista: \d+ entradas más/);
});

test("LM1: la medida de la vista dice si cabe entera, si está llena o si el núcleo no cabe, y sólo lo último pide algo", () => {
  const entries = (count, core) => Array.from({ length: count }, (_, index) => ({ name: `e-${index}`, file: `e-${index}.md`, topic: "tema", type: core ? "feedback" : "project",
    description: `Entrada ${index} ${"x".repeat(120)}`, sources: [], core }));
  for (const [list, state, means] of [[entries(3, false), "whole", /lleva la memoria entera/], [entries(300, false), "full", /es lo normal/], [entries(300, true), "core-omitted", /\d+ de las 300 entradas del núcleo.*junta o reescribe/]]) {
    const budget = indexBudget(list);
    assert.equal(budget.state, state);
    assert.match(budget.means, means);
    assert.equal(budget.within, true, "por esto no bastaba: es verdad en los tres");
    assert.equal(/junta o reescribe/.test(budget.means), state === "core-omitted");
  }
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

/**
 * El curador (M3, 17.0.0): al commitear el PASS de un bloque, las entradas que
 * citan lo commiteado y ya no dicen lo que hay quedan obsoletas; `next` propone
 * ponerlas al día y reescribirlas las renueva.
 */
test("markStaleMemory marca sólo las entradas cuyas fuentes del commit cambiaron, en su fichero y en el índice", async (t) => {
  const root = await fixture(t);
  await writeFile(join(root, "src", "otro.mjs"), "export const x = 1;\n", "utf8");
  await writeMemory({ project: root, name: "despliegue", description: "Cómo se despliega", body: "Fly", paths: ["src/deploy.mjs", "package.json"] });
  await writeMemory({ project: root, name: "paquete", description: "El nombre del paquete", body: "memoria", paths: ["package.json"] });
  await writeMemory({ project: root, name: "otro", description: "Lo que exporta otro", body: "x", paths: ["src/otro.mjs"] });
  await writeFile(join(root, "src", "deploy.mjs"), "export const target = 'render';\n", "utf8");
  await writeFile(join(root, "src", "otro.mjs"), "export const x = 2;\n", "utf8");

  // El commit tocó deploy.mjs (cambió) y package.json (igual); otro.mjs cambió pero no es del commit.
  const marked = await markStaleMemory(root, ["src/deploy.mjs", "package.json"], "2026-10-26T10:00:00.000Z");
  assert.deepEqual(marked, ["despliegue"]);
  const entries = Object.fromEntries((await readMemory(root)).map((entry) => [entry.name, entry]));
  assert.deepEqual(entries.despliegue.stale, { since: "2026-10-26T10:00:00.000Z", sources: ["src/deploy.mjs"] });
  assert.equal(entries.paquete.stale, null);
  assert.equal(entries.otro.stale, null, "lo que no commiteó el flujo no lo marca el curador; memory:list lo dice como changed");
  const index = await readFile(join(memoryDir(root), "MEMORY.md"), "utf8");
  assert.match(index, /^- \[despliegue\]\(despliegue\.md\) — Cómo se despliega · OBSOLETA/m);
  assert.doesNotMatch(index, /\[paquete\][^\n]*OBSOLETA/);
  assert.deepEqual(await markStaleMemory(root, []), [], "sin rutas no lee nada");

  const curation = await memoryCuration(root);
  assert.deepEqual(curation.stale, ["despliegue"]);
  assert.equal(curation.step.command, "nilo memory:list");

  // Reescribirla con memory:add renueva los hashes y le quita la marca.
  await writeMemory({ project: root, name: "despliegue", description: "Cómo se despliega", body: "Render", paths: ["src/deploy.mjs", "package.json"] });
  assert.equal((await readMemory(root)).find((entry) => entry.name === "despliegue").stale, null);
  assert.deepEqual((await memoryCuration(root)).changed, [{ name: "otro", sources: ["src/otro.mjs"] }]);
});

test("descripciones iguales se revisan sin asumir equivalencia; memory:remove sigue disponible", async (t) => {
  const root = await fixture(t);
  await writeMemory({ project: root, name: "uno", description: "Cómo se prueba", body: "npm test" });
  await mkdir(memoryDir(root), { recursive: true });
  await writeFile(join(memoryDir(root), "dos.md"), "---\nname: dos\ndescription: como se prueba\n---\nnode --test\n", "utf8");
  assert.deepEqual((await memoryStatus({ project: root })).duplicates, [["dos", "uno"]]);
  assert.equal(await memoryCuration(root), null);
  assert.equal((await memoryMaintenanceStatus(root)).step.command, "nilo memory:review");
  const removed = await removeMemory({ project: root, name: "dos" });
  assert.equal(removed.status, "removed");
  assert.doesNotMatch(await readFile(join(memoryDir(root), "MEMORY.md"), "utf8"), /\[dos\]/);
  assert.equal(await memoryCuration(root), null);
  await assert.rejects(removeMemory({ project: root, name: "dos" }), /MEMORY-NOT-FOUND/);

  // Muchas entradas no son un fallo (MEM2); un núcleo que no cabe entero en la vista sí se propone consolidar.
  for (let index = 0; index < MEMORY_INDEX_BUDGET.lines; index += 1) {
    await writeFile(join(memoryDir(root), `n-${index}.md`), `---\nname: n-${index}\ndescription: Nota ${index}\n---\nx\n`, "utf8");
  }
  assert.equal(await memoryCuration(root), null);
  for (let index = 0; index < MEMORY_INDEX_BUDGET.lines; index += 1) {
    await writeFile(join(memoryDir(root), `p-${index}.md`), `---\nname: p-${index}\ndescription: Preferencia ${index}\nmetadata:\n  type: feedback\n---\nx\n`, "utf8");
  }
  const over = await memoryCuration(root);
  assert.ok(over.core_omitted > 0);
  assert.match(over.step.why, /consolidar el núcleo/);
});

test("el PASS de un bloque marca obsoleta la memoria que cita lo commiteado y next propone ponerla al día", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-memoria-pass-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "memoria");
  await writeMemory({ project: root, name: "base", description: "Lo que exporta base", body: "base = 1", paths: ["src/base.mjs"] });
  await writeMemory({ project: root, name: "ignorados", description: "Qué ignora git", body: ".Nilo", paths: [".gitignore"] });
  const block = (await blockOf(root, UNIT)).ref;
  await writeFile(join(root, "src", "base.mjs"), "export const base = 2;\n", "utf8");
  await entregar(root);
  const run = await auditar(root);
  assert.equal(run.state, "COMPLETED");
  assert.equal((await getWorkItem(root, UNIT)).item.status, "DONE");

  const entries = Object.fromEntries((await readMemory(root)).map((entry) => [entry.name, entry]));
  assert.deepEqual(entries.base.stale?.sources, ["src/base.mjs"]);
  assert.equal(entries.ignorados.stale, null);
  const record = (await readBlockRecord(root, block)).entries.at(-1);
  assert.deepEqual(record.memory_stale, ["base"]);

  const payload = await nextAction({ project: root });
  assert.deepEqual(payload.memory?.stale, ["base"]);
  assert.equal(payload.next.command, "nilo memory:review", "sin otro trabajo, la revisión de memoria es el paso");
  assert.equal(payload.next.guide, "knowledge-placement");
  await writeMemory({ project: root, name: "base", description: "Lo que exporta base", body: "base = 2", paths: ["src/base.mjs"] });
  const after = await nextAction({ project: root });
  assert.equal(after.memory, undefined);
  assert.notEqual(after.next.command, "nilo memory:list");
});
