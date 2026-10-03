import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { addWorkItem } from "#work/work-items";
import { claimWorkItem, releaseClaim } from "#work/claims";
import { recordHistory } from "#work/history";
import { buildQualityPlan } from "#quality/quality";
import { buildValidationDag, executeQualityPlan } from "#quality/quality-executor";
import { approveQualityExecution, loadQualityExecutionApproval } from "#execution/execution";
import { validateProject } from "#validation/validate";
import { collectMetrics } from "#runtime/metrics";
import { qualityDoctor } from "#quality/quality-doctor";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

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
  const claim = options.claim ?? JSON.parse(await readFile(join(options.project, ".Nilo", "runtime", "claims", "WORK-001.json"), "utf8"));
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
  const parent = await mkdtemp(join(tmpdir(), "nilo-v2-"));
  const root = join(parent, name);
  await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Quality V2" }));
  const configPath = join(root, ".Nilo", "config.json");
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
  await addAuthorizedWorkItem({ project: result.root, id: "WORK-001", goal: "Implementar cambio candidato medible", risk,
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

test("quality:doctor explica la decisión cuando falta V2 para una unit auditada", async (t) => {
  const data = await candidateFixture("quality-doctor-guidance", { risk: "high" }); t.after(data.cleanup);
  const report = await qualityDoctor(data.root);
  assert.equal(report.validations, 0);
  assert.match(report.warnings.join("\n"), /QUALITY-V2-SETUP-REQUIRED/);
  const decision = report.decisions.find((entry) => entry.code === "QUALITY-V2-SETUP-REQUIRED");
  assert.equal(decision.unit_id, "WORK-001");
  assert.equal(decision.actor, "architect", "la propone el architect, no la decide el propietario (F1)");
  assert.match(decision.decision, /pruebas reales/i);
  assert.match(decision.impact, /no podrá certificarse/i);
  assert.match(decision.recommendation, /no inventará comandos/i);
});

// El doctor anunciaba un solo gate y el cierre moría en otro: una unit auditada
// sin runner verificable llegaba hasta `code:run:audit` para recibir
// EXTERNAL-AUTHORITY-REQUIRED. El bloqueo real tiene que verse antes del trabajo.
test("quality:doctor anuncia el bloqueo de aislamiento que aparecerá al certificar", async (t) => {
  const data = await candidateFixture("quality-doctor-isolation", { risk: "high" }); t.after(data.cleanup);
  const report = await qualityDoctor(data.root);
  assert.equal(report.isolation_verified, false);
  assert.equal(report.runner, null);
  assert.match(report.warnings.join("\n"), /RUNNER-PROVISION-REQUIRED/);
  const decision = report.decisions.find((entry) => entry.code === "RUNNER-PROVISION-REQUIRED");
  assert.deepEqual(decision.unit_ids, ["WORK-001"]);
  assert.equal(decision.actor, "orchestrator");
  assert.match(decision.impact, /RUNNER-PROVISION-REQUIRED/);
  assert.match(decision.recommendation, /nilo tools:ensure runner --apply/);
});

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

test("quality:run autoriza en gobierno y ejecuta el diff de un repositorio hermano", async (t) => {
  const data = await fixture("quality-sibling-governance", [{ id: "unit", category: "unit", scope: ".", command: PASS }]);
  t.after(data.cleanup);
  const service = join(dirname(data.root), "service");
  await mkdir(service);
  git(service, ["init", "--initial-branch=main"]);
  git(service, ["config", "user.email", "harness@example.invalid"]);
  git(service, ["config", "user.name", "Harness Test"]);
  await writeFile(join(service, "service.mjs"), "export const value = 0;\n");
  git(service, ["add", "service.mjs"]); git(service, ["commit", "-m", "base"]);
  const serviceBase = git(service, ["rev-parse", "HEAD"]);
  await writeFile(join(service, "service.mjs"), "export const value = 1;\n");
  git(service, ["add", "service.mjs"]); git(service, ["commit", "-m", "candidate"]);
  const knowledgePath = join(data.root, ".Nilo", "knowledge", "config.json");
  const knowledge = JSON.parse(await readFile(knowledgePath, "utf8"));
  knowledge.mode = "ecosystem"; knowledge.ecosystem_root = ".."; knowledge.authority_root = ".";
  await writeFile(knowledgePath, `${JSON.stringify(knowledge, null, 2)}\n`);
  await addAuthorizedWorkItem({ project: data.root, id: "WORK-001", goal: "Cambiar el servicio hermano", risk: "low",
    readSet: ["../service/**"], writeSet: ["../service/**"], acceptance: ["El servicio queda validado"], tests: [PASS] });
  const claim = await claimWorkItem({ project: data.root, id: "WORK-001", owner: "dev", role: "developer", ttlSeconds: 60 });
  const { plan, path } = await buildQualityPlan({ project: data.root, diffProject: service, id: "WORK-001", base: serviceBase });
  const planPath = relative(data.root, path).replaceAll("\\", "/");
  const runnerRoots = [];
  const baseRunner = trustedFixtureRunner();
  const runnerGovernanceRoots = [];
  const runner = { ...baseRunner, run: async (operation, executionRoot, governanceRoot) => {
    runnerRoots.push(executionRoot);
    runnerGovernanceRoots.push(governanceRoot);
    return baseRunner.run(operation, executionRoot, governanceRoot);
  } };

  const ephemeral = await loadQualityExecutionApproval({ project: data.root, qualityPlan: planPath, runId: "sibling-ephemeral",
    runner, claimId: claim.claim_id, owner: claim.owner });
  assert.equal(ephemeral.ephemeral, true);
  assert.equal(ephemeral.root, service);
  const approval = await approveQualityExecution({ project: data.root, qualityPlan: planPath, approvedBy: "owner",
    apply: true, claimId: claim.claim_id, owner: claim.owner });
  const run = await executeQualityPlan({ project: data.root, qualityPlan: planPath, role: "developer", runId: "sibling-persisted",
    executionApproval: approval.path, executionRunner: runner, claimId: claim.claim_id, owner: claim.owner });
  assert.equal(plan.diff_project.governance_root, data.root);
  assert.equal(run.ok, true);
  assert.deepEqual(runnerRoots, [service]);
  assert.deepEqual(runnerGovernanceRoots, [data.root]);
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

test("Nilo declara gates de release que cubren un riesgo auth", async (t) => {
  const expected = new Map([
    ["npm-test", "npm test"],
    ["package-dry-run", "npm pack --dry-run"],
    ["diff-check", "git diff --check"],
    ["security-boundary", "node --test test/security-boundary.test.mjs"],
    ["harness-validate", "nilo validate --project . --scope integrity"],
    ["roles-doctor", "nilo roles:doctor --project ."],
    ["harness-install", "node --test test/install.test.mjs"],
  ]);
  const validations = [
    ["diff-check", "harness"], ["harness-install", "e2e"], ["harness-validate", "integration"],
    ["npm-test", "unit"], ["package-dry-run", "build"], ["roles-doctor", "harness"], ["security-boundary", "security"],
  ].map(([id, category]) => ({ id, category, scope: id === "harness-install" ? "harness-install" : ".", command: expected.get(id) }));
  // La instalación ejercita un camino end-to-end real y se declara como tal;
  // por eso un candidato de auth no queda bloqueado artificialmente.
  const data = await candidateFixture("project-release-gates", {
    path: "src/auth/security.js",
    risk: "critical",
      validations,
  });
  t.after(data.cleanup);
  const plan = (await buildQualityPlan({ project: data.root, id: "WORK-001", base: data.base })).plan;
  assert.equal(plan.status, "READY");
  assert.deepEqual(plan.missing_required_categories, []);
  assert.deepEqual(plan.required.map((entry) => entry.id).sort(), [...expected.keys()].sort());
  assert.deepEqual(plan.commands.sort(), [...expected.values()].sort());
  // El hueco de `integration` no se tapa con humo: sigue cubierto por una
  // validación real, y la que lo cubre es la forma vinculante del gate, no la
  // salud global que el propio plan declara `candidate_effect: none`.
  const integration = plan.required.filter((entry) => entry.category === "integration");
  assert.deepEqual(integration.map((entry) => entry.command),
    ["nilo validate --project . --scope integrity"]);
  assert.equal(plan.missing_required_categories.includes("integration"), false);
  assert.deepEqual(plan.global_health.excluded_validations, []);
});

test("una validacion de salud global preexistente se auto-cura en vez de romper el plan", async (t) => {
  // Configuraciones que ya declararon `nilo validate` como validación
  // no pueden quedar rotas por el cambio: el plan la excluye en silencio, no
  // muta el config del propietario, y deja la omisión anotada para auditarla.
  const data = await candidateFixture("global-health-legacy", {
    risk: "critical",
    validations: [
      { id: "unit", category: "unit", scope: ".", command: PASS },
      { id: "harness-validate", category: "integration", scope: ".", command: "node ./bin/nilo.mjs validate --project ." },
      { id: "integration-real", category: "integration", scope: ".", command: "node --test test/validate.test.mjs" },
    ],
  });
  t.after(data.cleanup);
  const plan = (await buildQualityPlan({ project: data.root, id: "WORK-001", base: data.base })).plan;
  assert.deepEqual(plan.global_health.excluded_validations, ["harness-validate"]);
  assert.equal(plan.required.some((entry) => entry.id === "harness-validate"), false);
  assert.equal(plan.recommended.some((entry) => entry.id === "harness-validate"), false);
  assert.equal(plan.commands.includes("node ./bin/nilo.mjs validate --project ."), false);
  // `node --test test/validate.test.mjs` no es salud global aunque su nombre lo
  // parezca: sigue seleccionado y sigue cubriendo `integration`.
  assert.equal(plan.required.some((entry) => entry.id === "integration-real"), true);
  const config = JSON.parse(await readFile(join(data.root, ".Nilo", "config.json"), "utf8"));
  assert.equal(config.quality.validations.some((entry) => entry.id === "harness-validate"), true);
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
  await assert.rejects(executeQualityPlan({ project: data.root, qualityPlan: ".Nilo/runtime/quality/plans/WORK-001.json", role: "auditor", runId: "audit-extra",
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
  await writeFile(join(data.root, "service.mjs"), `import { appendFileSync } from "node:fs";\nimport { createServer } from "node:http";\nappendFileSync(".Nilo/runtime/service-starts.txt", "start\\n");\nconst server=createServer((req,res)=>{res.end("ok");if(req.url==="/stop")setImmediate(()=>server.close());});\nserver.listen(${port},"127.0.0.1");\n`);
  git(data.root, ["add", "service.mjs"]); git(data.root, ["commit", "-m", "service fixture"]);
  data.base = git(data.root, ["rev-parse", "HEAD"]);
  await addAuthorizedWorkItem({ project: data.root, id: "WORK-001", goal: "Validar autenticación mediante E2E", risk: "medium", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["Flujo E2E validado"], tests: [PASS] });
  await mkdir(join(data.root, "src", "auth"), { recursive: true });
  await writeFile(join(data.root, "src", "auth", "session.js"), "export const secure = true;\n");
  git(data.root, ["add", "src/auth/session.js"]); git(data.root, ["commit", "-m", "auth candidate"]);
  await buildQualityPlan({ project: data.root, id: "WORK-001", base: data.base });
  await claimWorkItem({ project: data.root, id: "WORK-001", owner: "dev", role: "developer", ttlSeconds: 60 });
  const run = await governedQualityRun({ project: data.root, qualityPlan: ".Nilo/runtime/quality/plans/WORK-001.json", role: "developer", runId: "shared-server" });
  assert.equal(run.ok, true);
  assert.equal((await readFile(join(data.root, ".Nilo", "runtime", "service-starts.txt"), "utf8")).trim().split(/\r?\n/).length, 1);
});

test("evidencia idéntica se reutiliza y detecta duplicado", async (t) => {
  const data = await candidateFixture("reuse", { validations: [{ id: "unit", category: "unit", scope: ".", command: PASS }] }); t.after(data.cleanup);
  await buildQualityPlan({ project: data.root, id: "WORK-001", base: data.base });
  const first = await governedQualityRun({ project: data.root, qualityPlan: ".Nilo/runtime/quality/plans/WORK-001.json", role: "developer", runId: "run-1" });
  const second = await governedQualityRun({ project: data.root, qualityPlan: ".Nilo/runtime/quality/plans/WORK-001.json", role: "developer", runId: "run-2" });
  assert.equal(first.results[0].reused, false);
  assert.equal(second.results[0].reused, true);
  assert.equal(second.duplicated_validation_count, 1);
});

test("Auditor no reutiliza evidencia producida sólo por Developer", async (t) => {
  const data = await candidateFixture("independent-evidence", { risk: "high", validations: [{ id: "unit", category: "unit", scope: ".", command: PASS }, { id: "integration", category: "integration", scope: ".", command: PASS }] }); t.after(data.cleanup);
  await buildQualityPlan({ project: data.root, id: "WORK-001", base: data.base });
  await governedQualityRun({ project: data.root, qualityPlan: ".Nilo/runtime/quality/plans/WORK-001.json", role: "developer", runId: "developer-run" });
  await recordHistory({ project: data.root, id: "WORK-001", role: "developer", outcome: "COMPLETED", runId: "developer-complete", agentId: "dev" });
  await releaseClaim({ project: data.root, id: "WORK-001", claimId: data.claim.claim_id, owner: data.claim.owner });
  const auditorClaim = await claimWorkItem({ project: data.root, id: "WORK-001", owner: "audit", role: "auditor", ttlSeconds: 60 });
  const audit = await governedQualityRun({ project: data.root, qualityPlan: ".Nilo/runtime/quality/plans/WORK-001.json", role: "auditor", runId: "auditor-run", claim: auditorClaim });
  assert.equal(audit.results[0].reused, false);
});

test("nuevo diff que intersecta superficie invalida evidencia", async (t) => {
  const data = await candidateFixture("invalidate", { validations: [{ id: "unit", category: "unit", scope: ".", command: PASS }] }); t.after(data.cleanup);
  await buildQualityPlan({ project: data.root, id: "WORK-001", base: data.base });
  await governedQualityRun({ project: data.root, qualityPlan: ".Nilo/runtime/quality/plans/WORK-001.json", role: "developer", runId: "run-1" });
  await writeFile(join(data.root, "src", "feature.js"), "export const value = 2;\n");
  git(data.root, ["add", "src/feature.js"]); git(data.root, ["commit", "-m", "candidate correction"]);
  await buildQualityPlan({ project: data.root, id: "WORK-001", base: data.base });
  const rerun = await governedQualityRun({ project: data.root, qualityPlan: ".Nilo/runtime/quality/plans/WORK-001.json", role: "developer", runId: "run-2" });
  assert.equal(rerun.results[0].reused, false);
});

test("receipt no conforme produce error de schema legible", async (t) => {
  const data = await fixture("bad-receipt"); t.after(data.cleanup);
  await mkdir(join(data.root, ".Nilo", "sessions"), { recursive: true });
  await writeFile(join(data.root, ".Nilo", "sessions", "artifact.json"), JSON.stringify({ body: {} }));
  const report = await validateProject(data.root);
  assert.equal(report.ok, false);
  assert.match(report.errors.join("\n"), /receipt-schema: sessions\/artifact\.json/);
  assert.doesNotMatch(report.errors.join("\n"), /Cannot read properties/);
});

test("Debugger conserva máximo de una escalación", async (t) => {
  const data = await fixture("debugger"); t.after(data.cleanup);
  await addAuthorizedWorkItem({ project: data.root, id: "WORK-001", goal: "Diagnosticar bloqueo persistente", risk: "medium", readSet: ["src/**"], writeSet: [], acceptance: [], tests: [] });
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
  await addAuthorizedWorkItem({ project: data.root, id: "WORK-001", goal: "Verificar evento idempotente", risk: "medium", readSet: [], writeSet: [], acceptance: [], tests: [] });
  await claimWorkItem({ project: data.root, id: "WORK-001", owner: "dev", role: "developer", ttlSeconds: 60 });
  const args = { project: data.root, id: "WORK-001", role: "developer", outcome: "COMPLETED", runId: "same-run", agentId: "dev" };
  assert.equal((await recordHistory(args)).duplicate, false);
  assert.equal((await recordHistory(args)).duplicate, true);
});

test("métricas agregan tiempos, categorías, cache y duplicados", async (t) => {
  const data = await candidateFixture("metrics", { validations: [{ id: "unit", category: "unit", scope: ".", command: PASS }] }); t.after(data.cleanup);
  await buildQualityPlan({ project: data.root, id: "WORK-001", base: data.base });
  await governedQualityRun({ project: data.root, qualityPlan: ".Nilo/runtime/quality/plans/WORK-001.json", role: "developer", runId: "metrics-1" });
  await governedQualityRun({ project: data.root, qualityPlan: ".Nilo/runtime/quality/plans/WORK-001.json", role: "developer", runId: "metrics-2" });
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
  const run = await governedQualityRun({ project: data.root, qualityPlan: ".Nilo/runtime/quality/plans/WORK-001.json", role: "developer", runId: "isolation" });
  assert.equal(run.ok, false);
  assert.equal(run.results.find((entry) => entry.id === "fails").result_status, "FAIL");
  assert.equal(run.results.find((entry) => entry.id === "independent").result_status, "PASS");
  assert.equal(run.results.find((entry) => entry.id === "blocked").result_status, "BLOCKED");
});

test("retry explícito clasifica una recuperación como FLAKY-SUSPECTED", async (t) => {
  const command = 'node -e "const f=require(\'fs\');if(!f.existsSync(\'attempt\')){f.writeFileSync(\'attempt\',\'1\');console.error(\'ECONNREFUSED\');process.exit(1)}"';
  const data = await candidateFixture("infra-retry", { validations: [{ id: "unit", category: "unit", scope: ".", command, retry: { infra: 1, flaky: 0 } }] }); t.after(data.cleanup);
  await buildQualityPlan({ project: data.root, id: "WORK-001", base: data.base });
  const run = await governedQualityRun({ project: data.root, qualityPlan: ".Nilo/runtime/quality/plans/WORK-001.json", role: "developer", runId: "retry" });
  assert.equal(run.results[0].retry_count, 1);
  assert.equal(run.results[0].result_status, "FLAKY-SUSPECTED");
  assert.equal(run.ok, false);
});

async function approvalCwds(root) {
  const claim = JSON.parse(await readFile(join(root, ".Nilo", "runtime", "claims", "WORK-001.json"), "utf8"));
  const { approval } = await approveQualityExecution({ project: root,
    qualityPlan: ".Nilo/runtime/quality/plans/WORK-001.json", approvedBy: "human-test-owner", claimId: claim.claim_id, owner: claim.owner });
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

test("cwd es la raíz cuando el comando ya nombra su scope desde ella (#58)", async (t) => {
  const data = await candidateFixture("scope-cwd-nombrado", { validations: [
    { id: "npm-prefix", category: "integration", scope: "apps/api", command: "npm --prefix apps/api test" },
    { id: "npm-c", category: "unit", scope: "apps/api", command: "npm -C apps/api test" },
    { id: "npm-prefix-igual", category: "lint", scope: "apps/api", command: "npm --prefix=apps/api run test" },
    { id: "node-ruta", category: "e2e", scope: "apps/api", command: "node apps/api/e2e/run.mjs" },
    { id: "node-relativo", category: "security", scope: "apps/api", command: "node e2e/run.mjs" },
  ] }); t.after(data.cleanup);
  await mkdir(join(data.root, "apps", "api", "e2e"), { recursive: true });
  await writeFile(join(data.root, "apps", "api", "package.json"), `${JSON.stringify({ name: "api", scripts: { test: "node -e 0" } }, null, 2)}\n`);
  await buildQualityPlan({ project: data.root, id: "WORK-001", base: data.base });
  const cwd = await approvalCwds(data.root);
  assert.equal(cwd["validation:npm-prefix"], ".", "npm resolvería --prefix bajo el scope: apps/api/apps/api");
  assert.equal(cwd["validation:npm-c"], ".");
  assert.equal(cwd["validation:npm-prefix-igual"], ".");
  assert.equal(cwd["validation:node-ruta"], ".");
  assert.equal(cwd["validation:node-relativo"], "apps/api", "un comando que no nombra el scope sigue corriendo en él");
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

async function monorepoFixture(name, validations) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-scope-"));
  const root = join(parent, name);
  await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Scope" }));
  const configPath = join(root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.quality.validations = validations;
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
  // web depende de core; admin es independiente.
  const packages = {
    "packages/core": { name: "core", version: "1.0.0" },
    "apps/web": { name: "web", version: "1.0.0", dependencies: { core: "1.0.0" } },
    "apps/admin": { name: "admin", version: "1.0.0" },
  };
  for (const [path, manifest] of Object.entries(packages)) {
    await mkdir(join(root, path, "src"), { recursive: true });
    await writeFile(join(root, path, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    await writeFile(join(root, path, "src", "index.js"), "export const v = 0;\n");
  }
  await writeFile(join(root, "package.json"), `${JSON.stringify({ name: "root", private: true }, null, 2)}\n`);
  git(root, ["init"]);
  git(root, ["config", "user.email", "harness@example.invalid"]);
  git(root, ["config", "user.name", "Harness Test"]);
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "baseline"]);
  const base = git(root, ["rev-parse", "HEAD"]);
  await addAuthorizedWorkItem({ project: root, id: "WORK-001", goal: "Implementar el cambio candidato medible", risk: "high",
    readSet: ["**"], writeSet: ["**"], acceptance: ["El cambio queda validado"], tests: [PASS] });
  return { root, base, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

async function planTouching(data, path) {
  await mkdir(dirname(join(data.root, path)), { recursive: true });
  await writeFile(join(data.root, path), "export const x = 1;\n");
  git(data.root, ["add", path]);
  git(data.root, ["commit", "-m", `touch ${path}`]);
  const { plan } = await buildQualityPlan({ project: data.root, id: "WORK-001", base: data.base, head: "HEAD" });
  return plan;
}

const SCOPED = [
  { id: "unit-core", category: "unit", scope: "core", command: "npm -w core test" },
  { id: "unit-web", category: "unit", scope: "web", command: "npm -w web test" },
  { id: "unit-admin", category: "unit", scope: "admin", command: "npm -w admin test" },
  { id: "e2e-admin", category: "e2e", scope: "admin", command: "playwright test admin" },
];

test("una validación cuyo scope no está afectado deja de ser required", async (t) => {
  const data = await monorepoFixture("aislado", SCOPED); t.after(data.cleanup);
  const plan = await planTouching(data, "apps/web/src/auth.js");
  // El diff vive entero en apps/web. Antes, el E2E de admin entraba a required
  // sólo por ser de categoría e2e.
  assert.deepEqual(plan.affected_workspaces.transitive, ["web"]);
  assert.deepEqual(plan.required.map((entry) => entry.id).sort(), ["unit-web"]);
  const admin = plan.recommended.filter((entry) => entry.scope === "admin");
  assert.deepEqual(admin.map((entry) => entry.id).sort(), ["e2e-admin", "unit-admin"]);
  // Degradada, no prohibida: el auditor puede añadirla con justificación.
  assert.equal(plan.prohibited_unless_justified.some((entry) => entry.scope === "admin"), false);
  for (const entry of admin) assert.equal(entry.trigger, "scope-not-affected");
});

test("un cambio en un paquete compartido mantiene required a sus dependientes", async (t) => {
  const data = await monorepoFixture("compartido", SCOPED); t.after(data.cleanup);
  const plan = await planTouching(data, "packages/core/src/helper.js");
  // web depende de core: sub-seleccionarlo sería peor que correr de más.
  assert.deepEqual(plan.affected_workspaces.transitive, ["core", "web"]);
  assert.deepEqual(plan.required.map((entry) => entry.id).sort(), ["unit-core", "unit-web"]);
  assert.deepEqual(plan.recommended.map((entry) => entry.id).sort(), ["e2e-admin", "unit-admin"]);
});

test("un scope que no resuelve a ningún paquete nunca se degrada", async (t) => {
  const data = await monorepoFixture("no-resoluble", [
    { id: "harness-install-e2e", category: "unit", scope: "harness-install", command: "node --test test/install.test.mjs" },
  ]); t.after(data.cleanup);
  const plan = await planTouching(data, "apps/admin/src/panel.js");
  // No se puede probar la irrelevancia, así que se corre. No saber nunca degrada.
  assert.deepEqual(plan.required.map((entry) => entry.id), ["harness-install-e2e"]);
});

test("un repositorio de un solo paquete se comporta exactamente como antes", async (t) => {
  const data = await candidateFixture("mono-paquete", {
    validations: [{ id: "unit", category: "unit", scope: ".", command: PASS }],
  }); t.after(data.cleanup);
  const { plan } = await buildQualityPlan({ project: data.root, id: "WORK-001", base: data.base, head: "HEAD" });
  assert.deepEqual(plan.required.map((entry) => entry.id), ["unit"]);
});

test("el plan y el ejecutor comparten el criterio de reúso de evidencia", async (t) => {
  const data = await candidateFixture("reuso", {
    validations: [{ id: "unit", category: "unit", scope: ".", command: PASS }],
  }); t.after(data.cleanup);
  const first = await buildQualityPlan({ project: data.root, id: "WORK-001", base: data.base, head: "HEAD" });
  const validation = first.plan.required.find((entry) => entry.id === "unit");
  const evidencePath = join(data.root, ".Nilo", "runtime", "quality", "evidence", `${validation.evidence_identity}.json`);
  await mkdir(dirname(evidencePath), { recursive: true });

  // La evidencia que 2.1.4 escribe cuando la prueba sale con 0 sin probar cobertura.
  await writeFile(evidencePath, JSON.stringify({ schema_version: "1.5.0", identity_sha256: validation.evidence_identity,
    validation_id: "unit", exit_code: 0, result_status: "COVERAGE-UNPROVEN" }, null, 2));
  const unproven = await buildQualityPlan({ project: data.root, id: "WORK-001", base: data.base, head: "HEAD" });
  assert.deepEqual(unproven.plan.revalidation.reusable_evidence, []);
  assert.deepEqual(unproven.plan.revalidation.must_execute, ["unit"]);

  // Una evidencia que no declara su veredicto tampoco puede firmar un PASS.
  await writeFile(evidencePath, JSON.stringify({ schema_version: "1.4.0", identity_sha256: validation.evidence_identity,
    validation_id: "unit", exit_code: 0 }, null, 2));
  const silent = await buildQualityPlan({ project: data.root, id: "WORK-001", base: data.base, head: "HEAD" });
  assert.deepEqual(silent.plan.revalidation.must_execute, ["unit"]);

  // Un PASS explícito sí es reutilizable.
  await writeFile(evidencePath, JSON.stringify({ schema_version: "1.5.0", identity_sha256: validation.evidence_identity,
    validation_id: "unit", exit_code: 0, result_status: "PASS" }, null, 2));
  const pass = await buildQualityPlan({ project: data.root, id: "WORK-001", base: data.base, head: "HEAD" });
  assert.deepEqual(pass.plan.revalidation.reusable_evidence, ["unit"]);
  assert.deepEqual(pass.plan.revalidation.must_execute, []);
});

test("un cambio que cae en el paquete raíz nunca degrada a un subpaquete", async (t) => {
  const data = await monorepoFixture("raiz", SCOPED); t.after(data.cleanup);
  // `src/compartido.js` no vive dentro de ningún subpaquete, así que el grafo lo
  // atribuye a la raíz: eso significa "no sabemos de qué paquete es", y su
  // relación con web/admin/core no es expresable en dependencias declaradas.
  const plan = await planTouching(data, "src/compartido.js");
  assert.deepEqual(plan.affected_packages, ["."]);
  assert.deepEqual(plan.required.map((entry) => entry.id).sort(), ["unit-admin", "unit-core", "unit-web"]);
  // e2e-admin sigue en recommended por la regla de categoría preexistente
  // (la superficie no es auth ni contrato), no por su scope.
  const all = [...plan.required, ...plan.recommended, ...plan.prohibited_unless_justified];
  assert.deepEqual(all.filter((entry) => entry.trigger === "scope-not-affected"), []);
});

test("dos validaciones con el mismo comando pero distinta categoría se ejecutan una sola vez", async (t) => {
  // Dos validaciones con igual operación aprobada, pero categorías distintas,
  // deben resultar en una sola ejecución, no dos.
  const counterFile = "test-execution-counter.txt";
  const sharedCommand = `node -e "const fs = require('fs'); const file = '${counterFile}'; const count = fs.existsSync(file) ? parseInt(fs.readFileSync(file, 'utf8')) + 1 : 1; fs.writeFileSync(file, String(count)); process.exit(0)"`;

  const data = await candidateFixture("dedup", {
    risk: "high",
    validations: [
      { id: "unit-shared", category: "unit", scope: ".", command: sharedCommand },
      { id: "integration-shared", category: "integration", scope: ".", command: sharedCommand },
    ]
  });
  t.after(data.cleanup);

  await buildQualityPlan({ project: data.root, id: "WORK-001", base: data.base });
  const result = await governedQualityRun({
    project: data.root,
    qualityPlan: ".Nilo/runtime/quality/plans/WORK-001.json",
    role: "developer",
    runId: "run-dedup-test",
  });

  // Verify both validations are in the results
  assert.equal(result.results.length, 2, "Debe haber 2 resultados de validación");
  const unitResult = result.results.find((r) => r.id === "unit-shared");
  const integrationResult = result.results.find((r) => r.id === "integration-shared");
  assert(unitResult, "unit-shared debe estar en resultados");
  assert(integrationResult, "integration-shared debe estar en resultados");

  // Verify both have successful result status (one executed, one cached/reused)
  // One should be PASS (canonical execution), the other CACHED (deduped execution)
  const statuses = new Set([unitResult.result_status, integrationResult.result_status]);
  assert(statuses.has("PASS"), "Al menos una validación debe ser PASS");
  assert(statuses.has("CACHED"), "Al menos una validación debe ser CACHED (reutilizada)");
  assert.equal(statuses.size, 2, "Debe haber un PASS y un CACHED, no ambos iguales");

  // Check execution counter: should be 1 if deduplication works, 2 if broken
  const counterPath = join(data.root, counterFile);
  let count = 0;
  try {
    count = parseInt(await readFile(counterPath, "utf8"));
  } catch (e) {
    count = 0;
  }

  // Verify at least one is marked as reused/cached within the run
  const anyReused = result.results.some((r) => r.reused);
  assert(anyReused, "Al menos una validación debe estar marcada como reutilizada (CACHED/deduplicada)");

  // The command should execute exactly 1 time if deduplication works, 2 if broken
  assert.equal(count, 1, `El comando debe ejecutarse exactamente 1 vez (encontrado: ${count}). Si es 2, la deduplicación no funciona.`);
});
