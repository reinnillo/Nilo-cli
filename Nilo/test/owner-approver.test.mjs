import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { claimWorkItem, releaseClaim } from "#work/claims";
import { approveExecutionProposal, createExecutionProposal, rebindExecutionApproval } from "#execution/execution";
import { requireApprover, resolveApprover, setOwnerProfile } from "#governance/owner-profile";
import { addAuthorizedWorkItem, correctAuthorizedWorkItemRisk } from "./support/planning.mjs";

async function fixture(name) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-approver-"));
  const created = join(parent, name);
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Approver" }));
  const git = (args) => execFileSync("git", args, { cwd: created, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(["init"]); git(["config", "user.email", "h@e.invalid"]); git(["config", "user.name", "H"]);
  git(["add", "."]); git(["commit", "-m", "baseline"]);
  process.env.NILO_HOME = join(parent, "home");
  const root = await resolveProject(created);
  await addAuthorizedWorkItem({ project: root, id: "UNIT-APPROVER", goal: "Ejecutar una validacion local",
    risk: "medium", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["node --version"] });
  const data = { root, parent, cleanup: () => rm(parent, { recursive: true, force: true }) };
  data.claim = await claimWorkItem({ project: root, id: "UNIT-APPROVER", owner: "dev", role: "developer", ttlSeconds: 300 });
  data.proposal = () => createExecutionProposal({ project: root, workItemId: "UNIT-APPROVER",
    command: "node --version", claimId: data.claim.claim_id, owner: "dev" });
  return data;
}


const declararPropietario = (root) => setOwnerProfile({ project: root, scope: "user", field: "id", value: "alex", apply: true });

// P2 (8.0.0): con todos los comandos autorizados los ejecuta un agente. Si la
// atribución tomara el id del perfil, el registro diría que el propietario
// aprobó lo que aprobó un agente.
test("sin flag ni actor no hay aprobador, y el error nombra la flag", async (t) => {
  const data = await fixture("sin-actor"); t.after(data.cleanup);
  await declararPropietario(data.root);
  assert.equal(await resolveApprover(data.root, undefined), null, "el perfil no aporta identidad a quien ejecuta");
  await assert.rejects(requireApprover(data.root, undefined, "finding:accept-limitation requiere --approved-by"),
    /^Error: finding:accept-limitation requiere --approved-by: pasa el id del agente que decide$/);
});

test("sin flag, la aprobación queda atribuida al agente del claim, nunca al propietario del perfil", async (t) => {
  const data = await fixture("con-perfil"); t.after(data.cleanup);
  await declararPropietario(data.root);
  const approval = await approveExecutionProposal({ project: data.root, proposal: (await data.proposal()).path, apply: true });
  assert.equal(approval.approved_by, "dev");
  assert.deepEqual(approval.approver, { id: "dev", source: "agent" });
  const stored = JSON.parse(await readFile(join(data.root, approval.path), "utf8"));
  assert.deepEqual(stored.approver, approval.approver, "el origen forma parte de lo que guarda el hash");

  const flagged = await approveExecutionProposal({ project: data.root, proposal: (await data.proposal()).path, approvedBy: "otra-persona", apply: true });
  assert.deepEqual(flagged.approver, { id: "otra-persona", source: "flag" });
});

test("rebind de una aprobación de agente la ata al claim equivalente; una aprobación con nombre sigue exigiendo a quien la dio", async (t) => {
  const data = await fixture("rebind"); t.after(data.cleanup);
  await declararPropietario(data.root);
  const reatar = async (approvedBy) => {
    const proposal = await data.proposal();
    const approval = await approveExecutionProposal({ project: data.root, proposal: proposal.path, approvedBy, apply: true });
    await releaseClaim({ project: data.root, id: "UNIT-APPROVER", claimId: data.claim.claim_id, owner: "dev" });
    const replacement = await claimWorkItem({ project: data.root, id: "UNIT-APPROVER", owner: "dev-2", role: "developer", ttlSeconds: 300 });
    try {
      return await rebindExecutionApproval({ project: data.root, proposal: proposal.path, approval: approval.path,
        claimId: replacement.claim_id, owner: "dev-2", reason: "rotación legítima del claim", apply: true });
    } finally {
      await releaseClaim({ project: data.root, id: "UNIT-APPROVER", claimId: replacement.claim_id, owner: "dev-2" });
      data.claim = await claimWorkItem({ project: data.root, id: "UNIT-APPROVER", owner: "dev", role: "developer", ttlSeconds: 300 });
    }
  };
  const rebound = await reatar(undefined);
  assert.equal(rebound.transition.authorized_by, "dev-2");
  assert.equal(rebound.transition.approver.source, "agent");
  await assert.rejects(reatar("dueño"), /EXECUTION-REBIND-APPROVER-MISMATCH/);
});

test("work:risk sin --corrected-by registra al planner que corrige, no al propietario del perfil", async (t) => {
  const data = await fixture("riesgo"); t.after(data.cleanup);
  await declararPropietario(data.root);
  const item = await correctAuthorizedWorkItemRisk({ project: data.root, id: "UNIT-APPROVER", risk: "high",
    reason: "el alcance toca autenticación compartida" });
  const correction = item.risk_corrections.at(-1);
  assert.notEqual(correction.corrected_by, "alex");
  assert.equal(correction.corrector.source, "agent");
  assert.equal(correction.corrected_by, correction.corrector.id);
});
