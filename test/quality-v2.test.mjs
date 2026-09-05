import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { applyInstallPlan, buildInstallPlan } from "../src/install.mjs";
import { addWorkItem } from "../src/work-items.mjs";
import { claimWorkItem, releaseClaim } from "../src/claims.mjs";
import { recordHistory } from "../src/history.mjs";
import { buildQualityPlan } from "../src/quality.mjs";
import { buildValidationDag, executeQualityPlan } from "../src/quality-executor.mjs";
import { approveQualityExecution } from "../src/execution.mjs";
import { validateProject } from "../src/validate.mjs";
import { collectMetrics } from "../src/metrics.mjs";

function git(root, args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

const PASS = 'node -e "process.exit(0)"';

function trustedFixtureRunner() {
  return {
    enforces_network: true, isolates_credentials: true, confines_workspace: true,
    run(operation, root) {
      return new Promise((resolve) => {
        const started_at = new Date().toISOString(); let stdout = ""; let stderr = "";
        const child = spawn(operation.executable, operation.args, { cwd: join(root, operation.cwd), shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
        child.stdout.on("data", (chunk) => { stdout += chunk; }); child.stderr.on("data", (chunk) => { stderr += chunk; });
        child.on("error", (error) => resolve({ exit_code: -1, stdout, stderr: error.message, started_at, finished_at: new Date().toISOString(), enforcement: { network_enforced: true } }));
        child.on("close", (code) => resolve({ exit_code: code ?? -1, stdout, stderr, started_at, finished_at: new Date().toISOString(), enforcement: { network_enforced: true } }));
      });
    },
    spawn: (operation, root) => spawn(operation.executable, operation.args, {
      cwd: join(root, operation.cwd), shell: false, windowsHide: true, stdio: "ignore",
    }),
  };
}

async function governedQualityRun(options) {
  const claim = options.claim ?? JSON.parse(await readFile(join(options.project, ".harness", "runtime", "claims", "WORK-001.json"), "utf8"));
  const isolatedRunner = options.executionRunner ?? trustedFixtureRunner();
  const approval = await approveQualityExecution({
    project: options.project,
    qualityPlan: options.qualityPlan,
    approvedBy: "human-test-owner",
    allowUnrestrictedNetwork: true,
    apply: true,
    claimId: claim.claim_id,
    owner: claim.owner,
  });
  return executeQualityPlan({ ...options, executionApproval: approval.path, executionRunner: isolatedRunner, claimId: claim.claim_id, owner: claim.owner });
}

async function fixture(name, validations = []) {
  const parent = await mkdtemp(join(tmpdir(), "project-harness-v2-"));
  const root = join(parent, name);
  await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Quality V2" }));
  const configPath = join(root, ".harness", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.quality.validations = validations;
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
  git(root, ["init"]);
  git(root, ["config", "user.email", "harness@example.invalid"]);
  git(root, ["config", "user.name", "Harness Test"]);
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "baseline"]);
  return { root, base: git(root, ["rev-parse", "HEAD"]), cleanup: () => rm(parent, { recursive: true, force: true }) };
}

async function candidateFixture(name, { path = "src/feature.js", content = "export const value = 1;\n", risk = "medium", validations = [] } = {}) {
  const result = await fixture(name, validations);
  await addWorkItem({ project: result.root, id: "WORK-001", goal: "Implementar cambio candidato medible", risk,
    readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["El cambio queda validado"], tests: [PASS] });
  const claim = await claimWorkItem({ project: result.root, id: "WORK-001", owner: "dev", role: "developer", ttlSeconds: 60 });
  await mkdir(dirname(join(result.root, path)), { recursive: true });
  await writeFile(join(result.root, path), content);
  git(result.root, ["add", path]);
  git(result.root, ["commit", "-m", "candidate"]);
  // Quality must run while the implementer still owns the active candidate.
  // Completion and its AWAITING_AUDIT transition occur after this evidence exists.
  return { ...result, claim };
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

test("runtime rellena timestamps y duración sin intervención del agente", async (t) => {
  const data = await candidateFixture("timing"); t.after(data.cleanup);
  const history = await recordHistory({ project: data.root, id: "WORK-001", role: "developer", outcome: "COMPLETED", runId: "run-dev", agentId: "dev" });
  const event = history.event;
  assert.match(event.started_at, /^\d{4}-/);
  assert.match(event.finished_at, /^\d{4}-/);
  assert.equal(event.duration_ms, Date.parse(event.finished_at) - Date.parse(event.started_at));
  assert.equal(event.operation_type, "developer");
  assert.equal(event.cycle, 1);
});

test("Quality Plan V2 es determinista para el mismo candidato", async (t) => {
  const data = await candidateFixture("deterministic", { validations: [{ id: "unit", category: "unit", scope: ".", command: PASS }] }); t.after(data.cleanup);
  const first = (await buildQualityPlan({ project: data.root, id: "WORK-001", base: data.base, environment: "test" })).plan;
  const second = (await buildQualityPlan({ project: data.root, id: "WORK-001", base: data.base, environment: "test" })).plan;
  assert.deepEqual(second, first);
  assert.equal(first.schema_version, "2.0.0");
});

test("Quality reserva antes del runner, registra fallo cerrado y no permite repetición", async (t) => {
  const data = await candidateFixture("quality-no-replay", { validations: [{ id: "unit", category: "unit", scope: ".", command: PASS }] });
  t.after(data.cleanup);
  const plan = await buildQualityPlan({ project: data.root, id: "WORK-001", base: data.base });
  const planPath = relative(data.root, plan.path).replaceAll("\\", "/");
  const approval = await approveQualityExecution({ project: data.root, qualityPlan: planPath, approvedBy: "owner",
    allowUnrestrictedNetwork: true, apply: true, claimId: data.claim.claim_id, owner: data.claim.owner });
  let attempts = 0;
  const runner = { enforces_network: true, isolates_credentials: true, confines_workspace: true,
    run: async () => { attempts += 1; throw new Error("quality runner disconnected"); } };
  const failed = await executeQualityPlan({ project: data.root, qualityPlan: planPath, role: "developer", runId: "uncertain-1",
    executionApproval: approval.path, executionRunner: runner, claimId: data.claim.claim_id, owner: data.claim.owner });
  assert.equal(failed.ok, false);
  assert.equal(failed.results[0].result_status, "INFRA-FAIL");
  assert.equal(failed.results[0].enforcement.status, "FAILED-CLOSED");
  const durable = JSON.parse(await readFile(join(data.root, approval.path), "utf8"));
  assert.equal(durable.status, "CONSUMED");
  assert.ok(durable.reserved_at);
  assert.ok(durable.execution_started_at);
  await assert.rejects(executeQualityPlan({ project: data.root, qualityPlan: planPath, role: "developer", runId: "uncertain-2",
    executionApproval: approval.path, executionRunner: runner, claimId: data.claim.claim_id, owner: data.claim.owner }), /reservada|consumida/);
  assert.equal(attempts, 1);
});

test("Project Harness declara gates de release y bloquea un riesgo auth sin e2e", async (t) => {
  const root = process.cwd();
  const config = JSON.parse(await readFile(join(root, ".harness", "config.json"), "utf8"));
  const expected = new Map([
    ["npm-test", "npm test"],
    ["package-dry-run", "npm pack --dry-run"],
    ["diff-check", "git diff --check"],
    ["security-boundary", "node --test test/security-boundary.test.mjs"],
    ["harness-validate", "node ./bin/project-harness.mjs validate --project ."],
    ["roles-doctor", "node ./bin/project-harness.mjs roles:doctor --project ."],
  ]);
  assert.deepEqual(new Map(config.quality.validations.map((entry) => [entry.id, entry.command])), expected);
  const data = await candidateFixture("project-release-gates", {
    path: "src/auth/security.js",
    risk: "critical",
    validations: config.quality.validations,
  });
  t.after(data.cleanup);
  const plan = (await buildQualityPlan({ project: data.root, id: "WORK-001", base: data.base })).plan;
  assert.equal(plan.status, "CONFIGURATION_REQUIRED");
  assert.deepEqual(plan.missing_required_categories, ["e2e"]);
  assert.deepEqual(plan.required.map((entry) => entry.id).sort(), [...expected.keys()].sort());
  assert.deepEqual(plan.commands.sort(), [...expected.values()].sort());
});

test("cambio CSS no dispara E2E general", async (t) => {
  const data = await candidateFixture("css", { path: "apps/web/styles/card.css", content: ".card { color: red; }\n", validations: [
    { id: "unit", category: "unit", scope: "apps/web", command: PASS },
    { id: "e2e-general", category: "e2e", scope: "apps/web", command: PASS },
  ] }); t.after(data.cleanup);
  const plan = (await buildQualityPlan({ project: data.root, id: "WORK-001", base: data.base })).plan;
  assert.equal(plan.required.some((entry) => entry.category === "e2e"), false);
  assert.equal(plan.prohibited_unless_justified.some((entry) => entry.id === "e2e-general"), true);
});

test("cambio de auth eleva integration, security y E2E", async (t) => {
  const validations = ["unit", "integration", "security", "e2e"].map((category) => ({ id: category, category, scope: "apps/api", command: PASS }));
  const data = await candidateFixture("auth", { path: "apps/api/src/auth/session.js", risk: "medium", validations }); t.after(data.cleanup);
  const plan = (await buildQualityPlan({ project: data.root, id: "WORK-001", base: data.base })).plan;
  assert.deepEqual(plan.required.map((entry) => entry.category).sort(), ["e2e", "integration", "security", "unit"]);
  assert.equal(plan.risk, "high");
});

test("Auditor no añade validaciones sin justificación estructurada", async (t) => {
  const data = await candidateFixture("auditor-policy", { validations: [
    { id: "unit", category: "unit", scope: ".", command: PASS },
    { id: "coverage", category: "coverage", scope: ".", command: PASS },
  ] }); t.after(data.cleanup);
  await buildQualityPlan({ project: data.root, id: "WORK-001", base: data.base });
  await assert.rejects(executeQualityPlan({ project: data.root, qualityPlan: ".harness/runtime/quality/plans/WORK-001.json", role: "auditor", runId: "audit-extra",
    additionalJustifications: [{ validation_id: "coverage" }] }), /reason no permitido|candidate_evidence/);
});

test("DAG paraleliza nodos independientes", () => {
  const dag = buildValidationDag([
    { id: "lint", depends_on: [], resources: [] }, { id: "unit", depends_on: [], resources: [] }, { id: "typecheck", depends_on: [], resources: [] },
  ]);
  assert.deepEqual(dag.layers, [["lint", "typecheck", "unit"]]);
});

test("DAG respeta dependencias y recursos mutables", () => {
  const dag = buildValidationDag([
    { id: "build", depends_on: [], resources: ["dist"] },
    { id: "e2e-a", depends_on: ["build"], resources: ["db"] },
    { id: "e2e-b", depends_on: ["build"], resources: ["db"] },
  ]);
  assert.deepEqual(dag.layers, [["build"], ["e2e-a"], ["e2e-b"]]);
});

test("suites compatibles reutilizan un único servidor compartido", async (t) => {
  const port = await freePort();
  const service = { id: "web", start_command: "node service.mjs", ready_url: `http://127.0.0.1:${port}/ready`, startup_timeout_ms: 5_000,
    stop_command: `node -e "fetch('http://127.0.0.1:${port}/stop')"` };
  const data = await fixture("shared-service", [
    { id: "unit", category: "unit", scope: ".", command: PASS },
    { id: "integration", category: "integration", scope: ".", command: PASS },
    { id: "security", category: "security", scope: ".", command: PASS },
    { id: "e2e-a", category: "e2e", scope: ".", command: PASS, service },
    { id: "e2e-b", category: "e2e", scope: ".", command: PASS, service },
  ]); t.after(data.cleanup);
  await writeFile(join(data.root, "service.mjs"), `import { appendFileSync } from "node:fs";\nimport { createServer } from "node:http";\nappendFileSync(".harness/runtime/service-starts.txt", "start\\n");\nconst server=createServer((req,res)=>{res.end("ok");if(req.url==="/stop")setImmediate(()=>server.close());});\nserver.listen(${port},"127.0.0.1");\n`);
  git(data.root, ["add", "service.mjs"]); git(data.root, ["commit", "-m", "service fixture"]);
  data.base = git(data.root, ["rev-parse", "HEAD"]);
  await addWorkItem({ project: data.root, id: "WORK-001", goal: "Validar autenticación mediante E2E", risk: "medium", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["Flujo E2E validado"], tests: [PASS] });
  await mkdir(join(data.root, "src", "auth"), { recursive: true });
  await writeFile(join(data.root, "src", "auth", "session.js"), "export const secure = true;\n");
  git(data.root, ["add", "src/auth/session.js"]); git(data.root, ["commit", "-m", "auth candidate"]);
  await buildQualityPlan({ project: data.root, id: "WORK-001", base: data.base });
  await claimWorkItem({ project: data.root, id: "WORK-001", owner: "dev", role: "developer", ttlSeconds: 60 });
  const run = await governedQualityRun({ project: data.root, qualityPlan: ".harness/runtime/quality/plans/WORK-001.json", role: "developer", runId: "shared-server" });
  assert.equal(run.ok, true);
  assert.equal((await readFile(join(data.root, ".harness", "runtime", "service-starts.txt"), "utf8")).trim().split(/\r?\n/).length, 1);
});

test("evidencia idéntica se reutiliza y detecta duplicado", async (t) => {
  const data = await candidateFixture("reuse", { validations: [{ id: "unit", category: "unit", scope: ".", command: PASS }] }); t.after(data.cleanup);
  await buildQualityPlan({ project: data.root, id: "WORK-001", base: data.base });
  const first = await governedQualityRun({ project: data.root, qualityPlan: ".harness/runtime/quality/plans/WORK-001.json", role: "developer", runId: "run-1" });
  const second = await governedQualityRun({ project: data.root, qualityPlan: ".harness/runtime/quality/plans/WORK-001.json", role: "developer", runId: "run-2" });
  assert.equal(first.results[0].reused, false);
  assert.equal(second.results[0].reused, true);
  assert.equal(second.duplicated_validation_count, 1);
});

test("Auditor no reutiliza evidencia producida sólo por Developer", async (t) => {
  const data = await candidateFixture("independent-evidence", { risk: "high", validations: [{ id: "unit", category: "unit", scope: ".", command: PASS }, { id: "integration", category: "integration", scope: ".", command: PASS }] }); t.after(data.cleanup);
  await buildQualityPlan({ project: data.root, id: "WORK-001", base: data.base });
  await governedQualityRun({ project: data.root, qualityPlan: ".harness/runtime/quality/plans/WORK-001.json", role: "developer", runId: "developer-run" });
  await recordHistory({ project: data.root, id: "WORK-001", role: "developer", outcome: "COMPLETED", runId: "developer-complete", agentId: "dev" });
  await releaseClaim({ project: data.root, id: "WORK-001", claimId: data.claim.claim_id, owner: data.claim.owner });
  const auditorClaim = await claimWorkItem({ project: data.root, id: "WORK-001", owner: "audit", role: "auditor", ttlSeconds: 60 });
  const audit = await governedQualityRun({ project: data.root, qualityPlan: ".harness/runtime/quality/plans/WORK-001.json", role: "auditor", runId: "auditor-run", claim: auditorClaim });
  assert.equal(audit.results[0].reused, false);
});

test("nuevo diff que intersecta superficie invalida evidencia", async (t) => {
  const data = await candidateFixture("invalidate", { validations: [{ id: "unit", category: "unit", scope: ".", command: PASS }] }); t.after(data.cleanup);
  await buildQualityPlan({ project: data.root, id: "WORK-001", base: data.base });
  await governedQualityRun({ project: data.root, qualityPlan: ".harness/runtime/quality/plans/WORK-001.json", role: "developer", runId: "run-1" });
  await writeFile(join(data.root, "src", "feature.js"), "export const value = 2;\n");
  git(data.root, ["add", "src/feature.js"]); git(data.root, ["commit", "-m", "candidate correction"]);
  await buildQualityPlan({ project: data.root, id: "WORK-001", base: data.base });
  const rerun = await governedQualityRun({ project: data.root, qualityPlan: ".harness/runtime/quality/plans/WORK-001.json", role: "developer", runId: "run-2" });
  assert.equal(rerun.results[0].reused, false);
});

test("receipt no conforme produce error de schema legible", async (t) => {
  const data = await fixture("bad-receipt"); t.after(data.cleanup);
  await mkdir(join(data.root, ".harness", "sessions"), { recursive: true });
  await writeFile(join(data.root, ".harness", "sessions", "artifact.json"), JSON.stringify({ body: {} }));
  const report = await validateProject(data.root);
  assert.equal(report.ok, false);
  assert.match(report.errors.join("\n"), /receipt-schema: sessions\/artifact\.json/);
  assert.doesNotMatch(report.errors.join("\n"), /Cannot read properties/);
});

test("Debugger conserva máximo de una escalación", async (t) => {
  const data = await fixture("debugger"); t.after(data.cleanup);
  await addWorkItem({ project: data.root, id: "WORK-001", goal: "Diagnosticar bloqueo persistente", risk: "medium", readSet: ["src/**"], writeSet: [], acceptance: [], tests: [] });
  const dev = await claimWorkItem({ project: data.root, id: "WORK-001", owner: "dev", role: "developer", ttlSeconds: 60 });
  await recordHistory({ project: data.root, id: "WORK-001", role: "developer", outcome: "BLOCKED", runId: "dev-block", agentId: "dev" });
  await releaseClaim({ project: data.root, id: "WORK-001", claimId: dev.claim_id, owner: "dev" });
  const first = await claimWorkItem({ project: data.root, id: "WORK-001", owner: "debug", role: "debugger", ttlSeconds: 60 });
  await recordHistory({ project: data.root, id: "WORK-001", role: "debugger", outcome: "BLOCKED", runId: "debug-1", agentId: "debug" });
  await releaseClaim({ project: data.root, id: "WORK-001", claimId: first.claim_id, owner: "debug" });
  await claimWorkItem({ project: data.root, id: "WORK-001", owner: "debug", role: "debugger", ttlSeconds: 60 });
  await assert.rejects(recordHistory({ project: data.root, id: "WORK-001", role: "debugger", outcome: "BLOCKED", runId: "debug-2", agentId: "debug" }), /una escalación/);
});

test("eventos históricos nuevos siguen siendo idempotentes", async (t) => {
  const data = await fixture("idempotent-history"); t.after(data.cleanup);
  await addWorkItem({ project: data.root, id: "WORK-001", goal: "Verificar evento idempotente", risk: "medium", readSet: [], writeSet: [], acceptance: [], tests: [] });
  await claimWorkItem({ project: data.root, id: "WORK-001", owner: "dev", role: "developer", ttlSeconds: 60 });
  const args = { project: data.root, id: "WORK-001", role: "developer", outcome: "COMPLETED", runId: "same-run", agentId: "dev" };
  assert.equal((await recordHistory(args)).duplicate, false);
  assert.equal((await recordHistory(args)).duplicate, true);
});

test("métricas agregan tiempos, categorías, cache y duplicados", async (t) => {
  const data = await candidateFixture("metrics", { validations: [{ id: "unit", category: "unit", scope: ".", command: PASS }] }); t.after(data.cleanup);
  await buildQualityPlan({ project: data.root, id: "WORK-001", base: data.base });
  await governedQualityRun({ project: data.root, qualityPlan: ".harness/runtime/quality/plans/WORK-001.json", role: "developer", runId: "metrics-1" });
  await governedQualityRun({ project: data.root, qualityPlan: ".harness/runtime/quality/plans/WORK-001.json", role: "developer", runId: "metrics-2" });
  const metrics = await collectMetrics(data.root, { id: "WORK-001" });
  assert.equal(metrics.validation_categories_selected.unit, 2);
  assert.equal(metrics.duplicated_validation_count, 1);
  assert.equal(metrics.cache_hit_rate, 1);
  assert.ok(metrics.developer_duration_ms >= 0);
});

test("un fallo bloquea sólo dependientes y conserva ramas independientes", async (t) => {
  const data = await candidateFixture("isolated-failure", { validations: [
    { id: "fails", category: "unit", scope: ".", command: 'node -e "process.exit(2)"' },
    { id: "blocked", category: "unit", scope: ".", command: PASS, depends_on: ["fails"] },
    { id: "independent", category: "unit", scope: ".", command: PASS },
  ] }); t.after(data.cleanup);
  await buildQualityPlan({ project: data.root, id: "WORK-001", base: data.base });
  const run = await governedQualityRun({ project: data.root, qualityPlan: ".harness/runtime/quality/plans/WORK-001.json", role: "developer", runId: "isolation" });
  assert.equal(run.ok, false);
  assert.equal(run.results.find((entry) => entry.id === "fails").result_status, "FAIL");
  assert.equal(run.results.find((entry) => entry.id === "independent").result_status, "PASS");
  assert.equal(run.results.find((entry) => entry.id === "blocked").result_status, "BLOCKED");
});

test("retry explícito clasifica una recuperación como FLAKY-SUSPECTED", async (t) => {
  const command = 'node -e "const f=require(\'fs\');if(!f.existsSync(\'attempt\')){f.writeFileSync(\'attempt\',\'1\');console.error(\'ECONNREFUSED\');process.exit(1)}"';
  const data = await candidateFixture("infra-retry", { validations: [{ id: "unit", category: "unit", scope: ".", command, retry: { infra: 1, flaky: 0 } }] }); t.after(data.cleanup);
  await buildQualityPlan({ project: data.root, id: "WORK-001", base: data.base });
  const run = await governedQualityRun({ project: data.root, qualityPlan: ".harness/runtime/quality/plans/WORK-001.json", role: "developer", runId: "retry" });
  assert.equal(run.results[0].retry_count, 1);
  assert.equal(run.results[0].result_status, "FLAKY-SUSPECTED");
  assert.equal(run.ok, false);
});

async function approvalCwds(root) {
  const claim = JSON.parse(await readFile(join(root, ".harness", "runtime", "claims", "WORK-001.json"), "utf8"));
  const { approval } = await approveQualityExecution({ project: root,
    qualityPlan: ".harness/runtime/quality/plans/WORK-001.json", approvedBy: "human-test-owner", claimId: claim.claim_id, owner: claim.owner });
  return Object.fromEntries(approval.operations.map((entry) => [entry.id, entry.cwd]));
}

test("cwd de la aprobación nunca usa un scope que no es un directorio real", async (t) => {
  const data = await candidateFixture("scope-cwd-inexistente", { validations: [
    { id: "backend-unit", category: "unit", scope: "backend", command: "npm test" },
    { id: "backend-lint", category: "lint", scope: "backend", command: PASS },
    { id: "multi-unit", category: "integration", scope: "backend,frontend", command: PASS },
  ] }); t.after(data.cleanup);
  await writeFile(join(data.root, "package.json"), `${JSON.stringify({ name: "servicio-raiz", scripts: { test: "node -e 0" } }, null, 2)}\n`);
  await buildQualityPlan({ project: data.root, id: "WORK-001", base: data.base });
  const cwd = await approvalCwds(data.root);
  assert.equal(cwd["validation:backend-unit"], ".");
  assert.equal(cwd["validation:backend-lint"], ".");
  assert.equal(cwd["validation:multi-unit"], ".");
});

test("cwd respeta el paquete del workspace cuando el comando corre ahí", async (t) => {
  const data = await candidateFixture("scope-cwd-paquete", { validations: [
    { id: "api-por-path", category: "unit", scope: "apps/api", command: "npm test" },
    { id: "api-por-nombre", category: "lint", scope: "@servicio/api", command: "npm run lint" },
    { id: "api-generico", category: "integration", scope: "apps/api", command: PASS },
  ] }); t.after(data.cleanup);
  await mkdir(join(data.root, "apps", "api"), { recursive: true });
  await writeFile(join(data.root, "package.json"), `${JSON.stringify({ name: "raiz", workspaces: ["apps/*"] }, null, 2)}\n`);
  await writeFile(join(data.root, "apps", "api", "package.json"),
    `${JSON.stringify({ name: "@servicio/api", scripts: { test: "node -e 0", lint: "node -e 0" } }, null, 2)}\n`);
  await buildQualityPlan({ project: data.root, id: "WORK-001", base: data.base });
  const cwd = await approvalCwds(data.root);
  assert.equal(cwd["validation:api-por-path"], "apps/api");
  assert.equal(cwd["validation:api-por-nombre"], "apps/api");
  assert.equal(cwd["validation:api-generico"], "apps/api");
});

test("cwd cae a la raíz cuando el script sólo existe en el paquete raíz", async (t) => {
  const data = await candidateFixture("scope-cwd-raiz", { validations: [
    { id: "frontend-build", category: "build", scope: "frontend", command: "npm run build:frontend" },
    { id: "frontend-workspace", category: "unit", scope: "frontend", command: "npm run test --workspace=frontend" },
    { id: "frontend-propio", category: "lint", scope: "frontend", command: "npm run lint" },
  ] }); t.after(data.cleanup);
  await mkdir(join(data.root, "frontend"), { recursive: true });
  await writeFile(join(data.root, "package.json"),
    `${JSON.stringify({ name: "raiz", workspaces: ["frontend"], scripts: { "build:frontend": "node -e 0", test: "node -e 0" } }, null, 2)}\n`);
  await writeFile(join(data.root, "frontend", "package.json"),
    `${JSON.stringify({ name: "inventario_frontend", scripts: { lint: "node -e 0" } }, null, 2)}\n`);
  await buildQualityPlan({ project: data.root, id: "WORK-001", base: data.base });
  const cwd = await approvalCwds(data.root);
  assert.equal(cwd["validation:frontend-build"], ".");
  assert.equal(cwd["validation:frontend-workspace"], ".");
  assert.equal(cwd["validation:frontend-propio"], "frontend");
});

test("cwd declarado manda y se verifica contra el filesystem", async (t) => {
  const data = await candidateFixture("scope-cwd-declarado", { validations: [
    { id: "declarado-ok", category: "unit", scope: "backend", cwd: "frontend", command: "npm test" },
  ] }); t.after(data.cleanup);
  await mkdir(join(data.root, "frontend"), { recursive: true });
  await writeFile(join(data.root, "frontend", "package.json"), `${JSON.stringify({ name: "web" }, null, 2)}\n`);
  const { plan } = await buildQualityPlan({ project: data.root, id: "WORK-001", base: data.base });
  assert.equal(plan.required.find((entry) => entry.id === "declarado-ok").cwd, "frontend");
  const cwd = await approvalCwds(data.root);
  assert.equal(cwd["validation:declarado-ok"], "frontend");
  await rm(join(data.root, "frontend"), { recursive: true, force: true });
  await assert.rejects(approvalCwds(data.root), /cwd declarado no existe/);
});
