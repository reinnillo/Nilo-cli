import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { applyUpgrade, planUpgrade } from "#install/migrations";
import { validateProject } from "#validation/validate";
import { addQuestions, answerQuestions, readHumanGate } from "#work/human-gate";
import { listWorkItems, updateWorkItem } from "#work/work-items";
import { archiveDoneWork, readWorkPlan, reconcileWorkTree, verifyWorkTree } from "#work/work-plan";
import { addAuthorizedWorkItem, declareHumanGateAsPlanner } from "./support/planning.mjs";

/** HG1 (1.8.1): una pregunta no reabre un trabajo cerrado, y lo que ya quedó a medias se repara sin perderla. */

const question = (text = "¿Qué color lleva la portada?") => ({ header: "Color", question: text,
  options: [{ label: "Azul", description: "Como la marca" }, { label: "Verde", description: "Como la campaña" }], recommended: "Azul" });
const PLANNER = { source: "orchestrator", openedBy: { role: "orchestrator", agent_id: "orchestrator" } };

async function project(t) {
  const root = await mkdtemp(join(tmpdir(), "nilo-a-medias-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await applyInstallPlan(await buildInstallPlan({ project: root, scm: "none" }));
  const env = { ...process.env, NILO_HOME: join(root, "home-test") };
  const add = (id, initiativeId) => addAuthorizedWorkItem({ project: root, id, initiativeId, goal: `Documentar lo de ${initiativeId}`, kind: "general", assignedRole: null,
    risk: "low", readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["Queda documentado"], tests: ["node -e 0"] });
  const close = async (id) => { await updateWorkItem(root, id, { status: "DONE" }); return archiveDoneWork({ project: root }); };
  const work = (...path) => join(root, ".Nilo", "work", ...path);
  const read = async (...path) => JSON.parse(await readFile(work(...path), "utf8"));
  return { root, env, add, close, work, read };
}

/** Lo que dejaba 1.8.0: la carpeta con sólo su gate, y el plan que la nombra. */
async function unfinished({ root, work, read }, id) {
  const gate = { schema_version: "1.0.0", initiative_id: id, questions: [{ ...question(), id: "Q-001", kind: "decision", multi_select: false, affects: [], needed_before: "work",
    source: "orchestrator", opened_by: null, opened_at: "2026-12-25T10:00:00.000Z", answer: null }] };
  await mkdir(work("queue", id), { recursive: true });
  await writeFile(work("queue", id, "human-gate.json"), JSON.stringify(gate));
  const plan = await read("work-plan.json");
  await writeFile(work("work-plan.json"), `${JSON.stringify({ ...plan, initiatives: [...plan.initiatives, id].sort() }, null, 2)}\n`);
  await assert.rejects(readWorkPlan(root), /sin árbol curado: .*nilo work:reconcile/);
}

test("una pregunta sólo entra en un trabajo en curso, y negarla no escribe nada", async (t) => {
  const data = await project(t);
  await data.add("UNIT-A", "portada"); await data.add("UNIT-B", "menu");
  await addQuestions(data.root, "portada", [question()], PLANNER);
  await answerQuestions(data.root, "portada", [{ question_id: "Q-001", choice: "Azul" }], { via: "cli" });
  await data.close("UNIT-A");
  for (const [initiative, code] of [["portada", /HUMAN-GATE-INITIATIVE-CLOSED: portada .*work:add --initiative portada/], ["no-existe", /HUMAN-GATE-INITIATIVE-UNKNOWN: .*no-existe/]]) {
    await assert.rejects(declareHumanGateAsPlanner({ project: data.root, initiative, questions: [question()] }), code);
    assert.equal(existsSync(data.work("queue", initiative)), false);
  }
  // Reabierta con su trabajo, admite preguntas, y el cierre junta las dos.
  await data.add("UNIT-C", "portada");
  await addQuestions(data.root, "portada", [question("¿Y la contraportada?")], PLANNER);
  await data.close("UNIT-C");
  assert.deepEqual((await data.read("history", "portada", "human-gate.json")).questions.map((entry) => entry.id), ["Q-001", "Q-002"]);
  assert.equal((await verifyWorkTree({ project: data.root })).initiatives, 1);
});

test("una carpeta a medias no entra en el plan al cerrar otro trabajo, y la revisión dice cómo repararla", async (t) => {
  const data = await project(t);
  await data.add("UNIT-A", "portada");
  await unfinished(data, "menu");
  await data.close("UNIT-A");
  assert.deepEqual((await data.read("work-plan.json")).initiatives, []);
  assert.equal((await readWorkPlan(data.root)).initiatives.length, 0);
  assert.match((await validateProject(data.root)).warnings.join("\n"), /remove-empty-directory\): nilo work:reconcile --apply/);
});

for (const [name, closed] of [["cerrado", true], ["que nunca llegó a planificarse", false]]) {
  test(`reconciliar y actualizar reparan lo que dejó a medias un trabajo ${name}, y su pregunta queda en el historial`, async (t) => {
    for (const repair of ["reconcile", "upgrade"]) {
      const data = await project(t);
      await data.add("UNIT-VIVA", "otra");
      if (closed) {
        await data.add("UNIT-A", "menu");
        await addQuestions(data.root, "menu", [question("¿Lleva buscador?")], PLANNER);
        await answerQuestions(data.root, "menu", [{ question_id: "Q-001", choice: "Azul" }], { via: "cli" });
        await data.close("UNIT-A");
      }
      await unfinished(data, "menu");
      const asked = [{ question: question().question, answered: false }];
      if (repair === "reconcile") {
        const preview = await reconcileWorkTree({ project: data.root });
        assert.deepEqual(preview.actions[0], { action: "remove-empty-directory", initiative_id: "menu", archived_questions: asked });
        assert.equal(existsSync(data.work("queue", "menu", "human-gate.json")), true, "el preview no escribe");
        assert.equal((await reconcileWorkTree({ project: data.root, apply: true })).ok, true);
      } else {
        const preview = await planUpgrade({ project: data.root, env: data.env });
        assert.deepEqual(preview.unfinished_closings, [{ initiative_id: "menu", archived_questions: asked }]);
        assert.equal(existsSync(data.work("queue", "menu", "human-gate.json")), true, "el preview no escribe");
        assert.equal((await applyUpgrade({ project: data.root, apply: true, env: data.env })).applied, true);
        assert.equal((await planUpgrade({ project: data.root, env: data.env })).unfinished_closings, undefined);
      }
      assert.equal(existsSync(data.work("queue", "menu")), false, repair);
      assert.deepEqual((await data.read("history", "menu", "human-gate.json")).questions.map((entry) => [entry.id, entry.question]),
        [...(closed ? [["Q-001", "¿Lleva buscador?"]] : []), [closed ? "Q-002" : "Q-001", question().question]]);
      assert.equal((await verifyWorkTree({ project: data.root })).initiatives, 1);
      const { errors, warnings } = await validateProject(data.root);
      assert.deepEqual([...errors, ...warnings].filter((entry) => /work-tree|work-plan|initiative|human-gate/.test(entry)), []);
      // El nombre sigue libre para planificar en él.
      await data.add("UNIT-NUEVA", "menu");
      assert.deepEqual((await listWorkItems(data.root)).map((item) => item.id).sort(), ["UNIT-NUEVA", "UNIT-VIVA"]);
      assert.deepEqual((await readHumanGate(data.root, "menu")).questions, []);
    }
  });
}

test("un árbol que falta con sus tareas dentro no es un resto: sigue parando", async (t) => {
  const data = await project(t);
  await data.add("UNIT-A", "portada");
  await rm(data.work("queue", "portada", "initiative.json"));
  await assert.rejects(planUpgrade({ project: data.root, env: data.env }), /sin árbol curado: portada/);
  assert.equal((await reconcileWorkTree({ project: data.root, apply: true })).ok, false);
  assert.equal(existsSync(data.work("queue", "portada", "units")), true);
});
