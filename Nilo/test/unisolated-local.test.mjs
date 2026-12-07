import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { claimWorkItem, releaseClaim } from "#work/claims";
import { runUnitLocalOperation } from "#execution/execution";
import { authorizeOperation } from "#execution/execution-policy";
import { resolveProject } from "#core/paths";
import { addAuthorizedWorkItem, addCodeUnit } from "./support/planning.mjs";

async function fixture(name, { isolation } = {}) {
  const parent = await mkdtemp(join(tmpdir(), "harness-unisolated-"));
  const created = join(parent, name);
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Unisolated" }));
  if (isolation) {
    const configPath = join(created, ".Nilo", "config.json");
    const config = JSON.parse(await readFile(configPath, "utf8"));
    config.execution.isolation = isolation;
    await writeFile(configPath, JSON.stringify(config, null, 2), "utf8");
  }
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
  ...overrides,
});

// Desde 8.0.0 el carril local no se firma (S1); desde 9.0.0 no hay grants ni
// aprobaciones; desde 13.0.0 el host es el único carril, aunque el config traiga
// el isolation: docker de antes.
for (const isolation of [undefined, "docker"]) {
  test(`el carril local se concede en el host${isolation ? " también con isolation: docker en el config" : ""}`, async (t) => {
    const data = await fixture(`host-${isolation ?? "defecto"}`, { isolation }); t.after(data.cleanup);
    const authorization = await authorizeOperation({ root: data.root, workItemId: "UNIT-LOCAL", claimId: data.claim.claim_id, owner: "dev",
      operation: localOperation() });
    assert.deepEqual([authorization.mode, authorization.network_enforced, authorization.enforcement_verified], ["unit-local-host", false, false]);
  });
}

test("en el host, la aceptación corre y registra integridad no verificada", async (t) => {
  const data = await fixture("host"); t.after(data.cleanup);
  // Las dos units comparten write_set: la del fixture suelta su claim.
  await releaseClaim({ project: data.root, id: "UNIT-LOCAL", claimId: data.claim.claim_id, owner: data.claim.owner });
  await addCodeUnit({ project: data.root, id: "UNIT-HOST", command: "node --version" });
  const claim = await claimWorkItem({ project: data.root, id: "UNIT-HOST", owner: "dev-host", role: "developer", ttlSeconds: 300 });
  const run = await runUnitLocalOperation({ project: data.root, workItemId: "UNIT-HOST",
    command: "node --version", claimId: claim.claim_id, owner: claim.owner });
  assert.equal(run.authorization.mode, "unit-local-host");
  assert.equal(run.authorization.human_authenticated, false);
  assert.equal(run.result.exit_code, 0);
  assert.equal(run.result.enforcement.status, "UNVERIFIED");
});

test("el ejecutable relativo de una validación se liga y corre desde el árbol aislado", async (t) => {
  const data = await fixture("arbol"); t.after(data.cleanup);
  const tree = join(data.root, "arbol-aislado");
  const directory = join(tree, "sub", "venv", "bin");
  await mkdir(directory, { recursive: true });
  await mkdir(join(data.root, "sub"));
  const name = process.platform === "win32" ? "tool.exe" : "tool";
  const command = `venv/bin/${name} --version`;
  const options = { project: data.root, workItemId: "UNIT-LOCAL", command, cwd: "sub", claimId: data.claim.claim_id, owner: data.claim.owner, tree };
  await assert.rejects(runUnitLocalOperation(options), /ejecutable relativo.*no encontrado/);
  await copyFile(process.execPath, join(directory, name));
  const run = await runUnitLocalOperation(options);
  assert.equal(run.operation.executable, join(directory, name));
  assert.equal(run.result.exit_code, 0);
  assert.equal(run.result.stdout.trim(), process.version);
});
