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
import { resolveApprover, setOwnerProfile } from "#governance/owner-profile";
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

test("sin flag y sin perfil, la aprobación falla como hoy y dice cómo evitar la flag", async (t) => {
  const data = await fixture("sin-perfil"); t.after(data.cleanup);
  const proposal = await data.proposal();
  await assert.rejects(approveExecutionProposal({ project: data.root, proposal: proposal.path, apply: true }),
    /^Error: execution:approve requiere --approved-by; o declara al propietario una vez con nilo owner:set/);
  assert.equal(await resolveApprover(data.root, undefined), null);
});

test("sin flag y con perfil, la aprobación lleva el id del propietario y su origen", async (t) => {
  const data = await fixture("con-perfil"); t.after(data.cleanup);
  await declararPropietario(data.root);
  const approval = await approveExecutionProposal({ project: data.root, proposal: (await data.proposal()).path, apply: true });
  assert.equal(approval.approved_by, "alex");
  assert.equal(approval.approver.source, "owner-profile");
  assert.match(approval.approver.profile_sha256, /^[a-f0-9]{64}$/);
  // El origen forma parte de lo firmado: no se puede cambiar sin romper el hash.
  const stored = JSON.parse(await readFile(join(data.root, approval.path), "utf8"));
  assert.deepEqual(stored.approver, approval.approver);

  // Una flag distinta del propietario se acepta tal cual, junto al propietario que el perfil declaraba.
  const flagged = await approveExecutionProposal({ project: data.root, proposal: (await data.proposal()).path, approvedBy: "otra-persona", apply: true });
  assert.equal(flagged.approved_by, "otra-persona");
  assert.deepEqual({ source: flagged.approver.source, profile_owner: flagged.approver.profile_owner }, { source: "flag", profile_owner: "alex" });
});

test("un perfil en deriva no aporta identidad", async (t) => {
  const data = await fixture("deriva"); t.after(data.cleanup);
  await declararPropietario(data.root);
  const path = join(data.parent, "home", "OWNER.md");
  await writeFile(path, (await readFile(path, "utf8")).replace('"id": "alex"', '"id": "impostor"'), "utf8");
  await assert.rejects(approveExecutionProposal({ project: data.root, proposal: (await data.proposal()).path, apply: true }),
    /requiere --approved-by; el perfil del propietario está en deriva \(user\)/);
});

test("rebind toma al aprobador del perfil y sigue exigiendo que sea el mismo humano", async (t) => {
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
  assert.equal(rebound.transition.authorized_by, "alex");
  assert.equal(rebound.transition.approver.source, "owner-profile");
  // Aprobada por otra persona, el perfil no puede reatarla en su nombre.
  await assert.rejects(reatar("dueño"), /EXECUTION-REBIND-APPROVER-MISMATCH/);
});

test("work:risk sin --corrected-by registra al propietario del perfil", async (t) => {
  const data = await fixture("riesgo"); t.after(data.cleanup);
  await assert.rejects(correctAuthorizedWorkItemRisk({ project: data.root, id: "UNIT-APPROVER", risk: "high",
    reason: "el alcance toca autenticación compartida" }), /corrected-by debe ser texto no vacío/);
  await declararPropietario(data.root);
  const item = await correctAuthorizedWorkItemRisk({ project: data.root, id: "UNIT-APPROVER", risk: "high",
    reason: "el alcance toca autenticación compartida" });
  const correction = item.risk_corrections.at(-1);
  assert.equal(correction.corrected_by, "alex");
  assert.equal(correction.corrector.source, "owner-profile");
});
