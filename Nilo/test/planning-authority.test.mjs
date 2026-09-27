import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { startAgentSession, createDelegation, completeDelegation } from "#agents/agents";
import { claimPlanningContext } from "#work/claims";
import { addWorkItem } from "#work/work-items";
import { writeWorkPlan } from "#work/work-plan";
import { validateProject } from "#validation/validate";

async function fixture() {
  const parent = await mkdtemp(join(tmpdir(), "nilo-planning-authority-")); const root = join(parent, "project");
  await mkdir(root); await applyInstallPlan(await buildInstallPlan({ project: root, name: "Authority" }));
  await startAgentSession({ project: root, provider: "codex", sessionId: "planning-session", supportsSubagents: true });
  const delegation = await createDelegation({ project: root, sessionId: "planning-session", planningContext: "init-a", role: "planner", agentId: "planner-1",
    objective: "Planificar una iniciativa con unidades verificables", skillDecision: { mode: "none", reason: "No requiere capacidad adicional." } });
  const claim = await claimPlanningContext({ project: root, planningContext: "init-a", owner: "planner-1" });
  return { root, delegation, claim, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

function identity(data, overrides = {}) { return { agentId: "planner-1", claimId: data.claim.claim_id, delegationId: data.delegation.delegation_id, planningContext: "init-a", ...overrides }; }
function unit(data, overrides = {}) { return { project: data.root, goal: "Implementar una unidad verificable y acotada", kind: "general", assignedRole: "planner", risk: "low", readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["Resultado disponible"], tests: ["node --test"], initiativeId: "init-a",
  phaseTitle: "Fase A", phaseKind: "analisis", phaseDeliverable: "El análisis de la iniciativa A", phaseExitCriteria: "El análisis está entregado",
  sessionTitle: "Sesión A", sessionGoal: "Analizar la iniciativa A", blockTitle: "Bloque A", blockScope: ["docs/**", ".Nilo/docs/**"],
  ...identity(data), ...overrides }; }

test("sólo planner delegado con claim activo puede crear unit y plan", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await addWorkItem(unit(data));
  const plan = { $schema: "../schema/work-plan.schema.json", schema_version: "2.0.0", initiatives: [{ id: "init-a", title: "Iniciativa A", status: "READY", phases: [{ id: "P-000", title: "Fase A", kind: "analisis", deliverable: "El análisis de la iniciativa A", exit_criteria: "El análisis está entregado", status: "READY", sessions: [{ id: "S-000", title: "Sesión A", goal: "Analizar la iniciativa A", status: "READY", blocks: [{ id: "B-000", title: "Bloque A", scope: ["docs/**"], status: "READY", units: [{ title: "Unit A", status: "READY", work_item_id: "init-a/U-000" }] }] }] }] }] };
  await writeWorkPlan({ project: data.root, plan, ...identity(data) });
  assert.equal(JSON.parse(await readFile(join(data.root, ".Nilo", "work", "work-plan.json"))).initiatives[0], "init-a");
});

test("el rechazo es cerrado y no materializa workspace", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const work = join(data.root, ".Nilo", "work");
  const before = await Promise.all(["work-plan.json", "index.json", "snapshot.json"].map(async (name) => readFile(join(work, name)).catch(() => null)));
  await assert.rejects(addWorkItem(unit(data, { agentId: "developer-1" })), /PLANNING-AUTHORITY-CLAIM-IDENTITY-MISMATCH/);
  await assert.rejects(addWorkItem(unit(data, { claimId: "missing" })), /PLANNING-AUTHORITY-CLAIM-REQUIRED/);
  await completeDelegation({ project: data.root, delegationId: data.delegation.delegation_id, outcome: "COMPLETED" });
  await assert.rejects(addWorkItem(unit(data)), /PLANNING-AUTHORITY-DELEGATION-REQUIRED/);
  await assert.rejects(readFile(join(work, "queue", "init-a", "initiative.json")));
  const after = await Promise.all(["work-plan.json", "index.json", "snapshot.json"].map(async (name) => readFile(join(work, name)).catch(() => null)));
  assert.deepEqual(after, before);
});

// #67: la unit de sesión acota qué unit se delega, no la planificación. Una
// sesión ligada a la única unit abierta tenía que poder delegar al planner la
// unit destino de un follow-up; la condición trataba «sin unit» como «otra unit».
for (const [nombre, ligar] of [["sole-open-unit", {}], ["explícita", { workItemId: "init-a/U-000" }]]) {
  test(`una sesión ligada a una unit (${nombre}) delega planificación y el planner crea otra unit`, async (t) => {
    const data = await fixture(); t.after(data.cleanup);
    await addWorkItem(unit(data));
    const session = await startAgentSession({ project: data.root, provider: "codex", sessionId: `unit-session-${nombre}`, supportsSubagents: true, ...ligar });
    assert.equal(session.work_item_id, "init-a/U-000");
    const planning = await createDelegation({ project: data.root, sessionId: session.session_id, planningContext: "init-a", role: "planner",
      agentId: "planner-1", objective: "Crear la unit destino de un follow-up", skillDecision: { mode: "none", reason: "No requiere capacidad adicional." } });
    const second = await addWorkItem(unit(data, { readSet: [".Nilo/docs/**"], writeSet: [".Nilo/docs/**"], delegationId: planning.delegation_id,
      phase: "P-000", session: "S-000", block: "B-000", phaseTitle: undefined, phaseKind: undefined, phaseDeliverable: undefined, phaseExitCriteria: undefined,
      sessionTitle: undefined, sessionGoal: undefined, blockTitle: undefined, blockScope: undefined }));
    assert.equal(second.id, "init-a/U-001");
    await assert.rejects(createDelegation({ project: data.root, sessionId: session.session_id, id: second.id, role: "developer", agentId: "dev-1",
      objective: "Implementar la unit destino del follow-up", skillDecision: { mode: "none", reason: "No requiere capacidad adicional." } }),
    /Delegación fuera de la unit de sesión/, "la sesión sigue sin delegar trabajo de otra unit");
  });
}

// Un claim de planificación no apunta a una unit (`work_item_id: null`): validate
// lo trataba como un claim huérfano y fallaba con `claim-work-item: null`.
test("validate acepta un claim de planificación vivo y sigue rechazando el de una unit inexistente", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const claimsDir = join(data.root, ".Nilo", "runtime", "claims");
  const viva = await validateProject(data.root);
  assert.deepEqual(viva.errors.filter((error) => /^claim-/.test(error)), []);

  const claimPath = join(claimsDir, `planning-${data.claim.claim_id}.json`);
  const claim = JSON.parse(await readFile(claimPath, "utf8"));
  await writeFile(claimPath, JSON.stringify({ ...claim, work_item_id: "UNIT-FANTASMA", planning_context: undefined }), "utf8");
  const huerfana = await validateProject(data.root);
  assert.ok(huerfana.errors.some((error) => error.includes("claim-work-item") && error.includes("UNIT-FANTASMA")), huerfana.errors.join(" | "));
});
