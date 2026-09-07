import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "../src/install.mjs";
import { addWorkItem, getWorkItem } from "../src/work-items.mjs";
import { claimWorkItem, releaseClaim } from "../src/claims.mjs";
import { recordHistory } from "../src/history.mjs";
import { prepareClose } from "../src/close.mjs";
import { requiredRolesFor, surfacesForPaths, verifyRequiredRoles } from "../src/role-requirements.mjs";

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
  await addWorkItem({ project: data.root, id: "UNIT-HIGH", goal: "Cambio de riesgo alto sobre el servicio",
    risk: "high", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["Sigue funcionando"], tests: ["npm test"] });
  const { item } = await getWorkItem(data.root, "UNIT-HIGH");
  const before = await verifyRequiredRoles(data.root, "UNIT-HIGH", item);
  assert.equal(before.ok, false);
  assert.deepEqual(before.missing.map((entry) => entry.role), ["auditor"]);

  const dev = await claimWorkItem({ project: data.root, id: "UNIT-HIGH", owner: "dev", role: "developer", ttlSeconds: 60 });
  await recordHistory({ project: data.root, id: "UNIT-HIGH", role: "developer", outcome: "COMPLETED",
    runId: "dev-1", agentId: "dev", evidence: [] });
  await releaseClaim({ project: data.root, id: "UNIT-HIGH", claimId: dev.claim_id, owner: "dev" });
  // El developer no cubre la obligacion del auditor.
  const afterDev = await verifyRequiredRoles(data.root, "UNIT-HIGH", (await getWorkItem(data.root, "UNIT-HIGH")).item);
  assert.equal(afterDev.ok, false);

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
  await addWorkItem({ project: data.root, id: "UNIT-L5", goal: "Cambio sensible sobre autenticacion",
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
