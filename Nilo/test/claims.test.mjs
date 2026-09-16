import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { harnessPaths } from "#core/paths";
import { claimWorkItem, releaseClaim } from "#work/claims";
import { recordHistory } from "#work/history";
import { addWorkItem, getWorkItem, updateWorkItem } from "#work/work-items";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

async function fixture(name) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-claims-"));
  const root = join(parent, name);
  await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Claims" }));
  return { root, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

async function addDeveloperUnit(root, id, risk = "high") {
  await addAuthorizedWorkItem({ project: root, id, goal: "Probar claims", risk,
    readSet: ["src/**"], writeSet: [`src/${id}.mjs`], acceptance: ["ok"], tests: ["node --test"], assignedRole: "developer" });
}

async function awaitingAudit(root, id, owner = "developer-1") {
  const claim = await claimWorkItem({ project: root, id, owner, role: "developer", ttlSeconds: 60 });
  await recordHistory({ project: root, id, role: "developer", outcome: "COMPLETED", runId: `${id}-dev`, agentId: owner });
  await releaseClaim({ project: root, id, claimId: claim.claim_id, owner });
}

test("AWAITING_AUDIT admite sólo auditor independiente del último productor", async (t) => {
  const data = await fixture("independent-auditor"); t.after(data.cleanup);
  await addDeveloperUnit(data.root, "CLAIM-001");
  await awaitingAudit(data.root, "CLAIM-001", "developer-1");

  await assert.rejects(claimWorkItem({ project: data.root, id: "CLAIM-001", owner: "developer-1", role: "auditor", ttlSeconds: 60 }), /no puede reclamar/);
  await assert.rejects(claimWorkItem({ project: data.root, id: "CLAIM-001", owner: "developer-2", role: "developer", ttlSeconds: 60 }), /no puede reclamar/);
  const auditor = await claimWorkItem({ project: data.root, id: "CLAIM-001", owner: "auditor-1", role: "auditor", ttlSeconds: 60 });
  assert.equal(auditor.role, "auditor");
  await releaseClaim({ project: data.root, id: "CLAIM-001", claimId: auditor.claim_id, owner: "auditor-1" });
});

test("AWAITING_AUDIT falla cerrado sin productor y ante roles inválidos", async (t) => {
  const data = await fixture("closed-audit"); t.after(data.cleanup);
  await addDeveloperUnit(data.root, "CLAIM-002");
  await updateWorkItem(data.root, "CLAIM-002", { status: "AWAITING_AUDIT" });

  await assert.rejects(claimWorkItem({ project: data.root, id: "CLAIM-002", owner: "auditor-1", role: "auditor", ttlSeconds: 60 }), /no puede reclamar/);
  await assert.rejects(claimWorkItem({ project: data.root, id: "CLAIM-002", owner: "developer-1", role: "developer", ttlSeconds: 60 }), /no puede reclamar/);
  await assert.rejects(claimWorkItem({ project: data.root, id: "CLAIM-002", owner: "x", role: "unknown", ttlSeconds: 60 }), /Rol desconocido/);
});

test("READY e IN_PROGRESS conservan assigned_role", async (t) => {
  const data = await fixture("assigned-role"); t.after(data.cleanup);
  await addDeveloperUnit(data.root, "CLAIM-003", "low");

  await assert.rejects(claimWorkItem({ project: data.root, id: "CLAIM-003", owner: "auditor-1", role: "auditor", ttlSeconds: 60 }), /requiere rol developer/);
  const developer = await claimWorkItem({ project: data.root, id: "CLAIM-003", owner: "developer-1", role: "developer", ttlSeconds: 60 });
  await assert.rejects(claimWorkItem({ project: data.root, id: "CLAIM-003", owner: "planner-1", role: "planner", ttlSeconds: 60 }), /requiere rol developer/);
  await releaseClaim({ project: data.root, id: "CLAIM-003", claimId: developer.claim_id, owner: "developer-1" });
});

test("auditor recupera un code-run legado en AUDITING sin reabrir desarrollo", async (t) => {
  const data = await fixture("legacy-code-run"); t.after(data.cleanup);
  await addDeveloperUnit(data.root, "CLAIM-004");
  await updateWorkItem(data.root, "CLAIM-004", { status: "IN_PROGRESS" });
  const paths = harnessPaths(data.root);
  await mkdir(paths.codeRuns, { recursive: true });
  await writeFile(join(paths.codeRuns, "CLAIM-004.json"), JSON.stringify({
    unit_id: "CLAIM-004", state: "AUDITING", rounds: [{ developer: { agent_id: "developer-1" } }],
  }));

  const auditor = await claimWorkItem({ project: data.root, id: "CLAIM-004", owner: "auditor-1", role: "auditor", ttlSeconds: 60 });
  assert.equal(auditor.role, "auditor");
  assert.equal((await getWorkItem(data.root, "CLAIM-004")).item.status, "AWAITING_AUDIT");
  await releaseClaim({ project: data.root, id: "CLAIM-004", claimId: auditor.claim_id, owner: "auditor-1" });
});
