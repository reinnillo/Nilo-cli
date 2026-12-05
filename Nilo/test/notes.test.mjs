import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { areaDecision, harnessArea } from "#work/harness-areas";
import { addNote, closeNote, listNotes, reopenNote, searchNotes, showNotes } from "#knowledge/notes";
import { memoryStatus } from "#knowledge/memory";

process.env.NILO_HOME = join(tmpdir(), `nilo-home-notas-${process.pid}`);
const CLI = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));

async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-notas-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "proyecto");
  await mkdir(join(created, "facturas"), { recursive: true });
  await writeFile(join(created, "facturas", "proxy.mjs"), "export const TIMEOUT = 30_000;\n");
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Notas", scm: "none" }));
  return resolveProject(created);
}

test("NT1: lo que queda para después es una nota con número, tema y estado, que se busca, se cierra y se reabre", async (t) => {
  const root = await fixture(t);
  // Hasta 1.3.0 la guía mandaba esto a la memoria o a .Nilo/docs/, sin estado ni forma de listarlo.
  const first = await addNote({ project: root, title: "Revisar el timeout del proxy de facturas", kind: "mejora",
    body: "El proxy corta a los 30 s y las exportaciones grandes fallan. Investigado: el límite está en el proxy, no en la API.", paths: ["facturas/proxy.mjs"] });
  assert.equal(first.status, "created");
  assert.equal(first.note.id, "N-001");
  assert.equal(first.note.file, ".Nilo/notes/N-001-revisar-el-timeout-del-proxy-de-facturas.md");
  assert.equal(first.note.status, "abierta");
  assert.deepEqual(first.similar, []);
  const other = await addNote({ project: root, title: "Color de los botones", kind: "idea", topic: "marca", body: "Probar el verde oliva." });
  assert.equal(other.note.id, "N-002");
  assert.equal(other.note.topic, "marca");

  // Se busca por título, cuerpo y ruta citada, sin mayúsculas ni acentos, y se filtra.
  for (const query of ["TIMEOUT proxy", "exportaciónes grandes", "facturas/proxy.mjs"]) {
    assert.deepEqual((await searchNotes({ project: root, query })).results.map((note) => note.id), ["N-001"], query);
  }
  assert.deepEqual((await searchNotes({ project: root, query: "verde", topic: "marca", kind: "idea" })).results.map((note) => note.id), ["N-002"]);
  assert.deepEqual((await searchNotes({ project: root, query: "verde", kind: "error" })).results, []);

  // Una parecida avisa; --to amplía la existente en vez de duplicarla.
  const similar = await addNote({ project: root, title: "Timeout del proxy en exportaciones", kind: "error",
    body: "Las exportaciones grandes fallan por el timeout del proxy de facturas.", paths: ["facturas/proxy.mjs"] });
  assert.deepEqual(similar.similar.map((note) => note.id), ["N-001"]);
  assert.match(similar.similar_hint, /note:add --to/);
  const observed = await addNote({ project: root, to: "N-001", body: "También pasa con los informes mensuales.", now: () => new Date("2026-12-06T10:00:00Z") });
  assert.equal(observed.status, "observed");
  const [shown] = (await showNotes({ project: root, ids: ["N-001"] })).notes;
  assert.match(shown.body, /## Observaciones\n\n- 2026-12-06 \(propietario\): También pasa con los informes mensuales\.$/);

  // Cerrar: duplicada (pasa su contenido a la otra), resuelta con su prueba, descartada con su motivo; y reabrir.
  const duplicate = await closeNote({ project: root, id: "N-003", as: "duplicada", duplicateOf: "N-001" });
  assert.equal(duplicate.note.closure.duplicate_of, "N-001");
  assert.match((await showNotes({ project: root, ids: ["N-001"] })).notes[0].body, /De N-003 \(Timeout del proxy en exportaciones\), cerrada como duplicada/);
  await assert.rejects(closeNote({ project: root, id: "N-001", as: "resuelta" }), /NOTE-EVIDENCE-REQUIRED/);
  const resolved = await closeNote({ project: root, id: "N-001", as: "resuelta", evidence: "El timeout sube a 120 s en el commit abc123", paths: ["facturas/proxy.mjs"] });
  assert.equal(resolved.note.status, "cerrada");
  assert.equal(resolved.note.closure.sources[0].path, "facturas/proxy.mjs");
  assert.deepEqual((await searchNotes({ project: root, query: "timeout proxy" })).results, [], "por defecto, sólo las abiertas");
  assert.deepEqual((await searchNotes({ project: root, query: "timeout proxy", status: "cerrada" })).results.map((note) => note.id).sort(), ["N-001", "N-003"]);
  await closeNote({ project: root, id: "N-002", as: "descartada", reason: "La marca ya decidió el azul" });
  const reopened = await reopenNote({ project: root, id: "N-002" });
  assert.equal(reopened.note.status, "abierta");
  assert.match((await showNotes({ project: root, ids: ["N-002"] })).notes[0].body, /Reabierta; estaba cerrada como descartada: La marca ya decidió el azul/);
  const listed = await listNotes({ project: root, status: "todas" });
  assert.deepEqual(listed.topics.marca, { abiertas: 1, cerradas: 0 });
  assert.equal(listed.notes.marca[0].id, "N-002");

  // Una nota no es memoria: no aparece en MEMORY.md ni en la memoria.
  assert.equal((await memoryStatus({ project: root })).entries.length, 0);
  assert.deepEqual((await readdir(join(root, ".Nilo", "memory")).catch(() => [])).filter((name) => /N-\d/.test(name)), []);
});

test("NT1: secretos, gate, cambios a mano, números repetidos y la CLI", async (t) => {
  const root = await fixture(t);
  await assert.rejects(addNote({ project: root, title: "La clave del panel", body: "password=supersecreto123" }), /NOTE-SENSITIVE/);
  const decision = areaDecision(harnessArea(".Nilo/notes/N-001-algo.md"), ".Nilo/notes/N-001-algo.md");
  assert.equal(decision.decision, "deny");
  assert.match(decision.reason, /nilo note:add/);

  const run = (...args) => JSON.parse(execFileSync(process.execPath, [CLI, ...args, "--project", root], { encoding: "utf8" }));
  assert.equal(run("note:add", "--title", "Migrar la cola a Redis", "--body", "La cola en memoria pierde trabajos al reiniciar.", "--kind", "mejora").note.id, "N-001");
  assert.deepEqual(run("note:search", "reiniciar").results.map((note) => note.id), ["N-001"]);
  assert.equal(run("note:close", "N-001", "--discarded", "--reason", "Ya no usamos la cola").note.closure.as, "descartada");
  assert.equal(run("note:reopen", "N-001").note.status, "abierta");
  assert.equal(run("note:show", "N-001").notes[0].title, "Migrar la cola a Redis");

  // El propietario edita a mano: la búsqueda siguiente lo ve.
  const file = join(root, ".Nilo", "notes", "N-001-migrar-la-cola-a-redis.md");
  await writeFile(file, (await readFile(file, "utf8")).replace("pierde trabajos", "pierde pedidos de zanahorias"), "utf8");
  await utimes(file, new Date(), new Date(Date.now() + 5_000));
  assert.deepEqual((await searchNotes({ project: root, query: "zanahorias" })).results.map((note) => note.id), ["N-001"]);

  // Dos máquinas que crearon a la vez: dos ficheros con el mismo número; la lista lo avisa.
  await writeFile(join(root, ".Nilo", "notes", "N-001-otra-cosa.md"), "---\nid: N-001\ntitle: \"Otra cosa\"\nmetadata:\n  kind: idea\n  status: abierta\n---\n\nAlgo.\n", "utf8");
  const listed = await listNotes({ project: root });
  assert.equal(listed.repeated_ids[0].id, "N-001");
  await assert.rejects(showNotes({ project: root, ids: ["N-001"] }), /NOTE-ID-AMBIGUOUS/);
  assert.equal((await addNote({ project: root, title: "Siguiente número", body: "x" })).note.id, "N-002");
});
