import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { nextAction } from "#work/next";
import { addQuestions, answerQuestions } from "#work/human-gate";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import { initRepository } from "./support/git-repo.mjs";
import { writeMachine } from "#autonomy/machine";
import { activateAutonomy, deactivateAutonomy } from "#autonomy/activation";

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "nilo scope "));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "project");
  await mkdir(path);
  await applyInstallPlan(await buildInstallPlan({ project: path, name: "Scope" }));
  const root = await resolveProject(path);
  initRepository(root);
  for (const id of ["alfa", "beta", "ajena"]) {
    await addAuthorizedWorkItem({ project: root, initiativeId: id, id: `UNIT-${id.toUpperCase()}`,
      goal: `Documentar ${id}`, risk: "low", readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["ok"], tests: ["node --version"] });
  }
  return root;
}

test("next desatendido respeta el orden de la lista y excluye otras initiatives", async (t) => {
  const project = await fixture(t);
  const result = await nextAction({ project, scope: ["beta", "alfa"] });
  assert.equal(result.active.initiative_id, "beta");
});

test("next salta una initiative que espera por completo al propietario y vuelve tras su respuesta", async (t) => {
  const project = await fixture(t);
  await addQuestions(project, "beta", [{ header: "Decisión", question: "¿Qué opción se debe usar?", options: [
    { label: "Una", description: "La primera opción" }, { label: "Otra", description: "La segunda opción" }], affects: ["UNIT-BETA"] }],
  { source: "orchestrator", openedBy: { role: "orchestrator", agent_id: "orchestrator" } });
  assert.equal((await nextAction({ project, scope: ["beta", "alfa"] })).active.initiative_id, "alfa");
  await answerQuestions(project, "beta", [{ question_id: "Q-001", choice: "Una" }], { via: "cli" });
  assert.equal((await nextAction({ project, scope: ["beta", "alfa"] })).active.initiative_id, "beta");
});

/**
 * WK1 (1.5.0): una initiative cuyas únicas units que podrían empezar esperan una
 * respuesta, pero con otras abiertas que aún no pueden (dependen de la retenida),
 * seguía elegida: la lista miraba las abiertas, no las ejecutables, y el
 * despertar terminaba sin hacer nada mientras la siguiente tenía trabajo.
 */
const pregunta = (project, initiative, affects) => addQuestions(project, initiative, [{ header: "Decisión", question: "¿Qué opción se debe usar?", options: [
  { label: "Una", description: "La primera opción" }, { label: "Otra", description: "La segunda opción" }], affects }],
{ source: "orchestrator", openedBy: { role: "orchestrator", agent_id: "orchestrator" } });

test("WK1: la lista salta la initiative sin unit ejecutable aunque tenga otras abiertas, y su pregunta sigue en el parte", async (t) => {
  const project = await fixture(t);
  const typed = { kind: "general", assignedRole: "orchestrator", risk: "low", readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["ok"], tests: ["node --version"] };
  const first = await addAuthorizedWorkItem({ project, initiativeId: "gamma", goal: "Decidir el formato de la guía", ...typed });
  const tree = JSON.parse(await readFile(join(project, ".Nilo", "work", "queue", "gamma", "initiative.json"), "utf8"));
  // Una unit de la fase siguiente: abierta, pero no puede empezar hasta que se cierre la primera fase.
  await addAuthorizedWorkItem({ project, initiativeId: "gamma", goal: "Escribir la guía con el formato decidido", ...typed,
    phaseTitle: "Escritura", phaseKind: tree.phases[0].kind, blockTitle: "Guía" });
  await pregunta(project, "gamma", [first.id]);
  const result = await nextAction({ project, scope: ["gamma", "alfa"] });
  assert.equal(result.active?.initiative_id, "alfa", JSON.stringify(result.next));
  assert.notEqual(result.next.owner_decision, true, "hay trabajo: el paso no es esperar al propietario");
  assert.ok(result.human_gate.initiatives.includes("gamma"), "la pregunta de gamma sigue en el parte");

  // Con todo lo ejecutable retenido, el paso es preguntar el gate, como antes.
  await pregunta(project, "alfa", ["UNIT-ALFA"]);
  const waiting = await nextAction({ project, scope: ["gamma", "alfa"] });
  assert.equal(waiting.next.owner_decision, true);
  assert.deepEqual([...waiting.human_gate.initiatives].sort(), ["alfa", "gamma"]);
});

test("next no sale del ámbito cuando una initiative ya no existe", async (t) => {
  const project = await fixture(t);
  const result = await nextAction({ project, scope: ["inexistente"] });
  assert.equal(result.active, null);
});

test("una sesión desatendida obtiene el ámbito del registro en cada decisión", async (t) => {
  const project = await fixture(t);
  const previous = { home: process.env.NILO_HOME, unattended: process.env.NILO_UNATTENDED };
  process.env.NILO_HOME = join(project, "test-home");
  t.after(() => {
    if (previous.home === undefined) delete process.env.NILO_HOME; else process.env.NILO_HOME = previous.home;
    if (previous.unattended === undefined) delete process.env.NILO_UNATTENDED; else process.env.NILO_UNATTENDED = previous.unattended;
  });
  await writeMachine({ type: "server", projects: [{ root: project, account: "claude:default" }] });
  await activateAutonomy({ project, initiatives: ["beta", "alfa"] });
  process.env.NILO_UNATTENDED = "una-test";
  assert.equal((await nextAction({ project })).active.initiative_id, "beta");
  await deactivateAutonomy({ project, env: { ...process.env, NILO_UNATTENDED: "" } });
  const stopped = await nextAction({ project });
  assert.equal(stopped.active, null);
  assert.equal(stopped.next.wait, true);
});
