import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { addNote, closeNote, listNotes, notesToCheck, relatedNotes, searchNotes, showNotes } from "#knowledge/notes";
import { getWorkItem, updateWorkItem } from "#work/work-items";
import { updateWorkUnit } from "#work/work-update";
import { removeWorkUnit } from "#work/work-remove";
import { archiveDoneWork } from "#work/work-plan";
import { addAuthorizedWorkItem, planningSession } from "./support/planning.mjs";
import { CODE_UNIT, UNIT, auditarBloque, claimVivo, entregar, proyecto, soltar } from "./support/code-cycle.mjs";

process.env.NILO_HOME = join(tmpdir(), `nilo-home-notas-trabajo-${process.pid}`);

async function fixture(t, name) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-notas-trabajo-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  return proyecto(parent, name);
}

const PROXY = { title: "Revisar el timeout del proxy de facturas", kind: "mejora",
  body: "El proxy corta a los 30 s y las exportaciones grandes fallan.", paths: ["src/base.mjs"] };
const stateOf = async (root, id) => (await showNotes({ project: root, ids: [id] })).notes[0];
const listed = async (root, status) => Object.values((await listNotes({ project: root, ...(status ? { status } : {}) })).notes).flat()
  .map((entry) => [entry.id, entry.state]).sort();

test("NT2: una unit que cita una nota la pone en trabajo, la resuelve al llegar a DONE por cualquier camino y la reabre si se retira", async (t) => {
  const root = await fixture(t, "enlace");
  const sessionId = await planningSession(root);
  const update = (id, notes) => updateWorkUnit({ project: root, id, spec: { notes }, reason: "La unit resuelve lo que anota la nota", sessionId });
  const note = (await addNote({ project: root, ...PROXY })).note;
  assert.equal(note.id, "N-001");

  // Hasta 1.3.0 la unit no podía citar la nota y nada la relacionaba con el trabajo.
  const byPath = await relatedNotes(root, [{ id: "x", goal: "Cambiar el helper base", write_set: ["src/**"] }]);
  assert.deepEqual(byPath.notes.map((entry) => [entry.id, entry.reason]), [["N-001", "cita src/base.mjs"]]);
  assert.match(byPath.hint, /campo notes/);
  const byText = await relatedNotes(root, [{ id: "x", goal: "Subir el timeout del proxy de facturas a 120 segundos", write_set: ["otra/**"] }]);
  assert.deepEqual(byText.notes.map((entry) => entry.id), ["N-001"]);
  assert.match(byText.notes[0].reason, /^habla de .*proxy/);
  assert.deepEqual((await relatedNotes(root, [{ id: "x", goal: "Pintar el botón de la portada", write_set: ["otra/**"] }])).notes, [], "nada se relaciona sólo por existir");

  // La unit sólo cita notas que existen y siguen abiertas.
  await assert.rejects(update(UNIT, ["N-099"]), /NOTE-NOT-FOUND/);
  await addNote({ project: root, title: "Algo ya descartado", body: "No hace falta." });
  await closeNote({ project: root, id: "N-002", as: "descartada", reason: "Ya no aplica" });
  await assert.rejects(update(UNIT, ["N-002"]), /NOTE-CLOSED/);
  await assert.rejects(update(UNIT, ["nota-1"]), /notes/);

  const linked = await update(UNIT, ["N-001"]);
  assert.deepEqual(linked.item.notes, ["N-001"]);
  assert.deepEqual(await stateOf(root, "N-001").then(({ state, units }) => ({ state, units })), { state: "en trabajo", units: [UNIT] });
  assert.deepEqual((await relatedNotes(root, [{ id: "x", goal: "Cambiar el helper base", write_set: ["src/**"] }])).notes, [], "una nota con trabajo no se propone otra vez");
  assert.deepEqual(await listed(root), [["N-001", "en trabajo"]]);

  // DONE por cualquier camino: el estado se lee de la unit, sin evento que la nota tenga que recibir.
  await updateWorkItem(root, UNIT, { status: "DONE" });
  const resolved = await stateOf(root, "N-001");
  assert.equal(resolved.state, "resuelta");
  assert.deepEqual(resolved.resolved_by, [UNIT]);
  assert.equal(resolved.status, "abierta", "el fichero de la nota no se toca");
  assert.deepEqual(await listed(root), [], "resuelta ya no es abierta");
  assert.deepEqual(await listed(root, "cerrada"), [["N-001", "resuelta"], ["N-002", "cerrada"]]);
  assert.deepEqual((await searchNotes({ project: root, query: "timeout proxy" })).results, []);
  assert.deepEqual((await searchNotes({ project: root, query: "timeout proxy", status: "cerrada" })).results.map((entry) => [entry.id, entry.state]), [["N-001", "resuelta"]]);

  // Archivada, la unit sale de la cola y la nota sigue resuelta (el índice guarda las archivadas).
  await archiveDoneWork({ project: root });
  assert.equal((await getWorkItem(root, UNIT)).archived, true);
  assert.equal((await stateOf(root, "N-001")).state, "resuelta");

  // Una unit retirada no resuelve nada: su nota vuelve a abierta.
  const other = await addNote({ project: root, title: "Separar el cliente de exportaciones", body: "El cliente mezcla dos formatos." });
  const item = await addAuthorizedWorkItem({ project: root, goal: "Separar el cliente de exportaciones en dos módulos", kind: "code", codeUnit: CODE_UNIT,
    assignedRole: "developer", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["La suite termina en verde"], tests: ["node --version"], notes: [other.note.id] });
  assert.deepEqual(item.notes, [other.note.id], "work:add la cita al crearla");
  assert.equal((await stateOf(root, other.note.id)).state, "en trabajo");
  await removeWorkUnit({ project: root, id: item.id, reason: "El propietario lo dejó para más adelante", sessionId });
  assert.equal((await stateOf(root, other.note.id)).state, "abierta");
});

test("NT2: cerrar un bloque devuelve las notas abiertas que tocan lo commiteado; la que cita su unit se resuelve sola", async (t) => {
  const root = await fixture(t, "bloque");
  const sessionId = await planningSession(root);
  await addNote({ project: root, ...PROXY });
  await addNote({ project: root, title: "Documentar el helper base", body: "Falta el README del helper.", paths: ["src/base.mjs"] });
  await addNote({ project: root, title: "Color de los botones", body: "Probar el verde oliva." });
  await updateWorkUnit({ project: root, id: UNIT, spec: { notes: ["N-002"] }, reason: "La unit documenta el helper", sessionId });
  await writeFile(join(root, "src", "base.mjs"), "export const base = 2;\n", "utf8");
  await entregar(root);
  if (!(await claimVivo(root))?.block) await soltar(root);
  const audit = await auditarBloque(root);
  assert.equal(audit.verdict, "PASS");
  assert.deepEqual(audit.notes_to_check.map((entry) => [entry.id, entry.reason]), [["N-001", "cita src/base.mjs"]], "nada se cierra sólo por parecido");
  assert.match(audit.notes_hint, /note:close N-NNN --resolved --evidence/);
  assert.equal((await stateOf(root, "N-001")).state, "abierta");
  assert.equal((await stateOf(root, "N-002")).state, "resuelta");
  assert.deepEqual(await notesToCheck(root, { paths: ["otra/cosa.mjs"], units: [] }), { notes: [] });
});
