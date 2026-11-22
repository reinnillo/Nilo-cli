import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { answerQuestions } from "#work/human-gate";
import { projectActivity } from "#view/activity";
import { projectView } from "#view/project-view";
import { FIXTURE_PLACEMENT, declareHumanGateAsPlanner, withClosedSibling } from "./support/planning.mjs";
import { UNIT, auditar, entregar, proyecto } from "./support/code-cycle.mjs";
import { loadScripts } from "./support/browser.mjs";

/**
 * La máquina del tiempo (T2, 22.3.0): el modelo de un instante sale de
 * deshacer los efectos posteriores; ir a un instante y volver a ahora da el
 * modelo actual, y lo de cada instante es lo que dicen los efectos hasta él.
 */

const scripts = await loadScripts(["timeline.js"], ["rewind"]);
// Lo que devuelve otro contexto de vm se pasa por JSON para compararlo.
const rewind = (view, activity, at) => JSON.parse(JSON.stringify(scripts.rewind(view, activity, at)));

async function history(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-tiempo-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "tiempo");
  await withClosedSibling(root, UNIT);
  await entregar(root);
  await auditar(root, { result: "FAIL" });
  const initiative = FIXTURE_PLACEMENT.initiativeId;
  const declared = await declareHumanGateAsPlanner({ project: root, initiative, questions: [{ header: "Pagos", question: "¿Qué proveedor?",
    options: [{ label: "Stripe", description: "Tarjetas" }, { label: "PayPal", description: "Cuenta" }], affects: [UNIT] }] });
  await answerQuestions(root, initiative, [{ question_id: declared.added[0], choice: "Stripe" }], { via: "ask" });
  return { view: await projectView(root), activity: await projectActivity(root, { limit: null }), initiative, question: declared.added[0] };
}

const units = (view) => view.work.initiatives.flatMap((initiative) => initiative.phases.flatMap((phase) => phase.blocks.flatMap((block) => block.units)));

test("ir a un instante no cambia el modelo, y en ahora el pasado es el modelo actual", async (t) => {
  const { view, activity } = await history(t);
  const before = JSON.stringify(view);
  const instants = [...new Set(activity.map((entry) => entry.at))].sort();
  rewind(view, activity, instants[0]);
  assert.equal(JSON.stringify(view), before, "rewind devuelve una copia");
  const now = rewind(view, activity, instants.at(-1));
  assert.equal(now.past, true);
  delete now.past;
  delete now.generated_at;
  const current = JSON.parse(before);
  delete current.generated_at;
  assert.deepEqual(now, current);
});

test("en cada instante, cada run, delegación y pregunta está como la dejó su último efecto hasta entonces (o antes del primero)", async (t) => {
  const { view, activity } = await history(t);
  const ascending = [...activity].reverse();
  const instants = [...new Set(ascending.map((entry) => entry.at))];
  /** Lo que los efectos dicen de `ref|field` en `at`, leído hacia delante: independiente de rewind. */
  const replayed = (ref, field, at, initial) => {
    const own = ascending.filter((entry) => entry.effect.ref === ref && entry.effect.field === field);
    const done = own.filter((entry) => entry.at <= at);
    return done.length ? done.at(-1).effect.to : own.length ? own[0].effect.from : initial;
  };
  for (const at of instants) {
    const past = rewind(view, activity, at);
    for (const unit of units(view)) {
      const shown = units(past).find((entry) => entry.ref === unit.ref);
      if (replayed(unit.ref, "planned", at, true) === false) { assert.equal(shown, undefined, `${unit.ref} aún no existía`); continue; }
      assert.equal(shown?.code_run?.state ?? null, replayed(unit.ref, "code_run.state", at, unit.code_run?.state ?? null), `${unit.ref} en ${at}`);
    }
    for (const delegation of view.agents.delegations) {
      const expected = replayed(delegation.id, "status", at, delegation.status);
      assert.equal(past.agents.delegations.find((entry) => entry.id === delegation.id)?.status ?? null, expected, `${delegation.id} en ${at}`);
    }
    const pending = past.gate.initiatives.flatMap((entry) => entry.questions.map((question) => `${entry.initiative_id}/${question.id}`));
    const asked = [...view.gate.initiatives.flatMap((entry) => entry.questions.map((question) => ({ ...question, initiative_id: entry.initiative_id }))), ...view.gate.answered];
    assert.deepEqual(pending.sort(), asked.map((question) => `${question.initiative_id}/${question.id}`)
      .filter((ref) => replayed(ref, "status", at, null) === "PENDING").sort(), `preguntas en ${at}`);
    assert.equal(past.gate.pending, pending.length);
  }
});

test("antes de responderse, la pregunta vuelve a estar pendiente con su texto y sus opciones", async (t) => {
  const { view, activity, initiative, question } = await history(t);
  assert.equal(view.gate.pending, 0);
  const answeredAt = activity.find((entry) => entry.kind === "answer").at;
  const opened = activity.find((entry) => entry.kind === "question").at;
  const past = rewind(view, activity, new Date(Date.parse(answeredAt) - 1).toISOString() > opened ? new Date(Date.parse(answeredAt) - 1).toISOString() : opened);
  assert.equal(past.gate.pending, 1);
  const [group] = past.gate.initiatives;
  assert.equal(group.initiative_id, initiative);
  assert.deepEqual([group.questions[0].id, group.questions[0].header, group.questions[0].options.map((option) => option.label)], [question, "Pagos", ["Stripe", "PayPal"]]);
  assert.equal(past.now.signals.human_gate, 1);
});

test("la vista dice que muestra el pasado y deja volver a ahora", async () => {
  const main = await readFile(new URL("../assets/view/js/main.js", import.meta.url), "utf8");
  assert.match(main, /Así estaba el proyecto el/);
  assert.match(main, /data-action="now"/);
  assert.match(main, /rewind\(state\.view, state\.activity, state\.at\)/);
  assert.match(main, /aria-valuetext/);
});
