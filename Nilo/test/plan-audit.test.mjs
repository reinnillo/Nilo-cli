import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { listDelegations } from "#agents/delegation-store";
import { recordPlanAudit } from "#work/plan-audit";
import { setSessionPurpose } from "#agents/session-purpose";
import { nextAction, nextAction as next } from "#work/next";
import { createDelegation, startAgentSession } from "./support/simulated-delegation.mjs";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

/**
 * AU1: el plan de una initiative grande o de riesgo alto lo revisa un auditor
 * antes de lanzar ninguna unit. Hasta 1.4.x una initiative de riesgo alto
 * lanzaba su primera unit sin ninguna revisión independiente del plan.
 */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-plan-audit-${process.pid}`);
const SESSION = "S-PLAN";

async function proyecto(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-plan-audit-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "project");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Plan" }));
  return resolveProject(created);
}

const unidad = (root, initiativeId, goal, risk = "low") => addAuthorizedWorkItem({ project: root, initiativeId, goal: `Objetivo verificable: ${goal}`,
  kind: "general", assignedRole: "orchestrator", risk, readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["Queda verificado"],
  tests: ['node -e "process.exit(0)"'], phaseTitle: "Análisis", phaseKind: "planeacion", blockTitle: "Bloque" });

const auditor = async (root, initiative, agentId) => createDelegation({ project: root, sessionId: SESSION, plan: initiative, role: "auditor", agentId,
  objective: `Auditar el plan de ${initiative} contra la guía de planificación`});

test("AU1: una initiative pequeña y de riesgo bajo no cambia", async (t) => {
  const root = await proyecto(t);
  await unidad(root, "pequena", "una ficha");
  const payload = await nextAction({ project: root });
  assert.equal(payload.plan_audit, undefined);
  assert.equal(payload.active?.initiative_id, "pequena");
  assert.doesNotMatch(payload.next.command ?? "", /--plan/);
});

test("AU1: con una unit high, next pide la auditoría del plan; un FAIL vuelve al orchestrator con sus hallazgos y un PASS lanza", async (t) => {
  const root = await proyecto(t);
  const alta = await unidad(root, "pagos", "el cobro con tarjeta", "high");
  await startAgentSession({ project: root, provider: "claude", sessionId: SESSION });
  await setSessionPurpose({ project: root, sessionId: SESSION, purpose: "work", env: {} });
  const nextAction = (options) => next({ ...options, sessionId: SESSION });

  const pide = await nextAction({ project: root });
  assert.equal(pide.active, null, "no se lanza ninguna unit");
  assert.match(pide.next.do, /^Delegar la auditoría del plan de pagos/);
  assert.match(pide.next.command, /^nilo delegation:add --session-id S-PLAN --plan pagos --role auditor /);
  assert.deepEqual(pide.plan_audit.map((entry) => [entry.initiative, entry.state]), [["pagos", "required"]]);
  assert.match(pide.plan_audit[0].reasons[0], /riesgo alto en .*\(high\)/);

  await assert.rejects(createDelegation({ project: root, sessionId: SESSION, plan: "pagos", role: "developer", agentId: "dev-x",
    objective: "Auditar el plan de pagos con otro rol" }), /DELEGATION-PLAN-ROLE/);
  const primera = await auditor(root, "pagos", "auditor-plan-pagos");
  assert.equal(primera.plan, "pagos");
  assert.equal(primera.work_item_id, null, "no cubre ninguna unit");
  assert.match(primera.launch_prompt, /del plan de pagos/);
  assert.match(primera.launch_prompt, /nilo plan:audit --initiative pagos --agent-id auditor-plan-pagos --delegation-id /);
  const espera = await nextAction({ project: root });
  assert.match(espera.next.do, /^Esperar la auditoría del plan de pagos/);
  assert.equal(espera.next.actor.agent_id, "auditor-plan-pagos");

  const veredicto = { project: root, initiative: "pagos", agentId: "auditor-plan-pagos", delegationId: primera.delegation_id };
  await assert.rejects(recordPlanAudit({ ...veredicto, verdict: "FAIL" }), /PLAN-AUDIT-INVALID: un FAIL dice qué corregir/);
  await assert.rejects(recordPlanAudit({ ...veredicto, agentId: "el-orchestrator", verdict: "PASS" }), /PLAN-AUDIT-DELEGATION/);
  await recordPlanAudit({ ...veredicto, verdict: "FAIL", findings: [`${alta.id}: el criterio no comprueba el cobro rechazado`] });
  assert.equal((await listDelegations(root)).find((entry) => entry.delegation_id === primera.delegation_id).status, "COMPLETED", "la cierra");
  const corrige = await nextAction({ project: root });
  assert.match(corrige.next.do, /^Corregir el plan de pagos con los hallazgos/);
  assert.deepEqual(corrige.next.findings, [`${alta.id}: el criterio no comprueba el cobro rechazado`]);
  assert.equal(corrige.plan_audit[0].state, "failed");

  const segunda = await auditor(root, "pagos", "auditor-plan-pagos-2");
  await recordPlanAudit({ project: root, initiative: "pagos", agentId: "auditor-plan-pagos-2", delegationId: segunda.delegation_id, verdict: "PASS" });
  const lanza = await nextAction({ project: root });
  assert.equal(lanza.plan_audit, undefined);
  assert.equal(lanza.active.unit_id, alta.id, "con PASS, la unit se lanza");

  // Una unit de riesgo alto que no estaba en lo auditado deja el PASS sin valor.
  await unidad(root, "pagos", "el reembolso", "critical");
  const nueva = await nextAction({ project: root });
  assert.equal(nueva.plan_audit[0].state, "stale");
  assert.match(nueva.next.why, /el PASS anterior no cubre una unit de riesgo alto nueva/);
});

test("AU1: más de min_units units abiertas pide la auditoría aunque todas sean de riesgo bajo; el umbral es del proyecto", async (t) => {
  const root = await proyecto(t);
  for (let index = 0; index < 9; index += 1) await unidad(root, "grande", `la pieza ${index}`);
  const payload = await nextAction({ project: root });
  assert.deepEqual(payload.plan_audit.map((entry) => entry.reasons), [["9 units abiertas, más de 8"]]);
  assert.ok(payload.launch === undefined || payload.launch.units.length === 0, "el lote no lanza ninguna");
  // Antes de lanzar algo grande se recuerda que el proyecto no se ha explorado (EI1, 1.8.0).
  await startAgentSession({ project: root, provider: "claude", sessionId: SESSION });
  assert.match((await nextAction({ project: root, sessionId: SESSION })).exploration_offer.why, /plan grande/);

  const configPath = join(root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  await writeFile(configPath, JSON.stringify({ ...config, agent_runtime: { ...config.agent_runtime, plan_audit: { min_units: 10 } } }));
  assert.equal((await nextAction({ project: root })).plan_audit, undefined);
});
