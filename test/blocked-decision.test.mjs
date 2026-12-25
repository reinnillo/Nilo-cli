import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getWorkItem } from "#work/work-items";
import { claimWorkItem } from "#work/claims";
import { recordHistory } from "#work/history";
import { readCodeRun } from "#execution/code-run";
import { ACTORS, UNIT, agotarRondas, claimVivo, delegar, proyecto, soltar, tokens } from "./support/code-cycle.mjs";
import { decideAsOrchestrator, planningSession } from "./support/planning.mjs";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";

/**
 * Una unit BLOCKED sin run que la gobierne se decide (P2, 9.0.0; desde 20.0.0 la
 * decide la sesión del orchestrator) y, con la decisión registrada después del
 * bloqueo, el rol que la ejecuta la retoma. `next` lo decía; la tabla de quién reclama desde BLOCKED sólo
 * admitía al debugger y al orchestrator, y el claim que `next` proponía fallaba
 * siempre. Quien la retoma es quien la reclamaría en READY: el mismo rol, por
 * la misma regla.
 */

async function fixture(t, name, options) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-blocked-decision-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  return proyecto(parent, name, { kind: "general", writeSet: ["docs/**"], ...options });
}

const actor = (role) => ACTORS[role] ?? `${role}-a`;

async function devolverBloqueada(root, role, reason = "espera una prueba del propietario") {
  const claim = await claimWorkItem({ project: root, id: UNIT, owner: actor(role), role, ttlSeconds: 900 });
  await recordHistory({ project: root, id: UNIT, role, outcome: "BLOCKED", agentId: claim.owner, reason });
  await soltar(root);
}

async function estado(root) {
  return (await getWorkItem(root, UNIT)).item.status;
}

/**
 * El claim que `next` propone, con OWNER y ROLE sustituidos por quien lo
 * ejecuta; si antes pide delegar ese rol, se delega y se vuelve a preguntar.
 */
async function claimPropuesto(root, executor) {
  let command = tokens((await nextAction({ project: root, sessionId: await planningSession(root) })).next.command);
  const roleOf = (tokens) => tokens[tokens.indexOf("--role") + 1];
  if (command[1] === "delegation:add" && roleOf(command) === executor) {
    await delegar(root, actor(executor), executor);
    command = tokens((await nextAction({ project: root, sessionId: await planningSession(root) })).next.command);
  }
  assert.deepEqual(command.slice(0, 2), ["nilo", "claim"], `next propone reclamar la unit, no ${command.join(" ")}`);
  const role = roleOf(command);
  assert.ok(role === executor || role === "ROLE", `next propone el rol que la ejecuta (${executor}), no ${role}`);
  return claimWorkItem({ project: root, id: UNIT, owner: actor(executor), role: executor, ttlSeconds: 900 });
}

// La familia: el rol asignado o el ejecutor sin asignación, con o sin la escalación del debugger ya gastada.
// Una unit del orchestrator no entra: el orchestrator reclama desde BLOCKED siempre (P3, 20.0.0; #88 era del planner).
const CASOS = [
  { label: "asignada al ui-ux, riesgo high, tras gastar la escalación del debugger (#88)", assignedRole: "ui-ux", risk: "high",
    executor: "ui-ux", debugger: true, done: "AWAITING_AUDIT" },
  { label: "asignada al ui-ux", assignedRole: "ui-ux", executor: "ui-ux", done: "DONE" },
  { label: "sin rol asignado, ejecutada por un developer, tras el debugger", executor: "developer", debugger: true, done: "DONE" },
  { label: "sin rol asignado, de riesgo high: la entrega va al auditor", risk: "high", executor: "developer", done: "AWAITING_AUDIT" },
];

for (const caso of CASOS) {
  test(`unit BLOCKED ${caso.label}: con la decisión de la sesión, el claim que propone next se ejecuta y la unit sale de BLOCKED`, async (t) => {
    const root = await fixture(t, "familia", { risk: caso.risk ?? "medium", assignedRole: caso.assignedRole ?? null });
    await devolverBloqueada(root, caso.executor);
    if (caso.debugger) await devolverBloqueada(root, "debugger", "el bloqueo no es un defecto: espera al propietario");
    assert.equal(await estado(root), "BLOCKED");

    // Sin decisión, el paso es decidir y el ejecutor no puede retomarla.
    assert.match((await nextAction({ project: root, sessionId: await planningSession(root) })).next.command, new RegExp(`^nilo decision:record --id ${UNIT} --session-id `));
    await assert.rejects(claimWorkItem({ project: root, id: UNIT, owner: actor(caso.executor), role: caso.executor, ttlSeconds: 900 }),
      /no puede reclamar .* desde BLOCKED/);

    await decideAsOrchestrator(root, UNIT, "El propietario hizo la prueba y la dio por buena: la unit se cierra");
    const claim = await claimPropuesto(root, caso.executor);
    assert.equal(claim.previous_status, "BLOCKED");
    assert.equal(await estado(root), "IN_PROGRESS");

    await recordHistory({ project: root, id: UNIT, role: caso.executor, outcome: "COMPLETED", agentId: claim.owner });
    assert.equal(await estado(root), caso.done);
  });
}

test("unit BLOCKED: una decisión anterior al bloqueo responde a otra pregunta y no la reabre", async (t) => {
  const root = await fixture(t, "decision-previa", { assignedRole: "ui-ux" });
  await decideAsOrchestrator(root, UNIT, "Decisión sobre el alcance, anterior al bloqueo");
  await new Promise((resolve) => setTimeout(resolve, 5));
  await devolverBloqueada(root, "ui-ux");
  await assert.rejects(claimWorkItem({ project: root, id: UNIT, owner: actor("ui-ux"), role: "ui-ux", ttlSeconds: 900 }),
    /no puede reclamar .* desde BLOCKED/);
  assert.match((await nextAction({ project: root, sessionId: await planningSession(root) })).next.command, new RegExp(`^nilo decision:record --id ${UNIT} --session-id `), "sigue esperando la decisión");
});

test("unit BLOCKED con la decisión: sólo la reclama quien la reclamaría en READY, además del debugger", async (t) => {
  const root = await fixture(t, "otros-roles", { assignedRole: "orchestrator" });
  await devolverBloqueada(root, "orchestrator");
  await decideAsOrchestrator(root, UNIT, "El propietario resolvió lo que faltaba: sigue el orchestrator");
  for (const role of ["developer", "auditor", "ui-ux"]) {
    await assert.rejects(claimWorkItem({ project: root, id: UNIT, owner: actor(role), role, ttlSeconds: 900 }),
      /no puede reclamar .* desde BLOCKED/, `${role} no ejecuta una unit asignada al orchestrator`);
  }
  await claimWorkItem({ project: root, id: UNIT, owner: ACTORS.debugger, role: "debugger", ttlSeconds: 900 });
  assert.equal((await claimVivo(root)).role, "debugger");
});

test("unit de código BLOCKED por su run: la decisión no abre el claim del developer; el run decide la vía", async (t) => {
  const root = await fixture(t, "run-escalado", { kind: "code", writeSet: ["src/**"] });
  await agotarRondas(root);
  await soltar(root);
  assert.equal((await readCodeRun(root, UNIT)).state, "ESCALATED");
  assert.equal(await estado(root), "BLOCKED");
  await decideAsOrchestrator(root, UNIT, "El contrato se mantiene: que el debugger lo diagnostique");
  await assert.rejects(claimWorkItem({ project: root, id: UNIT, owner: ACTORS.developer, role: "developer", ttlSeconds: 900 }),
    /no puede reclamar .* desde BLOCKED/);
});
