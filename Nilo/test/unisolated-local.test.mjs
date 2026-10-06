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
// aprobaciones, y el carril lo da el modo del proyecto (H1): el host por defecto.
test("en el host por defecto, el carril local se concede sin runner", async (t) => {
  const data = await fixture("host-por-defecto"); t.after(data.cleanup);
  const args = { root: data.root, workItemId: "UNIT-LOCAL", claimId: data.claim.claim_id, owner: "dev",
    operation: localOperation(), runner: null };
  const authorization = await authorizeOperation(args);
  assert.deepEqual([authorization.mode, authorization.network_enforced, authorization.enforcement_verified], ["unit-local-host", false, false]);
});

// Con Docker activo y el runner caído, el rechazo nombra la causa y las dos
// salidas, en vez de dejar un código sin destino.
test("con isolation: docker y sin runner, el rechazo explica la causa y las dos salidas", async (t) => {
  const data = await fixture("explicado", { isolation: "docker" }); t.after(data.cleanup);
  const args = { root: data.root, workItemId: "UNIT-LOCAL", claimId: data.claim.claim_id, owner: "dev",
    operation: localOperation(), runner: null };
  await assert.rejects(() => authorizeOperation(args), (error) => {
    assert.match(error.message, /^ISOLATION-RUNNER-UNAVAILABLE: el proyecto aísla las pruebas con Docker y no hay runner Docker que ejecute/);
    assert.match(error.message, /`nilo tools:ensure runner --apply`/);
    assert.match(error.message, /`nilo isolation host --apply`/);
    return true;
  });
});

test("el rechazo nombra la capacidad exacta que al runner le falta", async (t) => {
  const data = await fixture("capacidad", { isolation: "docker" }); t.after(data.cleanup);
  const runner = { name: "docker", enforces_network: true, isolates_credentials: false, confines_workspace: true };
  const args = { root: data.root, workItemId: "UNIT-LOCAL", claimId: data.claim.claim_id, owner: "dev",
    operation: localOperation(), runner };
  await assert.rejects(() => authorizeOperation(args), /docker no acredita: isolates_credentials/);
});

test("en el host, la aceptación corre sin runner y registra integridad no verificada", async (t) => {
  const data = await fixture("host"); t.after(data.cleanup);
  // Las dos units comparten write_set: la del fixture suelta su claim.
  await releaseClaim({ project: data.root, id: "UNIT-LOCAL", claimId: data.claim.claim_id, owner: data.claim.owner });
  await addCodeUnit({ project: data.root, id: "UNIT-HOST", command: "node --version" });
  const claim = await claimWorkItem({ project: data.root, id: "UNIT-HOST", owner: "dev-host", role: "developer", ttlSeconds: 300 });
  const run = await runUnitLocalOperation({ project: data.root, workItemId: "UNIT-HOST",
    command: "node --version", claimId: claim.claim_id, owner: claim.owner });
  assert.equal(run.authorization.mode, "unit-local-host");
  assert.equal(run.authorization.host_reason, "el proyecto prueba en el host (execution.isolation: host)");
  assert.equal(run.authorization.human_authenticated, false);
  assert.equal(run.result.exit_code, 0);
  assert.equal(run.result.enforcement.status, "UNVERIFIED");
});

// El diagnóstico dice el modo y lo que da: en el host, red y entorno sin
// verificar; con Docker caído, cómo reconstruirlo o volver al host.
test("execution:doctor dice el modo del proyecto y lo que verifica", async (t) => {
  const host = await fixture("doctor"); t.after(host.cleanup);
  const report = await executionDoctor(host.root);
  assert.deepEqual([report.isolation, report.isolation_verified, report.runner], ["host", false, null]);
  assert.match(report.warnings.join("\n"), /las pruebas corren en el host .*no verificados.*nilo isolation docker --apply/);
  assert.doesNotMatch(report.warnings.join("\n"), /RUNNER-PROVISION-REQUIRED|tools:ensure/);

  const docker = await fixture("doctor-docker", { isolation: "docker" }); t.after(docker.cleanup);
  const caido = await executionDoctor(docker.root);
  assert.deepEqual([caido.isolation, caido.isolation_verified], ["docker", false]);
  assert.match(caido.warnings.join("\n"), /ISOLATION-RUNNER-UNAVAILABLE.*nilo tools:ensure runner --apply.*nilo isolation host --apply/);
});

// El runner que el proyecto declara se resuelve dentro de la ejecución y no en
// cada llamante: `code:run:audit` no lo pasaba, así que un proyecto con
// aislamiento configurado y verificado moría igualmente sin carril.
test("una ejecución resuelve sola el runner que el proyecto habilitó", async (t) => {
  const data = await fixture("runner-configurado"); t.after(data.cleanup);
  const digest = "b".repeat(64);
  const configPath = join(data.root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.execution.isolation = "docker";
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
  config.execution.isolation = "docker";
  config.execution.runners.docker.image = `nilo-test@sha256:${"c".repeat(64)}`;
  await writeFile(configPath, JSON.stringify(config, null, 2), "utf8");

  await assert.rejects(
    () => runUnitLocalOperation({ project: data.root, workItemId: "UNIT-LOCAL", command: "node --version",
      claimId: data.claim.claim_id, owner: "dev", runner: null }),
    /ISOLATION-RUNNER-UNAVAILABLE/,
  );
});
