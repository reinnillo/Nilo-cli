import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { getWorkItem } from "#work/work-items";
import { claimWorkItem, releaseClaim } from "#work/claims";
import { recordHistory } from "#work/history";
import { requiredRoleStatus, requiredRolesFor, surfacesForPaths, verifyRequiredRoles } from "#agents/role-requirements";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

async function fixture(name) {
  const parent = await mkdtemp(join(tmpdir(), "harness-required-roles-"));
  const root = join(parent, name); await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Roles" }));
  return { root, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

const names = (item) => requiredRolesFor(item).map((entry) => entry.role);

test("el riesgo bajo no deriva ningun rol y el alto exige auditor", () => {
  // La friccion apaga los gates: docs, low y medium no obligan a nadie.
  for (const risk of ["docs", "low", "medium"]) {
    assert.deepEqual(names({ risk, write_set: ["src/auth/**"] }), [], risk);
  }
  assert.deepEqual(names({ risk: "high", write_set: ["src/**"] }), ["auditor"]);
  assert.deepEqual(names({ risk: "critical", write_set: ["src/**"] }), ["auditor"]);
});

// Todo kind=code pasa por el auditor: `next` mostraba `required_roles: []`
// durante todo el ciclo aunque la auditoría lo iba a pedir.
// A1 (20.0.0): el auditor lo exige el riesgo alto, no el kind; una unit de código por debajo la cierra su aceptación.
test("sólo el riesgo alto deriva auditor, también en kind=code, y sólo bloquea cuando hay candidato", () => {
  for (const risk of ["docs", "low", "medium"]) assert.deepEqual(names({ kind: "code", risk, write_set: ["src/**"] }), [], risk);
  for (const risk of ["high", "critical"]) assert.deepEqual(names({ kind: "code", risk, write_set: ["src/**"] }), ["auditor"], risk);
  assert.deepEqual(names({ kind: "general", risk: "medium", write_set: ["docs/**"] }), []);
  const unit = { kind: "code", risk: "high", status: "IN_PROGRESS", write_set: ["src/**"] };
  // Sin candidato es condicional: el punto muerto de planner/architect no reaparece.
  assert.equal(requiredRoleStatus(unit, { events: [] })[0].status, "CONDITIONAL");
  assert.equal(requiredRoleStatus(unit, { events: [{ role: "developer", outcome: "COMPLETED" }] })[0].status, "REQUIRED");
  // Una entrega en el code-run también es candidato aunque el historial no la tenga (#46).
  const run = { run_id: "r1", rounds: [{ round: 1, developer: { agent_id: "dev-1", recorded_at: "2026-09-23T00:00:00.000Z" } }], debug_rounds: [] };
  assert.equal(requiredRoleStatus(unit, { events: [] }, run)[0].status, "REQUIRED");
  assert.equal(requiredRoleStatus(unit, { events: [] }, { run_id: "r1", rounds: [{ round: 1 }], debug_rounds: [] })[0].status, "CONDITIONAL");
  assert.equal(requiredRoleStatus(unit, { events: [{ role: "developer" }, { role: "auditor", outcome: "PASS" }] })[0].status, "SATISFIED");
  assert.equal(requiredRoleStatus({ ...unit, risk: "high" }, { events: [] })[0].reason, "riesgo high exige auditoria independiente");
});

test("l5 deriva hack y la superficie del write-set lo justifica", () => {
  const generic = requiredRolesFor({ risk: "l5", write_set: ["src/**"] });
  assert.deepEqual(generic.map((entry) => entry.role), ["auditor", "hack"]);
  assert.equal(generic.find((entry) => entry.role === "hack").reason, "riesgo l5");

  const scoped = requiredRolesFor({ risk: "l5", write_set: ["src/auth/session.ts"] });
  assert.match(scoped.find((entry) => entry.role === "hack").reason, /superficie de seguridad declarada/);

  // Fuera de l5 no aparece, aunque el write-set sea de seguridad: se decidio que
  // hack no entra en el desarrollo diario.
  assert.deepEqual(names({ risk: "high", write_set: ["src/auth/session.ts"] }), ["auditor"]);
});

test("las superficies salen del write-set con las reglas del Quality Plan", () => {
  assert.deepEqual(surfacesForPaths(["src/auth/login.ts"]), ["security"]);
  assert.deepEqual(surfacesForPaths(["db/migrations/001.sql", "src/api/orders.ts"]), ["contract-api", "data"]);
  assert.deepEqual(surfacesForPaths(["src/ui/card.css"]), []);
});

test("un rol derivado se satisface participando, no declarandose", async (t) => {
  const data = await fixture("participacion"); t.after(data.cleanup);
  await addAuthorizedWorkItem({ placed: true, project: data.root, id: "UNIT-HIGH", goal: "Cambio de riesgo alto sobre el servicio",
    risk: "high", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["Sigue funcionando"], tests: ["npm test"] });
  const { item } = await getWorkItem(data.root, "UNIT-HIGH");
  // Antes de que nadie trabaje no hay candidato, y sin candidato no hay nada que
  // auditar: la obligacion aparece cuando el developer deja su evento.
  const before = await verifyRequiredRoles(data.root, "UNIT-HIGH", item);
  assert.equal(before.produced_candidate, false);
  assert.deepEqual(before.missing, []);

  const dev = await claimWorkItem({ project: data.root, id: "UNIT-HIGH", owner: "dev", role: "developer", ttlSeconds: 60 });
  await recordHistory({ project: data.root, id: "UNIT-HIGH", role: "developer", outcome: "COMPLETED",
    runId: "dev-1", agentId: "dev", evidence: [] });
  await releaseClaim({ project: data.root, id: "UNIT-HIGH", claimId: dev.claim_id, owner: "dev" });
  // Ahora si hay candidato, y el developer no cubre la obligacion del auditor.
  const afterDev = await verifyRequiredRoles(data.root, "UNIT-HIGH", (await getWorkItem(data.root, "UNIT-HIGH")).item);
  assert.equal(afterDev.produced_candidate, true);
  assert.equal(afterDev.ok, false);
  assert.deepEqual(afterDev.missing.map((entry) => entry.role), ["auditor"]);

  const auditor = await claimWorkItem({ project: data.root, id: "UNIT-HIGH", owner: "aud", role: "auditor", ttlSeconds: 60 });
  await recordHistory({ project: data.root, id: "UNIT-HIGH", role: "auditor", outcome: "PASS",
    runId: "aud-1", agentId: "aud", evidence: [] });
  await releaseClaim({ project: data.root, id: "UNIT-HIGH", claimId: auditor.claim_id, owner: "aud" });
  const afterAuditor = await verifyRequiredRoles(data.root, "UNIT-HIGH", (await getWorkItem(data.root, "UNIT-HIGH")).item);
  assert.equal(afterAuditor.ok, true);
});

test("una unit l5 que nunca paso por hack no llega a DONE", async (t) => {
  const data = await fixture("cierre-l5"); t.after(data.cleanup);
  // Nada obliga hoy a que hack mire una unit l5: `allowedRole` le
  // permite reclamarla, pero no impide que developer haga el trabajo y el
  // auditor la apruebe. Asi, un l5 podia cerrarse sin adversario. Sin `close`
  // (9.0.0), el PASS del auditor es el paso que la llevaria a DONE.
  await addAuthorizedWorkItem({ placed: true, project: data.root, id: "UNIT-L5", goal: "Cambio sensible sobre autenticacion",
    risk: "l5", readSet: ["src/auth/**"], writeSet: ["src/auth/**"],
    acceptance: ["La sesion sigue siendo valida"], tests: ["npm test", "npm run test:authz"],
    securityMode: "passive", securityPhase: "discovery", securitySurfaces: ["authentication"],
    rollback: "revertir el commit candidato y redesplegar", safeTest: "npm run test:authz" });

  const dev = await claimWorkItem({ project: data.root, id: "UNIT-L5", owner: "dev", role: "developer", ttlSeconds: 60 });
  await recordHistory({ project: data.root, id: "UNIT-L5", role: "developer", outcome: "COMPLETED",
    runId: "dev-1", agentId: "dev", evidence: [] });
  await releaseClaim({ project: data.root, id: "UNIT-L5", claimId: dev.claim_id, owner: "dev" });

  await claimWorkItem({ project: data.root, id: "UNIT-L5", owner: "aud", role: "auditor", ttlSeconds: 60 });
  await assert.rejects(() => recordHistory({ project: data.root, id: "UNIT-L5", role: "auditor", outcome: "PASS",
    runId: "aud-1", agentId: "aud", evidence: [] }), /^Error: DONE-REQUIRED-ROLE-MISSING: UNIT-L5 no llega a DONE sin hack/);
  assert.notEqual((await getWorkItem(data.root, "UNIT-L5")).item.status, "DONE");
});

test("una unit de planner en riesgo alto puede llegar a DONE", async (t) => {
  const data = await fixture("planner-alto"); t.after(data.cleanup);
  // Hallazgo real: una unit `planner` de riesgo high no tenia ninguna ruta hacia
  // DONE: el auditor solo reclama desde AWAITING_AUDIT y un plan no es candidato.
  // Desde 9.0.0 la entrega del planner la cierra.
  await addAuthorizedWorkItem({ placed: true, project: data.root, id: "UNIT-PLAN", goal: "Planificar el corte de la fase siguiente",
    risk: "high", readSet: [".Nilo/**"], writeSet: [".Nilo/work/queue"],
    acceptance: ["El plan queda aprobado"], tests: ["npm test"], assignedRole: "orchestrator" });

  await claimWorkItem({ project: data.root, id: "UNIT-PLAN", owner: "plan", role: "orchestrator", ttlSeconds: 60 });
  await recordHistory({ project: data.root, id: "UNIT-PLAN", role: "orchestrator", outcome: "COMPLETED",
    runId: "plan-1", agentId: "plan", evidence: [] });
  const { item } = await getWorkItem(data.root, "UNIT-PLAN");
  assert.equal(item.status, "DONE");

  // Sin candidato no hay nada que auditar, asi que el auditor no es obligatorio.
  const check = await verifyRequiredRoles(data.root, "UNIT-PLAN", item);
  assert.equal(check.produced_candidate, false);
  assert.deepEqual(check.missing, []);
  assert.deepEqual(requiredRoleStatus(item, { events: [{ role: "planner" }] }).map((entry) => [entry.role, entry.status]), [["auditor", "EXEMPT"]]);
});

test("declarar el rol no exime de auditoria si un developer hizo el trabajo", async (t) => {
  const data = await fixture("mixta"); t.after(data.cleanup);
  await addAuthorizedWorkItem({ placed: true, project: data.root, id: "UNIT-MIXTA", goal: "Unit declarada de planificacion con trabajo real",
    risk: "high", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["npm test"] });
  // La condicion se lee del historial, no de `assigned_role`: si un developer
  // participo, hay candidato y la auditoria se exige igual.
  const dev = await claimWorkItem({ project: data.root, id: "UNIT-MIXTA", owner: "dev", role: "developer", ttlSeconds: 60 });
  await recordHistory({ project: data.root, id: "UNIT-MIXTA", role: "developer", outcome: "COMPLETED",
    runId: "dev-1", agentId: "dev", evidence: [] });
  await releaseClaim({ project: data.root, id: "UNIT-MIXTA", claimId: dev.claim_id, owner: "dev" });

  const check = await verifyRequiredRoles(data.root, "UNIT-MIXTA", (await getWorkItem(data.root, "UNIT-MIXTA")).item);
  assert.equal(check.produced_candidate, true);
  assert.deepEqual(check.missing.map((entry) => entry.role), ["auditor"]);
});

test("work:list y el cierre responden lo mismo sobre el auditor", () => {
  // Medido en produccion: tres units `high` de planner/architect ya en DONE
  // seguian anunciando `auditor` obligatorio en work:list, porque esa vista usaba
  // `requiredRolesFor` (solo riesgo) mientras la exencion vivia en el cierre. Un
  // agente gasto una investigacion entera buscando la transicion a
  // AWAITING_AUDIT que nadie le iba a pedir.
  const item = { risk: "high", status: "READY", write_set: ["src/**"] };
  const estado = (unit, history) => requiredRoleStatus(unit, history).map((entry) => [entry.role, entry.status]);

  // Sin empezar: hara falta si aparece candidato, asi que ni se exige ni se exime.
  const fresca = requiredRoleStatus(item, null);
  assert.deepEqual(fresca.map((entry) => entry.status), ["CONDITIONAL"]);
  assert.match(fresca[0].condition, /candidato auditable/);

  const conDeveloper = { events: [{ role: "developer" }] };
  assert.deepEqual(estado(item, conDeveloper), [["auditor", "REQUIRED"]]);
  assert.deepEqual(estado(item, { events: [{ role: "developer" }, { role: "auditor" }] }), [["auditor", "SATISFIED"]]);

  // Una unit de planner que ya cerro no puede producir candidato nunca: exenta.
  assert.deepEqual(estado({ ...item, status: "DONE" }, { events: [{ role: "planner" }] }), [["auditor", "EXEMPT"]]);
  // Pero terminar no exime si el candidato existio.
  assert.deepEqual(estado({ ...item, status: "DONE" }, conDeveloper), [["auditor", "REQUIRED"]]);

  // hack no es condicional: no depende de que haya candidato.
  const l5 = requiredRoleStatus({ risk: "l5", status: "READY", write_set: ["src/auth/**"] }, null);
  assert.deepEqual(l5.map((entry) => [entry.role, entry.status]), [["auditor", "CONDITIONAL"], ["hack", "REQUIRED"]]);
  assert.equal(l5.find((entry) => entry.role === "hack").condition, undefined);
});
