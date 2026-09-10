import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "../src/install.mjs";
import { addWorkItem } from "../src/work-items.mjs";
import { claimWorkItem } from "../src/claims.mjs";
import { approveExecutionProposal, createExecutionProposal, runExecutionProposal } from "../src/execution.mjs";
import { authorizeOperation } from "../src/execution-policy.mjs";
import { approveQualityExecution } from "../src/execution.mjs";
import { buildQualityPlan } from "../src/quality.mjs";
import { executeQualityPlan } from "../src/quality-executor.mjs";
import { resolveProject } from "../src/paths.mjs";

async function fixture(name) {
  const parent = await mkdtemp(join(tmpdir(), "harness-unisolated-"));
  const created = join(parent, name);
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Unisolated" }));
  const git = (args) => execFileSync("git", args, { cwd: created, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(["init"]); git(["config", "user.email", "h@e.invalid"]); git(["config", "user.name", "H"]);
  git(["add", "."]); git(["commit", "-m", "baseline"]);
  const root = await resolveProject(created);
  await addWorkItem({ project: root, id: "UNIT-LOCAL", goal: "Ejecutar una validacion local",
    risk: "medium", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["node --version"] });
  const claim = await claimWorkItem({ project: root, id: "UNIT-LOCAL", owner: "dev", role: "developer", ttlSeconds: 300 });
  return { root, claim, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

const localOperation = (overrides = {}) => ({
  executable: "node", requested_executable: "node", args: ["--version"], cwd: ".",
  environment_sha256: "x", network_policy: "deny", network_allowlist: [], environment_allowlist: [],
  execution_class: "local", ...overrides,
});

test("sin aprobacion del propietario la ejecucion local sigue cerrada", async (t) => {
  const data = await fixture("cerrado"); t.after(data.cleanup);
  // Este era el estado de produccion: sin runner docker y sin grant firmado —y la
  // CLI no expone ninguna forma de aportar uno— toda ejecucion moria aqui, lo que
  // se llevaba por delante quality:run, audit:create y close del proyecto entero.
  const args = { root: data.root, workItemId: "UNIT-LOCAL", claimId: data.claim.claim_id, claimGeneration: data.claim.generation, owner: "dev",
    operation: localOperation(), runner: null, envelope: undefined, authority: undefined, candidate: {} };
  await assert.rejects(() => authorizeOperation(args), /EXTERNAL-AUTHORITY-REQUIRED/);
  // Y no se abre solo por pedirlo: la politica tiene que venir de la aprobacion.
  await assert.rejects(() => authorizeOperation({ ...args, ownerPolicy: { unisolated_local: false } }), /EXTERNAL-AUTHORITY-REQUIRED/);
});

test("la concesion del propietario abre el carril y lo marca no verificado", async (t) => {
  const data = await fixture("concedido"); t.after(data.cleanup);
  const authorization = await authorizeOperation({ root: data.root, workItemId: "UNIT-LOCAL", claimId: data.claim.claim_id,
    claimGeneration: data.claim.generation, owner: "dev", operation: localOperation(), runner: null, candidate: {}, ownerPolicy: { unisolated_local: true } });
  assert.equal(authorization.mode, "local-owner-approved-unisolated");
  assert.equal(authorization.network_enforced, false);
  assert.equal(authorization.enforcement_verified, false);
  assert.match(authorization.warning, /was not verified/);
});

test("el carril no sustituye al aislamiento fuera de lo que puede cubrir", async (t) => {
  const data = await fixture("limites"); t.after(data.cleanup);
  const base = { root: data.root, workItemId: "UNIT-LOCAL", claimId: data.claim.claim_id, claimGeneration: data.claim.generation, owner: "dev",
    runner: null, candidate: {}, ownerPolicy: { unisolated_local: true } };
  // Red abierta: el propietario acepto no poder demostrar el aislamiento, no
  // renunciar a la restriccion de red.
  await assert.rejects(() => authorizeOperation({ ...base, operation: localOperation({ network_policy: "unrestricted" }) }),
    /EXTERNAL-AUTHORITY-REQUIRED/);
  // Entorno heredado: sin aislamiento, una allowlist es una credencial en claro.
  await assert.rejects(() => authorizeOperation({ ...base, operation: localOperation({ environment_allowlist: ["TOKEN"] }) }),
    /EXTERNAL-AUTHORITY-REQUIRED/);
  // Y `sensitive` ni siquiera llega al carril: exige connector y despues broker
  // externo, que es una cadena que una casilla del propietario no sustituye.
  await assert.rejects(() => authorizeOperation({ ...base, operation: localOperation({ execution_class: "sensitive" }) }),
    /EXECUTION-CONNECTOR-TARGET-REQUIRED/);
});

test("execution:approve rechaza conceder el carril fuera de la clase local", async (t) => {
  const data = await fixture("clase"); t.after(data.cleanup);
  const proposal = await createExecutionProposal({ project: data.root, workItemId: "UNIT-LOCAL",
    command: "node --version", claimId: data.claim.claim_id, claimGeneration: data.claim.generation, owner: "dev", executionClass: "operational",
    connectorId: "conector", operationId: "leer", target: "https://ejemplo.invalid" });
  await assert.rejects(() => approveExecutionProposal({ project: data.root, proposal: proposal.path,
    approvedBy: "propietario", allowUnisolatedLocal: true, apply: true }), /UNISOLATED-LOCAL-ONLY-FOR-LOCAL-CLASS/);
});

test("de extremo a extremo: el recibo dice que el aislamiento no se verifico", async (t) => {
  const data = await fixture("extremo"); t.after(data.cleanup);
  const proposal = await createExecutionProposal({ project: data.root, workItemId: "UNIT-LOCAL",
    command: "node --version", claimId: data.claim.claim_id, claimGeneration: data.claim.generation, owner: "dev", executionClass: "local" });

  // Sin la concesion, la misma proposal aprobada de la forma normal sigue cerrada.
  const estricta = await approveExecutionProposal({ project: data.root, proposal: proposal.path, approvedBy: "propietario", apply: true });
  await assert.rejects(() => runExecutionProposal({ project: data.root, proposal: proposal.path,
    approval: estricta.path, apply: true }), /EXTERNAL-AUTHORITY-REQUIRED/);

  const abierta = await approveExecutionProposal({ project: data.root, proposal: proposal.path,
    approvedBy: "propietario", allowUnisolatedLocal: true, apply: true });
  assert.equal(abierta.unisolated_local, true);

  const run = await runExecutionProposal({ project: data.root, proposal: proposal.path, approval: abierta.path, apply: true });
  assert.equal(run.authorization.mode, "local-owner-approved-unisolated");
  assert.equal(run.result.exit_code, 0);
  // El recibo que ya sabia emitir spawnCaptured, ahora alcanzable.
  assert.equal(run.result.enforcement.network_enforced, false);
  assert.equal(run.result.enforcement.status, "UNVERIFIED");
  assert.equal(run.result.stdout_trust, "UNTRUSTED");
});

test("quality:run sin runner corre y el informe dice que no hubo aislamiento", async (t) => {
  // El escenario exacto de produccion: sin docker y sin broker. Toda la suite
  // anterior inyectaba un runner aislado de mentira, por eso este bloqueo nunca
  // aparecio en pruebas y si en el servidor.
  const parent = await mkdtemp(join(tmpdir(), "harness-unisolated-quality-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "proyecto");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Sin aislamiento" }));
  const configPath = join(created, ".harness", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.quality.validations = [{ id: "unit", category: "unit", scope: ".", command: 'node -e "process.exit(0)"' }];
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
  const git = (args) => execFileSync("git", args, { cwd: created, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git(["init"]); git(["config", "user.email", "h@e.invalid"]); git(["config", "user.name", "H"]);
  git(["add", "."]); git(["commit", "-m", "baseline"]);
  const base = git(["rev-parse", "HEAD"]);

  const root = await resolveProject(created);
  await addWorkItem({ project: root, id: "WORK-LOCAL", goal: "Cambio candidato sin aislamiento disponible",
    risk: "medium", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["Queda validado"], tests: ["node --version"] });
  const claim = await claimWorkItem({ project: root, id: "WORK-LOCAL", owner: "dev", role: "developer", ttlSeconds: 300 });
  await mkdir(dirname(join(created, "src/feature.js")), { recursive: true });
  await writeFile(join(created, "src/feature.js"), "export const value = 1;\n");
  git(["add", "src/feature.js"]); git(["commit", "-m", "candidate"]);

  const plan = await buildQualityPlan({ project: root, id: "WORK-LOCAL", base });
  const planPath = relative(root, plan.path).replaceAll("\\", "/");
  const approval = await approveQualityExecution({ project: root, qualityPlan: planPath, approvedBy: "propietario",
    allowUnisolatedLocal: true, apply: true, claimId: claim.claim_id, claimGeneration: claim.generation, owner: claim.owner });

  const report = await executeQualityPlan({ project: root, qualityPlan: planPath, role: "developer", runId: "run-sin-aislamiento",
    executionApproval: approval.path, claimId: claim.claim_id, claimGeneration: claim.generation, owner: claim.owner });

  assert.equal(report.ok, true);
  assert.deepEqual(report.enforcement.authorization_modes, ["local-owner-approved-unisolated"]);
  assert.equal(report.enforcement.isolation_verified, false);
  assert.equal(report.enforcement.requested_runner, null);
  // Y cada recibo lo repite, para que no dependa de leer solo la cabecera.
  assert.ok(report.enforcement.receipts.length > 0);
  for (const receipt of report.enforcement.receipts) {
    assert.equal(receipt.network_enforced, false);
    assert.equal(receipt.status, "UNVERIFIED");
  }
});
