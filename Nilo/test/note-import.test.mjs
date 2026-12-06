import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { applyUpgradePlan, planUpgrade } from "#install/migrations";
import { memoryEntries, writeMemory } from "#knowledge/memory";
import { listNotes, showNotes } from "#knowledge/notes";
import { importNote, importReport, restoreImport } from "#knowledge/note-import";
import { applyNextEffects, nextDecision } from "#work/next";
import { planningSession } from "./support/planning.mjs";

process.env.NILO_HOME = join(tmpdir(), `nilo-home-notas-traslado-${process.pid}`);

async function installed(t, name) {
  const directory = await mkdtemp(join(tmpdir(), `nilo-notas-traslado-${name}-`));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await applyInstallPlan(await buildInstallPlan({ project: directory, name: "Traslado", scm: "none" }));
  const root = await resolveProject(directory);
  await mkdir(join(root, "facturas"), { recursive: true });
  await writeFile(join(root, "facturas", "proxy.mjs"), "export const timeout = 30_000;\n", "utf8");
  return root;
}

const PENDIENTE = "# Pendientes del proxy\n\nRevisar el timeout del proxy: las exportaciones grandes fallan a los 30 s.\n";
const memoryFile = (root, file) => readFile(join(root, ".Nilo", "memory", file), "utf8");
const openNotes = async (root) => Object.values((await listNotes({ project: root })).notes).flat();

test("NT5: una entrada de memoria y un documento de .Nilo/docs/ pasan a nota con su contenido, salen de su sitio y se restauran igual", async (t) => {
  const root = await installed(t, "traslado");
  await writeMemory({ project: root, name: "pendiente-proxy", description: "Pendiente: revisar el timeout del proxy de facturas",
    body: "Pendiente: revisar el timeout del proxy; corta a los 30 s.", paths: ["facturas/proxy.mjs"] });
  await writeMemory({ project: root, name: "despliegue", description: "Cómo se despliega", body: "Con fly deploy desde main." });
  const [entry] = (await memoryEntries(root)).filter((candidate) => candidate.name === "pendiente-proxy");
  const original = await memoryFile(root, entry.file);
  const index = await readFile(join(root, ".Nilo", "memory", "MEMORY.md"), "utf8");
  await mkdir(join(root, ".Nilo", "docs"), { recursive: true });
  await writeFile(join(root, ".Nilo", "docs", "pendientes.md"), PENDIENTE, "utf8");
  const outside = await readFile(join(root, "facturas", "proxy.mjs"), "utf8");

  const fromMemory = await importNote({ project: root, memory: "pendiente-proxy" });
  const [memoryNote] = (await showNotes({ project: root, ids: [fromMemory.note] })).notes;
  assert.equal(memoryNote.title, "Pendiente: revisar el timeout del proxy de facturas");
  assert.match(memoryNote.body, /corta a los 30 s/);
  assert.deepEqual(memoryNote.sources.map((source) => source.path), ["facturas/proxy.mjs"], "las fuentes del original");
  assert.equal(memoryNote.origin, "memoria pendiente-proxy");
  assert.deepEqual((await memoryEntries(root)).map((candidate) => candidate.name), ["despliegue"], "sale de la memoria");
  assert.doesNotMatch(await readFile(join(root, ".Nilo", "memory", "MEMORY.md"), "utf8"), /pendiente-proxy/, "y de su índice");

  const fromDoc = await importNote({ project: root, doc: ".Nilo/docs/pendientes.md", kind: "error" });
  const [docNote] = (await showNotes({ project: root, ids: [fromDoc.note] })).notes;
  assert.deepEqual([docNote.title, docNote.kind], ["Pendientes del proxy", "error"]);
  assert.match(docNote.body, /exportaciones grandes fallan/);
  assert.deepEqual(await readdir(join(root, ".Nilo", "docs")), [], "el documento sale de su sitio");
  assert.equal((await openNotes(root)).length, 2);

  const report = await importReport({ project: root });
  assert.deepEqual(report.imported.map((entry) => entry.note), [fromMemory.note, fromDoc.note]);

  // Lo que no es un documento de .Nilo/docs/ no se traslada, y no se toca.
  await assert.rejects(importNote({ project: root, doc: "facturas/proxy.mjs" }), /NOTE-IMPORT-DOC-INVALID/);
  await assert.rejects(importNote({ project: root, doc: ".Nilo/docs/../../facturas/proxy.mjs" }), /NOTE-IMPORT-DOC-INVALID|fuera/);
  assert.equal(await readFile(join(root, "facturas", "proxy.mjs"), "utf8"), outside);

  // Se restaura igual, y su nota se descarta.
  await restoreImport({ project: root, id: fromMemory.restore.split("--id ")[1] });
  await restoreImport({ project: root, id: fromDoc.restore.split("--id ")[1] });
  assert.equal(await memoryFile(root, entry.file), original);
  assert.equal(await readFile(join(root, ".Nilo", "memory", "MEMORY.md"), "utf8"), index);
  assert.equal(await readFile(join(root, ".Nilo", "docs", "pendientes.md"), "utf8"), PENDIENTE);
  assert.deepEqual(await openNotes(root), []);
  assert.equal((await importReport({ project: root })).restored.length, 2);
  // Restaurar otra vez no hace nada, y lo que ocupa su sitio no se sustituye.
  await restoreImport({ project: root, id: fromDoc.restore.split("--id ")[1] });
  const again = await importNote({ project: root, doc: ".Nilo/docs/pendientes.md" });
  await writeFile(join(root, ".Nilo", "docs", "pendientes.md"), "otro\n", "utf8");
  await assert.rejects(restoreImport({ project: root, id: again.restore.split("--id ")[1] }), /NOTE-IMPORT-RESTORE-CONFLICT/);
  assert.equal(await readFile(join(root, ".Nilo", "docs", "pendientes.md"), "utf8"), "otro\n");
});

test("NT5: tras actualizar desde antes de 1.4.0, next propone una sola vez revisar la memoria y .Nilo/docs/, y sin nada que revisar no la propone", async (t) => {
  for (const loose of [true, false]) {
    const root = await installed(t, loose ? "con" : "sin");
    const env = { ...process.env, NILO_HOME: join(root, "home-test") };
    if (loose) await writeMemory({ project: root, name: "pendiente-proxy", description: "Pendiente: revisar el proxy", body: "Pendiente." });
    // La instalación es de antes de las notas.
    const manifestPath = join(root, ".Nilo", "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    await writeFile(manifestPath, JSON.stringify({ ...manifest, product: { ...manifest.product, version: "1.3.0", release_line: "1" } }));
    const sessionId = await planningSession(root);
    await applyUpgradePlan(await planUpgrade({ project: root, env }), { env });
    const first = await nextDecision({ project: root, sessionId });
    // Otro upgrade no la vuelve a pedir: el fichero es de next desde que existe, y lo que escribe el propio
    // upgrade en .Nilo/docs/ (sus avisos) no es algo que alguien dejó para después.
    const again = async () => (await planUpgrade({ project: root, env })).actions.filter((entry) => entry.path.endsWith("import-review.json"));
    if (!loose) {
      assert.equal(first.payload.notes_import, undefined);
      assert.ok((await readdir(join(root, ".Nilo", "docs"))).some((name) => name.startsWith("UPGRADE-")), "el upgrade dejó su aviso");
      assert.deepEqual(await again(), []);
      continue;
    }
    assert.match(first.payload.notes_import.message, /note:import:list/);
    await applyNextEffects(root, first.effects);
    assert.equal((await nextDecision({ project: root, sessionId })).payload.notes_import, undefined, "una sola vez");
    assert.deepEqual(await again(), [], "otro upgrade no la vuelve a proponer");
    await importNote({ project: root, memory: "pendiente-proxy" });
    const report = await importReport({ project: root });
    assert.equal(report.imported.length, 1);
    assert.ok(report.memory_index_bytes.now < report.memory_index_bytes.before, "el informe dice cuánto bajó el índice");
  }
});
