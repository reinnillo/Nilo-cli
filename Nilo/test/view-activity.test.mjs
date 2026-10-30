import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { exists } from "#core/paths";
import { answerQuestions } from "#work/human-gate";
import { CODE_RUN_STATES } from "#execution/code-run";
import { ACTIVITY_KINDS, RUN_TITLES, projectActivity } from "#view/activity";
import { FIXTURE_PLACEMENT, declareHumanGateAsPlanner, withClosedSibling } from "./support/planning.mjs";
import { UNIT, auditar, entregar, proyecto } from "./support/code-cycle.mjs";
import { classifiedFixture } from "./support/exploration.mjs";
import { writeExplorationReport } from "#knowledge/exploration-report";
import { writeMemory } from "#knowledge/memory";
import { niloFiles } from "#view/files";
import { projectView } from "#view/project-view";

/**
 * La actividad (M2, 18.1.0): una línea de tiempo con un mismo esquema de evento
 * sacada de los registros que guardan cada momento, de lo más reciente a lo más
 * antiguo, con la fuente de cada uno.
 */

async function lived(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-actividad-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "actividad");
  await withClosedSibling(root, UNIT);
  await entregar(root);
  await auditar(root, { result: "FAIL" });
  const initiative = FIXTURE_PLACEMENT.initiativeId;
  const declared = await declareHumanGateAsPlanner({ project: root, initiative, questions: [{ header: "Pagos",
    question: "¿Qué proveedor de pagos usa el checkout?", options: [{ label: "Stripe", description: "Tarjetas" }, { label: "PayPal", description: "Cuenta" }],
    recommended: "Stripe", affects: [UNIT] }] });
  await answerQuestions(root, initiative, [{ question_id: declared.added[0], choice: "Stripe" }], { via: "ask" });
  return root;
}

const sameShape = (entry) => assert.deepEqual(Object.keys(entry).sort(), ["actor", "at", "kind", "ref", "source", "title"]);

test("cada momento del ciclo de una unit sale una vez, con su tipo, su fuente y en orden de lo más reciente a lo más antiguo", async (t) => {
  const root = await lived(t);
  const events = await projectActivity(root, { limit: null });
  events.forEach(sameShape);
  assert.ok(events.every((entry) => ACTIVITY_KINDS.includes(entry.kind)));
  assert.deepEqual(events.map((entry) => entry.at), events.map((entry) => entry.at).sort().reverse());
  const kinds = new Set(events.map((entry) => entry.kind));
  for (const kind of ["plan", "run", "delegation", "audit", "question", "answer"]) assert.ok(kinds.has(kind), kind);
  assert.ok(events.some((entry) => entry.kind === "audit" && /dio FAIL a el bloque/.test(entry.title)));
  assert.ok(events.every((entry) => !/null|undefined|→/.test(entry.title)), "cada título es una frase, no estados en crudo");
  const opened = events.findIndex((entry) => entry.title === `Se abrió el ciclo de código de ${UNIT}`);
  const first = events.findIndex((entry) => entry.title === `El developer trabaja en ${UNIT} (ronda 1)`);
  assert.ok(opened !== -1 && first !== -1 && first < opened, "abrir el ciclo va antes que su primera ronda, aunque sea el mismo instante");
  assert.ok(events.some((entry) => entry.kind === "answer" && /respondió Pagos: Stripe/.test(entry.title)));
  assert.ok(events.some((entry) => entry.kind === "run" && entry.title === `El developer trabaja en ${UNIT} (ronda 2)`),
    "el FAIL devuelve la unit al developer en la ronda siguiente");
  // La hermana se planificó en queue/ y ya está archivada: su ref sale de su fichero, viva o archivada.
  assert.ok(events.some((entry) => entry.kind === "plan" && entry.ref === `${FIXTURE_PLACEMENT.initiativeId}/U-001` && /^Se planificó la unit/.test(entry.title)));
  assert.equal(events.filter((entry) => entry.kind === "plan" && entry.title === `Se archivó la unit ${FIXTURE_PLACEMENT.initiativeId}/U-001`).length, 1,
    "archivar mueve el fichero y deja dos entradas en el diario, pero es un solo momento");
  for (const source of new Set(events.map((entry) => entry.source))) assert.ok(await exists(join(root, source)), source);
});

test("cada estado del ciclo de código tiene su frase: ninguna transición sale como estados en crudo", () => {
  assert.deepEqual(CODE_RUN_STATES.filter((state) => typeof RUN_TITLES[state] !== "function"), []);
});

test("limit corta por lo más reciente y since deja fuera lo anterior", async (t) => {
  const root = await lived(t);
  const all = await projectActivity(root, { limit: null });
  assert.deepEqual(await projectActivity(root, { limit: 3 }), all.slice(0, 3));
  const middle = all[Math.floor(all.length / 2)].at;
  assert.ok((await projectActivity(root, { since: middle, limit: null })).every((entry) => entry.at >= middle));
});

test("una exploración deja sus hitos en la actividad", async (t) => {
  const { root } = await classifiedFixture(t);
  const events = await projectActivity(root, { limit: null });
  const exploration = events.filter((entry) => entry.kind === "exploration");
  assert.ok(exploration.some((entry) => entry.title === "Empezó la exploración del proyecto"));
  exploration.forEach(sameShape);
});

/** Cada fichero al que la página manda con «ver la fuente»: el de cada evento y los que da el modelo. */
async function sources(root) {
  const view = await projectView(root);
  const units = view.work.initiatives.flatMap((initiative) => initiative.phases.flatMap((phase) => phase.blocks.flatMap((block) => block.units)));
  return [...(await projectActivity(root, { limit: null })).map((entry) => entry.source), ...units.map((unit) => unit.source),
    ...view.gate.initiatives.map((entry) => entry.source), ...view.exploration.findings.map((finding) => finding.source),
    view.exploration.report, ...view.memory.entries.map((entry) => entry.file)].filter(Boolean);
}

test("cada «ver la fuente» de la actividad y del modelo abre un fichero del inventario de la vista", async (t) => {
  const lifecycle = await lived(t);
  const { root: explored } = await classifiedFixture(t);
  await writeExplorationReport({ project: explored });
  await writeMemory({ project: explored, name: "despliegue", description: "Cómo se despliega la web", body: "Con npm run deploy." });
  for (const root of [lifecycle, explored]) {
    const listed = new Set((await niloFiles(root)).map((file) => file.path));
    const pointed = await sources(root);
    assert.ok(pointed.length > 5);
    for (const path of pointed) assert.ok(listed.has(path), `${path} no está en el inventario`);
  }
});
