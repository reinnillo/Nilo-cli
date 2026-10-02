import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildInstallPlan, applyInstallPlan } from "#install/install";
import { addWorkItem, getWorkItem, updateWorkItem } from "#work/work-items";
import { claimWorkItem, heartbeatClaim, listClaims, releaseClaim } from "#work/claims";
import { generateCurrent } from "#work/handoff";
import { recordHistory } from "#work/history";
import { validateProject } from "#validation/validate";
import { execFileSync, spawn } from "node:child_process";
import { buildQualityPlan } from "#quality/quality";
import { executeQualityPlan } from "#quality/quality-executor";
import { approveQualityExecution } from "#execution/execution";
import { createAuditReceipt, verifyAuditReceipt } from "#governance/audit";
import { closeProject, prepareClose } from "#governance/close";
import { createDelegation, listDelegations, startAgentSession } from "#agents/agents";
import { acceptFindingLimitation, createFinding, resolveFinding, verifyFindings } from "#governance/findings";
import { createSecurityAuthorization, verifySecurityAuthorization } from "#governance/security";
import { initializeKnowledge } from "#knowledge/knowledge";
import { addAuthorizedWorkItem, authorizeInHumanGate } from "./support/planning.mjs";
import { alterarEvidenciaFijada } from "./support/findings.mjs";

/** Mirrors a host-owned runner: only such a runner earns an implicit local authorization. */
function trustedFixtureRunner() {
  return {
    enforces_network: true, isolates_credentials: true, confines_workspace: true,
    run(operation, root) {
      return new Promise((resolve) => {
        const started_at = new Date().toISOString(); let stdout = ""; let stderr = "";
        const child = spawn(operation.executable, operation.args,
          { cwd: join(root, operation.cwd), shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
        child.stdout.on("data", (chunk) => { stdout += chunk; });
        child.stderr.on("data", (chunk) => { stderr += chunk; });
        const settle = (exit_code, error) => resolve({ exit_code, stdout, stderr: error ?? stderr, started_at,
          finished_at: new Date().toISOString(), enforcement: { network_enforced: true } });
        child.on("error", (error) => settle(-1, error.message));
        child.on("close", (code) => settle(code ?? -1));
      });
    },
  };
}

async function governedQualityRun({ claimId, owner, ...options }) {
  const approval = await approveQualityExecution({ project: options.project, qualityPlan: options.qualityPlan,
    approvedBy: "human-test-owner", allowUnrestrictedNetwork: true, apply: true, claimId, owner });
  return executeQualityPlan({ executionRunner: trustedFixtureRunner(), ...options, executionApproval: approval.path });
}

const FAILED_RUNNER = { enforces_network: true, isolates_credentials: true, confines_workspace: true,
  run: async () => { const now = new Date().toISOString();
  return { exit_code: 1, stdout: "", stderr: "controlled failure", started_at: now, finished_at: now }; } };

async function fixture(name = "runtime") {
  const parent = await mkdtemp(join(tmpdir(), "nilo-runtime-"));
  const root = join(parent, name);
  await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Runtime" }));
  return { root, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

async function add(root, id, writeSet, risk = "high") {
  const item = await addAuthorizedWorkItem({ placed: true,
    project: root,
    id,
    goal: `Implementar el objetivo verificable de ${id}`,
    risk,
    readSet: ["src/**"],
    writeSet,
    acceptance: ["El comportamiento queda cubierto"],
    tests: ["npm test"],
  });
  await generateCurrent(root);
  return item;
}

function git(root, args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

test("instalacion nueva valida de extremo a extremo", async (t) => {
  const { root, cleanup } = await fixture();
  t.after(cleanup);
  const report = await validateProject(root);
  assert.equal(report.ok, true, report.errors.join("\n"));
  assert.equal(report.counts.documents, 0);
});

test("work-item actualiza current y handoff de forma determinista", async (t) => {
  const { root, cleanup } = await fixture("handoff");
  t.after(cleanup);
  await add(root, "WORK-001", ["src/feature/**"]);
  const current = JSON.parse(await readFile(join(root, ".Nilo", "CURRENT.json"), "utf8"));
  const handoff = await readFile(join(root, ".Nilo", "HANDOFF.md"), "utf8");
  assert.equal(current.work_item_id, "WORK-001");
  assert.match(handoff, /WORK-ITEM: WORK-001/);
  assert.match(handoff, /`src\/feature\/\*\*`/);
  const report = await validateProject(root);
  assert.equal(report.ok, true, report.errors.join("\n"));
});

test("ecosystem permite sets entre proyectos pero nunca salir del ecosistema", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-ecosystem-scope-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const project = join(parent, "service-a");
  await mkdir(project);
  await mkdir(join(parent, "auth-service"));
  await initializeKnowledge({ project: parent, mode: "ecosystem", ecosystemId: "suite", governanceRoot: "_governance" });
  await applyInstallPlan(await buildInstallPlan({ project, name: "Service A", mode: "ecosystem" }));
  await addAuthorizedWorkItem({ placed: true,
    project,
    id: "SERVICE-A-CROSS-SERVICE",
    goal: "Agregar un permiso central sin duplicar autoridad local",
    risk: "high",
    readSet: ["../auth-service/routes/permissions.py"],
    writeSet: ["../auth-service/db/migrations/099_service_permission.sql"],
    acceptance: ["El permiso usa auth-service"],
    tests: ["npm test"],
  });
  await assert.rejects(() => addAuthorizedWorkItem({ placed: true,
    project,
    id: "SERVICE-A-ESCAPE",
    goal: "Intentar una ruta que debe rechazarse fuera del ecosistema",
    readSet: ["../../outside.txt"],
  }), /sale del alcance ecosystem/);
});

test("claims rechazan write-sets solapados y permiten conjuntos disjuntos", async (t) => {
  const { root, cleanup } = await fixture("claims");
  t.after(cleanup);
  await add(root, "WORK-001", ["src/api/**"]);
  await add(root, "WORK-002", ["src/api/auth.js"]);
  await add(root, "WORK-003", ["docs/**"], "docs");
  const first = await claimWorkItem({ project: root, id: "WORK-001", owner: "developer-a", role: "developer", ttlSeconds: 60 });
  await assert.rejects(
    claimWorkItem({ project: root, id: "WORK-002", owner: "developer-b", role: "developer", ttlSeconds: 60 }),
    /Conflicto/,
  );
  const third = await claimWorkItem({ project: root, id: "WORK-003", owner: "developer-c", role: "developer", ttlSeconds: 60 });
  assert.ok(first.claim_id);
  assert.ok(third.claim_id);
});

test("heartbeat y release exigen ownership exacto", async (t) => {
  const { root, cleanup } = await fixture("ownership");
  t.after(cleanup);
  await add(root, "WORK-001", ["src/**"]);
  const claim = await claimWorkItem({ project: root, id: "WORK-001", owner: "developer", role: "developer", ttlSeconds: 60 });
  await assert.rejects(
    heartbeatClaim({ project: root, id: "WORK-001", claimId: claim.claim_id, owner: "intruder", ttlSeconds: 60 }),
    /no pertenece/,
  );
  const next = await heartbeatClaim({ project: root, id: "WORK-001", claimId: claim.claim_id, owner: "developer", ttlSeconds: 60 });
  assert.equal(next.generation, 2);
  await releaseClaim({ project: root, id: "WORK-001", claimId: claim.claim_id, owner: "developer" });
  assert.equal((await getWorkItem(root, "WORK-001")).item.status, "READY");
});

test("recovery de claim expirado restaura el estado previo antes de un nuevo claim", async (t) => {
  const { root, cleanup } = await fixture("claim-expiry-recovery"); t.after(cleanup);
  await add(root, "WORK-001", ["src/**"], "medium");
  const first = await claimWorkItem({ project: root, id: "WORK-001", owner: "dev-a", role: "developer", ttlSeconds: 60 });
  assert.equal((await getWorkItem(root, "WORK-001")).item.status, "IN_PROGRESS");
  const claimPath = join(root, ".Nilo", "runtime", "claims", "WORK-001.json");
  const expired = JSON.parse(await readFile(claimPath, "utf8"));
  expired.expires_at = new Date(Date.now() - 1_000).toISOString();
  await writeFile(claimPath, `${JSON.stringify(expired, null, 2)}\n`, "utf8");
  assert.deepEqual(await listClaims(root), []);
  assert.equal((await getWorkItem(root, "WORK-001")).item.status, "READY");
  const second = await claimWorkItem({ project: root, id: "WORK-001", owner: "dev-b", role: "developer", ttlSeconds: 60 });
  assert.notEqual(second.claim_id, first.claim_id);
  assert.equal(second.previous_status, "READY");
});

test("workflow high risk exige auditor y orquestador", async (t) => {
  const { root, cleanup } = await fixture("workflow");
  t.after(cleanup);
  await add(root, "WORK-001", ["src/**"], "high");
  const developer = await claimWorkItem({ project: root, id: "WORK-001", owner: "dev", role: "developer", ttlSeconds: 60 });
  await recordHistory({ project: root, id: "WORK-001", role: "developer", outcome: "COMPLETED", runId: "run-dev", agentId: "dev", evidence: ["npm test PASS"] });
  assert.equal((await getWorkItem(root, "WORK-001")).item.status, "AWAITING_AUDIT");
  await releaseClaim({ project: root, id: "WORK-001", claimId: developer.claim_id, owner: "dev" });
  const auditor = await claimWorkItem({ project: root, id: "WORK-001", owner: "audit", role: "auditor", ttlSeconds: 60 });
  await recordHistory({ project: root, id: "WORK-001", role: "auditor", outcome: "PASS", runId: "run-audit", agentId: "audit", evidence: ["regression PASS"] });
  await releaseClaim({ project: root, id: "WORK-001", claimId: auditor.claim_id, owner: "audit" });
  const orchestrator = await claimWorkItem({ project: root, id: "WORK-001", owner: "owner", role: "orchestrator", ttlSeconds: 60 });
  await recordHistory({ project: root, id: "WORK-001", role: "orchestrator", outcome: "PASS", runId: "run-close", agentId: "owner", evidence: ["audit receipt verified"] });
  await releaseClaim({ project: root, id: "WORK-001", claimId: orchestrator.claim_id, owner: "owner" });
  await generateCurrent(root);
  assert.equal((await getWorkItem(root, "WORK-001")).item.status, "DONE");
  assert.equal((await validateProject(root)).ok, true);
});

test("assigned_role restringe implementación pero no auditoría ni cierre", async (t) => {
  const { root, cleanup } = await fixture("assigned-role-phases"); t.after(cleanup);
  await addAuthorizedWorkItem({ placed: true, project: root, id: "ROLE-001", goal: "Probar fases con rol asignado", risk: "high",
    readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["Las fases quedan accesibles"], tests: ["npm test"], assignedRole: "developer" });
  const developer = await claimWorkItem({ project: root, id: "ROLE-001", owner: "dev", role: "developer", ttlSeconds: 60 });
  await recordHistory({ project: root, id: "ROLE-001", role: "developer", outcome: "COMPLETED", runId: "role-dev", agentId: "dev" });
  await releaseClaim({ project: root, id: "ROLE-001", claimId: developer.claim_id, owner: "dev" });
  const auditor = await claimWorkItem({ project: root, id: "ROLE-001", owner: "audit", role: "auditor", ttlSeconds: 60 });
  await recordHistory({ project: root, id: "ROLE-001", role: "auditor", outcome: "PASS", runId: "role-audit", agentId: "audit" });
  await releaseClaim({ project: root, id: "ROLE-001", claimId: auditor.claim_id, owner: "audit" });
  const orchestrator = await claimWorkItem({ project: root, id: "ROLE-001", owner: "owner", role: "orchestrator", ttlSeconds: 60 });
  assert.equal(orchestrator.role, "orchestrator");
});

test("planner puede reclamar una tarea y entregarla al orquestador", async (t) => {
  const { root, cleanup } = await fixture("planner");
  t.after(cleanup);
  await add(root, "PLAN-001", ["docs/**"], "docs");
  const planner = await claimWorkItem({ project: root, id: "PLAN-001", owner: "planner-01", role: "planner", ttlSeconds: 60 });
  assert.ok(planner.claim_id);
  await recordHistory({
    project: root,
    id: "PLAN-001",
    role: "planner",
    outcome: "COMPLETED",
    runId: "run-plan",
    agentId: "planner-01",
    evidence: ["Plan maestro y criterios de aceptación documentados"],
  });
  assert.equal((await getWorkItem(root, "PLAN-001")).item.status, "AWAITING_ORCHESTRATOR");
  await releaseClaim({ project: root, id: "PLAN-001", claimId: planner.claim_id, owner: "planner-01" });
});

test("validate detecta handoff manipulado", async (t) => {
  const { root, cleanup } = await fixture("tamper");
  t.after(cleanup);
  await writeFile(join(root, ".Nilo", "HANDOFF.md"), "contenido ajeno\n", "utf8");
  const report = await validateProject(root);
  assert.equal(report.ok, false);
  assert.match(report.errors.join("\n"), /handoff/);
});

test("quality, auditoria independiente y cierre usan candidato exacto y CAS", async (t) => {
  const { root, cleanup } = await fixture("close");
  t.after(cleanup);
  git(root, ["init"]);
  git(root, ["config", "user.email", "harness@example.invalid"]);
  git(root, ["config", "user.name", "Harness Test"]);
  const configPath = join(root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.quality.validations = [
    { id: "unit", category: "unit", scope: "src", command: "node --test" },
    { id: "integration", category: "integration", scope: "src", command: "node --test" },
    { id: "build", category: "build", scope: "src", command: "node --test" },
  ];
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "baseline"]);
  const base = git(root, ["rev-parse", "HEAD"]);

  await add(root, "WORK-001", ["src/**"], "high");
  const developer = await claimWorkItem({ project: root, id: "WORK-001", owner: "dev", role: "developer", ttlSeconds: 60 });
  await mkdir(join(root, "src"));
  await writeFile(join(root, "src", "feature.js"), "export const ready = true;\n", "utf8");
  git(root, ["add", "src/feature.js"]);
  git(root, ["commit", "-m", "feat: candidate"]);
  await recordHistory({ project: root, id: "WORK-001", role: "developer", outcome: "COMPLETED", runId: "run-dev", agentId: "dev", evidence: ["node --test PASS"] });
  await releaseClaim({ project: root, id: "WORK-001", claimId: developer.claim_id, owner: "dev" });

  const quality = await buildQualityPlan({ project: root, id: "WORK-001", base, environment: "test" });
  assert.equal(quality.plan.status, "READY");
  assert.equal(quality.plan.validation_scope, "candidate-diff-and-direct-acceptance-only");
  assert.equal(quality.plan.global_health.candidate_effect, "none");
  const auditor = await claimWorkItem({ project: root, id: "WORK-001", owner: "audit", role: "auditor", ttlSeconds: 60 });
  await governedQualityRun({ project: root, qualityPlan: ".Nilo/runtime/quality/plans/WORK-001.json", role: "auditor", runId: "run-audit", claimId: auditor.claim_id, owner: "audit" });
  const evidencePath = join(root, ".Nilo", "runtime", "evidence", "audit.txt");
  await mkdir(join(root, ".Nilo", "runtime", "evidence"), { recursive: true });
  await writeFile(evidencePath, "node --test: PASS\n", "utf8");
  const audit = await createAuditReceipt({
    project: root,
    id: "WORK-001",
    auditorAgent: "audit",
    verdict: "PASS",
    runId: "run-audit",
    qualityPlan: ".Nilo/runtime/quality/plans/WORK-001.json",
    evidence: [".Nilo/runtime/evidence/audit.txt"],
  });
  await releaseClaim({ project: root, id: "WORK-001", claimId: auditor.claim_id, owner: "audit" });
  const orchestrator = await claimWorkItem({ project: root, id: "WORK-001", owner: "owner", role: "orchestrator", ttlSeconds: 60 });
  const prepared = await prepareClose({
    project: root,
    id: "WORK-001",
    claimId: orchestrator.claim_id,
    owner: "owner",
    auditReceipt: ".Nilo/runtime/audits/WORK-001/run-audit.json",
  });
  const proposal = prepared.path.slice(root.length + 1).replaceAll("\\", "/");
  const preview = await closeProject({ project: root, proposal });
  assert.equal(preview.applied, false);
  assert.equal(preview.valid, true, preview.errors.join("\n"));
  const result = await closeProject({ project: root, proposal, apply: true });
  assert.equal(result.applied, true, result.errors.join("\n"));
  assert.equal((await getWorkItem(root, "WORK-001")).item.status, "DONE");
  assert.match(await readFile(result.receipt, "utf8"), /"result": "DONE"/);
  assert.ok(audit.receipt.body_sha256);
});

test("RELATED-FOLLOW-UP exige destino y crea relacion bidireccional", async (t) => {
  const { root, cleanup } = await fixture("findings");
  t.after(cleanup);
  git(root, ["init"]);
  git(root, ["config", "user.email", "harness@example.invalid"]);
  git(root, ["config", "user.name", "Harness Test"]);
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "baseline"]);
  await add(root, "WORK-001", ["src/current/**"], "medium");
  await add(root, "WORK-002", ["src/follow-up/**"], "medium");
  const evidencePath = join(root, ".Nilo", "runtime", "evidence", "related.txt");
  await mkdir(join(root, ".Nilo", "runtime", "evidence"), { recursive: true });
  await writeFile(evidencePath, "reproduccion minima\n", "utf8");

  await assert.rejects(createFinding({
    project: root,
    id: "WORK-001",
    findingId: "FIND-000",
    classification: "RELATED-FOLLOW-UP",
    summary: "Hallazgo relacionado sin propietario",
    causality: "La dependencia compartida conecta ambos comportamientos",
    paths: ["src/shared.js"],
    evidence: [".Nilo/runtime/evidence/related.txt"],
  }), /target-id/);

  await createFinding({
    project: root,
    id: "WORK-001",
    findingId: "FIND-001",
    classification: "RELATED-FOLLOW-UP",
    summary: "Hallazgo relacionado con otra unit responsable",
    causality: "La dependencia compartida conecta ambos comportamientos",
    paths: ["src/shared.js"],
    evidence: [".Nilo/runtime/evidence/related.txt"],
    targetId: "WORK-002",
  });
  const report = await verifyFindings(root, "WORK-001");
  assert.equal(report.ok, true, report.errors.join("\n"));
  const source = (await getWorkItem(root, "WORK-001")).item;
  const target = (await getWorkItem(root, "WORK-002")).item;
  assert.deepEqual(source.relations[0], {
    type: "RELATED-FOLLOW-UP", direction: "outbound", work_item_id: "WORK-002", finding_id: "FIND-001",
  });
  assert.deepEqual(target.relations[0], {
    type: "RELATED-FOLLOW-UP", direction: "inbound", work_item_id: "WORK-001", finding_id: "FIND-001",
  });
  await alterarEvidenciaFijada(root, evidencePath, "evidencia relacionada cambió\n");
  const drifted = await verifyFindings(root, "WORK-001");
  assert.equal(drifted.ok, false);
  assert.match(drifted.errors.join("\n"), /evidencia ausente o modificada/);

  // La evidencia histórica cambió precisamente porque la unit responsable
  // terminó el trabajo. Con la relación intacta, eso deja trazabilidad como
  // warning; no mantiene en FAIL permanente a la unit fuente.
  await updateWorkItem(root, "WORK-002", { status: "DONE" });
  const completed = await verifyFindings(root, "WORK-001");
  assert.equal(completed.ok, true, completed.errors.join("\n"));
  assert.match(completed.warnings.join("\n"), /evidencia ausente o modificada/);
});

test("drift de UNRELATED-EVIDENCE se conserva como warning sin bloquear API ni validate", async (t) => {
  const { root, cleanup } = await fixture("unrelated-warning"); t.after(cleanup);
  git(root, ["init"]); git(root, ["config", "user.email", "harness@example.invalid"]); git(root, ["config", "user.name", "Harness Test"]);
  git(root, ["add", "."]); git(root, ["commit", "-m", "baseline"]);
  await add(root, "WORK-001", ["src/**"], "medium");
  await claimWorkItem({ project: root, id: "WORK-001", owner: "dev", role: "developer", ttlSeconds: 60 });
  const evidencePath = join(root, ".Nilo", "runtime", "evidence", "unrelated.txt");
  await mkdir(join(root, ".Nilo", "runtime", "evidence"), { recursive: true });
  await writeFile(evidencePath, "estado global observado\n", "utf8");
  await createFinding({ project: root, id: "WORK-001", findingId: "UNRELATED-001", classification: "UNRELATED-EVIDENCE",
    summary: "Evidencia global ajena al candidato actual", evidence: [".Nilo/runtime/evidence/unrelated.txt"] });
  await alterarEvidenciaFijada(root, evidencePath, "estado global cambió después\n");
  const report = await verifyFindings(root, "WORK-001");
  assert.equal(report.ok, true, report.errors.join("\n"));
  assert.equal(report.errors.length, 0);
  assert.match(report.warnings.join("\n"), /evidencia ausente o modificada/);
  await generateCurrent(root);
  const health = await validateProject(root);
  assert.equal(health.ok, true, health.errors.join("\n"));
  assert.match(health.warnings.join("\n"), /finding warning/);
});

test("auditor no puede declarar FAIL sin finding DIRECT-CANDIDATE", async (t) => {
  const { root, cleanup } = await fixture("audit-scope");
  t.after(cleanup);
  git(root, ["init"]);
  git(root, ["config", "user.email", "harness@example.invalid"]);
  git(root, ["config", "user.name", "Harness Test"]);
  const configPath = join(root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.quality.validations = [
    { id: "unit", category: "unit", scope: "src", command: "node --test" },
    { id: "integration", category: "integration", scope: "src", command: "node --test" },
    { id: "build", category: "build", scope: "src", command: "node --test" },
  ];
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "baseline"]);
  const base = git(root, ["rev-parse", "HEAD"]);
  await add(root, "WORK-001", ["src/**"], "high");
  const developer = await claimWorkItem({ project: root, id: "WORK-001", owner: "dev", role: "developer", ttlSeconds: 60 });
  await mkdir(join(root, "src"));
  await writeFile(join(root, "src", "feature.js"), "export const ready = true;\n", "utf8");
  git(root, ["add", "src/feature.js"]);
  git(root, ["commit", "-m", "candidate"]);
  await recordHistory({ project: root, id: "WORK-001", role: "developer", outcome: "COMPLETED", runId: "run-dev", agentId: "dev" });
  await releaseClaim({ project: root, id: "WORK-001", claimId: developer.claim_id, owner: "dev" });
  await buildQualityPlan({ project: root, id: "WORK-001", base });
  const failingAuditor = await claimWorkItem({ project: root, id: "WORK-001", owner: "audit", role: "auditor", ttlSeconds: 60 });
  await governedQualityRun({ project: root, qualityPlan: ".Nilo/runtime/quality/plans/WORK-001.json", role: "auditor", runId: "run-audit", executionRunner: FAILED_RUNNER, claimId: failingAuditor.claim_id, owner: "audit" });
  const unrelatedEvidence = join(root, ".Nilo", "runtime", "evidence", "unrelated.txt");
  await mkdir(join(root, ".Nilo", "runtime", "evidence"), { recursive: true });
  await writeFile(unrelatedEvidence, "salud global inicial\n", "utf8");
  await createFinding({ project: root, id: "WORK-001", findingId: "UNRELATED-001", classification: "UNRELATED-EVIDENCE",
    summary: "Observación global ajena al candidato auditado", evidence: [".Nilo/runtime/evidence/unrelated.txt"] });
  await alterarEvidenciaFijada(root, unrelatedEvidence, "salud global posterior\n");
  await assert.rejects(createAuditReceipt({
    project: root,
    id: "WORK-001",
    auditorAgent: "audit",
    verdict: "FAIL",
    runId: "run-audit",
    qualityPlan: ".Nilo/runtime/quality/plans/WORK-001.json",
  }), /DIRECT-CANDIDATE/);
  const directEvidence = join(root, ".Nilo", "runtime", "evidence", "direct.txt");
  await mkdir(join(root, ".Nilo", "runtime", "evidence"), { recursive: true });
  await writeFile(directEvidence, "reproduccion directa\n", "utf8");
  await createFinding({
    project: root,
    id: "WORK-001",
    findingId: "FIND-001",
    classification: "DIRECT-CANDIDATE",
    summary: "Regresion causada directamente por el candidato",
    causality: "El cambio candidato introduce la regresion reproducida",
    paths: ["src/feature.js"],
    evidence: [".Nilo/runtime/evidence/direct.txt"],
  });
  const audit = await createAuditReceipt({
    project: root,
    id: "WORK-001",
    auditorAgent: "audit",
    verdict: "FAIL",
    runId: "run-audit",
    qualityPlan: ".Nilo/runtime/quality/plans/WORK-001.json",
  });
  assert.equal(audit.receipt.body.verdict, "FAIL");
  assert.match(audit.receipt.body.finding_warnings.join("\n"), /evidencia ausente o modificada/);
  const verifiedAudit = await verifyAuditReceipt(root, audit.path.slice(root.length + 1).replaceAll("\\", "/"), { id: "WORK-001" });
  assert.equal(verifiedAudit.ok, true, verifiedAudit.errors.join("\n"));
  assert.match(verifiedAudit.warnings.join("\n"), /evidencia ausente o modificada/);
});

test("finding DIRECT conserva body histórico y sólo OPEN->RESOLVED con retest auditor exacto", async (t) => {
  const { root, cleanup } = await fixture("finding-lifecycle"); t.after(cleanup);
  git(root, ["init"]); git(root, ["config", "user.email", "harness@example.invalid"]); git(root, ["config", "user.name", "Harness Test"]);
  const configPath = join(root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.quality.validations = [
    { id: "unit", category: "unit", scope: "src", command: "node --test" },
    { id: "integration", category: "integration", scope: "src", command: "node --test" },
    { id: "build", category: "build", scope: "src", command: "node --test" },
  ];
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  git(root, ["add", "."]); git(root, ["commit", "-m", "baseline"]);
  const base = git(root, ["rev-parse", "HEAD"]);
  await add(root, "WORK-001", ["src/**"], "high");
  const developerA = await claimWorkItem({ project: root, id: "WORK-001", owner: "dev-a", role: "developer", ttlSeconds: 60 });
  await mkdir(join(root, "src")); await writeFile(join(root, "src", "feature.js"), "export const safe = false;\n");
  await recordHistory({ project: root, id: "WORK-001", role: "developer", outcome: "COMPLETED", runId: "dev-a", agentId: "dev-a" });
  await releaseClaim({ project: root, id: "WORK-001", claimId: developerA.claim_id, owner: "dev-a" });
  git(root, ["add", "."]); git(root, ["commit", "-m", "candidate vulnerable"]);
  await buildQualityPlan({ project: root, id: "WORK-001", base });
  const auditorA = await claimWorkItem({ project: root, id: "WORK-001", owner: "audit-a", role: "auditor", ttlSeconds: 60 });
  await governedQualityRun({ project: root, qualityPlan: ".Nilo/runtime/quality/plans/WORK-001.json", role: "auditor", runId: "audit-a", executionRunner: FAILED_RUNNER, claimId: auditorA.claim_id, owner: "audit-a" });
  await mkdir(join(root, ".Nilo", "runtime", "evidence"), { recursive: true });
  const historicalPath = join(root, ".Nilo", "runtime", "evidence", "reproduction.txt");
  await writeFile(historicalPath, "reproducción directa\n");
  const created = await createFinding({ project: root, id: "WORK-001", findingId: "DIRECT-001",
    classification: "DIRECT-CANDIDATE", summary: "La implementación conserva una regresión directa",
    causality: "El candidato devuelve un resultado inseguro reproducible", paths: ["src/feature.js"],
    evidence: [".Nilo/runtime/evidence/reproduction.txt"] });
  const originalBodyHash = created.finding.body_sha256;
  assert.equal((await verifyFindings(root, "WORK-001")).ok, false);
  const failed = await createAuditReceipt({ project: root, id: "WORK-001", auditorAgent: "audit-a", verdict: "FAIL",
    runId: "audit-a", qualityPlan: ".Nilo/runtime/quality/plans/WORK-001.json" });
  assert.equal(failed.receipt.body.verdict, "FAIL");
  await releaseClaim({ project: root, id: "WORK-001", claimId: auditorA.claim_id, owner: "audit-a" });

  const developerB = await claimWorkItem({ project: root, id: "WORK-001", owner: "dev-b", role: "developer", ttlSeconds: 60 });
  await writeFile(join(root, "src", "feature.js"), "export const safe = true;\n");
  await recordHistory({ project: root, id: "WORK-001", role: "developer", outcome: "COMPLETED", runId: "dev-b", agentId: "dev-b" });
  await releaseClaim({ project: root, id: "WORK-001", claimId: developerB.claim_id, owner: "dev-b" });
  git(root, ["add", "."]); git(root, ["commit", "-m", "fix direct finding"]);
  await buildQualityPlan({ project: root, id: "WORK-001", base });
  const auditorB = await claimWorkItem({ project: root, id: "WORK-001", owner: "audit-b", role: "auditor", ttlSeconds: 60 });
  const run = await governedQualityRun({ project: root, qualityPlan: ".Nilo/runtime/quality/plans/WORK-001.json",
    role: "auditor", runId: "audit-b", claimId: auditorB.claim_id, owner: "audit-b" });
  const resolutionPath = join(root, ".Nilo", "runtime", "evidence", "retest.txt");
  await writeFile(resolutionPath, "retest exacto PASS\n");
  const resolved = await resolveFinding({ project: root, id: "WORK-001", findingId: "DIRECT-001",
    claimId: auditorB.claim_id, owner: "audit-b", qualityPlan: ".Nilo/runtime/quality/plans/WORK-001.json",
    qualityRun: run.path, evidence: [".Nilo/runtime/evidence/retest.txt"] });
  assert.equal(resolved.finding.body_sha256, originalBodyHash);
  assert.equal(resolved.finding.lifecycle.status, "RESOLVED");
  // quality:plan regenera el plan de la unit en la misma ruta: la resolución se
  // verifica con el plan que fijó, no con el que haya ahora (#63).
  const planPath = join(root, ".Nilo", "runtime", "quality", "plans", "WORK-001.json");
  const fixedPlan = await readFile(planPath);
  await writeFile(planPath, JSON.stringify({ ...JSON.parse(fixedPlan), generated_at: "regenerado" }), "utf8");
  const replanned = await verifyFindings(root, "WORK-001");
  assert.equal(replanned.ok, true, replanned.errors.join("\n"));
  assert.match(replanned.warnings.join("\n"), /plan del retest .*se verificó con su copia/);
  await writeFile(planPath, fixedPlan);
  await assert.rejects(resolveFinding({ project: root, id: "WORK-001", findingId: "DIRECT-001",
    claimId: auditorB.claim_id, owner: "audit-b", qualityPlan: ".Nilo/runtime/quality/plans/WORK-001.json",
    qualityRun: run.path, evidence: [".Nilo/runtime/evidence/retest.txt"] }), /OPEN -> RESOLVED/);
  await alterarEvidenciaFijada(root, historicalPath, "evidencia histórica preservada pero con drift\n");
  const verified = await verifyFindings(root, "WORK-001");
  assert.equal(verified.ok, true, verified.errors.join("\n"));
  assert.match(verified.warnings.join("\n"), /evidencia ausente o modificada/);
  const passed = await createAuditReceipt({ project: root, id: "WORK-001", auditorAgent: "audit-b", verdict: "PASS",
    runId: "audit-b", qualityPlan: ".Nilo/runtime/quality/plans/WORK-001.json" });
  await releaseClaim({ project: root, id: "WORK-001", claimId: auditorB.claim_id, owner: "audit-b" });
  const orchestrator = await claimWorkItem({ project: root, id: "WORK-001", owner: "owner", role: "orchestrator", ttlSeconds: 60 });
  const prepared = await prepareClose({ project: root, id: "WORK-001", claimId: orchestrator.claim_id, owner: "owner",
    auditReceipt: passed.path.slice(root.length + 1).replaceAll("\\", "/") });
  assert.equal(prepared.proposal.body.finding_warnings.length > 0, true);
  await alterarEvidenciaFijada(root, resolutionPath, "retest alterado\n");
  const drifted = await verifyFindings(root, "WORK-001");
  assert.equal(drifted.ok, false);
  assert.match(drifted.errors.join("\n"), /evidencia de resolución/);
});

test("un DIRECT sólo deja de bloquear con limitación aceptada, evidenciada y aplicada explícitamente", async (t) => {
  const { root, cleanup } = await fixture("accepted-limitation"); t.after(cleanup);
  git(root, ["init"]); git(root, ["config", "user.email", "harness@example.invalid"]); git(root, ["config", "user.name", "Harness Test"]);
  git(root, ["add", "."]); git(root, ["commit", "-m", "baseline"]);
  await add(root, "WORK-001", ["src/**"], "medium");
  await mkdir(join(root, ".Nilo", "runtime", "evidence"), { recursive: true });
  await writeFile(join(root, ".Nilo", "runtime", "evidence", "finding.txt"), "hallazgo reproducible\n");
  await writeFile(join(root, ".Nilo", "runtime", "evidence", "acceptance.txt"), "decisión explícita del propietario\n");
  await createFinding({ project: root, id: "WORK-001", findingId: "DIRECT-001", classification: "DIRECT-CANDIDATE",
    summary: "Hallazgo directo que no se corregirá en este ciclo", causality: "La corrección excede el alcance aprobado de este ciclo",
    paths: ["src/feature.js"], evidence: [".Nilo/runtime/evidence/finding.txt"] });
  assert.equal((await verifyFindings(root, "WORK-001")).ok, false);
  assert.match((await validateProject(root)).errors.join("\n"), /DIRECT-CANDIDATE permanece OPEN/);
  await assert.rejects(acceptFindingLimitation({ project: root, id: "WORK-001", findingId: "DIRECT-001", approvedBy: "owner",
    reason: "Limitación aceptada por prioridad explícita del propietario", evidence: [".Nilo/runtime/evidence/acceptance.txt"] }), /requiere --apply/);
  const accepted = await acceptFindingLimitation({ project: root, id: "WORK-001", findingId: "DIRECT-001", approvedBy: "owner",
    reason: "Limitación aceptada por prioridad explícita del propietario", evidence: [".Nilo/runtime/evidence/acceptance.txt"], apply: true });
  assert.equal(accepted.finding.lifecycle.status, "ACCEPTED_LIMITATION");
  assert.equal((await verifyFindings(root, "WORK-001")).ok, true);
  assert.equal((await validateProject(root)).ok, true);
  await alterarEvidenciaFijada(root, join(root, ".Nilo", "runtime", "evidence", "acceptance.txt"), "evidencia alterada\n");
  const drifted = await verifyFindings(root, "WORK-001");
  assert.equal(drifted.ok, false);
  assert.match(drifted.errors.join("\n"), /evidencia de aceptación ausente o modificada/);
});

test("fallo de salud global ajeno no bloquea el cierre candidato", async (t) => {
  const { root, cleanup } = await fixture("global-health");
  t.after(cleanup);
  git(root, ["init"]);
  git(root, ["config", "user.email", "harness@example.invalid"]);
  git(root, ["config", "user.name", "Harness Test"]);
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "baseline"]);
  await add(root, "WORK-001", ["src/**"], "medium");
  const developer = await claimWorkItem({ project: root, id: "WORK-001", owner: "dev", role: "developer", ttlSeconds: 60 });
  await mkdir(join(root, "src"));
  await writeFile(join(root, "src", "feature.js"), "export const ready = true;\n", "utf8");
  git(root, ["add", "src/feature.js"]);
  git(root, ["commit", "-m", "candidate"]);
  await recordHistory({ project: root, id: "WORK-001", role: "developer", outcome: "COMPLETED", runId: "run-dev", agentId: "dev" });
  await releaseClaim({ project: root, id: "WORK-001", claimId: developer.claim_id, owner: "dev" });
  await writeFile(join(root, ".Nilo", "HANDOFF.md"), "salud global rota\n", "utf8");
  const health = await validateProject(root);
  assert.equal(health.ok, false);
  assert.equal(health.scope, "GLOBAL_HEALTH");
  assert.equal(health.candidate_effect, "none");
  const orchestrator = await claimWorkItem({ project: root, id: "WORK-001", owner: "owner", role: "orchestrator", ttlSeconds: 60 });
  const prepared = await prepareClose({ project: root, id: "WORK-001", claimId: orchestrator.claim_id, owner: "owner" });
  const proposal = prepared.path.slice(root.length + 1).replaceAll("\\", "/");
  const result = await closeProject({ project: root, proposal, apply: true });
  assert.equal(result.applied, true, result.errors.join("\n"));
});

// Nada completaba las delegaciones: tras DONE seguían DISPATCHED. Cerrar la unit
// es el primer momento en que ninguna ronda posterior puede necesitarlas.
test("close --apply completa las delegaciones de la unit y deja las de otro contexto", async (t) => {
  const { root, cleanup } = await fixture("cierre-delegaciones");
  t.after(cleanup);
  git(root, ["init"]);
  git(root, ["config", "user.email", "harness@example.invalid"]);
  git(root, ["config", "user.name", "Harness Test"]);
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "baseline"]);
  await add(root, "WORK-001", ["src/**"], "medium");
  await startAgentSession({ project: root, provider: "codex", sessionId: "cierre-session", supportsSubagents: true });
  const delegar = (extra) => createDelegation({ project: root, sessionId: "cierre-session", mode: "sequential",
    skillDecision: { mode: "none", reason: "Sin capacidad adicional." }, ...extra });
  const developerDelegation = await delegar({ id: "WORK-001", role: "developer", agentId: "dev", objective: "Implementar la unidad WORK-001" });
  const auditorDelegation = await delegar({ id: "WORK-001", role: "auditor", agentId: "aud", objective: "Auditar la unidad WORK-001" });
  await startAgentSession({ project: root, provider: "codex", sessionId: "cierre-planning", supportsSubagents: true, planningContext: "INIT-OTRA" });
  const plannerDelegation = await createDelegation({ project: root, sessionId: "cierre-planning", planningContext: "INIT-OTRA", role: "planner",
    agentId: "plan", mode: "sequential", objective: "Planificar otra iniciativa", skillDecision: { mode: "none", reason: "Sin capacidad adicional." } });

  const developer = await claimWorkItem({ project: root, id: "WORK-001", owner: "dev", role: "developer", ttlSeconds: 60 });
  await mkdir(join(root, "src"));
  await writeFile(join(root, "src", "feature.js"), "export const ready = true;\n", "utf8");
  git(root, ["add", "src/feature.js"]);
  git(root, ["commit", "-m", "candidate"]);
  await recordHistory({ project: root, id: "WORK-001", role: "developer", outcome: "COMPLETED", runId: "run-dev", agentId: "dev" });
  await releaseClaim({ project: root, id: "WORK-001", claimId: developer.claim_id, owner: "dev" });
  const orchestrator = await claimWorkItem({ project: root, id: "WORK-001", owner: "owner", role: "orchestrator", ttlSeconds: 60 });
  const prepared = await prepareClose({ project: root, id: "WORK-001", claimId: orchestrator.claim_id, owner: "owner" });
  const proposal = prepared.path.slice(root.length + 1).replaceAll("\\", "/");

  const before = new Map((await listDelegations(root)).map((entry) => [entry.delegation_id, entry.status]));
  assert.deepEqual([developerDelegation, auditorDelegation, plannerDelegation].map((entry) => before.get(entry.delegation_id)), ["DISPATCHED", "DISPATCHED", "DISPATCHED"]);
  await closeProject({ project: root, proposal });
  assert.ok([...(await listDelegations(root))].every((entry) => entry.status === "DISPATCHED"), "la vista previa no cierra nada");

  const result = await closeProject({ project: root, proposal, apply: true });
  assert.equal(result.applied, true, result.errors.join("\n"));
  const after = new Map((await listDelegations(root)).map((entry) => [entry.delegation_id, entry]));
  for (const delegation of [developerDelegation, auditorDelegation]) {
    assert.equal(after.get(delegation.delegation_id).status, "COMPLETED");
    assert.deepEqual(after.get(delegation.delegation_id).evidence, [proposal]);
  }
  assert.equal(after.get(plannerDelegation.delegation_id).status, "DISPATCHED");
});

// Un fichero sin commitear que la unit nunca prometió tocar no es trabajo suyo.
// Bloquear el cierre por él dejaba la unit sin ruta a DONE por algo que nadie de
// la unit hizo, que es la misma clase de candado circular que ya se evitó en
// validate --scope integrity.
test("lo sucio fuera del write-set avisa; lo sucio dentro sigue bloqueando", async (t) => {
  const { root, cleanup } = await fixture("cierre-arbol-sucio");
  t.after(cleanup);
  git(root, ["init"]);
  git(root, ["config", "user.email", "harness@example.invalid"]);
  git(root, ["config", "user.name", "Harness Test"]);
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "baseline"]);
  await add(root, "WORK-001", ["src/**"], "medium");
  const developer = await claimWorkItem({ project: root, id: "WORK-001", owner: "dev", role: "developer", ttlSeconds: 60 });
  await mkdir(join(root, "src"));
  await writeFile(join(root, "src", "feature.js"), "export const ready = true;\n", "utf8");
  git(root, ["add", "src/feature.js"]);
  git(root, ["commit", "-m", "candidate"]);
  await recordHistory({ project: root, id: "WORK-001", role: "developer", outcome: "COMPLETED", runId: "run-dev", agentId: "dev" });
  await releaseClaim({ project: root, id: "WORK-001", claimId: developer.claim_id, owner: "dev" });

  // Una nota del propietario y la salida de otra herramienta: fuera del write-set.
  await writeFile(join(root, "notas-del-propietario.md"), "recordatorio\n", "utf8");
  await mkdir(join(root, "scripts"), { recursive: true });
  await writeFile(join(root, "scripts", "deploy.sh"), "#!/bin/sh\n", "utf8");

  const orchestrator = await claimWorkItem({ project: root, id: "WORK-001", owner: "owner", role: "orchestrator", ttlSeconds: 60 });
  const prepared = await prepareClose({ project: root, id: "WORK-001", claimId: orchestrator.claim_id, owner: "owner" });
  const proposal = prepared.path.slice(root.length + 1).replaceAll("\\", "/");
  const preview = await closeProject({ project: root, proposal });
  assert.equal(preview.valid, true, preview.errors.join("\n"));
  // No se esconde: queda dicho en el recibo.
  assert.match(preview.warnings.join("\n"), /fuera del write-set de WORK-001/);
  assert.match(preview.warnings.join("\n"), /notas-del-propietario\.md/);

  // Lo que la unit sí prometió tocar tiene que estar commiteado: sin eso el
  // recibo apuntaría a un candidato que no existe en ningún commit.
  await writeFile(join(root, "src", "a-medias.js"), "export const parcial = true;\n", "utf8");
  const bloqueado = await closeProject({ project: root, proposal });
  assert.equal(bloqueado.valid, false);
  assert.match(bloqueado.errors.join("\n"), /dentro del write-set: src\/a-medias\.js/);
});

test("security-adversary sólo reclama discovery L5 pasivo y read-only", async (t) => {
  const { root, cleanup } = await fixture("security-passive");
  t.after(cleanup);
  await assert.rejects(addAuthorizedWorkItem({ placed: true,
    project: root,
    id: "SEC-001",
    goal: "Ejecutar exploracion adversarial controlada",
    risk: "l5",
    tests: ["node --test"],
  }), /superficie|rollback|safe_test/);
  await add(root, "WORK-001", [], "medium");
  await assert.rejects(claimWorkItem({
    project: root, id: "WORK-001", owner: "red-01", role: "security-adversary", ttlSeconds: 60,
  }), /no puede reclamar/);
  await addAuthorizedWorkItem({ placed: true,
    project: root,
    id: "SEC-001",
    goal: "Ejecutar exploracion adversarial controlada",
    risk: "l5",
    readSet: ["src/auth/**"],
    writeSet: [],
    acceptance: ["Hallazgos reproducibles sin alterar producto"],
    tests: ["node --test"],
    securityMode: "passive",
    securityPhase: "discovery",
    securitySurfaces: ["authentication", "tenant-isolation"],
    rollback: "No hay mutacion; retirar evidencia temporal local",
    safeTest: "node --test",
  });
  const claim = await claimWorkItem({ project: root, id: "SEC-001", owner: "red-01", role: "security-adversary", ttlSeconds: 60 });
  assert.equal(claim.security.mode, "passive");
  assert.deepEqual(claim.write_set, []);
  await recordHistory({ project: root, id: "SEC-001", role: "security-adversary", outcome: "COMPLETED", runId: "run-red", agentId: "red-01" });
  // Sin write_set no hay candidato: el descubrimiento vuelve al orchestrator, no a una auditoría imposible (#62).
  assert.equal((await getWorkItem(root, "SEC-001")).item.status, "AWAITING_ORCHESTRATOR");
});

test("prueba activa L5 exige autorizacion explicita vigente", async (t) => {
  const { root, cleanup } = await fixture("security-active");
  t.after(cleanup);
  await addAuthorizedWorkItem({ placed: true,
    project: root,
    id: "SEC-001",
    goal: "Validar webhook en entorno local autorizado",
    risk: "l5",
    readSet: ["src/webhooks/**"],
    writeSet: [],
    acceptance: ["Prueba segura queda documentada"],
    tests: ["node test/security-webhook.test.mjs"],
    securityMode: "active",
    securityPhase: "discovery",
    securitySurfaces: ["webhooks"],
    rollback: "Detener fixture local y eliminar datos sinteticos",
    safeTest: "node test/security-webhook.test.mjs",
  });
  await assert.rejects(claimWorkItem({
    project: root, id: "SEC-001", owner: "red-01", role: "security-adversary", ttlSeconds: 60,
  }), /security-authorization/);
  // H5 (8.0.0): la prueba activa actúa sobre un entorno: la autoriza el Human-Gate de su initiative, por adelantado.
  const autorizacion = { project: root, id: "SEC-001", authorizedBy: "owner-01", objective: "Validar el aislamiento del webhook con datos sinteticos",
    environment: "local-fixture", targets: ["http://127.0.0.1:4010/webhook"], rollback: "Detener fixture local y eliminar datos sinteticos",
    expiresAt: new Date(Date.now() + 60_000).toISOString() };
  await assert.rejects(createSecurityAuthorization(autorizacion), /HUMAN-GATE-AUTHORIZATION-PENDING: SEC-001/);
  await authorizeInHumanGate(root, "SEC-001");
  assert.ok((await createSecurityAuthorization(autorizacion)).receipt.body.human_gate.question_id);
  const authorization = await createSecurityAuthorization({
    project: root,
    id: "SEC-001",
    authorizedBy: "owner-01",
    objective: "Validar el aislamiento del webhook con datos sinteticos",
    environment: "local-fixture",
    targets: ["http://127.0.0.1:4010/webhook"],
    rollback: "Detener fixture local y eliminar datos sinteticos",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  const verified = await verifySecurityAuthorization(root, authorization.path, { id: "SEC-001" });
  assert.equal(verified.ok, true, verified.errors.join("\n"));
  const claim = await claimWorkItem({
    project: root,
    id: "SEC-001",
    owner: "red-01",
    role: "security-adversary",
    ttlSeconds: 60,
    securityAuthorization: authorization.path,
  });
  assert.equal(claim.security.mode, "active");
  assert.equal(claim.security.authorization.path, authorization.path);
});

test("security-adversary sólo enlaza RELATED-FOLLOW-UP hacia otra unit L5", async (t) => {
  const { root, cleanup } = await fixture("security-follow-up");
  t.after(cleanup);
  git(root, ["init"]);
  git(root, ["config", "user.email", "harness@example.invalid"]);
  git(root, ["config", "user.name", "Harness Test"]);
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "baseline"]);
  const securityOptions = {
    project: root,
    risk: "l5",
    readSet: ["src/**"],
    writeSet: [],
    acceptance: ["Hallazgo seguro documentado"],
    tests: ["node --test"],
    securityMode: "passive",
    securityPhase: "discovery",
    securitySurfaces: ["idor"],
    rollback: "No hay mutacion; retirar evidencia temporal local",
    safeTest: "node --test",
  };
  await addAuthorizedWorkItem({ placed: true, ...securityOptions, id: "SEC-001", goal: "Explorar aislamiento de recursos entre tenants" });
  await add(root, "WORK-002", ["src/fix/**"], "medium");
  await addAuthorizedWorkItem({ placed: true, ...securityOptions, id: "SEC-002", goal: "Corregir hallazgo adversarial de aislamiento" });
  await claimWorkItem({ project: root, id: "SEC-001", owner: "red-01", role: "security-adversary", ttlSeconds: 60 });
  await mkdir(join(root, ".Nilo", "runtime", "evidence"), { recursive: true });
  await writeFile(join(root, ".Nilo", "runtime", "evidence", "idor.txt"), "reproduccion segura\n", "utf8");
  const finding = {
    project: root,
    id: "SEC-001",
    findingId: "FIND-001",
    classification: "RELATED-FOLLOW-UP",
    summary: "Aislamiento insuficiente requiere correccion separada",
    causality: "La consulta compartida no limita el tenant propietario",
    paths: ["src/tenant/query.js"],
    evidence: [".Nilo/runtime/evidence/idor.txt"],
  };
  await assert.rejects(createFinding({ ...finding, targetId: "WORK-002" }), /follow-ups L5/);
  await createFinding({ ...finding, targetId: "SEC-002" });
  assert.equal((await verifyFindings(root, "SEC-001")).ok, true);
});

test("mitigation L5 pasa developer, auditor y mismo retest seguro", async (t) => {
  const { root, cleanup } = await fixture("security-retest");
  t.after(cleanup);
  git(root, ["init"]);
  git(root, ["config", "user.email", "harness@example.invalid"]);
  git(root, ["config", "user.name", "Harness Test"]);
  const configPath = join(root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.quality.validations = [
    { id: "unit", category: "unit", scope: "src", command: "node --test" },
    { id: "integration", category: "integration", scope: "src", command: "node --test" },
    { id: "security", category: "security", scope: "src", command: "node --test" },
    { id: "build", category: "build", scope: "src", command: "node --test" },
    { id: "e2e", category: "e2e", scope: "src", command: "node --test" },
  ];
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "baseline"]);
  const base = git(root, ["rev-parse", "HEAD"]);
  await addAuthorizedWorkItem({ placed: true,
    project: root,
    id: "SEC-001",
    goal: "Corregir y recertificar aislamiento entre tenants",
    risk: "l5",
    readSet: ["src/**"],
    writeSet: ["src/auth/**"],
    acceptance: ["El aislamiento queda certificado"],
    tests: ["node --test"],
    securityMode: "active",
    securityPhase: "mitigation-retest",
    securitySurfaces: ["tenant-isolation"],
    rollback: "Revertir el commit candidato y restaurar fixture local",
    safeTest: "node --test",
    assignedRole: "developer",
  });
  const developer = await claimWorkItem({ project: root, id: "SEC-001", owner: "dev", role: "developer", ttlSeconds: 60 });
  await mkdir(join(root, "src", "auth"), { recursive: true });
  await writeFile(join(root, "src", "auth", "tenant.js"), "export const isolated = true;\n", "utf8");
  git(root, ["add", "src/auth/tenant.js"]);
  git(root, ["commit", "-m", "fix: tenant isolation"]);
  await recordHistory({ project: root, id: "SEC-001", role: "developer", outcome: "COMPLETED", runId: "run-dev", agentId: "dev" });
  await releaseClaim({ project: root, id: "SEC-001", claimId: developer.claim_id, owner: "dev" });
  await buildQualityPlan({ project: root, id: "SEC-001", base });
  const auditor = await claimWorkItem({ project: root, id: "SEC-001", owner: "audit", role: "auditor", ttlSeconds: 60 });
  await governedQualityRun({ project: root, qualityPlan: ".Nilo/runtime/quality/plans/SEC-001.json", role: "auditor", runId: "run-audit", claimId: auditor.claim_id, owner: "audit" });
  await createAuditReceipt({
    project: root,
    id: "SEC-001",
    auditorAgent: "audit",
    verdict: "PASS",
    runId: "run-audit",
    qualityPlan: ".Nilo/runtime/quality/plans/SEC-001.json",
  });
  await releaseClaim({ project: root, id: "SEC-001", claimId: auditor.claim_id, owner: "audit" });
  assert.equal((await getWorkItem(root, "SEC-001")).item.status, "AWAITING_SECURITY_RETEST");
  await createSecurityAuthorization({ project: root, id: "SEC-001", authorizedBy: "owner-01", objective: "Repetir exactamente la prueba segura certificada",
    environment: "local-fixture", targets: ["tenant-fixture"], rollback: "Revertir el commit candidato y restaurar fixture local",
    expiresAt: new Date(Date.now() + 60_000).toISOString() }).catch(() => null);
  await authorizeInHumanGate(root, "SEC-001");
  const authorization = await createSecurityAuthorization({
    project: root,
    id: "SEC-001",
    authorizedBy: "owner-01",
    objective: "Repetir exactamente la prueba segura certificada",
    environment: "local-fixture",
    targets: ["tenant-fixture"],
    rollback: "Revertir el commit candidato y restaurar fixture local",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  const red = await claimWorkItem({
    project: root,
    id: "SEC-001",
    owner: "red-01",
    role: "security-adversary",
    ttlSeconds: 60,
    securityAuthorization: authorization.path,
  });
  assert.equal(red.security.safe_test, "node --test");
  await recordHistory({ project: root, id: "SEC-001", role: "security-adversary", outcome: "COMPLETED", runId: "run-red", agentId: "red-01" });
  assert.equal((await getWorkItem(root, "SEC-001")).item.status, "AWAITING_ORCHESTRATOR");
});
