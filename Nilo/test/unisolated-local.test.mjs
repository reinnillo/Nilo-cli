import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { addWorkItem } from "#work/work-items";
import { claimWorkItem } from "#work/claims";
import { createExecutionProposal, runExecutionProposal } from "#execution/execution";
import { authorizeOperation, operationScope } from "#execution/execution-policy";
import { canonicalJson, sha256 } from "#core/json";
import { resolveProject } from "#core/paths";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

async function fixture(name) {
  const parent = await mkdtemp(join(tmpdir(), "harness-unisolated-"));
  const created = join(parent, name);
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Unisolated" }));
  const git = (args) => execFileSync("git", args, { cwd: created, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(["init"]); git(["config", "user.email", "h@e.invalid"]); git(["config", "user.name", "H"]);
  git(["add", "."]); git(["commit", "-m", "baseline"]);
  const root = await resolveProject(created);
  await addAuthorizedWorkItem({ project: root, id: "UNIT-LOCAL", goal: "Ejecutar una validacion local",
    risk: "medium", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["node --version"] });
  const claim = await claimWorkItem({ project: root, id: "UNIT-LOCAL", owner: "dev", role: "developer", ttlSeconds: 300 });
  return { root, claim, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

const localOperation = (overrides = {}) => ({
  executable: "node", requested_executable: "node", args: ["--version"], cwd: ".",
  environment_sha256: "x", network_policy: "deny", network_allowlist: [], environment_allowlist: [],
  execution_class: "local", ...overrides,
});

function signedGrant({ root, claim, operation, candidate = {} }) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const grant = { id: "local-grant", project: root, work_item_id: "UNIT-LOCAL", owner: claim.owner,
    execution_class: "local", operation_hashes: [sha256(operationScope(operation))], candidate_sha256: sha256(candidate),
    allow_unisolated_local: true,
    not_before: new Date(Date.now() - 1_000).toISOString(), expires_at: new Date(Date.now() + 60_000).toISOString() };
  return { authority: { publicKey }, grant: { grant, signature: sign(null, Buffer.from(canonicalJson(grant)), privateKey).toString("base64") } };
}

test("un carril local no aislado exige un grant externo firmado", async (t) => {
  const data = await fixture("cerrado"); t.after(data.cleanup);
  const args = { root: data.root, workItemId: "UNIT-LOCAL", claimId: data.claim.claim_id, owner: "dev",
    operation: localOperation(), runner: null, envelope: undefined, authority: undefined, candidate: {} };
  await assert.rejects(() => authorizeOperation(args), /EXTERNAL-AUTHORITY-REQUIRED/);
});

test("el grant firmado liga el carril local a la operación exacta y registra integridad no verificada", async (t) => {
  const data = await fixture("firmado"); t.after(data.cleanup);
  const proposal = await createExecutionProposal({ project: data.root, workItemId: "UNIT-LOCAL",
    command: "node --version", claimId: data.claim.claim_id, owner: "dev" });
  const signed = signedGrant({ root: data.root, claim: data.claim, operation: proposal.operation, candidate: proposal.candidate });
  const run = await runExecutionProposal({ project: data.root, proposal: proposal.path, apply: true, ...signed });
  assert.equal(run.authorization.mode, "local-explicit-unisolated");
  assert.equal(run.authorization.grant_id, "local-grant");
  assert.equal(run.result.exit_code, 0);
  assert.equal(run.result.enforcement.status, "UNVERIFIED");
});

test("cualquier deriva del binario, argumentos o scope invalida el grant local", async (t) => {
  const data = await fixture("drift"); t.after(data.cleanup);
  await mkdir(join(data.root, "src"));
  const operation = localOperation();
  const signed = signedGrant({ root: data.root, claim: data.claim, operation });
  const base = { root: data.root, workItemId: "UNIT-LOCAL", claimId: data.claim.claim_id, owner: "dev",
    runner: null, envelope: signed.grant, authority: signed.authority, candidate: {} };
  for (const operationDrift of [localOperation({ args: ["--help"] }), localOperation({ cwd: "src" }), localOperation({ requested_executable: "other" })]) {
    await assert.rejects(() => authorizeOperation({ ...base, operation: operationDrift }), /GRANT-OPERATION-MISMATCH/);
  }
});
