import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { buildInstallPlan, applyInstallPlan } from "#install/install";
import { addWorkItem, getWorkItem, updateWorkItem } from "#work/work-items";
import { claimWorkItem, listClaims, recoverClaims, releaseClaim } from "#work/claims";
import { generateCurrent, renderCurrentHandoff, writeHandoff } from "#work/handoff";
import { recordHistory } from "#work/history";
import { validateProject } from "#validation/validate";
import { execFileSync } from "node:child_process";
import { createDelegation, startAgentSession } from "./support/simulated-delegation.mjs";
import { listDelegations } from "#agents/delegation-store";
import { acceptFindingLimitation, createFinding, resolveFinding, verifyFindings } from "#governance/findings";
import { ACTIVE_TEST_QUESTION } from "#governance/security";
import { DENY, answerQuestions, pendingQuestions, readHumanGate } from "#work/human-gate";
import { addAuthorizedWorkItem, authorizeInHumanGate } from "./support/planning.mjs";
import { alterarEvidenciaFijada } from "./support/findings.mjs";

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
  assert.equal(report.counts.documents, undefined, "la instalación ya no siembra documentos (F2, 18.0.0)");
  assert.deepEqual(report.warnings, [], "un proyecto recién creado no nace con reparaciones pendientes (VD1, 1.7.4)");
  const shown = execFileSync(process.execPath, [fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url)), "validate", "--project", root], { encoding: "utf8", env: { ...process.env, NILO_AGENT: "1" } });
  assert.match(shown, /^PASS GLOBAL_HEALTH candidate_effect=none: 0 work-items\s*$/);
});

test("varias units activas a la vez son un proyecto válido; una unit actual que no corresponde, no (VD1, 1.7.4)", async (t) => {
  const { root, cleanup } = await fixture("activas");
  t.after(cleanup);
  for (const [id, path] of [["WORK-001", "src/a/**"], ["WORK-002", "src/b/**"], ["WORK-003", "src/c/**"]]) {
    await add(root, id, [path]);
    await claimWorkItem({ project: root, id, owner: `dev-${id}`, role: "developer", ttlSeconds: 60 });
  }
  await generateCurrent(root);
  for (const scope of ["global-health", "integrity"]) {
    const report = await validateProject(root, { scope });
    assert.deepEqual([report.ok, report.errors], [true, []], scope);
    assert.doesNotMatch(report.warnings.join("\n"), /activ/, scope);
  }
  const path = join(root, ".Nilo", "CURRENT.json");
  await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, "utf8")), work_item_id: "WORK-999" }));
  assert.match((await validateProject(root)).errors.join("\n"), /current-work-item: WORK-999/);
});

// C3 (15.0.0): HANDOFF.md es bajo demanda; cada comando deja al día sólo CURRENT.json.
test("work-item actualiza current, y el handoff se calcula o se escribe sólo al pedirlo", async (t) => {
  const { root, cleanup } = await fixture("handoff");
  t.after(cleanup);
  await add(root, "WORK-001", ["src/feature/**"]);
  const current = JSON.parse(await readFile(join(root, ".Nilo", "CURRENT.json"), "utf8"));
  assert.equal(current.work_item_id, "WORK-001");
  await assert.rejects(readFile(join(root, ".Nilo", "HANDOFF.md"), "utf8"), { code: "ENOENT" }, "ningún comando lo escribe");
  const live = await renderCurrentHandoff(root);
  assert.equal((await writeHandoff(root)).handoff, live);
  const handoff = await readFile(join(root, ".Nilo", "HANDOFF.md"), "utf8");
  assert.equal(handoff, live);
  assert.match(handoff, /WORK-ITEM: WORK-001/);
  assert.match(handoff, /`src\/feature\/\*\*`/);
  const report = await validateProject(root);
  assert.equal(report.ok, true, report.errors.join("\n"));
});

test("una unit lee y escribe dentro de la instalación: fuera de ella no se admite ni leer ni escribir (U1, 16.0.0)", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-installation-scope-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const project = join(parent, "service-a");
  await mkdir(project);
  await mkdir(join(parent, "auth-service"));
  await applyInstallPlan(await buildInstallPlan({ project, name: "Service A" }));
  await addAuthorizedWorkItem({ placed: true, project, id: "SERVICE-A-OWN", goal: "Agregar un permiso central sin duplicar autoridad local",
    risk: "high", readSet: ["src/**"], writeSet: ["src/permissions.py"], acceptance: ["El permiso existe"], tests: ["npm test"] });
  await assert.rejects(() => addAuthorizedWorkItem({ placed: true, project, id: "SERVICE-A-WRITES-SIBLING",
    goal: "Escribir la migración en el repo del servicio hermano", readSet: ["src/**"],
    writeSet: ["../auth-service/db/migrations/099_service_permission.sql"] }), /WRITE-OUTSIDE-PROJECT/);
  await assert.rejects(() => addAuthorizedWorkItem({ placed: true, project, id: "SERVICE-A-READS-SIBLING",
    goal: "Leer el servicio hermano de fuera de la instalación", readSet: ["../auth-service/routes/permissions.py"],
    writeSet: ["src/permissions.py"] }), /work-item.read_set sale de la instalación/);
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
    /RESERVATION-CONFLICT: el write-set de WORK-002 pisa la reserva viva de WORK-001 \(developer-a, developer\)/,
  );
  const third = await claimWorkItem({ project: root, id: "WORK-003", owner: "developer-c", role: "developer", ttlSeconds: 60 });
  assert.ok(first.claim_id);
  assert.ok(third.claim_id);
});

test("release exige ownership exacto", async (t) => {
  const { root, cleanup } = await fixture("ownership");
  t.after(cleanup);
  await add(root, "WORK-001", ["src/**"]);
  const claim = await claimWorkItem({ project: root, id: "WORK-001", owner: "developer", role: "developer", ttlSeconds: 60 });
  await assert.rejects(
    releaseClaim({ project: root, id: "WORK-001", claimId: claim.claim_id, owner: "intruder" }),
    /no pertenece/,
  );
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
  assert.deepEqual((await recoverClaims(root)).map((claim) => [claim.unit, claim.owner]), [["WORK-001", "dev-a"]]);
  assert.deepEqual(await listClaims(root), []);
  assert.equal((await getWorkItem(root, "WORK-001")).item.status, "READY");
  const second = await claimWorkItem({ project: root, id: "WORK-001", owner: "dev-b", role: "developer", ttlSeconds: 60 });
  assert.notEqual(second.claim_id, first.claim_id);
  assert.equal(second.previous_status, "READY");
});

test("workflow high risk exige auditor y su PASS lleva la unit a DONE", async (t) => {
  const { root, cleanup } = await fixture("workflow");
  t.after(cleanup);
  await add(root, "WORK-001", ["src/**"], "high");
  const developer = await claimWorkItem({ project: root, id: "WORK-001", owner: "dev", role: "developer", ttlSeconds: 60 });
  await recordHistory({ project: root, id: "WORK-001", role: "developer", outcome: "COMPLETED", runId: "run-dev", agentId: "dev", evidence: ["npm test PASS"] });
  assert.equal((await getWorkItem(root, "WORK-001")).item.status, "AWAITING_AUDIT");
  await releaseClaim({ project: root, id: "WORK-001", claimId: developer.claim_id, owner: "dev" });
  const auditor = await claimWorkItem({ project: root, id: "WORK-001", owner: "audit", role: "auditor", ttlSeconds: 60 });
  await recordHistory({ project: root, id: "WORK-001", role: "auditor", outcome: "PASS", runId: "run-audit", agentId: "audit", evidence: ["regression PASS"] });
  assert.equal((await getWorkItem(root, "WORK-001")).item.status, "DONE");
  // Llegar a DONE ya soltó el claim: soltarlo después su titular no falla.
  assert.deepEqual(await listClaims(root), []);
  await releaseClaim({ project: root, id: "WORK-001", claimId: auditor.claim_id, owner: "audit" });
  assert.equal((await validateProject(root)).ok, true);
});

test("assigned_role restringe implementación pero no auditoría", async (t) => {
  const { root, cleanup } = await fixture("assigned-role-phases"); t.after(cleanup);
  await addAuthorizedWorkItem({ placed: true, project: root, id: "ROLE-001", goal: "Probar fases con rol asignado", risk: "high",
    readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["Las fases quedan accesibles"], tests: ["npm test"], assignedRole: "developer" });
  const developer = await claimWorkItem({ project: root, id: "ROLE-001", owner: "dev", role: "developer", ttlSeconds: 60 });
  await recordHistory({ project: root, id: "ROLE-001", role: "developer", outcome: "COMPLETED", runId: "role-dev", agentId: "dev" });
  await releaseClaim({ project: root, id: "ROLE-001", claimId: developer.claim_id, owner: "dev" });
  const auditor = await claimWorkItem({ project: root, id: "ROLE-001", owner: "audit", role: "auditor", ttlSeconds: 60 });
  assert.equal(auditor.role, "auditor");
  await recordHistory({ project: root, id: "ROLE-001", role: "auditor", outcome: "PASS", runId: "role-audit", agentId: "audit" });
  assert.equal((await getWorkItem(root, "ROLE-001")).item.status, "DONE");
});

test("el orchestrator puede reclamar una tarea de planificación y su entrega la cierra", async (t) => {
  const { root, cleanup } = await fixture("planner");
  t.after(cleanup);
  await add(root, "PLAN-001", ["docs/**"], "docs");
  const planner = await claimWorkItem({ project: root, id: "PLAN-001", owner: "planner-01", role: "orchestrator", ttlSeconds: 60 });
  assert.ok(planner.claim_id);
  await recordHistory({
    project: root,
    id: "PLAN-001",
    role: "orchestrator",
    outcome: "COMPLETED",
    runId: "run-plan",
    agentId: "planner-01",
    evidence: ["Plan maestro y criterios de aceptación documentados"],
  });
  assert.equal((await getWorkItem(root, "PLAN-001")).item.status, "DONE");
  await releaseClaim({ project: root, id: "PLAN-001", claimId: planner.claim_id, owner: "planner-01" });
});

test("validate detecta CURRENT.json manipulado y no compara un HANDOFF.md, que es una foto pedida", async (t) => {
  const { root, cleanup } = await fixture("tamper");
  t.after(cleanup);
  await writeFile(join(root, ".Nilo", "HANDOFF.md"), "una foto vieja\n", "utf8");
  assert.equal((await validateProject(root)).ok, true);
  const path = join(root, ".Nilo", "CURRENT.json");
  await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, "utf8")), work_item_id: "OTRA" }), "utf8");
  const report = await validateProject(root);
  assert.equal(report.ok, false);
  assert.match(report.errors.join("\n"), /current-work-item/);
});

test("RELATED-FOLLOW-UP sin destino abre su seguimiento, y con destino crea la relacion bidireccional", async (t) => {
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

  // Sin destino no se rechaza: abre un seguimiento del bloque para el planner, y la unit no tiene hallazgo todavía (U3, 9.0.0).
  const sinDestino = await createFinding({
    project: root,
    id: "WORK-001",
    findingId: "FIND-000",
    classification: "RELATED-FOLLOW-UP",
    summary: "Hallazgo relacionado sin propietario",
    causality: "La dependencia compartida conecta ambos comportamientos",
    paths: ["src/shared.js"],
    evidence: [".Nilo/runtime/evidence/related.txt"],
  });
  assert.deepEqual([sinDestino.follow_up.kind, sinDestino.follow_up.finding, sinDestino.follow_up.units], ["finding", "FIND-000", ["WORK-001"]]);
  assert.equal((await verifyFindings(root, "WORK-001")).findings.length, 0);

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
  await add(root, "WORK-001", ["src/**"], "high");
  const developerA = await claimWorkItem({ project: root, id: "WORK-001", owner: "dev-a", role: "developer", ttlSeconds: 60 });
  await mkdir(join(root, "src")); await writeFile(join(root, "src", "feature.js"), "export const safe = false;\n");
  await recordHistory({ project: root, id: "WORK-001", role: "developer", outcome: "COMPLETED", runId: "dev-a", agentId: "dev-a" });
  await releaseClaim({ project: root, id: "WORK-001", claimId: developerA.claim_id, owner: "dev-a" });
  git(root, ["add", "."]); git(root, ["commit", "-m", "candidate vulnerable"]);
  const auditorA = await claimWorkItem({ project: root, id: "WORK-001", owner: "audit-a", role: "auditor", ttlSeconds: 60 });
  await mkdir(join(root, ".Nilo", "runtime", "evidence"), { recursive: true });
  const historicalPath = join(root, ".Nilo", "runtime", "evidence", "reproduction.txt");
  await writeFile(historicalPath, "reproducción directa\n");
  const created = await createFinding({ project: root, id: "WORK-001", findingId: "DIRECT-001",
    classification: "DIRECT-CANDIDATE", summary: "La implementación conserva una regresión directa",
    causality: "El candidato devuelve un resultado inseguro reproducible", paths: ["src/feature.js"],
    evidence: [".Nilo/runtime/evidence/reproduction.txt"] });
  const originalBodyHash = created.finding.body_sha256;
  assert.equal((await verifyFindings(root, "WORK-001")).ok, false);
  await recordHistory({ project: root, id: "WORK-001", role: "auditor", outcome: "FAIL", runId: "audit-a", agentId: "audit-a",
    evidence: [".Nilo/runtime/evidence/reproduction.txt"] });
  assert.equal((await getWorkItem(root, "WORK-001")).item.status, "READY");
  await releaseClaim({ project: root, id: "WORK-001", claimId: auditorA.claim_id, owner: "audit-a" });

  const developerB = await claimWorkItem({ project: root, id: "WORK-001", owner: "dev-b", role: "developer", ttlSeconds: 60 });
  await writeFile(join(root, "src", "feature.js"), "export const safe = true;\n");
  await recordHistory({ project: root, id: "WORK-001", role: "developer", outcome: "COMPLETED", runId: "dev-b", agentId: "dev-b" });
  await releaseClaim({ project: root, id: "WORK-001", claimId: developerB.claim_id, owner: "dev-b" });
  git(root, ["add", "."]); git(root, ["commit", "-m", "fix direct finding"]);
  // 9.0.0 (U3): el auditor de una unit general la resuelve con su claim y evidencia nueva, sin Quality Plan ni Quality Run.
  const auditorB = await claimWorkItem({ project: root, id: "WORK-001", owner: "audit-b", role: "auditor", ttlSeconds: 60 });
  const resolutionPath = join(root, ".Nilo", "runtime", "evidence", "retest.txt");
  await writeFile(resolutionPath, "la reproducción ya no falla\n");
  const resolved = await resolveFinding({ project: root, id: "WORK-001", findingId: "DIRECT-001",
    claimId: auditorB.claim_id, owner: "audit-b", evidence: [".Nilo/runtime/evidence/retest.txt"] });
  assert.equal(resolved.finding.body_sha256, originalBodyHash);
  assert.equal(resolved.finding.lifecycle.status, "RESOLVED");
  assert.deepEqual(resolved.finding.lifecycle.resolution.audit, { claim_id: auditorB.claim_id });
  assert.equal((await verifyFindings(root, "WORK-001")).ok, true);
  await assert.rejects(resolveFinding({ project: root, id: "WORK-001", findingId: "DIRECT-001",
    claimId: auditorB.claim_id, owner: "audit-b", evidence: [".Nilo/runtime/evidence/retest.txt"] }), /OPEN -> RESOLVED/);
  await alterarEvidenciaFijada(root, historicalPath, "evidencia histórica preservada pero con drift\n");
  const verified = await verifyFindings(root, "WORK-001");
  assert.equal(verified.ok, true, verified.errors.join("\n"));
  assert.match(verified.warnings.join("\n"), /evidencia ausente o modificada/);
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

test("fallo de salud global ajeno no impide que la entrega cierre la unit", async (t) => {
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
  const currentPath = join(root, ".Nilo", "CURRENT.json");
  await writeFile(currentPath, JSON.stringify({ ...JSON.parse(await readFile(currentPath, "utf8")), goal: "salud global rota" }), "utf8");
  const health = await validateProject(root);
  assert.equal(health.ok, false);
  assert.equal(health.scope, "GLOBAL_HEALTH");
  assert.equal(health.candidate_effect, "none");
  // Riesgo medium sin auditoría: la entrega es lo que lleva la unit a DONE.
  await recordHistory({ project: root, id: "WORK-001", role: "developer", outcome: "COMPLETED", runId: "run-dev", agentId: "dev" });
  assert.equal((await getWorkItem(root, "WORK-001")).item.status, "DONE");
  await releaseClaim({ project: root, id: "WORK-001", claimId: developer.claim_id, owner: "dev" });
});

// Nada completaba las delegaciones: tras DONE seguían DISPATCHED. Llegar a DONE
// es el primer momento en que ninguna ronda posterior puede necesitarlas.
test("llegar a DONE completa las delegaciones de la unit y deja las de otro contexto", async (t) => {
  const { root, cleanup } = await fixture("cierre-delegaciones");
  t.after(cleanup);
  git(root, ["init"]);
  git(root, ["config", "user.email", "harness@example.invalid"]);
  git(root, ["config", "user.name", "Harness Test"]);
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "baseline"]);
  await add(root, "WORK-001", ["src/**"], "medium");
  await startAgentSession({ project: root, provider: "codex", sessionId: "cierre-session" });
  const delegar = (extra) => createDelegation({ project: root, sessionId: "cierre-session", mode: "sequential", ...extra });
  const developerDelegation = await delegar({ id: "WORK-001", role: "developer", agentId: "dev", objective: "Implementar la unidad WORK-001" });
  // El mismo agente recibe otra ronda de lo mismo: al cerrar la unit, no queda ninguna abierta.
  const auditorDelegation = await delegar({ id: "WORK-001", role: "developer", agentId: "dev", objective: "Terminar la unidad WORK-001" });
  // La delegación de otra unit no es de este cierre: queda abierta.
  await add(root, "WORK-002", ["lib/**"], "medium");
  const plannerDelegation = await delegar({ id: "WORK-002", role: "developer", agentId: "dev-2", objective: "Implementar la unidad WORK-002" });

  await claimWorkItem({ project: root, id: "WORK-001", owner: "dev", role: "developer", ttlSeconds: 60 });
  await mkdir(join(root, "src"));
  await writeFile(join(root, "src", "feature.js"), "export const ready = true;\n", "utf8");
  git(root, ["add", "src/feature.js"]);
  git(root, ["commit", "-m", "candidate"]);

  const before = new Map((await listDelegations(root)).map((entry) => [entry.delegation_id, entry.status]));
  assert.deepEqual([developerDelegation, auditorDelegation, plannerDelegation].map((entry) => before.get(entry.delegation_id)), ["DISPATCHED", "DISPATCHED", "DISPATCHED"]);

  // Riesgo medium sin auditoría: la entrega lleva la unit a DONE.
  const { event } = await recordHistory({ project: root, id: "WORK-001", role: "developer", outcome: "COMPLETED", runId: "run-dev", agentId: "dev" });
  assert.equal((await getWorkItem(root, "WORK-001")).item.status, "DONE");
  const after = new Map((await listDelegations(root)).map((entry) => [entry.delegation_id, entry]));
  for (const delegation of [developerDelegation, auditorDelegation]) {
    assert.equal(after.get(delegation.delegation_id).status, "COMPLETED");
    assert.deepEqual(after.get(delegation.delegation_id).evidence, [`history ${event.event_id}`]);
  }
  assert.equal(after.get(plannerDelegation.delegation_id).status, "DISPATCHED");
});

test("hack sólo reclama discovery L5 pasivo y read-only", async (t) => {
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
    project: root, id: "WORK-001", owner: "red-01", role: "hack", ttlSeconds: 60,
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
  const claim = await claimWorkItem({ project: root, id: "SEC-001", owner: "red-01", role: "hack", ttlSeconds: 60 });
  assert.equal(claim.security.mode, "passive");
  assert.deepEqual(claim.write_set, []);
  await recordHistory({ project: root, id: "SEC-001", role: "hack", outcome: "COMPLETED", runId: "run-red", agentId: "red-01" });
  // Sin write_set no hay candidato: el descubrimiento cierra la unit, no la manda a una auditoría imposible (#62).
  assert.equal((await getWorkItem(root, "SEC-001")).item.status, "DONE");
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
  // R3 (14.0.0): la prueba activa la autoriza el propietario en el Human-Gate, sin recibo. El claim la exige:
  // sin pregunta, Nilo la añade y la unit espera; sin respuesta, espera; con un no, no se hace.
  const claimHack = () => claimWorkItem({ project: root, id: "SEC-001", owner: "red-01", role: "hack", ttlSeconds: 60 });
  await assert.rejects(claimHack(), /HUMAN-GATE-AUTHORIZATION-PENDING: SEC-001 .*Nilo añadió/);
  await assert.rejects(claimHack(), /HUMAN-GATE-AUTHORIZATION-PENDING: SEC-001 espera/);
  await authorizeInHumanGate(root, "SEC-001");
  const claim = await claimHack();
  assert.equal(claim.security.mode, "active");
  assert.ok(claim.security.authorization.human_gate.question_id);
  assert.equal(claim.security.authorization.path, undefined, "no hay recibo");
});

test("una prueba activa que el propietario no autoriza no se hace", async (t) => {
  const { root, cleanup } = await fixture("security-denied");
  t.after(cleanup);
  await addAuthorizedWorkItem({ placed: true, project: root, id: "SEC-002", goal: "Validar webhook en entorno local autorizado", risk: "l5",
    readSet: ["src/webhooks/**"], writeSet: [], acceptance: ["Prueba segura queda documentada"], tests: ["node test/security-webhook.test.mjs"],
    securityMode: "active", securityPhase: "discovery", securitySurfaces: ["webhooks"],
    rollback: "Detener fixture local y eliminar datos sinteticos", safeTest: "node test/security-webhook.test.mjs" });
  const claimHack = () => claimWorkItem({ project: root, id: "SEC-002", owner: "red-01", role: "hack", ttlSeconds: 60 });
  await assert.rejects(claimHack(), /HUMAN-GATE-AUTHORIZATION-PENDING/);
  const { initiative_id: initiative } = await getWorkItem(root, "SEC-002");
  const question = pendingQuestions(await readHumanGate(root, initiative)).find((entry) => entry.affects.includes("SEC-002"));
  assert.equal(question.question, ACTIVE_TEST_QUESTION);
  await answerQuestions(root, initiative, [{ question_id: question.id, choice: DENY }], { via: "ask" });
  await assert.rejects(claimHack(), /HUMAN-GATE-AUTHORIZATION-DENIED/);
});

test("hack sólo enlaza RELATED-FOLLOW-UP hacia otra unit L5", async (t) => {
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
  await claimWorkItem({ project: root, id: "SEC-001", owner: "red-01", role: "hack", ttlSeconds: 60 });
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
  await addAuthorizedWorkItem({ placed: true,
    project: root,
    id: "SEC-001",
    goal: "Corregir y reauditar aislamiento entre tenants",
    risk: "l5",
    readSet: ["src/**"],
    writeSet: ["src/auth/**"],
    acceptance: ["El aislamiento queda auditado"],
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
  const auditor = await claimWorkItem({ project: root, id: "SEC-001", owner: "audit", role: "auditor", ttlSeconds: 60 });
  await recordHistory({ project: root, id: "SEC-001", role: "auditor", outcome: "PASS", runId: "run-audit", agentId: "audit", evidence: ["node --test PASS"] });
  await releaseClaim({ project: root, id: "SEC-001", claimId: auditor.claim_id, owner: "audit" });
  // El PASS de una mitigación L5 no la cierra: espera el mismo retest seguro.
  assert.equal((await getWorkItem(root, "SEC-001")).item.status, "AWAITING_SECURITY_RETEST");
  await assert.rejects(claimWorkItem({ project: root, id: "SEC-001", owner: "red-01", role: "hack", ttlSeconds: 60 }),
    /HUMAN-GATE-AUTHORIZATION-PENDING: SEC-001/);
  await authorizeInHumanGate(root, "SEC-001");
  const red = await claimWorkItem({ project: root, id: "SEC-001", owner: "red-01", role: "hack", ttlSeconds: 60 });
  assert.equal(red.security.safe_test, "node --test");
  await recordHistory({ project: root, id: "SEC-001", role: "hack", outcome: "COMPLETED", runId: "run-red", agentId: "red-01" });
  assert.equal((await getWorkItem(root, "SEC-001")).item.status, "DONE");
});
