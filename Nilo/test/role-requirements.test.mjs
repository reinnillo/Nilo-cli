import test from "node:test";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { addWorkItem, getWorkItem } from "#work/work-items";
import { claimWorkItem, releaseClaim } from "#work/claims";
import { recordHistory } from "#work/history";
import { prepareClose } from "#governance/close";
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

// `close` exige el audit receipt a todo kind=code: `next` mostraba
// `required_roles: []` durante todo el ciclo aunque el cierre lo iba a pedir.
test("kind=code deriva auditor con cualquier riesgo, y sólo bloquea cuando hay candidato", () => {
  for (const risk of ["docs", "low", "medium"]) assert.deepEqual(names({ kind: "code", risk, write_set: ["src/**"] }), ["auditor"], risk);
  assert.deepEqual(names({ kind: "general", risk: "medium", write_set: ["docs/**"] }), []);
  const unit = { kind: "code", risk: "medium", status: "IN_PROGRESS", write_set: ["src/**"] };
  // Sin candidato es condicional: el punto muerto de planner/architect no reaparece.
  assert.equal(requiredRoleStatus(unit, { events: [] })[0].status, "CONDITIONAL");
  assert.equal(requiredRoleStatus(unit, { events: [{ role: "developer", outcome: "COMPLETED" }] })[0].status, "REQUIRED");
  // Una entrega en el code-run también es candidato aunque el historial no la tenga (#46).
  const run = { run_id: "r1", rounds: [{ round: 1, developer: { agent_id: "dev-1", recorded_at: "2026-09-23T00:00:00.000Z" } }], debug_rounds: [] };
  assert.equal(requiredRoleStatus(unit, { events: [] }, run)[0].status, "REQUIRED");
  assert.equal(requiredRoleStatus(unit, { events: [] }, { run_id: "r1", rounds: [{ round: 1 }], debug_rounds: [] })[0].status, "CONDITIONAL");
  assert.equal(requiredRoleStatus(unit, { events: [{ role: "developer" }, { role: "auditor", outcome: "PASS" }] })[0].status, "SATISFIED");
  assert.equal(requiredRoleStatus({ ...unit, risk: "high" }, { events: [] })[0].reason, "riesgo high exige certificacion independiente");
});

test("l5 deriva security-adversary y la superficie del write-set lo justifica", () => {
  const generic = requiredRolesFor({ risk: "l5", write_set: ["src/**"] });
  assert.deepEqual(generic.map((entry) => entry.role), ["auditor", "security-adversary"]);
  assert.equal(generic.find((entry) => entry.role === "security-adversary").reason, "riesgo l5");

  const scoped = requiredRolesFor({ risk: "l5", write_set: ["src/auth/session.ts"] });
  assert.match(scoped.find((entry) => entry.role === "security-adversary").reason, /superficie de seguridad declarada/);

  // Fuera de l5 no aparece, aunque el write-set sea de seguridad: se decidio que
  // security-adversary no entra en el desarrollo diario.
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

test("el cierre rechaza una unit l5 que nunca paso por security-adversary", async (t) => {
  const data = await fixture("cierre-l5"); t.after(data.cleanup);
  // Nada obliga hoy a que security-adversary mire una unit l5: `allowedRole` le
  // permite reclamarla, pero no impide que developer haga el trabajo y el
  // auditor certifique. Asi, un l5 podia cerrarse sin adversario.
  await addAuthorizedWorkItem({ placed: true, project: data.root, id: "UNIT-L5", goal: "Cambio sensible sobre autenticacion",
    risk: "l5", readSet: ["src/auth/**"], writeSet: ["src/auth/**"],
    acceptance: ["La sesion sigue siendo valida"], tests: ["npm test", "npm run test:authz"],
    securityMode: "passive", securityPhase: "discovery", securitySurfaces: ["authentication"],
    rollback: "revertir el commit candidato y redesplegar", safeTest: "npm run test:authz" });

  const dev = await claimWorkItem({ project: data.root, id: "UNIT-L5", owner: "dev", role: "developer", ttlSeconds: 60 });
  await recordHistory({ project: data.root, id: "UNIT-L5", role: "developer", outcome: "COMPLETED",
    runId: "dev-1", agentId: "dev", evidence: [] });
  await releaseClaim({ project: data.root, id: "UNIT-L5", claimId: dev.claim_id, owner: "dev" });

  const auditor = await claimWorkItem({ project: data.root, id: "UNIT-L5", owner: "aud", role: "auditor", ttlSeconds: 60 });
  await recordHistory({ project: data.root, id: "UNIT-L5", role: "auditor", outcome: "PASS",
    runId: "aud-1", agentId: "aud", evidence: [] });
  await releaseClaim({ project: data.root, id: "UNIT-L5", claimId: auditor.claim_id, owner: "aud" });
  assert.equal((await getWorkItem(data.root, "UNIT-L5")).item.status, "AWAITING_ORCHESTRATOR");

  const orchestrator = await claimWorkItem({ project: data.root, id: "UNIT-L5", owner: "own", role: "orchestrator", ttlSeconds: 60 });
  await assert.rejects(() => prepareClose({ project: data.root, id: "UNIT-L5",
    claimId: orchestrator.claim_id, owner: "own" }), /roles obligatorios sin participacion: security-adversary/);
});

test("una unit de planner en riesgo alto puede llegar a DONE", async (t) => {
  const data = await fixture("planner-alto");
  const git = (args) => execFileSync("git", args, { cwd: data.root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(["init"]); git(["config", "user.email", "h@e.invalid"]); git(["config", "user.name", "H"]);
  git(["add", "."]); git(["commit", "-m", "baseline"]); t.after(data.cleanup);
  // Hallazgo real: una unit `planner` de riesgo high no tenia ninguna ruta hacia
  // DONE. Tres cerrojos que se cierran entre si: planner entrega a
  // AWAITING_ORCHESTRATOR, el auditor solo reclama desde AWAITING_AUDIT, y
  // createAuditReceipt exige ademas un evento de developer que no existe.
  await addAuthorizedWorkItem({ placed: true, project: data.root, id: "UNIT-PLAN", goal: "Planificar el corte de la fase siguiente",
    risk: "high", readSet: [".Nilo/**"], writeSet: [".Nilo/work/queue"],
    acceptance: ["El plan queda aprobado"], tests: ["npm test"], assignedRole: "planner" });

  const planner = await claimWorkItem({ project: data.root, id: "UNIT-PLAN", owner: "plan", role: "planner", ttlSeconds: 60 });
  await recordHistory({ project: data.root, id: "UNIT-PLAN", role: "planner", outcome: "COMPLETED",
    runId: "plan-1", agentId: "plan", evidence: [] });
  await releaseClaim({ project: data.root, id: "UNIT-PLAN", claimId: planner.claim_id, owner: "plan" });
  assert.equal((await getWorkItem(data.root, "UNIT-PLAN")).item.status, "AWAITING_ORCHESTRATOR");

  // Sin candidato no hay nada que auditar, asi que el auditor no es obligatorio.
  const check = await verifyRequiredRoles(data.root, "UNIT-PLAN", (await getWorkItem(data.root, "UNIT-PLAN")).item);
  assert.equal(check.produced_candidate, false);
  assert.deepEqual(check.missing, []);

  const orchestrator = await claimWorkItem({ project: data.root, id: "UNIT-PLAN", owner: "own", role: "orchestrator", ttlSeconds: 60 });
  // Un recibo pasado explicitamente se verifica aunque la unit este exenta: no se ignora (#46).
  const forged = ".Nilo/runtime/audits/UNIT-PLAN/forjado.json";
  await mkdir(join(data.root, ".Nilo", "runtime", "audits", "UNIT-PLAN"), { recursive: true });
  await writeFile(join(data.root, forged), JSON.stringify({ body: { work_item_id: "UNIT-PLAN", verdict: "PASS",
    candidate: { commit_sha: "0", tree_sha: "0" }, quality_plan: { path: ".Nilo/no-existe.json", sha256: "0" }, evidence: [], findings: [] },
  body_sha256: "0".repeat(64) }), "utf8");
  await assert.rejects(() => prepareClose({ project: data.root, id: "UNIT-PLAN", claimId: orchestrator.claim_id, owner: "own",
    auditReceipt: forged }), /Audit receipt invalido: body_sha256 no coincide/);
  const prepared = await prepareClose({ project: data.root, id: "UNIT-PLAN", claimId: orchestrator.claim_id, owner: "own" });
  // Y el cierre dice por que no hubo auditoria, en vez de omitirlo en silencio.
  assert.equal(prepared.proposal.body.audit, null);
  assert.equal(prepared.proposal.body.audit_exemption, "unit-sin-candidato-auditable");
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

  // security-adversary no es condicional: no depende de que haya candidato.
  const l5 = requiredRoleStatus({ risk: "l5", status: "READY", write_set: ["src/auth/**"] }, null);
  assert.deepEqual(l5.map((entry) => [entry.role, entry.status]), [["auditor", "CONDITIONAL"], ["security-adversary", "REQUIRED"]]);
  assert.equal(l5.find((entry) => entry.role === "security-adversary").condition, undefined);
});
