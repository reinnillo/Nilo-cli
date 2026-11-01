import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { startAgentSession, createDelegation } from "#agents/agents";
import { completeDelegation } from "#agents/delegation-store";
import { claimPlanningContext } from "#work/claims";
import { addWorkItem, updateWorkItem } from "#work/work-items";
import { updateWorkUnit } from "#work/work-update";
import { removeWorkUnit } from "#work/work-remove";
import { writeWorkPlan } from "#work/work-plan";
import { validateProject } from "#validation/validate";

async function fixture() {
  const parent = await mkdtemp(join(tmpdir(), "nilo-planning-authority-")); const root = join(parent, "project");
  await mkdir(root); await applyInstallPlan(await buildInstallPlan({ project: root, name: "Authority" }));
  await startAgentSession({ project: root, provider: "codex", sessionId: "planning-session", supportsSubagents: true });
  const delegation = await createDelegation({ project: root, sessionId: "planning-session", planningContext: "init-a", role: "planner", agentId: "planner-1",
    objective: "Planificar una iniciativa con unidades verificables" });
  const claim = await claimPlanningContext({ project: root, planningContext: "init-a", owner: "planner-1" });
  return { root, delegation, claim, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

function identity(data, overrides = {}) { return { agentId: "planner-1", claimId: data.claim.claim_id, delegationId: data.delegation.delegation_id, planningContext: "init-a", ...overrides }; }
/** Una unit que abre su fase abre su initiative, y la declara (19.0.0); una que referencia una fase existente va en una initiative que ya existe. */
const OPENING = { initiativePurpose: "Resolver el problema de la iniciativa A", initiativeRelease: "La iniciativa A publicada sola" };
function unit(data, overrides = {}) { return { project: data.root, goal: "Implementar una unidad verificable y acotada", kind: "general", assignedRole: "planner", risk: "low", readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["Resultado disponible"], tests: ["node --test"], initiativeId: "init-a",
  ...(overrides.phase === undefined ? OPENING : {}),
  phaseTitle: "Fase A", phaseKind: "planeacion", phaseDeliverable: "El análisis de la iniciativa A", phaseExitCriteria: "El análisis está entregado",
  blockTitle: "Bloque A", blockScope: ["docs/**", ".Nilo/docs/**"],
  ...identity(data), ...overrides }; }
/** Una segunda unit en el bloque B-000 de su initiative: un plan escrito entero no tiene bloques de una unit (A3, 9.0.0). */
const sibling = (data, overrides = {}) => unit(data, { goal: "Implementar la segunda unidad verificable del bloque", phase: "P-000", block: "B-000", phaseTitle: undefined,
  phaseKind: undefined, phaseDeliverable: undefined, phaseExitCriteria: undefined, blockTitle: undefined, blockScope: undefined, ...overrides });

test("sólo planner delegado con claim activo puede crear unit y plan", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await addWorkItem(unit(data));
  await addWorkItem(sibling(data));
  const plan = { $schema: "../schema/work-plan.schema.json", schema_version: "2.0.0", initiatives: [{ id: "init-a", title: "Iniciativa A", ...{ purpose: OPENING.initiativePurpose, release: OPENING.initiativeRelease }, status: "READY", phases: [{ id: "P-000", title: "Fase A", kind: "planeacion", deliverable: "El análisis de la iniciativa A", exit_criteria: "El análisis está entregado", status: "READY", blocks: [{ id: "B-000", title: "Bloque A", scope: ["docs/**"], status: "READY", units: [{ title: "Unit A", status: "READY", work_item_id: "init-a/U-000" }, { title: "Unit A2", status: "READY", work_item_id: "init-a/U-001" }] }] }] }] };
  await writeWorkPlan({ project: data.root, plan, ...identity(data) });
  assert.equal(JSON.parse(await readFile(join(data.root, ".Nilo", "work", "work-plan.json"))).initiatives[0], "init-a");
});

test("cada unit nombra al planner, la delegación y la initiative de la autoridad que la creó (C1, 10.0.0)", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const own = await addWorkItem(unit(data));
  assert.deepEqual(own.created_by, { agent_id: "planner-1", delegation_id: data.delegation.delegation_id, planning_context: "init-a" });
  const b = await otherPlanner(data.root, "init-b", "planner-2");
  const foreign = await addWorkItem(unit(data, { initiativeId: "init-b", ...b, planningContext: undefined }));
  assert.deepEqual(foreign.created_by, { agent_id: "planner-2", delegation_id: b.delegationId, planning_context: "init-b" });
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
      agentId: "planner-1", objective: "Crear la unit destino de un follow-up" });
    const second = await addWorkItem(unit(data, { readSet: [".Nilo/docs/**"], writeSet: [".Nilo/docs/**"], delegationId: planning.delegation_id,
      phase: "P-000", block: "B-000", phaseTitle: undefined, phaseKind: undefined, phaseDeliverable: undefined, phaseExitCriteria: undefined,
      blockTitle: undefined, blockScope: undefined }));
    assert.equal(second.id, "init-a/U-001");
    // 7.1.0 (#79): la sesión trabaja la initiative de su unit, no sólo esa unit. Otra
    // unit de init-a se delega desde ella; una de otra initiative, no.
    assert.equal(session.initiative_id, "init-a");
    const misma = await createDelegation({ project: data.root, sessionId: session.session_id, id: second.id, role: "planner", agentId: "planner-3",
      objective: "Trabajar la unit destino del follow-up" });
    assert.equal(misma.work_item_id, second.id);
    const b = await otherPlanner(data.root, "init-b", "planner-2");
    const ajena = await addWorkItem(unit(data, { initiativeId: "init-b", ...b, planningContext: undefined }));
    await assert.rejects(createDelegation({ project: data.root, sessionId: session.session_id, id: ajena.id, role: "planner", agentId: "planner-4",
      objective: "Trabajar una unit de otra initiative" }),
    /DELEGATION-OUTSIDE-SESSION: init-b\/U-000 es de init-b y la sesión .* trabaja init-a/);
  });
}

// 7.1.0: el claim de planificación es el cerrojo de su initiative. La puerta
// comparaba el contexto que declaraba quien escribía, no lo que escribía: con el
// claim de init-a se enmendaba, reubicaba o creaba en init-b, y `updateWorkItem`
// tomaba por defecto un campo que la unit no tiene (`item.initiative_id`).
async function otherPlanner(root, context, agentId) {
  const sessionId = `planning-${context}`;
  await startAgentSession({ project: root, provider: "codex", sessionId, supportsSubagents: true });
  const delegation = await createDelegation({ project: root, sessionId, planningContext: context, role: "planner", agentId,
    objective: `Planificar la iniciativa ${context} con units verificables` });
  const claim = await claimPlanningContext({ project: root, planningContext: context, owner: agentId });
  return { agentId, claimId: claim.claim_id, delegationId: delegation.delegation_id };
}

const treeOf = async (root, id) => JSON.parse(await readFile(join(root, ".Nilo", "work", "queue", id, "initiative.json"), "utf8"));
const bare = ({ $schema, schema_version: version, ...tree }) => tree;

test("una escritura de planificación sólo toca la initiative que cubre el claim", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const own = await addWorkItem(unit(data));
  await addWorkItem(sibling(data));
  const b = await otherPlanner(data.root, "init-b", "planner-2");
  const foreign = await addWorkItem(unit(data, { initiativeId: "init-b", ...b, planningContext: undefined }));
  await addWorkItem(sibling(data, { initiativeId: "init-b", ...b, planningContext: undefined }));
  const a = identity(data, { planningContext: undefined });
  const declaringA = identity(data);
  const mismatch = /PLANNING-AUTHORITY-(CLAIM-)?CONTEXT-MISMATCH/;
  const writes = {
    "updateWorkItem": (who) => updateWorkItem(data.root, foreign.id, { goal: "Otro objetivo verificable de init-b" }, who),
    "work:update": (who) => updateWorkUnit({ project: data.root, id: foreign.id, spec: { goal: "Otro objetivo verificable de init-b" },
      reason: "Cambio de objetivo desde otra initiative", ...who }),
    "work:update placement": (who) => updateWorkUnit({ project: data.root, id: foreign.id, spec: { placement: { initiative: "init-b", phase: "P-000", block: "B-000" } },
      reason: "Reubicar la unit desde otra initiative", ...who }),
    "work:remove": (who) => removeWorkUnit({ project: data.root, id: foreign.id, reason: "Retirar la unit desde otra initiative", ...who }),
    "work:add": (who) => addWorkItem(unit(data, { initiativeId: "init-b", phase: "P-000", block: "B-000", phaseTitle: undefined, phaseKind: undefined,
      phaseDeliverable: undefined, phaseExitCriteria: undefined, blockTitle: undefined, blockScope: undefined, ...who })),
    "work:plan:write (cambia init-b)": async (who) => writeWorkPlan({ project: data.root, ...who, plan: { $schema: "../schema/work-plan.schema.json", schema_version: "2.0.0", initiatives: [bare(await treeOf(data.root, "init-a")),
      { ...bare(await treeOf(data.root, "init-b")), title: "Iniciativa B renombrada" }] } }),
    "work:plan:write (retira init-b)": async (who) => writeWorkPlan({ project: data.root, ...who, plan: { $schema: "../schema/work-plan.schema.json", schema_version: "2.0.0", initiatives: [bare(await treeOf(data.root, "init-a"))] } }),
  };
  for (const [name, write] of Object.entries(writes)) {
    await assert.rejects(write(a), mismatch, `${name} sin contexto declarado`);
    await assert.rejects(write(declaringA), mismatch, `${name} declarando init-a`);
  }
  // El defecto original: sin contexto declarado, updateWorkItem no tenía de dónde sacarlo.
  const updated = await updateWorkItem(data.root, own.id, { goal: "Objetivo verificable de init-a, reescrito" }, a);
  assert.equal(updated.goal, "Objetivo verificable de init-a, reescrito");
  const amended = await updateWorkUnit({ project: data.root, id: own.id, spec: { goal: "Objetivo verificable de init-a, enmendado" },
    reason: "Enmienda dentro de su initiative", ...a });
  assert.equal(amended.item.goal, "Objetivo verificable de init-a, enmendado");
  // Un plan que trae init-b sin cambios no la toca.
  const plan = await writeWorkPlan({ project: data.root, ...a, plan: { $schema: "../schema/work-plan.schema.json", schema_version: "2.0.0", initiatives: [{ ...bare(await treeOf(data.root, "init-a")), title: "Iniciativa A renombrada" },
    bare(await treeOf(data.root, "init-b"))] } });
  assert.deepEqual(plan.initiatives.map((entry) => entry.title), ["Iniciativa A renombrada", bare(await treeOf(data.root, "init-b")).title]);
  // La identidad se rechaza antes de leer la unit: no se puede sondear si existe.
  await assert.rejects(updateWorkItem(data.root, own.id, { goal: "Objetivo que nadie autorizó escribir" }, { ...a, agentId: "intruso" }),
    /PLANNING-AUTHORITY-CLAIM-IDENTITY-MISMATCH/);
  await assert.rejects(updateWorkUnit({ project: data.root, id: "init-a/U-999", spec: { goal: "Objetivo de una unit inexistente" },
    reason: "Sondeo de una unit que no existe", ...a, agentId: "intruso" }), /PLANNING-AUTHORITY-CLAIM-IDENTITY-MISMATCH/);
});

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

/**
 * F1 (15.0.0): el orchestrator escribe la unit de un pedido suelto con su
 * sesión, sin delegar al planner, y tiene autoridad de planner sólo sobre ella:
 * sola en un bloque nuevo, una abierta por initiative, y sin el árbol.
 */
const orquesta = (data, overrides = {}) => unit(data, { agentId: undefined, claimId: undefined, delegationId: undefined, planningContext: undefined,
  sessionId: "planning-session", ...overrides });

test("el orchestrator escribe una unit suelta con su sesión, y created_by la nombra en vez de una delegación", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const suelta = await addWorkItem(orquesta(data, { initiativeId: "suelta-a" }));
  assert.deepEqual(suelta.created_by, { agent_id: "orchestrator", session_id: "planning-session", planning_context: "suelta-a" });
  // La cambia y la retira él, y sus constancias firman con la sesión.
  const changed = await updateWorkUnit({ project: data.root, id: suelta.id, spec: { goal: "Implementar la unidad suelta, ya ajustada" },
    reason: "El propietario precisó el pedido", sessionId: "planning-session" });
  assert.deepEqual([changed.change.agent_id, changed.change.delegation_id, changed.change.session_id], ["orchestrator", null, "planning-session"]);
  execFileSync("git", ["init", "-q"], { cwd: data.root });
  const removed = await removeWorkUnit({ project: data.root, id: suelta.id, reason: "El propietario retiró el pedido suelto", sessionId: "planning-session" });
  assert.deepEqual([removed.removal.agent_id, removed.removal.session_id, removed.removal.delegation_id], ["orchestrator", "planning-session", undefined]);
});

test("el orchestrator no suma units a un bloque, no abre una segunda unit suelta en la initiative ni toca units del planner", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const delPlanner = await addWorkItem(unit(data));
  // A un bloque existente, en cualquier forma: el árbol que dejaría tiene más de una unit en el bloque.
  await assert.rejects(addWorkItem(orquesta(data, { phase: "P-000", block: "B-000", phaseTitle: undefined, phaseKind: undefined,
    phaseDeliverable: undefined, phaseExitCriteria: undefined, blockTitle: undefined, blockScope: undefined })), /PLANNING-AUTHORITY-ORCHESTRATOR-BLOCK: .*el bloque B-000 tendría 2 units/);
  await assert.rejects(addWorkItem(orquesta(data, { dryRun: true, phase: "P-000", block: "B-000", phaseTitle: undefined, phaseKind: undefined,
    phaseDeliverable: undefined, phaseExitCriteria: undefined, blockTitle: undefined, blockScope: undefined })), /PLANNING-AUTHORITY-ORCHESTRATOR-BLOCK/);
  // En un bloque nuevo de la initiative del planner, sí.
  const suelta = await addWorkItem(orquesta(data, { phase: "P-000", phaseTitle: undefined, phaseKind: undefined, phaseDeliverable: undefined,
    phaseExitCriteria: undefined }));
  assert.equal(suelta.placement_review.placement.block.id, "B-001");
  // Una segunda suelta abierta en la misma initiative es un árbol: del planner.
  await assert.rejects(addWorkItem(orquesta(data, { phase: "P-000", phaseTitle: undefined, phaseKind: undefined, phaseDeliverable: undefined,
    phaseExitCriteria: undefined })), new RegExp(`PLANNING-AUTHORITY-ORCHESTRATOR-SECOND: init-a ya tiene abierta la unit suelta ${suelta.id.replace("/", "\/")}`));
  // Cerrada la primera, la siguiente cabe.
  await updateWorkItem(data.root, suelta.id, { status: "DONE" });
  assert.equal((await addWorkItem(orquesta(data, { phase: "P-000", phaseTitle: undefined, phaseKind: undefined, phaseDeliverable: undefined,
    phaseExitCriteria: undefined }))).created_by.session_id, "planning-session");
  // Lo que escribió el planner sigue siendo del planner.
  await assert.rejects(updateWorkUnit({ project: data.root, id: delPlanner.id, spec: { goal: "Implementar otra cosa que no le toca" },
    reason: "Intento del orchestrator sobre la unit del planner", sessionId: "planning-session" }), /PLANNING-AUTHORITY-ORCHESTRATOR-UNIT/);
  await assert.rejects(removeWorkUnit({ project: data.root, id: delPlanner.id, reason: "Intento del orchestrator de retirarla",
    sessionId: "planning-session" }), /PLANNING-AUTHORITY-ORCHESTRATOR-UNIT/);
});

test("la sesión del orchestrator no se mezcla con credenciales del planner ni vale si no es suya", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await assert.rejects(addWorkItem(unit(data, { sessionId: "planning-session" })), /PLANNING-AUTHORITY-MIXED/);
  await assert.rejects(addWorkItem(orquesta(data, { sessionId: "sesion-inventada" })), /PLANNING-AUTHORITY-SESSION-REQUIRED/);
  await assert.rejects(addWorkItem(orquesta(data, { planningContext: "otra" })), /PLANNING-AUTHORITY-CONTEXT-MISMATCH/);
  await assert.rejects(readFile(join(data.root, ".Nilo", "work", "queue", "init-a", "initiative.json")), /ENOENT/, "ningún rechazo escribe");
});
