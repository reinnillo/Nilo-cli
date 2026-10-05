import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { claimWorkItem, releaseClaim } from "#work/claims";
import { executionDoctor, runUnitLocalOperation } from "#execution/execution";
import { authorizeOperation } from "#execution/execution-policy";
import { resolveProject } from "#core/paths";
import { addAuthorizedWorkItem, addHostLaneUnit } from "./support/planning.mjs";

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
  ...overrides,
});

// Desde 8.0.0 el carril local no se firma (S1) y desde 9.0.0 no hay grants ni
// aprobaciones: sólo el runner aislado o el carril de host que declara el
// contrato de la unit.
test("sin runner ni carril de host, el carril local no se concede", async (t) => {
  const data = await fixture("cerrado"); t.after(data.cleanup);
  const args = { root: data.root, workItemId: "UNIT-LOCAL", claimId: data.claim.claim_id, owner: "dev",
    operation: localOperation(), runner: null };
  await assert.rejects(() => authorizeOperation(args), /RUNNER-PROVISION-REQUIRED/);
});

// `execution:doctor` prometía un carril local degradado que este gate nunca
// concede. Mientras el gate siga cerrado, el rechazo debe nombrar la causa y las
// dos únicas salidas soportadas, en vez de dejar un código sin destino.
test("el rechazo sin carril explica la causa y las vías soportadas", async (t) => {
  const data = await fixture("explicado"); t.after(data.cleanup);
  const args = { root: data.root, workItemId: "UNIT-LOCAL", claimId: data.claim.claim_id, owner: "dev",
    operation: localOperation(), runner: null };
  await assert.rejects(() => authorizeOperation(args), (error) => {
    assert.match(error.message, /^RUNNER-PROVISION-REQUIRED: no hay runner de aislamiento configurado/);
    assert.match(error.message, /`nilo tools:ensure runner --apply`/);
    assert.match(error.message, /contrato de UNIT-LOCAL: code_unit\.acceptance\.runner: host con host_reason/);
    return true;
  });
});

test("el rechazo nombra la capacidad exacta que al runner le falta", async (t) => {
  const data = await fixture("capacidad"); t.after(data.cleanup);
  const runner = { name: "docker", enforces_network: true, isolates_credentials: false, confines_workspace: true };
  const args = { root: data.root, workItemId: "UNIT-LOCAL", claimId: data.claim.claim_id, owner: "dev",
    operation: localOperation(), runner };
  await assert.rejects(() => authorizeOperation(args), /docker no acredita: isolates_credentials/);
});

test("con el carril de host declarado, la aceptación corre en el host y registra integridad no verificada", async (t) => {
  const data = await fixture("host"); t.after(data.cleanup);
  // Las dos units comparten write_set: la del fixture suelta su claim.
  await releaseClaim({ project: data.root, id: "UNIT-LOCAL", claimId: data.claim.claim_id, owner: data.claim.owner });
  await addHostLaneUnit({ project: data.root, id: "UNIT-HOST", command: "node --version" });
  const claim = await claimWorkItem({ project: data.root, id: "UNIT-HOST", owner: "dev-host", role: "developer", ttlSeconds: 300 });
  const run = await runUnitLocalOperation({ project: data.root, workItemId: "UNIT-HOST",
    command: "node --version", claimId: claim.claim_id, owner: claim.owner });
  assert.equal(run.authorization.mode, "unit-local-host");
  assert.match(run.authorization.host_reason, /binario real del host/);
  assert.equal(run.authorization.human_authenticated, false);
  assert.equal(run.result.exit_code, 0);
  assert.equal(run.result.enforcement.status, "UNVERIFIED");
});

// El diagnóstico no puede prometer lo que el gate no concede.
test("execution:doctor declara que sin runner verificable no hay carril degradado", async (t) => {
  const data = await fixture("doctor"); t.after(data.cleanup);
  const report = await executionDoctor(data.root);
  assert.equal(report.isolation_verified, false);
  assert.equal(report.runner, null);
  const warnings = report.warnings.join("\n");
  assert.match(warnings, /RUNNER-PROVISION-REQUIRED/);
  assert.match(warnings, /nilo tools:ensure runner --apply/);
  assert.match(warnings, /no existe carril degradado/);
  assert.doesNotMatch(warnings, /se ejecuta localmente/);
});

// El runner que el proyecto declara se resuelve dentro de la ejecución y no en
// cada llamante: `code:run:audit` no lo pasaba, así que un proyecto con
// aislamiento configurado y verificado moría igualmente sin carril.
test("una ejecución resuelve sola el runner que el proyecto habilitó", async (t) => {
  const data = await fixture("runner-configurado"); t.after(data.cleanup);
  const digest = "b".repeat(64);
  const configPath = join(data.root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.execution.runners.docker.enabled = true;
  config.execution.runners.docker.image = `nilo-test@sha256:${digest}`;
  await writeFile(configPath, JSON.stringify(config, null, 2), "utf8");

  const calls = [];
  const invoke = async (executable, args) => {
    calls.push({ executable, args });
    const now = new Date().toISOString();
    return args[0] === "image"
      ? { exit_code: 0, stdout: `sha256:${digest}\n`, stderr: "", started_at: now, finished_at: now }
      : { exit_code: 0, stdout: "v20.0.0", stderr: "", started_at: now, finished_at: now };
  };
  const run = await runUnitLocalOperation({ project: data.root, workItemId: "UNIT-LOCAL",
    command: "node --version", claimId: data.claim.claim_id, owner: "dev", runnerOptions: { invoke } });

  // Sin flag: el aislamiento configurado es lo que da el carril.
  assert.equal(run.authorization.mode, "unit-local-isolated");
  assert.equal(run.authorization.network_enforced, true);
  assert.equal(run.result.exit_code, 0);
  assert.equal(run.result.enforcement.runner, "docker");
  // La operación corrió dentro del contenedor, no en el host.
  assert.ok(calls.some((call) => call.args.includes("--network") && call.args.includes("none")));
});

// Un `runner` explícito sigue mandando sobre el configurado; si no, no habría
// forma de ejercitar el carril sin aislamiento en un proyecto que lo habilitó.
test("un runner explícito manda sobre el que el proyecto declara", async (t) => {
  const data = await fixture("runner-explicito"); t.after(data.cleanup);
  const configPath = join(data.root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.execution.runners.docker.enabled = true;
  config.execution.runners.docker.image = `nilo-test@sha256:${"c".repeat(64)}`;
  await writeFile(configPath, JSON.stringify(config, null, 2), "utf8");

  await assert.rejects(
    () => runUnitLocalOperation({ project: data.root, workItemId: "UNIT-LOCAL", command: "node --version",
      claimId: data.claim.claim_id, owner: "dev", runner: null }),
    /RUNNER-PROVISION-REQUIRED/,
  );
});
