import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { harnessPaths, resolveProject } from "#core/paths";
import { candidate } from "#core/git";
import { sha256 } from "#core/json";
import { claimWorkItem, heartbeatClaim, listClaims, releaseClaim, requireExecutionClaim } from "#work/claims";
import { addWorkItem, getWorkItem, updateWorkItem } from "#work/work-items";
import { readHistory, recordHistory } from "#work/history";
import { auditorCertificationWindow } from "#work/certification";
import {
  DEFAULT_MAX_ROUNDS, auditRound as rawAuditRound, developerBrief, nextState, prioritizeReadFiles, openDebuggingTask, readCodeRun, readCodeRunLog,
  recordDebuggerRound as rawRecordDebuggerRound, recordDeveloperRound as rawRecordDeveloperRound, recoverCodeRun, redactSecrets, startCodeRun, tryAcceptance,
  completionLeavesNoCertification, reopenCodeRun, uncertifiableCompletion,
} from "#execution/code-run";
import { approveExecutionProposal, approveQualityExecution, createExecutionProposal } from "#execution/execution";
import { buildQualityPlan } from "#quality/quality";
import { executeQualityPlan } from "#quality/quality-executor";
import { closeProject, prepareClose } from "#governance/close";
import { createFinding } from "#governance/findings";
import { createAuditReceipt, verifyAuditReceipt } from "#governance/audit";
import { verifyRequiredRoles } from "#agents/role-requirements";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";
import { buildRunTrace } from "#execution/routing-trace";
import { collectMetrics } from "#runtime/metrics";
import { VERSION } from "#core/version";
import { FAILURE_CLASSES } from "#execution/failure-taxonomy";
import { decisionPolicy, decisionRecorded, recoveryFor } from "#execution/failure-taxonomy";
import { recordRoleDecision } from "#work/role-decision";
import { addAuthorizedWorkItem, decideAsRole } from "./support/planning.mjs";
import { describeCliError } from "#cli/cli";
import { projectForAgent } from "#cli/agent-output";

// El perfil del propietario de esta máquina no entra en la prueba: sin clave ni
// firma, next y el carril local se comportan como en un proyecto sin perfil.
process.env.NILO_HOME = join(tmpdir(), `nilo-home-code-run-${process.pid}`);

// Cada llamada de ronda necesita una identidad viva del actor. Los artefactos
// se escriben como lo haría la capa de claims/delegations; estas pruebas son
// del ciclo de código, no de la creación de esas credenciales.
//
// Desarrollo conserva el claim del rol asignado. Auditoría y debugger exigen
// su propio claim, ligado al agent_id que certifica la fase.
async function actorBinding(project, id, agentId, role) {
  const paths = harnessPaths(project);
  const { item } = await getWorkItem(project, id);
  const assignedRole = item.assigned_role;
  const claimRole = role === "developer" ? assignedRole : role;
  const claimId = `claim-${claimRole}`;
  const delegationId = `delegation-${role}-${agentId}`;
  const now = new Date();
  await mkdir(paths.claims, { recursive: true });
  await mkdir(join(paths.runtime, "agents", "delegations"), { recursive: true });

  // Solo escribe el claim si no existe (el primero en reclamarlo gana)
  const claimPath = join(paths.claims, `${id}.json`);
  let existingClaim = null;
  try {
    existingClaim = JSON.parse(await readFile(claimPath, "utf8"));
  } catch {
    // No existe, vamos a crearlo
  }

  // Si existe un claim válido con el mismo claimId, reutilízalo
  if (!existingClaim || existingClaim.claim_id !== claimId || existingClaim.owner !== agentId || existingClaim.role !== claimRole) {
    await writeFile(claimPath, JSON.stringify({ claim_id: claimId, work_item_id: id,
      owner: agentId, role: claimRole, acquired_at: now.toISOString(), expires_at: new Date(now.getTime() + 60_000).toISOString() }), "utf8");
  } else {
    // El claim existe y es válido, solo actualiza la expiración si es necesario
    const currentExpiry = new Date(existingClaim.expires_at);
    if (currentExpiry < new Date(now.getTime() + 30_000)) {
      existingClaim.expires_at = new Date(now.getTime() + 60_000).toISOString();
      await writeFile(claimPath, JSON.stringify(existingClaim), "utf8");
    }
  }

  await writeFile(join(paths.runtime, "agents", "delegations", `${delegationId}.json`), JSON.stringify({
    delegation_id: delegationId, work_item_id: id, agent_id: agentId, to_role: role, status: "DISPATCHED" }), "utf8");
  return { claimId, delegationId };
}

async function recordDeveloperRound(options) {
  return rawRecordDeveloperRound({ ...options, ...await actorBinding(options.project, options.id, options.agentId, "developer") });
}

async function auditRound(options) {
  return rawAuditRound({ ...options, ...await actorBinding(options.project, options.id, options.agentId, "auditor") });
}

async function recordDebuggerRound(options) {
  return rawRecordDebuggerRound({ ...options, ...await actorBinding(options.project, options.id, options.agentId, "debugger") });
}

async function dispatchDelegation(project, id, agentId, role) {
  const delegationId = `delegation-${role}-${agentId}`;
  const path = join(harnessPaths(project).runtime, "agents", "delegations", `${delegationId}.json`);
  await mkdir(join(harnessPaths(project).runtime, "agents", "delegations"), { recursive: true });
  await writeFile(path, JSON.stringify({
    delegation_id: delegationId, work_item_id: id, agent_id: agentId, to_role: role, status: "DISPATCHED",
  }), "utf8");
  return delegationId;
}

async function fixture(name) {
  const parent = await mkdtemp(join(tmpdir(), "harness-code-run-"));
  const created = join(parent, name);
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Code" }));
  await mkdir(join(created, "src"));
  await writeFile(join(created, "src", "base.mjs"), "export const base = 1;\n", "utf8");
  // El work-item es evidencia de entrada, no parte del diff del developer.
  // Se persiste antes de construir el baseline Git para que los tests de
  // alcance midan exclusivamente lo que entrega cada ronda.
  await addAuthorizedWorkItem({
    project: created,
    id: unidad().id,
    goal: "Desarrollar la unit de código persistida para el test",
    kind: "code",
    codeUnit: unidad(),
    risk: "medium",
    readSet: unidad().scope.read_paths,
    writeSet: unidad().scope.write_paths,
    acceptance: unidad().acceptance.checks,
    tests: [unidad().acceptance.test_command],
    assignedRole: "developer",
  });
  const git = (args) => execFileSync("git", args, { cwd: created, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(["init"]); git(["config", "user.email", "h@e.invalid"]); git(["config", "user.name", "H"]);
  git(["add", "."]); git(["commit", "-m", "baseline"]);
  return { root: await resolveProject(created), cleanup: () => rm(parent, { recursive: true, force: true }) };
}

const unidad = (overrides = {}) => ({
  id: "CODE-UNIT-DEMO",
  title: "Anadir el helper de rutas",
  objective: { outcome: "El helper normaliza las rutas del proyecto", non_goals: ["Tocar el CLI"] },
  scope: { read_paths: ["src/**"], write_paths: ["src/**"], forbidden_paths: ["src/prohibido.mjs"], max_files_changed: 5 },
  contract: { inputs: ["Una ruta como texto"], outputs: ["Una funcion normalizar exportada"],
    invariants: ["No cambia la firma publica del modulo"], edge_cases: ["Ruta vacia"] },
  implementation_guidance: { required: ["Reutilizar scopedRelativePath"], forbidden: ["Anadir dependencias"], references: ["src/paths.mjs"] },
  acceptance: { checks: ["La suite del helper termina en verde"], test_command: "node --version" },
  ...overrides,
});

const CHECK = "La suite del helper termina en verde";

test("history:record conserva la ventana de auditoría para code low/medium", async (t) => {
  const data = await fixture("history-code-audit"); t.after(data.cleanup);
  const developer = await claimWorkItem({ project: data.root, id: unidad().id, owner: "developer-1", role: "developer", ttlSeconds: 60 });
  await recordHistory({ project: data.root, id: unidad().id, role: "developer", outcome: "COMPLETED",
    runId: "generic-history-delivery", agentId: "developer-1", evidence: ["quality PASS"] });
  assert.equal((await getWorkItem(data.root, unidad().id)).item.status, "AWAITING_AUDIT");
  await releaseClaim({ project: data.root, id: unidad().id, claimId: developer.claim_id, owner: "developer-1" });
  const auditor = await claimWorkItem({ project: data.root, id: unidad().id, owner: "auditor-1", role: "auditor", ttlSeconds: 60 });
  assert.equal(auditor.role, "auditor");
});

async function startPersistedCodeRun({ project, unit = unidad(), maxRounds, runId } = {}) {
  try {
    await getWorkItem(project, unit.id);
  } catch (error) {
    if (!/Work-item inexistente/.test(error.message)) throw error;
    await addAuthorizedWorkItem({
      project,
      id: unit.id,
      goal: "Desarrollar la unit de código persistida para el test",
      kind: "code",
      codeUnit: unit,
      risk: "medium",
      readSet: unit.scope.read_paths,
      writeSet: unit.scope.write_paths,
      acceptance: unit.acceptance.checks,
      tests: [unit.acceptance.test_command],
      assignedRole: "developer",
    });
  }
  return startCodeRun({ project, workItemId: unit.id, maxRounds, runId });
}

test("recover reasigna una ronda developing al claim nuevo y conserva evidencia", async (t) => {
  const data = await fixture("recover-developer"); t.after(data.cleanup);
  await startPersistedCodeRun({ project: data.root });
  const initial = await actorBinding(data.root, unidad().id, "dev-inicial", "developer");
  await releaseClaim({ project: data.root, id: unidad().id, claimId: initial.claimId, owner: "dev-inicial" });
  const replacement = await actorBinding(data.root, unidad().id, "dev-nuevo", "developer");
  const recovered = await recoverCodeRun({ project: data.root, id: unidad().id, agentId: "dev-nuevo",
    claimId: replacement.claimId, delegationId: replacement.delegationId, reason: "el claim inicial fue liberado antes de registrar la entrega" });
  assert.equal(recovered.state, "DEVELOPING");
  assert.equal(recovered.recoveries.at(-1).replacement.agent_id, "dev-nuevo");
  const response = { summary: "entrega recuperada sin cambios de alcance", files_changed: [], assumptions: [],
    direct_tests: [{ command: "node --version", exit_code: 0, stdout: "v20", stderr: "" }],
    started_at: new Date().toISOString(), finished_at: new Date().toISOString() };
  await rawRecordDeveloperRound({ project: data.root, id: unidad().id, agentId: "dev-nuevo", claimId: replacement.claimId,
    delegationId: replacement.delegationId, response });
  assert.equal((await readCodeRun(data.root, unidad().id)).state, "AUDITING");
});

test("#43: una entrega con el claim de developer en manos de otro owner se rechaza y deja run e historial coherentes", async (t) => {
  const data = await fixture("developer-claim-otro-owner"); t.after(data.cleanup);
  await startPersistedCodeRun({ project: data.root });
  const id = unidad().id;
  // El claim se tomó a nombre del orchestrator; la delegación es del developer. Desde #61 el
  // claim es del subagente que entrega: la ronda se rechaza sin tocar run ni historial.
  const ajeno = await claimWorkItem({ project: data.root, id, owner: "orq-1", role: "developer", ttlSeconds: 600 });
  const delegationId = await dispatchDelegation(data.root, id, "dev-1", "developer");
  await writeFile(join(data.root, "src", "feature1.mjs"), "export const x = 1;\n", "utf8");
  await assert.rejects(rawRecordDeveloperRound({ project: data.root, id, agentId: "dev-1", claimId: ajeno.claim_id, delegationId,
    response: respuesta(["src/feature1.mjs"]) }), /CODE-RUN-ACTOR-CLAIM-MISMATCH/);
  assert.equal((await readCodeRun(data.root, id)).state, "DEVELOPING");
  assert.equal(((await readHistory(data.root, id))?.events ?? []).filter((event) => event.role === "developer").length, 0);
  await releaseClaim({ project: data.root, id, claimId: ajeno.claim_id, owner: "orq-1" });
  const claim = await claimWorkItem({ project: data.root, id, owner: "dev-1", role: "developer", ttlSeconds: 600 });
  await rawRecordDeveloperRound({ project: data.root, id, agentId: "dev-1", claimId: claim.claim_id, delegationId,
    response: respuesta(["src/feature1.mjs"]) });
  assert.equal((await readCodeRun(data.root, id)).state, "AUDITING");
  const developer = (await readHistory(data.root, id)).events.filter((event) => event.role === "developer");
  assert.equal(developer.length, 1);
  assert.equal(developer[0].agent_id, "dev-1");
  assert.equal((await getWorkItem(data.root, id)).item.status, "AWAITING_AUDIT");
});

test("#43: si el evento del developer no se puede escribir, el run no avanza", async (t) => {
  const data = await fixture("developer-historial-roto"); t.after(data.cleanup);
  await startPersistedCodeRun({ project: data.root });
  const id = unidad().id;
  const eventos = harnessPaths(data.root).workHistoryEvents;
  await mkdir(eventos, { recursive: true });
  await writeFile(join(eventos, `${id}.json`), "{ roto", "utf8");
  await assert.rejects(entregar(data.root, id, ["src/feature1.mjs"]));
  assert.equal((await readCodeRun(data.root, id)).state, "DEVELOPING");
  assert.equal((await readCodeRun(data.root, id)).rounds.length, 0);
});

function ejecutorFalso({ exitCode = 0, stdout = "ok", stderr = "", enforcement = null } = {}) {
  const calls = [];
  const run = async ({ root, command, argv }) => {
    calls.push({ root, command, argv });
    return { exit_code: exitCode, stdout, stderr, started_at: new Date(Date.now() - 5).toISOString(),
      finished_at: new Date().toISOString(), enforcement };
  };
  run.calls = calls;
  return run;
}

const aprobado = (check = CHECK) => ({
  check,
  status: "PASS",
  expected: "el modulo exporta normalizar() y devuelve rutas con separador /",
  observed: "normalizar('a\\\\b') devuelve 'a/b' y normalizar('') devuelve ''",
  evidence: "node --test test/helper.test.mjs: 2 pass, 0 fail (exit 0)",
});

const fallo = (check = CHECK) => ({
  check,
  status: "FAIL",
  expected: "el modulo exporta normalizar() y devuelve rutas con separador /",
  observed: "el modulo no exporta normalizar(): la importacion devuelve undefined",
  evidence: "node --test test/helper.test.mjs linea 12: TypeError normalizar is not a function",
  constraint: "contract.outputs exige una funcion normalizar exportada",
  recommendation: "exporta normalizar() desde src/feature.mjs y cubre el caso de ruta vacia",
});

const respuesta = (files) => ({
  summary: `Implementado el helper en ${files.join(", ")} sin tocar nada mas`,
  files_changed: files,
  assumptions: ["La ruta siempre llega como texto"],
  direct_tests: [{ command: "node --version", exit_code: 0, stdout: process.version, stderr: "" }],
});

async function entregar(root, id, files, { agentId = "dev-1", model = "modelo-x" } = {}) {
  for (const file of files) await writeFile(join(root, file), `export const x = "${file}";\n`, "utf8");
  return recordDeveloperRound({ project: root, id, agentId, model, response: respuesta(files) });
}

/** Lleva un run hasta ESCALATED consumiendo todo el presupuesto con FAIL reales. */
async function escalar(root, { maxRounds = 3 } = {}) {
  const documento = await startPersistedCodeRun({ project: root, unit: unidad(), maxRounds });
  const ejecutor = ejecutorFalso({ exitCode: 1, stdout: "", stderr: "1 test fallido" });
  for (let ronda = 1; ronda <= maxRounds; ronda += 1) {
    await entregar(root, documento.unit_id, [`src/feature${ronda}.mjs`]);
    await auditRound({ project: root, id: documento.unit_id, agentId: "aud-1", model: "modelo-y",
      checkResults: [fallo()], runCommand: ejecutor });
  }
  return { id: documento.unit_id, ejecutor };
}

test("la maquina de estados solo acepta las transiciones legales", () => {
  assert.equal(nextState("PENDING", "start", { round: 0, maxRounds: 3 }), "DEVELOPING");
  assert.equal(nextState("DEVELOPING", "develop", { round: 1, maxRounds: 3 }), "AUDITING");
  assert.equal(nextState("AUDITING", "audit-pass", { round: 1, maxRounds: 3 }), "COMPLETED");
  assert.equal(nextState("AUDITING", "audit-fail", { round: 1, maxRounds: 3 }), "DEVELOPING");
  assert.equal(nextState("AUDITING", "audit-fail", { round: 3, maxRounds: 3 }), "ESCALATED");
  assert.equal(nextState("AUDITING", "audit-block", { round: 1, maxRounds: 2 }), "ESCALATED");
  assert.equal(nextState("ESCALATED", "open-debug", { round: 3, maxRounds: 3 }), "DEBUGGING");
  assert.equal(nextState("DEBUGGING", "debug-retry", { round: 3, maxRounds: 3 }), "AUDITING");
  assert.equal(nextState("DEBUGGING", "debug-fail", { round: 3, maxRounds: 3 }), "FAILED");
  assert.equal(nextState("DEBUGGING", "debug-complete", { round: 3, maxRounds: 3 }), "COMPLETED");

  assert.throws(() => nextState("PENDING", "develop", { round: 1, maxRounds: 3 }),
    /CODE-RUN-ILLEGAL-TRANSITION: PENDING -> AUDITING/);
  assert.throws(() => nextState("COMPLETED", "audit-fail", { round: 1, maxRounds: 3 }),
    /CODE-RUN-ILLEGAL-TRANSITION: COMPLETED -> DEVELOPING/);
  assert.throws(() => nextState("FAILED", "start", { round: 1, maxRounds: 3 }),
    /CODE-RUN-ILLEGAL-TRANSITION: FAILED -> DEVELOPING/);
  assert.throws(() => nextState("DEVELOPING", "audit-pass", { round: 1, maxRounds: 3 }),
    /CODE-RUN-ILLEGAL-TRANSITION: DEVELOPING -> COMPLETED/);
});

test("code:run:start solo acepta el code_unit persistido de un work-item kind=code", async (t) => {
  const data = await fixture("persistida-sola"); t.after(data.cleanup);

  await assert.rejects(() => startCodeRun({ project: data.root, unit: unidad() }),
    /CODE-RUN-EXTERNAL-UNIT-FORBIDDEN/);
  await assert.rejects(() => startCodeRun({ project: data.root, unitPath: "unit.json" }),
    /CODE-RUN-EXTERNAL-UNIT-FORBIDDEN/);
  await assert.rejects(() => startCodeRun({ project: data.root }), /CODE-RUN-WORK-ITEM-REQUIRED/);

  await addAuthorizedWorkItem({ project: data.root, id: "GENERAL-DEMO", goal: "Preparar documentación sin cambiar producto",
    kind: "general", readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: [], tests: [] });
  await assert.rejects(() => startCodeRun({ project: data.root, workItemId: "GENERAL-DEMO" }),
    /CODE-RUN-WORK-ITEM-KIND-INVALID: GENERAL-DEMO declara kind=general/);

  const legacy = {
    $schema: "../schema/work-item.schema.json", schema_version: "1.2.0", id: "LEGACY-DEMO",
    goal: "Conservar una unit anterior para probar su rechazo", status: "READY", risk: "medium",
    read_set: ["docs/**"], write_set: ["docs/**"], acceptance: [], tests: [], relations: [],
    assigned_role: null, depends_on: [], security: null, human_gate: null,
    created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  };
  // Una unit anterior a 5.0.0: se siembra en disco porque `work:add` ya no
  // puede crear una sin ubicacion.
  const legacyDirectory = join(data.root, ".Nilo", "work", "queue", "UNASSIGNED", "units");
  await mkdir(legacyDirectory, { recursive: true });
  await writeFile(join(legacyDirectory, "legacy-demo.json"), JSON.stringify(legacy), "utf8");
  await assert.rejects(() => startCodeRun({ project: data.root, workItemId: "LEGACY-DEMO" }),
    /CODE-RUN-LEGACY-UNIT-REJECTED: LEGACY-DEMO/);

  const started = await startPersistedCodeRun({ project: data.root });
  assert.equal(started.unit_id, "CODE-UNIT-DEMO");
  assert.equal(started.unit.id, "CODE-UNIT-DEMO");
});

test("code:run:start exige que la unit persistida esté asignada a developer", async (t) => {
  const data = await fixture("rol-persistido"); t.after(data.cleanup);
  const { item, path } = await getWorkItem(data.root, "CODE-UNIT-DEMO");
  item.assigned_role = null;
  await writeFile(path, `${JSON.stringify(item, null, 2)}\n`, "utf8");
  await assert.rejects(() => startCodeRun({ project: data.root, workItemId: item.id }),
    /CODE-UNIT-ROLE-MISMATCH|CODE-RUN-WORK-ITEM-ROLE-INVALID/);
});

test("los JSON de entrada de la CLI no contaminan el candidato, pero ningún otro cambio queda oculto", async (t) => {
  const data = await fixture("cli-input-isolation"); t.after(data.cleanup);
  const initial = await startPersistedCodeRun({ project: data.root });
  await writeFile(join(data.root, "src", "feature.mjs"), "export const feature = true;\n", "utf8");
  await writeFile(join(data.root, "response.json"), JSON.stringify(respuesta(["src/feature.mjs"])), "utf8");
  await writeFile(join(data.root, "unexpected.json"), '{"this":"is a real change"}\n', "utf8");

  const recorded = await recordDeveloperRound({ project: data.root, id: initial.unit_id, agentId: "dev-1",
    response: respuesta(["src/feature.mjs"]), cliInputPaths: ["response.json"] });
  const diff = recorded.rounds[0].developer.diff;
  assert.deepEqual(diff.excluded_cli_input_paths, ["response.json"]);
  assert.deepEqual(diff.changed_paths.sort(), ["src/feature.mjs", "unexpected.json"]);
  assert.doesNotMatch(diff.stat, /response\.json/);
  assert.equal(recorded.rounds[0].developer.candidate.files.some((entry) => entry.path === "response.json"), false);
  assert.equal(recorded.rounds[0].developer.scope_verification.ok, false, "unexpected.json sigue siendo parte del candidato");
});

test("una ronda que pasa la auditoria cierra el run y deja toda la evidencia", async (t) => {
  const data = await fixture("exito"); t.after(data.cleanup);
  const inicial = await startPersistedCodeRun({ project: data.root });
  assert.equal(inicial.state, "DEVELOPING");
  assert.equal(inicial.round, 1);
  assert.equal(inicial.max_rounds, DEFAULT_MAX_ROUNDS);

  const brief = await developerBrief({ project: data.root, id: inicial.unit_id });
  assert.equal(brief.context.previous, null);
  assert.ok(brief.context.allowed_read_files.includes("src/base.mjs"));
  // Las prohibiciones del contrato van literalmente en el prompt.
  assert.match(brief.prompt, /No modificar archivos fuera de write_paths\./);
  assert.match(brief.prompt, /No cambiar dependencias, configuración, esquema ni contratos públicos\./);
  assert.match(brief.prompt, /No ampliar el alcance\./);
  assert.match(brief.prompt, /No declarar éxito sin entregar resumen, archivos modificados y supuestos\./);

  const tras = await entregar(data.root, inicial.unit_id, ["src/feature.mjs"]);
  assert.equal(tras.state, "AUDITING");
  assert.equal((await getWorkItem(data.root, inicial.unit_id)).item.status, "AWAITING_AUDIT");

  const ejecutor = ejecutorFalso({ exitCode: 0, stdout: "todo verde" });
  const cerrado = await auditRound({ project: data.root, id: inicial.unit_id, agentId: "aud-1", model: "modelo-y",
    checkResults: [aprobado()], runCommand: ejecutor });
  assert.equal(cerrado.state, "COMPLETED");

  const persistido = await readCodeRun(data.root, inicial.unit_id);
  const ronda = persistido.rounds[0];
  assert.ok(ronda.developer.prompt.length > 100);
  assert.equal(ronda.developer.model, "modelo-x");
  assert.deepEqual(ronda.developer.response.files_changed, ["src/feature.mjs"]);
  assert.deepEqual(ronda.developer.response.direct_tests.map((entry) => entry.result_status), ["PASS"]);
  assert.ok(ronda.developer.candidate.tree_sha || ronda.developer.candidate.tree_sha256);
  assert.deepEqual(ronda.developer.diff.changed_paths, ["src/feature.mjs"]);
  assert.equal(ronda.developer.scope_verification.ok, true);
  assert.ok(Date.parse(ronda.developer.recorded_at) > 0);
  assert.ok(Number.isInteger(ronda.developer.duration_ms));
  assert.equal(ronda.audit.result, "PASS");
  assert.equal(ronda.audit.model, "modelo-y");
  assert.equal(ronda.audit.commands[0].exit_code, 0);
  assert.deepEqual(ronda.audit.commands[0].argv, ["node", "--version"]);
  assert.ok(Date.parse(ronda.audit.recorded_at) > 0);
  assert.equal(ejecutor.calls.length, 1);
});

test("cada ronda exige claim y delegacion DISPATCHED del actor y rol exactos antes de transicionar", async (t) => {
  const data = await fixture("actor-binding"); t.after(data.cleanup);
  const inicial = await startPersistedCodeRun({ project: data.root });
  const developer = { project: data.root, id: inicial.unit_id, agentId: "dev-bound",
    response: respuesta(["src/feature.mjs"]) };
  await assert.rejects(() => rawRecordDeveloperRound(developer), /CODE-RUN-ACTOR-BINDING-REQUIRED/);
  assert.equal((await readCodeRun(data.root, inicial.unit_id)).state, "DEVELOPING");
  await writeFile(join(data.root, "src", "feature.mjs"), "export const x = 1;\n", "utf8");
  const devBinding = await actorBinding(data.root, inicial.unit_id, "dev-bound", "developer");
  await assert.rejects(() => rawRecordDeveloperRound({ ...developer, ...devBinding, delegationId: "ajena" }),
    /CODE-RUN-ACTOR-DELEGATION-INACTIVE/);
  // El claim de developer es del subagente que entrega, como en audit, debug y recover (#61):
  // uno tomado por otro agente, aunque sea del rol, no lo ata.
  const ajeno = await actorBinding(data.root, inicial.unit_id, "orq-1", "developer");
  await assert.rejects(() => rawRecordDeveloperRound({ ...developer, claimId: ajeno.claimId, delegationId: devBinding.delegationId }),
    /CODE-RUN-ACTOR-CLAIM-MISMATCH/);
  assert.equal((await readCodeRun(data.root, inicial.unit_id)).state, "DEVELOPING");
  await actorBinding(data.root, inicial.unit_id, "dev-bound", "developer");
  await rawRecordDeveloperRound({ ...developer, ...devBinding });
  assert.equal((await readCodeRun(data.root, inicial.unit_id)).state, "AUDITING");

  const audit = { project: data.root, id: inicial.unit_id, agentId: "aud-bound", checkResults: [aprobado()], runCommand: ejecutorFalso() };
  await assert.rejects(() => rawAuditRound(audit), /CODE-RUN-ACTOR-BINDING-REQUIRED/);
  assert.equal((await readCodeRun(data.root, inicial.unit_id)).state, "AUDITING");
  const auditBinding = await actorBinding(data.root, inicial.unit_id, "aud-bound", "auditor");
  await assert.rejects(() => rawAuditRound({ ...audit, ...auditBinding, claimId: "claim-ajeno" }), /CODE-RUN-ACTOR-CLAIM-MISMATCH/);
  const developerBinding = await actorBinding(data.root, inicial.unit_id, "dev-bound", "developer");
  await assert.rejects(() => rawAuditRound({ ...audit, ...developerBinding, delegationId: auditBinding.delegationId }), /CODE-RUN-ACTOR-CLAIM-MISMATCH/);
  const otherAuditorBinding = await actorBinding(data.root, inicial.unit_id, "aud-other", "auditor");
  await assert.rejects(() => rawAuditRound({ ...audit, ...otherAuditorBinding }), /CODE-RUN-ACTOR-CLAIM-MISMATCH/);
  const restoredAuditBinding = await actorBinding(data.root, inicial.unit_id, "aud-bound", "auditor");
  await rawAuditRound({ ...audit, ...restoredAuditBinding });
  assert.equal((await readCodeRun(data.root, inicial.unit_id)).state, "COMPLETED");

  const escalado = await fixture("actor-debug"); t.after(escalado.cleanup);
  const { id } = await escalar(escalado.root, { maxRounds: 1 });
  await openDebuggingTask({ project: escalado.root, id });
  const diagnosis = { cause: "El contrato no se puede satisfacer con las rutas declaradas", minimal_reproduction: "ejecutar la prueba de aceptación sobre el arbol actual", proposed_change: "corregir la implementación dentro del write-set vigente" };
  await assert.rejects(() => rawRecordDebuggerRound({ project: escalado.root, id, agentId: "dbg-bound", outcome: "FAILED", diagnosis }),
    /CODE-RUN-ACTOR-BINDING-REQUIRED/);
  assert.equal((await readCodeRun(escalado.root, id)).state, "DEBUGGING");
});

test("un FAIL devuelve la ronda al implementador con diff y reporte, sin la transcripcion anterior", async (t) => {
  const data = await fixture("reintento"); t.after(data.cleanup);
  const inicial = await startPersistedCodeRun({ project: data.root });
  const primera = await entregar(data.root, inicial.unit_id, ["src/feature.mjs"]);
  const resumenRonda1 = primera.rounds[0].developer.response.summary;

  const fallado = await auditRound({ project: data.root, id: inicial.unit_id, agentId: "aud-1",
    checkResults: [fallo()], runCommand: ejecutorFalso({ exitCode: 1, stderr: "1 test fallido" }) });
  assert.equal(fallado.state, "DEVELOPING");
  assert.equal(fallado.round, 2);

  const brief = await developerBrief({ project: data.root, id: inicial.unit_id });
  assert.equal(brief.context.unit.id, inicial.unit_id);
  assert.equal(brief.context.previous.round, 1);
  assert.deepEqual(brief.context.previous.diff.changed_paths, ["src/feature.mjs"]);
  assert.equal(brief.context.previous.audit_report.failures[0].check, CHECK);
  // Aislamiento de contexto: viaja el reporte, no la conversacion.
  assert.deepEqual(Object.keys(brief.context.previous).sort(), ["audit_report", "diff", "round"]);
  assert.equal(JSON.stringify(brief.context).includes(resumenRonda1), false);
  assert.equal(brief.prompt.includes(resumenRonda1), false);
  assert.equal(JSON.stringify(brief.context).includes(primera.rounds[0].developer.prompt), false);

  await entregar(data.root, inicial.unit_id, ["src/feature2.mjs"]);
  const cerrado = await auditRound({ project: data.root, id: inicial.unit_id, agentId: "aud-1",
    checkResults: [aprobado()], runCommand: ejecutorFalso() });
  assert.equal(cerrado.state, "COMPLETED");
  assert.equal(cerrado.rounds.length, 2);
});

test("una violacion de alcance falla sin llegar a ejecutar el comando de aceptacion", async (t) => {
  const data = await fixture("alcance"); t.after(data.cleanup);
  const inicial = await startPersistedCodeRun({ project: data.root });
  await mkdir(join(data.root, "docs"), { recursive: true });
  const tras = await entregar(data.root, inicial.unit_id, ["src/feature.mjs", "docs/NOTAS.md"]);
  assert.equal(tras.state, "AUDITING", "una infraccion va igualmente a auditoria, como fallo");
  assert.equal(tras.rounds[0].developer.scope_verification.ok, false);

  const ejecutor = ejecutorFalso();
  const fallado = await auditRound({ project: data.root, id: inicial.unit_id, agentId: "aud-1", runCommand: ejecutor });
  assert.equal(ejecutor.calls.length, 0, "gastar la suite sobre un diff fuera de contrato mide otra cosa");
  const auditoria = fallado.rounds[0].audit;
  assert.equal(auditoria.result, "FAIL");
  assert.deepEqual(auditoria.commands, []);
  const violacion = auditoria.failures.find((entry) => entry.observed === "docs/NOTAS.md");
  assert.equal(violacion.expected, "sólo rutas dentro de write_paths: src/**");
  assert.match(violacion.recommendation, /revierte docs\/NOTAS\.md/);
  assert.match(violacion.constraint, /write_paths: src\/\*\*/);
  assert.match(violacion.evidence, /docs\/NOTAS\.md/);
});

test("agotar el presupuesto escala con dossier y abre la tarea de depuracion", async (t) => {
  const data = await fixture("escalado"); t.after(data.cleanup);
  const { id } = await escalar(data.root, { maxRounds: 2 });
  const escalado = await readCodeRun(data.root, id);
  assert.equal(escalado.state, "ESCALATED");
  assert.equal(escalado.round, 2);
  assert.equal(escalado.escalation.audit_reports.length, 2);
  assert.equal(escalado.escalation.diffs.length, 2);
  assert.ok(escalado.escalation.hypotheses.length > 0);
  // Las hipotesis se derivan de la evidencia registrada, no se inventan.
  assert.match(escalado.escalation.hypotheses[0].statement, new RegExp(CHECK));
  assert.deepEqual(escalado.escalation.hypotheses[0].derived_from, ["round-1", "round-2"]);
  assert.ok(escalado.escalation.hypotheses.some((entry) => /exit code 1/.test(entry.statement)));
  assert.ok(escalado.escalation.constraints.includes("write_paths: src/**"));
  assert.ok(escalado.escalation.constraints.includes("invariante: No cambia la firma publica del modulo"));
  assert.equal(escalado.escalation.scope_authorization, null);

  const abierto = await openDebuggingTask({ project: data.root, id });
  assert.equal(abierto.state, "DEBUGGING");
  assert.equal(abierto.dossier.audit_reports.length, 2);

  const terminado = await recordDebuggerRound({ project: data.root, id, agentId: "dbg-1", outcome: "FAILED",
    diagnosis: { cause: "El contrato de la unit es irrealizable con el write-set declarado",
      minimal_reproduction: "node --test test/helper.test.mjs sobre el arbol actual",
      proposed_change: "Redefinir la unit ampliando el write-set a test/**" } });
  assert.equal(terminado.state, "FAILED");
  assert.equal(terminado.debug_rounds[0].outcome, "FAILED");
});

test("el debugger sigue sujeto al alcance salvo autorizacion explicita", async (t) => {
  const data = await fixture("depuracion"); t.after(data.cleanup);
  const { id } = await escalar(data.root, { maxRounds: 2 });
  await openDebuggingTask({ project: data.root, id });
  await mkdir(join(data.root, "docs"), { recursive: true });
  await writeFile(join(data.root, "docs", "NOTAS.md"), "# notas\n", "utf8");
  const diagnosis = {
    cause: "El helper falla porque la ruta vacia no se normaliza antes de comparar",
    minimal_reproduction: "node -e importar el helper y llamar normalizar('')",
    proposed_change: "Normalizar la ruta vacia a '.' antes de comparar prefijos",
  };

  await assert.rejects(() => recordDebuggerRound({ project: data.root, id, agentId: "dbg-1", outcome: "AUDITING", diagnosis }),
    /CODE-DEBUG-SCOPE-AUTHORIZATION-REQUIRED: docs\/NOTAS\.md/);
  assert.equal((await readCodeRun(data.root, id)).state, "DEBUGGING", "un rechazo no mueve el estado");

  const autorizado = await recordDebuggerRound({ project: data.root, id, agentId: "dbg-1", outcome: "AUDITING", diagnosis,
    scopeAuthorization: { authorized_by: "orchestrator", reason: "La causa esta documentada fuera del write-set", paths: ["docs/**"] } });
  assert.equal(autorizado.state, "AUDITING");
  const ronda = autorizado.debug_rounds.at(-1);
  assert.equal(ronda.scope_authorization.authorized_by, "orchestrator");
  assert.deepEqual(ronda.scope_authorization.paths, ["docs/**"]);
  assert.equal(autorizado.escalation.scope_authorization.authorized_by, "orchestrator");
  // La vuelta del debugger no consume presupuesto de rondas.
  assert.equal(autorizado.round, 2);

  await assert.rejects(() => recordDebuggerRound({ project: data.root, id, agentId: "dbg-1", outcome: "FAILED",
    diagnosis: { cause: "corta", minimal_reproduction: "x", proposed_change: "y" } }),
  /CODE-DEBUG-DIAGNOSIS-INCOMPLETE: falta cause/);
});

test("el auditor rechaza un reporte vago o incompleto", async (t) => {
  const data = await fixture("reporte"); t.after(data.cleanup);
  const inicial = await startPersistedCodeRun({ project: data.root });
  await entregar(data.root, inicial.unit_id, ["src/feature.mjs"]);
  const base = { project: data.root, id: inicial.unit_id, agentId: "aud-1", runCommand: ejecutorFalso({ exitCode: 1 }) };

  const sinEvidencia = { ...fallo() };
  delete sinEvidencia.evidence;
  await assert.rejects(() => auditRound({ ...base, checkResults: [sinEvidencia] }),
    new RegExp(`CODE-AUDIT-REPORT-VAGUE: ${CHECK}: falta evidence`));

  await assert.rejects(() => auditRound({ ...base, checkResults: [{ ...fallo(), recommendation: "arregla los tests" }] }),
    /CODE-AUDIT-REPORT-VAGUE: .*recommendation no dice qué cambiar/);
  await assert.rejects(() => auditRound({ ...base, checkResults: [{ ...fallo(), recommendation: "Revisar el codigo." }] }),
    /CODE-AUDIT-REPORT-VAGUE/);

  await assert.rejects(() => auditRound({ ...base, checkResults: [] }),
    new RegExp(`CODE-AUDIT-CHECKS-INCOMPLETE: falta ${CHECK}`));
  await assert.rejects(() => auditRound({ ...base, checkResults: [aprobado(), aprobado("Otro check inventado")] }),
    /CODE-AUDIT-CHECKS-INCOMPLETE: sobra Otro check inventado/);
  await assert.rejects(() => auditRound({ ...base, checkResults: [aprobado(), aprobado()] }),
    new RegExp(`CODE-AUDIT-CHECKS-INCOMPLETE: sobra ${CHECK}`));

  assert.equal((await readCodeRun(data.root, inicial.unit_id)).state, "AUDITING", "ningun rechazo persiste una auditoria");

  // Un comando en rojo sin check en FAIL produce igualmente un fallo con evidencia real.
  const fallado = await auditRound({ project: data.root, id: inicial.unit_id, agentId: "aud-1",
    checkResults: [aprobado()],
    runCommand: ejecutorFalso({ exitCode: 2, stdout: "", stderr: "AssertionError: esperado 1 y recibido 0" }) });
  const sintetico = fallado.rounds[0].audit.failures[0];
  assert.match(sintetico.observed, /exit code 2/);
  assert.match(sintetico.evidence, /AssertionError: esperado 1 y recibido 0/);
  assert.match(sintetico.recommendation, /node --version/);
});

test("el máximo es una entrega y un único reintento automático", async (t) => {
  const data = await fixture("presupuesto"); t.after(data.cleanup);
  assert.equal(DEFAULT_MAX_ROUNDS, 2);
  const { id } = await escalar(data.root, { maxRounds: 2 });
  const escalado = await readCodeRun(data.root, id);
  assert.equal(escalado.max_rounds, 2);
  assert.equal(escalado.state, "ESCALATED");
  assert.equal(escalado.rounds.length, 2, "con dos rondas el segundo FAIL ya escala");

  const otro = await fixture("presupuesto-defecto"); t.after(otro.cleanup);
  assert.equal((await startPersistedCodeRun({ project: otro.root })).max_rounds, 2);
  await assert.rejects(() => startPersistedCodeRun({ project: otro.root, maxRounds: 3 }),
    /CODE-RUN-MAX-ROUNDS-INVALID/);
  await assert.rejects(() => startPersistedCodeRun({ project: otro.root }), /CODE-RUN-ALREADY-ACTIVE/);
});

test("infraestructura o binding bloquean la unit sin consumir el reintento", async (t) => {
  const data = await fixture("infra-bloqueada"); t.after(data.cleanup);
  const initial = await startPersistedCodeRun({ project: data.root });
  await entregar(data.root, initial.unit_id, ["src/feature.mjs"]);
  const runner = ejecutorFalso({ exitCode: 1, stderr: "ECONNREFUSED: runner no disponible" });
  const blocked = await auditRound({ project: data.root, id: initial.unit_id, agentId: "aud-1",
    checkResults: [aprobado()], runCommand: runner });
  assert.equal(blocked.state, "ESCALATED");
  assert.equal(blocked.round, 1);
  assert.equal(blocked.rounds.length, 1);
  assert.equal(blocked.rounds[0].audit.result, "BLOCKED");
  assert.match(blocked.transitions.at(-1).reason, /bloqueo sin reintento/);
  assert.equal(runner.calls.length, 1);
});

const IMAGEN = `node@sha256:${"b".repeat(64)}`;
const enDocker = { runner: "docker", image: IMAGEN };

test("un executable ausente en la imagen bloquea por infraestructura sin gastar ronda (#44)", async (t) => {
  const data = await fixture("runner-sin-executable"); t.after(data.cleanup);
  const initial = await startPersistedCodeRun({ project: data.root });
  await entregar(data.root, initial.unit_id, ["src/feature.mjs"]);
  const runner = ejecutorFalso({ exitCode: 127, stdout: "", enforcement: enDocker,
    stderr: "docker: Error response from daemon: failed to create task for container: exec: \"node\": executable file not found in $PATH: unknown." });
  const blocked = await auditRound({ project: data.root, id: initial.unit_id, agentId: "aud-1", checkResults: [aprobado()], runCommand: runner });
  assert.equal(blocked.state, "ESCALATED");
  assert.equal(blocked.round, 1);
  const audit = blocked.rounds[0].audit;
  assert.equal(audit.result, "BLOCKED");
  assert.equal(audit.classification.class, "INFRASTRUCTURE");
  assert.equal(audit.runner_diagnostics[0].code, "RUNNER-EXECUTABLE-MISSING");
  assert.match(audit.failures[0].recommendation, /no es un defecto del candidato/);
  assert.doesNotMatch(audit.failures[0].recommendation, /reproduce/);
  assert.match(blocked.escalation.recovery.commands[0], /^nilo quality:runner:configure --image /);
});

test("una escritura en el workspace de sólo lectura bloquea por infraestructura y nombra la salida (#45)", async (t) => {
  const data = await fixture("runner-erofs"); t.after(data.cleanup);
  const initial = await startPersistedCodeRun({ project: data.root });
  await entregar(data.root, initial.unit_id, ["src/feature.mjs"]);
  const runner = ejecutorFalso({ exitCode: 1, stdout: "", enforcement: enDocker,
    stderr: "failed to load config from /workspace/vite.config.ts\nError: EROFS: read-only file system, open '/workspace/node_modules/.vite-temp/vite.config.ts.timestamp-1727112345-9f8e.mjs'" });
  const blocked = await auditRound({ project: data.root, id: initial.unit_id, agentId: "aud-1", checkResults: [aprobado()], runCommand: runner });
  assert.equal(blocked.state, "ESCALATED");
  assert.equal(blocked.round, 1);
  assert.equal(blocked.rounds[0].audit.classification.class, "INFRASTRUCTURE");
  assert.equal(blocked.escalation.recovery.commands[0], `nilo quality:runner:configure --image ${IMAGEN} --scratch node_modules/.vite-temp --apply`);
  await releaseClaim({ project: data.root, id: initial.unit_id, claimId: "claim-auditor", owner: "aud-1" });
  const paso = (await nextAction({ project: data.root })).next;
  assert.equal(paso.command, blocked.escalation.recovery.commands[0]);
});

test("un fallo de aserción que menciona read-only sigue siendo del candidato", async (t) => {
  const data = await fixture("runner-read-only-funcional"); t.after(data.cleanup);
  const initial = await startPersistedCodeRun({ project: data.root });
  await entregar(data.root, initial.unit_id, ["src/feature.mjs"]);
  const runner = ejecutorFalso({ exitCode: 1, stdout: "", enforcement: enDocker,
    stderr: "AssertionError: expected the field to be read-only but it was writable" });
  const failed = await auditRound({ project: data.root, id: initial.unit_id, agentId: "aud-1", checkResults: [aprobado()], runCommand: runner });
  assert.equal(failed.state, "DEVELOPING");
  assert.equal(failed.round, 2);
  assert.equal(failed.rounds[0].audit.runner_diagnostics, undefined);
});

test("una falla funcional que menciona network conserva el reintento", async (t) => {
  const data = await fixture("network-funcional"); t.after(data.cleanup);
  const initial = await startPersistedCodeRun({ project: data.root });
  await entregar(data.root, initial.unit_id, ["src/feature.mjs"]);
  const runner = ejecutorFalso({ exitCode: 1, stderr: "AssertionError: network validation expected 200 but received 500" });
  const failed = await auditRound({ project: data.root, id: initial.unit_id, agentId: "aud-1",
    checkResults: [aprobado()], runCommand: runner });
  assert.equal(failed.state, "DEVELOPING");
  assert.equal(failed.round, 2);
  assert.equal(failed.rounds[0].audit.result, "FAIL");
  assert.equal(runner.calls.length, 1);
});

test("el log estructurado registra cada transicion y nunca lleva secretos", async (t) => {
  const data = await fixture("logs"); t.after(data.cleanup);
  const inicial = await startPersistedCodeRun({ project: data.root });
  await entregar(data.root, inicial.unit_id, ["src/feature.mjs"]);
  await auditRound({ project: data.root, id: inicial.unit_id, agentId: "aud-1", model: "modelo-y",
    checkResults: [aprobado()],
    runCommand: ejecutorFalso({ exitCode: 0, stdout: "conectado con api_key=SECRETO123 y token: SECRETO456" }) });

  const eventos = await readCodeRunLog(data.root, inicial.unit_id);
  assert.deepEqual(eventos.map((entry) => entry.event), ["create", "start", "developer-round", "audit-round"]);
  for (const evento of eventos) {
    assert.deepEqual(Object.keys(evento).sort(),
      ["agent", "agent_id", "event", "model", "result", "round", "run_id", "state", "ts", "unit_id"]);
    assert.equal(evento.unit_id, inicial.unit_id);
  }
  assert.equal(eventos.at(-1).agent, "auditor");
  assert.equal(eventos.at(-1).result, "PASS");
  assert.equal(eventos.at(-1).state, "COMPLETED");
  assert.equal(eventos[2].agent, "developer");
  assert.equal(eventos[2].round, 1);

  const persistido = await readCodeRun(data.root, inicial.unit_id);
  const salida = persistido.rounds[0].audit.commands[0].stdout;
  assert.match(salida, /api_key=\[REDACTADO\]/);
  assert.match(salida, /token: \[REDACTADO\]/);
  assert.equal(salida.includes("SECRETO123"), false);
  assert.equal(JSON.stringify(eventos).includes("SECRETO"), false, "el log no lleva salidas de comando");
});

const BINARIO = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));

const literal = (value) => new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));

test("la redaccion no deja pasar el token detras de Authorization: Bearer", async (t) => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9.PAYLOAD.SIG";
  const cabecera = `Authorization: Bearer ${jwt}`;
  const curl = 'curl -H "Authorization: Bearer sk_live_ABCDEF" https://api.example.com';
  const cuerpo = '{"authorization": "Bearer sk_live_ABCDEF"}';

  // La asercion es de NO-FUGA: buscar solo [REDACTADO] es lo que dejo pasar el
  // defecto, porque `Authorization: [REDACTADO] <token>` lleva la marca y
  // filtra el secreto igual.
  for (const [entrada, secreto] of [[cabecera, jwt], [curl, "sk_live_ABCDEF"], [cuerpo, "sk_live_ABCDEF"]]) {
    const salida = redactSecrets(entrada);
    assert.doesNotMatch(salida, literal(secreto), `el secreto sobrevive: ${salida}`);
    assert.match(salida, /\[REDACTADO\]/);
  }

  // Las dos formas clave-valor que la suite ya cubria siguen redactadas.
  assert.equal(redactSecrets("conectado con api_key=SECRETO123 y token: SECRETO456"),
    "conectado con api_key=[REDACTADO] y token: [REDACTADO]");

  // Y el no-fuga se comprueba tambien sobre lo persistido, no solo sobre la funcion.
  const data = await fixture("bearer"); t.after(data.cleanup);
  const inicial = await startPersistedCodeRun({ project: data.root });
  await entregar(data.root, inicial.unit_id, ["src/feature.mjs"]);
  await auditRound({ project: data.root, id: inicial.unit_id, agentId: "aud-1",
    checkResults: [aprobado()],
    runCommand: ejecutorFalso({ exitCode: 0, stdout: `${curl}\n${cabecera}`, stderr: cuerpo }) });

  const persistido = JSON.stringify(await readCodeRun(data.root, inicial.unit_id));
  assert.doesNotMatch(persistido, literal("sk_live_ABCDEF"));
  assert.doesNotMatch(persistido, literal("eyJhbGciOiJIUzI1NiJ9"));
  // La evidencia util del fallo no desaparece: tailOf(stderr) sigue con texto.
  const comando = (await readCodeRun(data.root, inicial.unit_id)).rounds[0].audit.commands[0];
  assert.match(comando.stdout, /api\.example\.com/);
  assert.match(comando.stderr, /\[REDACTADO\]/);
});

test("la redaccion cubre los supuestos y los cinco campos de detalle del auditor", async (t) => {
  const data = await fixture("redaccion-detalle"); t.after(data.cleanup);
  const inicial = await startPersistedCodeRun({ project: data.root });
  await writeFile(join(data.root, "src", "feature.mjs"), "export const x = 1;\n", "utf8");
  await recordDeveloperRound({ project: data.root, id: inicial.unit_id, agentId: "dev-1",
    response: {
      summary: "Implementado el helper leyendo la credencial del entorno",
      files_changed: ["src/feature.mjs"],
      assumptions: ["El entorno trae api_key=SECRETO123 y la cabecera Authorization: Bearer sk_live_ABCDEF"],
      direct_tests: [{ command: "node --version", exit_code: 0, stdout: "api_key=SECRETO123", stderr: "Authorization: Bearer sk_live_ABCDEF" }],
    } });

  const detalle = {
    check: CHECK,
    status: "FAIL",
    expected: "responde 200 con la cabecera Authorization: Bearer sk_live_ABCDEF",
    observed: "responde 401 y devuelve token: SECRETO456 en el cuerpo",
    evidence: 'salida de curl -H "Authorization: Bearer sk_live_ABCDEF": HTTP/1.1 401',
    constraint: "contract.invariants prohibe filtrar el valor api_key=SECRETO123",
    recommendation: "sustituye api_key=SECRETO123 por una lectura del entorno y deja de registrarla",
  };
  const fallado = await auditRound({ project: data.root, id: inicial.unit_id, agentId: "aud-1",
    checkResults: [detalle], runCommand: ejecutorFalso({ exitCode: 1, stderr: "1 test fallido" }) });

  const registrado = fallado.rounds[0].audit.checks[0];
  for (const campo of ["expected", "observed", "evidence", "constraint", "recommendation"]) {
    assert.match(registrado[campo], /\[REDACTADO\]/, `${campo} sin redactar`);
  }
  // `check` y `files_changed` se comparan literalmente contra la unit y el diff:
  // redactarlos romperia la cobertura y la verificacion de alcance.
  assert.equal(registrado.check, CHECK);
  assert.deepEqual(fallado.rounds[0].developer.response.files_changed, ["src/feature.mjs"]);
  assert.match(fallado.rounds[0].developer.response.assumptions[0], /\[REDACTADO\]/);
  assert.match(fallado.rounds[0].developer.response.direct_tests[0].stdout, /\[REDACTADO\]/);

  const persistido = JSON.stringify(await readCodeRun(data.root, inicial.unit_id));
  for (const secreto of ["SECRETO123", "SECRETO456", "sk_live_ABCDEF"]) {
    assert.doesNotMatch(persistido, literal(secreto), `${secreto} sobrevive en el run persistido`);
  }
  // El brief de la ronda siguiente reenvia esos campos: tampoco ahi.
  const brief = await developerBrief({ project: data.root, id: inicial.unit_id });
  for (const secreto of ["SECRETO123", "SECRETO456", "sk_live_ABCDEF"]) {
    assert.doesNotMatch(brief.prompt, literal(secreto));
  }
});

test("reiniciar un run terminal archiva la evidencia anterior en vez de sobrescribirla", async (t) => {
  const data = await fixture("archivo"); t.after(data.cleanup);
  const { id } = await escalar(data.root, { maxRounds: 2 });
  await openDebuggingTask({ project: data.root, id });
  await recordDebuggerRound({ project: data.root, id, agentId: "dbg-1", outcome: "FAILED",
    diagnosis: { cause: "El contrato de la unit es irrealizable con el write-set declarado",
      minimal_reproduction: "node --test test/helper.test.mjs sobre el arbol actual",
      proposed_change: "Redefinir la unit ampliando el write-set a test/**" } });
  const anterior = await readCodeRun(data.root, id);
  assert.equal(anterior.state, "FAILED");
  assert.equal(anterior.rounds.length, 2);

  const reiniciado = await startPersistedCodeRun({ project: data.root });
  assert.equal(reiniciado.unit_id, id, "el documento sigue direccionado por unit_id");
  assert.notEqual(reiniciado.run_id, anterior.run_id);
  assert.equal(reiniciado.rounds.length, 0);
  assert.equal(reiniciado.debug_rounds.length, 0);
  assert.equal(reiniciado.state, "DEVELOPING");

  const archivado = join(data.root, ".Nilo", "runtime", "code-runs", "archive",
    `${id}.${anterior.run_id}.json`);
  const guardado = JSON.parse(await readFile(archivado, "utf8"));
  assert.equal(guardado.run_id, anterior.run_id);
  assert.equal(guardado.state, "FAILED");
  assert.equal(guardado.rounds.length, 2, "las rondas del run anterior sobreviven");
  assert.equal(guardado.debug_rounds.length, 1);
  assert.equal(guardado.escalation.audit_reports.length, 2);
  assert.equal(guardado.escalation.diffs.length, 2);
  assert.ok(guardado.escalation.hypotheses.length > 0, "el dossier sobrevive");
  assert.match(reiniciado.transitions[0].reason, literal(`archive/${id}.${anterior.run_id}.json`));

  // Un run vivo sigue sin poder reiniciarse: archivar no relaja la guarda.
  await assert.rejects(() => startPersistedCodeRun({ project: data.root }), /CODE-RUN-ALREADY-ACTIVE/);
});

test("code:run:debug expone en la CLI la autorizacion de alcance del orquestador", async (t) => {
  const data = await fixture("cli-autorizacion"); t.after(data.cleanup);
  const { id } = await escalar(data.root, { maxRounds: 2 });
  await openDebuggingTask({ project: data.root, id });
  await mkdir(join(data.root, "docs"), { recursive: true });
  await writeFile(join(data.root, "docs", "NOTAS.md"), "# notas\n", "utf8");
  await writeFile(join(data.root, "diagnostico.json"), JSON.stringify({
    cause: "El helper falla porque la ruta vacia no se normaliza antes de comparar",
    minimal_reproduction: "node -e importar el helper y llamar normalizar de vacio",
    proposed_change: "Normalizar la ruta vacia antes de comparar prefijos",
  }), "utf8");
  await writeFile(join(data.root, "autorizacion.json"), JSON.stringify({
    authorized_by: "orchestrator",
    reason: "La causa esta documentada fuera del write-set declarado",
    // Los propios ficheros de entrada de la CLI entran en el diff del arbol de
    // trabajo, asi que van tambien en la autorizacion.
    paths: ["docs/**", "diagnostico.json", "autorizacion.json"],
  }), "utf8");

  const cli = (args) => spawnSync(process.execPath, [BINARIO, ...args], { cwd: data.root, encoding: "utf8" });
  const binding = await actorBinding(data.root, id, "dbg-1", "debugger");

  const ayuda = cli(["--help"]);
  assert.equal(ayuda.status, 0);
  assert.match(ayuda.stdout, /code:run:debug .*--scope-authorization PATH/);

  const sin = cli(["code:run:debug", "--project", data.root, "--id", id, "--agent-id", "dbg-1",
    "--claim-id", binding.claimId, "--delegation-id", binding.delegationId,
    "--outcome", "AUDITING", "--diagnosis", "diagnostico.json"]);
  assert.notEqual(sin.status, 0, "sin autorizacion el debugger sigue sujeto al alcance");
  assert.match(`${sin.stdout}${sin.stderr}`, /CODE-DEBUG-SCOPE-AUTHORIZATION-REQUIRED/);
  assert.equal((await readCodeRun(data.root, id)).state, "DEBUGGING", "un rechazo no mueve el estado");

  const con = cli(["code:run:debug", "--project", data.root, "--id", id, "--agent-id", "dbg-1",
    "--claim-id", binding.claimId, "--delegation-id", binding.delegationId,
    "--outcome", "AUDITING", "--diagnosis", "diagnostico.json",
    "--scope-authorization", "autorizacion.json"]);
  assert.equal(con.status, 0, `${con.stdout}${con.stderr}`);

  const documento = await readCodeRun(data.root, id);
  assert.equal(documento.state, "AUDITING");
  const ronda = documento.debug_rounds.at(-1);
  assert.equal(ronda.outcome, "AUDITING");
  assert.equal(ronda.scope_authorization.authorized_by, "orchestrator");
  assert.deepEqual(ronda.scope_authorization.paths, ["docs/**", "diagnostico.json", "autorizacion.json"]);
  assert.ok(Date.parse(ronda.scope_authorization.granted_at) > 0);
  assert.ok(ronda.diff.changed_paths.includes("docs/NOTAS.md"), "toco una ruta fuera del write-set");
  assert.ok(ronda.scope_used.write_paths.includes("docs/**"));
  assert.equal(documento.escalation.scope_authorization.authorized_by, "orchestrator");
});

test("la redaccion no filtra la credencial de ningun esquema de Authorization", async (t) => {
  const credenciales = [
    ["Basic", "dXNlcjpwYXNz"],
    ["Token", "sk-live-AbCdEf0123456789XYZ"],
    ["ApiKey", "k-9f8e7d6c5b4a3210"],
    ["Digest", "ZGlnZXN0LWNyZWRlbmNpYWw"],
  ];
  const digestParametrizado = 'Authorization: Digest username="digest-user-7", realm="internal-realm-9", '
    + 'nonce="nonce-secret-17", uri="/private/report-29", response="response-secret-31"';
  const secretosDigest = ["digest-user-7", "internal-realm-9", "nonce-secret-17", "/private/report-29", "response-secret-31"];
  // Aserciones de NO-FUGA. `Authorization: [REDACTADO] dXNlcjpwYXNz` lleva la
  // marca y filtra igual, asi que buscar [REDACTADO] no prueba nada; es peor
  // que no redactar, porque la marca afirma una redaccion que no ocurrio.
  for (const [esquema, credencial] of credenciales) {
    const salida = redactSecrets(`Authorization: ${esquema} ${credencial}`);
    assert.doesNotMatch(salida, literal(credencial), `${esquema} deja pasar la credencial: ${salida}`);
    assert.equal(salida, "Authorization: [REDACTADO]");
    // La firma no cambia y la funcion se aplica en varios puntos: idempotente.
    assert.equal(redactSecrets(salida), salida);
  }
  const digestRedactado = redactSecrets(digestParametrizado);
  assert.equal(digestRedactado, "Authorization: [REDACTADO]");
  for (const secreto of secretosDigest) assert.doesNotMatch(digestRedactado, literal(secreto));

  // El valor termina en la comilla que lo cierra, no al final de la linea: el
  // resto (URL, codigo HTTP) es evidencia util y sobrevive.
  assert.equal(redactSecrets('{"authorization": "Basic dXNlcjpwYXNz"}'), '{"authorization": "[REDACTADO]"}');
  assert.equal(redactSecrets('curl -H "Authorization: Basic dXNlcjpwYXNz" https://api.example.com'),
    'curl -H "Authorization: [REDACTADO]" https://api.example.com');
  assert.equal(redactSecrets(`curl -H '${digestParametrizado}' https://api.example.com`),
    "curl -H 'Authorization: [REDACTADO]' https://api.example.com");
  // Un `Authorization:` sin valor no se come la linea siguiente.
  assert.equal(redactSecrets("Authorization: Basic dXNlcjpwYXNz\nHost: api.example.com"),
    "Authorization: [REDACTADO]\nHost: api.example.com");
  // Efecto colateral resuelto: la palabra del esquema en prosa ya no se come la siguiente.
  assert.equal(redactSecrets("bearer of the bad news"), "bearer of the bad news");

  // `commandFailure` vive de `tailOf(stderr)`: la traza tiene que salir intacta.
  const traza = ["AssertionError [ERR_ASSERTION]: esperado 1 y recibido 0",
    "    at fichero:12:3", "tests 5 | pass 4 | fail 1"].join("\n");
  assert.equal(redactSecrets(traza), traza, "la redaccion no puede destruir la evidencia del fallo");

  // Y el no-fuga se comprueba tambien sobre lo persistido y sobre el fallo sintetico.
  const data = await fixture("esquemas"); t.after(data.cleanup);
  const inicial = await startPersistedCodeRun({ project: data.root });
  await entregar(data.root, inicial.unit_id, ["src/feature.mjs"]);
  const fallado = await auditRound({ project: data.root, id: inicial.unit_id, agentId: "aud-1",
    checkResults: [aprobado()],
    runCommand: ejecutorFalso({ exitCode: 1,
      stdout: 'curl -H "Authorization: ApiKey k-9f8e7d6c5b4a3210" https://api.example.com',
      stderr: `${digestParametrizado}\nAuthorization: Token sk-live-AbCdEf0123456789XYZ\n${traza}` }) });

  const persistido = JSON.stringify(await readCodeRun(data.root, inicial.unit_id));
  for (const [esquema, credencial] of credenciales) {
    assert.doesNotMatch(persistido, literal(credencial), `${esquema} sobrevive en el run persistido`);
  }
  for (const secreto of secretosDigest) {
    assert.doesNotMatch(persistido, literal(secreto), `Digest parametrizado sobrevive en el run persistido: ${secreto}`);
  }
  const comando = fallado.rounds[0].audit.commands[0];
  assert.match(comando.stdout, /api\.example\.com/, "la URL sigue siendo legible");
  const sintetico = fallado.rounds[0].audit.failures[0];
  assert.match(sintetico.evidence, /AssertionError \[ERR_ASSERTION\]: esperado 1 y recibido 0/);
  assert.match(sintetico.evidence, /at fichero:12:3/);
  assert.match(sintetico.evidence, /tests 5 \| pass 4 \| fail 1/);
});

test("un veredicto no puede aterrizar sobre una ronda distinta de la que audito", async (t) => {
  const data = await fixture("carrera"); t.after(data.cleanup);
  const inicial = await startPersistedCodeRun({ project: data.root });
  await entregar(data.root, inicial.unit_id, ["src/feature.mjs"]);

  // El hueco real: `auditRound` lee el documento y ejecuta el comando de
  // aceptacion FUERA del lock, porque una suite de minutos dentro del lock
  // bloquearia toda operacion sobre la unit. Aqui la auditoria de la ronda 1
  // se queda dentro del comando mientras el run avanza a la ronda 2.
  let soltar;
  let entro;
  const puerta = new Promise((resolve) => { soltar = resolve; });
  const dentro = new Promise((resolve) => { entro = resolve; });
  const lento = async () => {
    entro();
    await puerta;
    return { exit_code: 0, stdout: "todo verde", stderr: "" };
  };

  const lenta = auditRound({ project: data.root, id: inicial.unit_id, agentId: "aud-1",
    checkResults: [aprobado()], runCommand: lento });
  await dentro;

  const fallado = await auditRound({ project: data.root, id: inicial.unit_id, agentId: "aud-1",
    checkResults: [fallo()], runCommand: ejecutorFalso({ exitCode: 1, stderr: "1 test fallido" }) });
  assert.equal(fallado.state, "DEVELOPING");
  assert.equal(fallado.round, 2);
  await entregar(data.root, inicial.unit_id, ["src/feature2.mjs"]);
  assert.equal((await readCodeRun(data.root, inicial.unit_id)).state, "AUDITING");

  soltar();
  await assert.rejects(lenta, (error) => {
    // Con el fix, el error ahora es CODE-RUN-ROUND-MOVED en vez de
    // CODE-RUN-ACTOR-CLAIM-MISMATCH. La verificación de que la ronda
    // coincida ocurre después de la verificación del actor, así que si la
    // ronda se movió, el veredicto se rechaza sin tocar el documento.
    assert.match(error.message, /^CODE-RUN-ROUND-MOVED/);
    return true;
  });

  const persistido = await readCodeRun(data.root, inicial.unit_id);
  assert.equal(persistido.state, "AUDITING", "el veredicto viejo no cierra el run");
  assert.equal(persistido.round, 2);
  assert.equal(persistido.rounds[1].audit, null, "la ronda 2 no se queda con la auditoria de la ronda 1");
  assert.equal(persistido.rounds[0].audit.agent_id, "aud-1", "la ronda 1 conserva su propio veredicto");
  assert.equal(persistido.rounds[0].audit.result, "FAIL");
  assert.equal(persistido.transitions.some((entry) => entry.to === "COMPLETED"), false);
  // Ni auditoria parcial ni transicion: el rechazo tampoco deja evento en el log.
  const eventos = await readCodeRunLog(data.root, inicial.unit_id);
  assert.equal(eventos.filter((entry) => entry.event === "audit-round").length, 1);

  // El auditor relee y audita la entrega que ahora esta activa; nada queda bloqueado.
  const cerrado = await auditRound({ project: data.root, id: inicial.unit_id, agentId: "aud-1",
    checkResults: [aprobado()], runCommand: ejecutorFalso() });
  assert.equal(cerrado.state, "COMPLETED");
  assert.equal(cerrado.rounds[1].audit.agent_id, "aud-1");
  assert.equal(cerrado.rounds[1].audit.result, "PASS");
});

test("auditoría y debugger usan claims independientes de sus roles", async (t) => {
  const data = await fixture("ciclo-role-constante"); t.after(data.cleanup);
  const inicial = await startPersistedCodeRun({ project: data.root });
  const unitId = inicial.unit_id;

  // El claim se crea en la fase develop con role="developer" (assigned_role de la unit).
  const devBinding = await actorBinding(data.root, unitId, "dev-1", "developer");
  await writeFile(join(data.root, "src", "feature.mjs"), "export const x = 1;\n", "utf8");
  const tras_dev = await rawRecordDeveloperRound({
    project: data.root, id: unitId, agentId: "dev-1", model: "modelo-x",
    response: respuesta(["src/feature.mjs"]),
    ...devBinding
  });
  assert.equal(tras_dev.state, "AUDITING");

  // Auditoría exige su claim independiente de auditor.
  const audBinding = await actorBinding(data.root, unitId, "aud-1", "auditor");
  const tras_audit = await rawAuditRound({
    project: data.root, id: unitId, agentId: "aud-1", model: "modelo-y",
    checkResults: [fallo()], runCommand: ejecutorFalso({ exitCode: 1, stderr: "1 test fallido" }),
    ...audBinding
  });
  assert.equal(tras_audit.state, "DEVELOPING");
  assert.equal(tras_audit.round, 2);

  // Segunda ronda de desarrollo
  const devBinding2 = await actorBinding(data.root, unitId, "dev-1", "developer");
  const tras_dev2 = await rawRecordDeveloperRound({
    project: data.root, id: unitId, agentId: "dev-1", model: "modelo-x",
    response: respuesta(["src/feature2.mjs"]),
    ...devBinding2
  });
  assert.equal(tras_dev2.state, "AUDITING");

  // Una falla de infraestructura bloquea la unit y escala al debugger.
  const audBinding2 = await actorBinding(data.root, unitId, "aud-1", "auditor");
  const tras_audit2 = await rawAuditRound({
    project: data.root, id: unitId, agentId: "aud-1", model: "modelo-y",
    checkResults: [aprobado()], runCommand: ejecutorFalso({ exitCode: 1, stderr: "ECONNREFUSED: runner no disponible" }),
    ...audBinding2
  });
  assert.equal(tras_audit2.state, "ESCALATED");
  assert.notEqual(tras_audit2.escalation, null);
  assert.equal((await getWorkItem(data.root, unitId)).item.status, "BLOCKED");

  // Abre la tarea de depuración
  const escalado = await openDebuggingTask({ project: data.root, id: unitId });
  assert.equal(escalado.state, "DEBUGGING");

  // El claim auditor ya no autoriza al debugger. Se libera y se adquiere el
  // claim debugger por la API pública desde BLOCKED, sin editar runtime.
  await releaseClaim({ project: data.root, id: unitId, claimId: audBinding2.claimId, owner: "aud-1" });
  const debuggerClaim = await claimWorkItem({ project: data.root, id: unitId, owner: "dbg-1", role: "debugger", ttlSeconds: 60 });
  const debuggerDelegation = await dispatchDelegation(data.root, unitId, "dbg-1", "debugger");
  const tras_debug = await rawRecordDebuggerRound({
    project: data.root, id: unitId, agentId: "dbg-1", model: "modelo-z",
    outcome: "FAILED",
    diagnosis: {
      cause: "El contrato de la unit es irrealizable con el write-set declarado",
      minimal_reproduction: "node --test test/helper.test.mjs sobre el árbol actual",
      proposed_change: "Redefinir la unit ampliando el write-set a test/**"
    },
    claimId: debuggerClaim.claim_id, delegationId: debuggerDelegation,
  });
  assert.equal(tras_debug.state, "FAILED");

  // Verificar que todos usan claims y delegaciones válidas
  const persistido = await readCodeRun(data.root, unitId);
  for (const ronda of persistido.rounds) {
    // Desarrollo conserva el claim del assigned_role.
    if (ronda.developer?.agent_id === "dev-1") {
      assert.equal(ronda.developer.claim_id, "claim-developer");
    }
    // Auditoría usa su claim independiente.
    if (ronda.audit?.agent_id === "aud-1") {
      assert.equal(ronda.audit.claim_id, "claim-auditor");
    }
  }
  // Debug usa su claim independiente, adquirido desde BLOCKED.
  if (persistido.debug_rounds.length > 0) {
    const dbgRound = persistido.debug_rounds[0];
    assert.equal(dbgRound.claim_id, debuggerClaim.claim_id);
  }
});

// El proyecto declara un runner Docker y lo habilita; `code:run:audit` lo
// ignoraba y llamaba a `runExecutionProposal` sin runner, asi que la operacion
// caia al carril de autoridad externa y moria con EXTERNAL-AUTHORITY-REQUIRED
// aunque el aislamiento estuviera configurado y verificado. Todas las demas
// pruebas de auditoria inyectan `runCommand`, que se salta este camino entero:
// por eso nadie lo vio.
test("code:run:audit usa el runner que el proyecto declara, no el carril de autoridad externa", async (t) => {
  const data = await fixture("audit-runner"); t.after(data.cleanup);
  const configPath = join(data.root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.execution.runners.docker.enabled = true;
  config.execution.runners.docker.image = `nilo-test@sha256:${"a".repeat(64)}`;
  await writeFile(configPath, JSON.stringify(config, null, 2), "utf8");

  const documento = await startPersistedCodeRun({ project: data.root, unit: unidad() });
  await entregar(data.root, documento.unit_id, ["src/feature1.mjs"]);
  assert.equal((await readCodeRun(data.root, documento.unit_id)).state, "AUDITING");

  // El claim del auditor tiene que existir antes de planificar: la proposal se
  // liga a el, y el candidato se captura con el arbol ya entregado.
  const actor = await actorBinding(data.root, documento.unit_id, "aud-1", "auditor");
  // `requireExecutionClaim` compara el write_set del claim contra el de la unit;
  // el claim sintetizado de estas pruebas no lo lleva.
  const claimPath = join(harnessPaths(data.root).claims, `${documento.unit_id}.json`);
  const claim = JSON.parse(await readFile(claimPath, "utf8"));
  await writeFile(claimPath, JSON.stringify({ ...claim, write_set: unidad().scope.write_paths }), "utf8");

  const proposal = await createExecutionProposal({ project: data.root, workItemId: documento.unit_id,
    command: unidad().acceptance.test_command, claimId: actor.claimId, owner: "aud-1" });
  const approval = await approveExecutionProposal({ project: data.root, proposal: proposal.path,
    approvedBy: "dueño", apply: true });

  // La imagen fijada no existe en esta maquina, asi que el runner falla cerrado
  // al verificarla. Ese es justamente el punto: el fallo demuestra que ahora se
  // consulta al runner en vez de exigir una autoridad externa que la CLI no
  // sabe suministrar.
  await assert.rejects(
    () => auditRound({ project: data.root, id: documento.unit_id, agentId: "aud-1",
      checkResults: [aprobado()], proposal: proposal.path, approval: approval.path }),
    (error) => {
      assert.doesNotMatch(error.message, /EXTERNAL-AUTHORITY-REQUIRED/);
      assert.match(error.message, /DOCKER-LOCAL-PINNED-IMAGE-UNAVAILABLE/);
      return true;
    },
  );
});

// El presupuesto de rondas lo define el run; quién puede reclamar la unit lo
// decide `item.status`. Mientras cada uno se escribió por su lado, agotar el
// presupuesto dejaba el run en ESCALATED con la unit en READY: el debugger sólo
// reclama desde BLOCKED, así que el ciclo se paraba sin rol que lo continuara.
test("agotar el presupuesto deja la unit donde el debugger sí puede reclamarla", async (t) => {
  const data = await fixture("escalacion-reclamable"); t.after(data.cleanup);
  const documento = await startPersistedCodeRun({ project: data.root });
  const unitId = documento.unit_id;
  const ejecutor = ejecutorFalso({ exitCode: 1, stdout: "", stderr: "1 test fallido" });

  await entregar(data.root, unitId, ["src/feature1.mjs"]);
  const primera = await auditRound({ project: data.root, id: unitId, agentId: "aud-1", model: "modelo-y",
    checkResults: [fallo()], runCommand: ejecutor });
  assert.equal(primera.state, "DEVELOPING");
  assert.equal((await getWorkItem(data.root, unitId)).item.status, "READY",
    "con rondas por gastar la unit vuelve a quien la implementa");

  await entregar(data.root, unitId, ["src/feature2.mjs"]);
  const segunda = await auditRound({ project: data.root, id: unitId, agentId: "aud-1", model: "modelo-y",
    checkResults: [fallo()], runCommand: ejecutor });
  assert.equal(segunda.state, "ESCALATED");
  assert.equal((await getWorkItem(data.root, unitId)).item.status, "BLOCKED");

  // La prueba real no es el estado escrito, sino que el rol que toca pueda
  // reclamar la unit por la API pública, sin editar el estado a mano.
  await releaseClaim({ project: data.root, id: unitId, claimId: "claim-auditor", owner: "aud-1" });
  const debuggerClaim = await claimWorkItem({ project: data.root, id: unitId, owner: "dbg-1", role: "debugger", ttlSeconds: 60 });
  assert.equal(debuggerClaim.role, "debugger");
  const abierto = await openDebuggingTask({ project: data.root, id: unitId });
  assert.equal(abierto.state, "DEBUGGING");
  assert.equal((await getWorkItem(data.root, unitId)).item.status, "IN_PROGRESS",
    "abrir la depuración no le quita el claim al debugger que ya la reclamó");
});

// Un presupuesto de una sola ronda escala en el primer FAIL. La regla que movía
// la unit vivía en `history` y contaba dos ciclos, así que ni siquiera llegaba a
// mirar el presupuesto del run.
test("con una sola ronda de presupuesto la escalación también entrega la unit", async (t) => {
  const data = await fixture("escalacion-una-ronda"); t.after(data.cleanup);
  const documento = await startPersistedCodeRun({ project: data.root, maxRounds: 1 });
  const unitId = documento.unit_id;
  await entregar(data.root, unitId, ["src/feature1.mjs"]);
  const auditada = await auditRound({ project: data.root, id: unitId, agentId: "aud-1", model: "modelo-y",
    checkResults: [fallo()], runCommand: ejecutorFalso({ exitCode: 1, stdout: "", stderr: "1 test fallido" }) });
  assert.equal(auditada.state, "ESCALATED");
  assert.equal((await getWorkItem(data.root, unitId)).item.status, "BLOCKED");
  await releaseClaim({ project: data.root, id: unitId, claimId: "claim-auditor", owner: "aud-1" });
  assert.equal((await claimWorkItem({ project: data.root, id: unitId, owner: "dbg-1", role: "debugger", ttlSeconds: 60 })).role, "debugger");
});

// `code:run:audit` da el PASS y entrega la unit al orquestador en el mismo paso,
// pero el certificado que `close` exige sólo se abría en AWAITING_AUDIT: el PASS
// cerraba la única puerta que llevaba al certificado. La ventana es del auditor
// que acaba de dar ese PASS, mientras conserve su claim, y de nadie más.
test("tras el PASS del run el auditor aún puede certificar, y sólo él, y sólo PASS", async (t) => {
  const data = await fixture("ventana-de-certificacion"); t.after(data.cleanup);
  const documento = await startPersistedCodeRun({ project: data.root });
  const unitId = documento.unit_id;
  await entregar(data.root, unitId, ["src/feature1.mjs"]);
  const cerrado = await auditRound({ project: data.root, id: unitId, agentId: "aud-1", model: "modelo-y",
    checkResults: [aprobado()], runCommand: ejecutorFalso({ exitCode: 0, stdout: "todo verde" }) });
  assert.equal(cerrado.state, "COMPLETED");
  assert.equal((await getWorkItem(data.root, unitId)).item.status, "AWAITING_ORCHESTRATOR");

  const certificar = (overrides = {}) => createAuditReceipt({ project: data.root, id: unitId, auditorAgent: "aud-1",
    verdict: "PASS", runId: "cert-1", qualityPlan: ".Nilo/runtime/quality/plans/none.json", ...overrides });

  // El claim del auditor sirve para ejecutar la calidad que respalda el certificado.
  const { item } = await getWorkItem(data.root, unitId);
  const claimPath = join(harnessPaths(data.root).claims, `${unitId}.json`);
  const claim = JSON.parse(await readFile(claimPath, "utf8"));
  await writeFile(claimPath, JSON.stringify({ ...claim, write_set: item.write_set }), "utf8");
  const execution = await requireExecutionClaim(data.root, unitId, { claimId: "claim-auditor", owner: "aud-1", role: "auditor" });
  assert.equal(execution.claim.role, "auditor");

  // Pasa la puerta de estado: lo que falta es el plan de calidad, no la ventana.
  await assert.rejects(certificar(), /No existe quality plan/);
  // El auditor ya dio PASS: un certificado de otro veredicto contradiría el historial.
  await assert.rejects(certificar({ verdict: "FAIL" }), /AUDIT-CERTIFICATE-VERDICT-MISMATCH/);
  // Otro auditor no hereda la ventana.
  await assert.rejects(certificar({ auditorAgent: "aud-2" }), /no espera auditoria/);

  // Soltar el claim la cierra: en adelante la unit es del orquestador.
  await releaseClaim({ project: data.root, id: unitId, claimId: "claim-auditor", owner: "aud-1" });
  await assert.rejects(certificar(), /no espera auditoria/);
  await assert.rejects(requireExecutionClaim(data.root, unitId, { claimId: "claim-auditor", owner: "aud-1", role: "auditor" }),
    /EXECUTION-CLAIM-REQUIRED/);
});

test("un debugger sólo reabre la certificación tras recuperación INFRASTRUCTURE y Quality Run V2 PASS", async (t) => {
  const data = await fixture("certificacion-infra-debug"); t.after(data.cleanup);
  const initial = await startPersistedCodeRun({ project: data.root });
  const unitId = initial.unit_id;
  await entregar(data.root, unitId, ["src/feature1.mjs"]);
  const escalado = await auditRound({ project: data.root, id: unitId, agentId: "aud-1", model: "modelo-y",
    checkResults: [aprobado()], runCommand: ejecutorFalso({ exitCode: 1, stderr: "ECONNREFUSED: runner no disponible" }) });
  assert.equal(escalado.escalation.recovery.class, "INFRASTRUCTURE");
  await soltarAuditor(data, unitId);
  await openDebuggingTask({ project: data.root, id: unitId });
  await recordDebuggerRound({ project: data.root, id: unitId, agentId: "dbg-1", outcome: "COMPLETED",
    diagnosis: { cause: "El runner aislado ya tiene su mount correcto", minimal_reproduction: "la conexión rechazada ocurría en el runner", proposed_change: "reconfigurar el runner y repetir calidad independiente" } });
  await releaseClaim({ project: data.root, id: unitId, claimId: "claim-debugger", owner: "dbg-1" });

  const paths = harnessPaths(data.root);
  const auditorClaim = await claimWorkItem({ project: data.root, id: unitId, owner: "aud-2", role: "auditor", ttlSeconds: 60 });
  assert.equal(auditorClaim.role, "auditor");
  const planPath = ".Nilo/runtime/quality/plans/infra-v2.json";
  const planAbsolute = join(data.root, ...planPath.split("/"));
  await mkdir(join(paths.runtime, "quality", "plans"), { recursive: true });
  await mkdir(join(paths.runtime, "quality", "runs", unitId), { recursive: true });
  const current = candidate(data.root);
  const plan = { schema_version: "2.0.0", work_item_id: unitId, validation_scope: "candidate-diff-and-direct-acceptance-only", status: "READY", head: current };
  await writeFile(planAbsolute, JSON.stringify(plan), "utf8");
  const run = { ok: true, results: [], candidate: current, binding_unchanged: true, agent_id: "aud-2", role: "auditor",
    work_item_id: unitId, quality_plan_sha256: sha256(await readFile(planAbsolute)) };
  await writeFile(join(paths.runtime, "quality", "runs", unitId, "infra-v2.json"), JSON.stringify(run), "utf8");

  const receipt = await createAuditReceipt({ project: data.root, id: unitId, auditorAgent: "aud-2", verdict: "PASS", runId: "infra-v2", qualityPlan: planPath });
  assert.equal(receipt.receipt.body.certification_source, "infrastructure-debug-complete");
  const runPath = join(paths.codeRuns, `${unitId}.json`);
  const altered = JSON.parse(await readFile(runPath, "utf8"));
  altered.escalation.recovery.class = "LOCAL_IMPLEMENTATION";
  await writeFile(runPath, JSON.stringify(altered), "utf8");
  const verified = await verifyAuditReceipt(data.root, receipt.path.slice(data.root.length + 1).replaceAll("\\", "/"), { id: unitId });
  assert.match(verified.errors.join("\n"), /recuperación INFRASTRUCTURE/);
  await releaseClaim({ project: data.root, id: unitId, claimId: auditorClaim.claim_id, owner: "aud-2" });
  await assert.rejects(claimWorkItem({ project: data.root, id: unitId, owner: "aud-2", role: "auditor", ttlSeconds: 60 }), /no puede reclamar.*AWAITING_ORCHESTRATOR/);
  await assert.rejects(createAuditReceipt({ project: data.root, id: unitId, auditorAgent: "aud-2", verdict: "PASS", runId: "infra-v2-other", qualityPlan: planPath }), /no espera auditoria/);
});

// La aprobación de ejecución va atada al claim_id del auditor, que caduca (900 s)
// antes que la ventana (`--expires-in`, hasta 24 h). Reproducido: con el claim
// vencido la aprobación deja de servir aunque siga vigente; un heartbeat, en
// cambio, conserva el claim_id y la aprobación sigue valiendo.
test("next avisa cuando el claim del auditor vence antes que la aprobación que lo lleva", async (t) => {
  const data = await fixture("claim-vs-ventana"); t.after(data.cleanup);
  const documento = await startPersistedCodeRun({ project: data.root });
  const unitId = documento.unit_id;
  await entregar(data.root, unitId, ["src/feature.mjs"]);
  await releaseClaim({ project: data.root, id: unitId, claimId: "claim-developer", owner: "dev-1" });
  const claim = await claimWorkItem({ project: data.root, id: unitId, owner: "aud-1", role: "auditor", ttlSeconds: 600 });
  const proposal = await createExecutionProposal({ project: data.root, workItemId: unitId,
    command: "node --version", claimId: claim.claim_id, owner: claim.owner, expiresInSeconds: 3600 });

  // Sin runner, una proposal sin aprobar no es una vía: next no pide aprobarla (C1, 5.12.0);
  // desde 8.0.0 Nilo aprovisiona el runner él mismo (T3).
  const esperando = await nextAction({ project: data.root });
  assert.equal(esperando.next.command, "nilo tools:ensure runner --apply");
  assert.ok(!esperando.next.owner_decision);

  await approveExecutionProposal({ project: data.root, proposal: proposal.path, approvedBy: "owner", apply: true });
  const aprobada = (await nextAction({ project: data.root })).next;
  assert.match(aprobada.why, /al claim le quedan [0-9]+s y a la aprobación 3[0-9]{3}s/);
  assert.match(aprobada.why, /nilo heartbeat/);

  // Reproducción: renovar conserva el claim_id, y con él la aprobación sigue sirviendo.
  const renovado = await heartbeatClaim({ project: data.root, id: unitId, claimId: claim.claim_id, owner: "aud-1", ttlSeconds: 7200 });
  assert.equal(renovado.claim_id, claim.claim_id);
  await requireExecutionClaim(data.root, unitId, { claimId: claim.claim_id, owner: "aud-1", role: "auditor" });
  assert.doesNotMatch((await nextAction({ project: data.root })).next.why, /al claim le quedan/);

  // Reproducción: con el claim vencido la aprobación, aún vigente, ya no sirve.
  const claimPath = join(harnessPaths(data.root).claims, `${unitId}.json`);
  await writeFile(claimPath, JSON.stringify({ ...renovado, expires_at: new Date(Date.now() - 1000).toISOString() }), "utf8");
  await assert.rejects(requireExecutionClaim(data.root, unitId, { claimId: claim.claim_id, owner: "aud-1", role: "auditor" }), /EXECUTION-CLAIM-REQUIRED/);
});

// El certificado necesita un plan de calidad aprobado y ejecutado: `next` no
// puede mandar a `audit:create --quality-plan PATH` sin decir de dónde sale PATH.
test("next explica los prerrequisitos del certificado tras el PASS del run", async (t) => {
  const data = await fixture("prerrequisitos-del-certificado"); t.after(data.cleanup);
  const documento = await startPersistedCodeRun({ project: data.root });
  const unitId = documento.unit_id;
  await entregar(data.root, unitId, ["src/feature1.mjs"]);
  await auditRound({ project: data.root, id: unitId, agentId: "aud-1", model: "modelo-y",
    checkResults: [aprobado()], runCommand: ejecutorFalso({ exitCode: 0, stdout: "todo verde" }) });
  // El claim del fixture nace corto y `next` prioriza renovarlo.
  await heartbeatClaim({ project: data.root, id: unitId, claimId: "claim-auditor", owner: "aud-1", ttlSeconds: 900 });
  const { next } = await nextAction({ project: data.root });
  assert.match(next.command, /^nilo audit:create /);
  for (const paso of ["quality:plan", "quality:approve", "quality:run"]) assert.ok(next.why.includes(paso), `${paso} en: ${next.why}`);
  assert.ok(next.why.indexOf("quality:plan") < next.why.indexOf("quality:approve") && next.why.indexOf("quality:approve") < next.why.indexOf("quality:run"));
});

/** Runner con las garantías de aislamiento que exige quality:run; en el host es Docker. */
function runnerConfiable() {
  return {
    enforces_network: true, isolates_credentials: true, confines_workspace: true,
    run: async () => { const now = new Date().toISOString();
      return { exit_code: 0, stdout: "ok", stderr: "", started_at: now, finished_at: now, enforcement: { network_enforced: true } }; },
  };
}

function gitEn(root, args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

async function vencerClaim(root, id) {
  const claimPath = join(harnessPaths(root).claims, `${id}.json`);
  const claim = JSON.parse(await readFile(claimPath, "utf8"));
  await writeFile(claimPath, JSON.stringify({ ...claim, expires_at: new Date(Date.now() - 1000).toISOString() }), "utf8");
}

/** PASS de code:run:audit con el candidato ya commiteado, como lo deja un flujo real antes de certificar. */
async function passSinCertificar(data, id) {
  const configPath = join(data.root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.quality.validations = ["unit", "integration", "build"].map((category) => ({ id: category, category, scope: "src", command: "node --version" }));
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  const base = gitEn(data.root, ["rev-parse", "HEAD"]);
  await startPersistedCodeRun({ project: data.root });
  await entregar(data.root, id, ["src/feature1.mjs"]);
  await auditRound({ project: data.root, id, agentId: "aud-1", model: "modelo-y",
    checkResults: [aprobado()], runCommand: ejecutorFalso({ exitCode: 0, stdout: "todo verde" }) });
  // Commitear no cambia el contenido: el candidato aprobado sigue siendo el mismo.
  gitEn(data.root, ["add", "src/feature1.mjs"]); gitEn(data.root, ["commit", "-m", "candidato"]);
  return base;
}

// #43: instalaciones que ya perdieron el evento del developer antes de H1. El
// run tiene el PASS y la entrega; el historial sólo el veredicto del auditor.
async function passSinEventoDeDeveloper(data, id, runId) {
  const base = await passSinCertificar(data, id);
  const historyPath = join(harnessPaths(data.root).workHistoryEvents, `${id}.json`);
  const history = JSON.parse(await readFile(historyPath, "utf8"));
  await writeFile(historyPath, JSON.stringify({ ...history, events: history.events.filter((event) => event.role !== "developer") }), "utf8");
  assert.equal((await readCodeRun(data.root, id)).state, "COMPLETED");
  await vencerClaim(data.root, id);
  const auditor = await claimWorkItem({ project: data.root, id, owner: "aud-1", role: "auditor", ttlSeconds: 900 });

  const plan = await buildQualityPlan({ project: data.root, id, base });
  const planPath = plan.path.slice(data.root.length + 1).replaceAll("\\", "/");
  const approval = await approveQualityExecution({ project: data.root, qualityPlan: planPath, approvedBy: "owner",
    allowUnrestrictedNetwork: true, apply: true, claimId: auditor.claim_id, owner: "aud-1" });
  await executeQualityPlan({ project: data.root, qualityPlan: planPath, role: "auditor", runId,
    executionApproval: approval.path, executionRunner: runnerConfiable(), claimId: auditor.claim_id, owner: "aud-1" });
  return { auditor, planPath };
}

test("audit:create certifica desde el code-run aunque el historial perdió el evento del developer (#43)", async (t) => {
  const data = await fixture("historial-sin-developer"); t.after(data.cleanup);
  const id = unidad().id;
  const { planPath } = await passSinEventoDeDeveloper(data, id, "cert-43");
  // El developer de la entrega no puede certificarla, aunque el historial ya no lo nombre.
  await assert.rejects(createAuditReceipt({ project: data.root, id, auditorAgent: "dev-1", verdict: "PASS", runId: "cert-43", qualityPlan: planPath }),
    /no espera auditoria|independiente/);
  const receipt = await createAuditReceipt({ project: data.root, id, auditorAgent: "aud-1", verdict: "PASS", runId: "cert-43", qualityPlan: planPath });
  const run = await readCodeRun(data.root, id);
  assert.deepEqual(receipt.receipt.body.developer, { agent_id: "dev-1", run_id: `code-run-${run.run_id}-developer-1` });
  assert.equal(receipt.receipt.body.candidate_execution_source, "code-run");
});

// #46: el cierre miraba sólo el historial para decidir si había candidato, así
// que eximía la unit y descartaba en silencio el recibo PASS de H2.
test("close:prepare exige y adjunta el recibo aunque el historial perdió el evento del developer (#46)", async (t) => {
  const data = await fixture("cierre-sin-developer"); t.after(data.cleanup);
  const id = unidad().id;
  const { auditor, planPath } = await passSinEventoDeDeveloper(data, id, "cert-46");
  const receipt = await createAuditReceipt({ project: data.root, id, auditorAgent: "aud-1", verdict: "PASS", runId: "cert-46", qualityPlan: planPath });
  const receiptPath = receipt.path.slice(data.root.length + 1).replaceAll("\\", "/");
  await releaseClaim({ project: data.root, id, claimId: auditor.claim_id, owner: "aud-1" });

  const { item } = await getWorkItem(data.root, id);
  assert.equal((await verifyRequiredRoles(data.root, id, item)).produced_candidate, true);
  assert.equal((await readHistory(data.root, id)).events.some((event) => event.role === "developer"), false);
  const orchestrator = await claimWorkItem({ project: data.root, id, owner: "owner", role: "orchestrator", ttlSeconds: 900 });
  await assert.rejects(prepareClose({ project: data.root, id, claimId: orchestrator.claim_id, owner: "owner" }), /requiere audit receipt PASS/);
  const prepared = await prepareClose({ project: data.root, id, claimId: orchestrator.claim_id, owner: "owner", auditReceipt: receiptPath });
  assert.equal(prepared.proposal.body.audit_exemption, null);
  assert.deepEqual(prepared.proposal.body.audit, { path: receiptPath, body_sha256: receipt.receipt.body_sha256 });
  const closed = await closeProject({ project: data.root, proposal: prepared.path.slice(data.root.length + 1).replaceAll("\\", "/"), apply: true });
  assert.equal(closed.applied, true, closed.errors.join("\n"));
});

test("close:prepare adjunta un recibo PASS válido aunque no encuentre el candidato, en vez de eximir (#46)", async (t) => {
  const data = await fixture("cierre-recibo-sin-candidato"); t.after(data.cleanup);
  const id = unidad().id;
  const { auditor, planPath } = await passSinEventoDeDeveloper(data, id, "cert-46b");
  const receipt = await createAuditReceipt({ project: data.root, id, auditorAgent: "aud-1", verdict: "PASS", runId: "cert-46b", qualityPlan: planPath });
  const receiptPath = receipt.path.slice(data.root.length + 1).replaceAll("\\", "/");
  await releaseClaim({ project: data.root, id, claimId: auditor.claim_id, owner: "aud-1" });
  // Sin run ni evento de developer, el cierre no ve candidato; el recibo sigue siendo válido.
  await rm(join(harnessPaths(data.root).codeRuns, `${id}.json`));
  assert.equal((await verifyRequiredRoles(data.root, id, (await getWorkItem(data.root, id)).item)).produced_candidate, false);
  const orchestrator = await claimWorkItem({ project: data.root, id, owner: "owner", role: "orchestrator", ttlSeconds: 900 });
  const prepared = await prepareClose({ project: data.root, id, claimId: orchestrator.claim_id, owner: "owner", auditReceipt: receiptPath });
  assert.equal(prepared.proposal.body.audit_exemption, null);
  assert.equal(prepared.proposal.body.audit.path, receiptPath);
});

// #40: el claim del auditor vence mientras el propietario aprueba la calidad.
// Antes nadie podía volver a firmar y close:prepare fallaba sin ruta a DONE.
test("tras un PASS sin recibo, el mismo auditor vuelve a reclamar y la unit llega a DONE (#40)", async (t) => {
  const data = await fixture("pass-sin-recibo"); t.after(data.cleanup);
  const id = unidad().id;
  const base = await passSinCertificar(data, id);
  await vencerClaim(data.root, id);

  const paso = (await nextAction({ project: data.root })).next;
  assert.equal(paso.command, `nilo claim --id ${id} --owner aud-1 --role auditor`);
  assert.match(paso.why, /certificación quedó pendiente/);

  await assert.rejects(claimWorkItem({ project: data.root, id, owner: "aud-2", role: "auditor", ttlSeconds: 900 }),
    /^Error: CERTIFICATION-OTHER-AUDITOR: Rol auditor no puede reclamar/);
  const auditor = await claimWorkItem({ project: data.root, id, owner: "aud-1", role: "auditor", ttlSeconds: 900 });
  assert.equal((await getWorkItem(data.root, id)).item.status, "AWAITING_ORCHESTRATOR", "reclamar no mueve la unit");
  assert.match((await nextAction({ project: data.root })).next.command, new RegExp(`^nilo audit:create --id ${id} --auditor-agent aud-1 `));

  const plan = await buildQualityPlan({ project: data.root, id, base });
  assert.equal(plan.plan.status, "READY");
  const planPath = plan.path.slice(data.root.length + 1).replaceAll("\\", "/");
  const approval = await approveQualityExecution({ project: data.root, qualityPlan: planPath, approvedBy: "owner",
    allowUnrestrictedNetwork: true, apply: true, claimId: auditor.claim_id, owner: "aud-1" });
  await executeQualityPlan({ project: data.root, qualityPlan: planPath, role: "auditor", runId: "cert-40",
    executionApproval: approval.path, executionRunner: runnerConfiable(), claimId: auditor.claim_id, owner: "aud-1" });
  const receipt = await createAuditReceipt({ project: data.root, id, auditorAgent: "aud-1", verdict: "PASS", runId: "cert-40", qualityPlan: planPath });
  assert.equal(receipt.receipt.body.certification_source, "code-run-audit-pass");
  const receiptPath = receipt.path.slice(data.root.length + 1).replaceAll("\\", "/");

  // Con el recibo emitido no se certifica dos veces, ni con claim vivo ni volviendo a reclamar.
  await assert.rejects(createAuditReceipt({ project: data.root, id, auditorAgent: "aud-1", verdict: "PASS", runId: "cert-40-bis", qualityPlan: planPath }),
    /no espera auditoria/);
  assert.match((await nextAction({ project: data.root })).next.command, /^nilo release --id .* --owner aud-1$/);
  await releaseClaim({ project: data.root, id, claimId: auditor.claim_id, owner: "aud-1" });
  await assert.rejects(claimWorkItem({ project: data.root, id, owner: "aud-1", role: "auditor", ttlSeconds: 900 }), /^Error: CERTIFICATION-RECEIPT-ISSUED: /);

  const orchestrator = await claimWorkItem({ project: data.root, id, owner: "owner", role: "orchestrator", ttlSeconds: 900 });
  assert.equal((await nextAction({ project: data.root })).next.command,
    `nilo close:prepare --id ${id} --claim-id ${orchestrator.claim_id} --owner owner --audit-receipt ${receiptPath}`);
  const prepared = await prepareClose({ project: data.root, id, claimId: orchestrator.claim_id, owner: "owner", auditReceipt: receiptPath });
  const closed = await closeProject({ project: data.root, proposal: prepared.path.slice(data.root.length + 1).replaceAll("\\", "/"), apply: true });
  assert.equal(closed.applied, true, closed.errors.join("\n"));
  assert.equal((await getWorkItem(data.root, id)).item.status, "DONE");
});

// #52: el orchestrator reclamó una unit con el PASS sin certificar y close:prepare
// sólo decía que faltaba el recibo; nada le decía que la firma era de aud-1.
test("close:prepare sin recibo nombra por qué falta y el paso que lo consigue (#52)", async (t) => {
  const data = await fixture("cierre-sin-recibo-guiado"); t.after(data.cleanup);
  const id = unidad().id;
  const base = await passSinCertificar(data, id);
  await vencerClaim(data.root, id);
  const orchestrator = await claimWorkItem({ project: data.root, id, owner: "owner", role: "orchestrator", ttlSeconds: 900 });

  const error = await prepareClose({ project: data.root, id, claimId: orchestrator.claim_id, owner: "owner" }).catch((value) => value);
  assert.match(error.message, /^CLOSE-AUDIT-RECEIPT-REQUIRED: .*\(kind code, riesgo \w+\) requiere audit receipt PASS/);
  assert.match(error.message, /PENDING \(CERTIFICATION-CANDIDATE-UNCOMMITTED\)/, "dice por qué la certificación automática no emitió el recibo");
  assert.match(error.message, new RegExp(`nilo claim --id ${id} --owner aud-1 --role auditor`));
  const report = describeCliError(error, ["close:prepare"]);
  assert.equal(report.class, "gate");
  assert.equal(report.fix, `nilo release --id ${id} --claim-id ${orchestrator.claim_id} --owner owner`);

  // Con el recibo ya emitido, el paso es pasarlo, no volver a certificar.
  await releaseClaim({ project: data.root, id, claimId: orchestrator.claim_id, owner: "owner" });
  const auditor = await claimWorkItem({ project: data.root, id, owner: "aud-1", role: "auditor", ttlSeconds: 900 });
  const plan = await buildQualityPlan({ project: data.root, id, base });
  const planPath = plan.path.slice(data.root.length + 1).replaceAll("\\", "/");
  const approval = await approveQualityExecution({ project: data.root, qualityPlan: planPath, approvedBy: "owner",
    allowUnrestrictedNetwork: true, apply: true, claimId: auditor.claim_id, owner: "aud-1" });
  await executeQualityPlan({ project: data.root, qualityPlan: planPath, role: "auditor", runId: "cert-52",
    executionApproval: approval.path, executionRunner: runnerConfiable(), claimId: auditor.claim_id, owner: "aud-1" });
  const receipt = await createAuditReceipt({ project: data.root, id, auditorAgent: "aud-1", verdict: "PASS", runId: "cert-52", qualityPlan: planPath });
  const receiptPath = receipt.path.slice(data.root.length + 1).replaceAll("\\", "/");
  await releaseClaim({ project: data.root, id, claimId: auditor.claim_id, owner: "aud-1" });
  const closer = await claimWorkItem({ project: data.root, id, owner: "owner", role: "orchestrator", ttlSeconds: 900 });
  await assert.rejects(prepareClose({ project: data.root, id, claimId: closer.claim_id, owner: "owner" }),
    (value) => value.message.includes(`\`nilo close:prepare --id ${id} --claim-id ${closer.claim_id} --owner owner --audit-receipt ${receiptPath}\``));
  // audit:create tampoco firma dos veces: nombra el recibo que ya existe.
  await assert.rejects(createAuditReceipt({ project: data.root, id, auditorAgent: "aud-1", verdict: "PASS", runId: "cert-52-bis", qualityPlan: planPath }),
    (value) => /^.* no espera auditoria: /.test(value.message) && value.message.includes(receiptPath));
});

// #52: el remedio que probó el orchestrator, audit:create, sólo respondía
// "no espera auditoria" sin decir que la ventana es del auditor del PASS.
test("audit:create fuera de la ventana dice por qué está cerrada y quién la abre (#52)", async (t) => {
  const data = await fixture("ventana-cerrada-guiada"); t.after(data.cleanup);
  const id = unidad().id;
  await passSinCertificar(data, id);
  await vencerClaim(data.root, id);
  const orchestrator = await claimWorkItem({ project: data.root, id, owner: "owner", role: "orchestrator", ttlSeconds: 900 });
  const certificar = (auditorAgent) => createAuditReceipt({ project: data.root, id, auditorAgent, verdict: "PASS", runId: "cert-52-v",
    qualityPlan: ".Nilo/runtime/quality/plans/none.json" });

  const propio = await certificar("aud-1").catch((value) => value);
  assert.match(propio.message, new RegExp(`^${id} no espera auditoria: .*aud-1 no tiene un claim vivo de auditor`));
  assert.ok(propio.message.includes(`\`nilo release --id ${id} --claim-id ${orchestrator.claim_id} --owner owner\``), propio.message);
  assert.ok(propio.message.includes(`nilo claim --id ${id} --owner aud-1 --role auditor`), propio.message);
  const ajeno = await certificar("aud-2").catch((value) => value);
  assert.match(ajeno.message, /no espera auditoria: .*la firma pendiente es del auditor que dio el PASS \(aud-1\)/);
});

test("volver a firmar un PASS se rechaza si el candidato cambió o si el último evento no es ese PASS", async (t) => {
  const data = await fixture("pass-candidato-cambiado"); t.after(data.cleanup);
  const id = unidad().id;
  await passSinCertificar(data, id);
  await vencerClaim(data.root, id);
  await writeFile(join(data.root, "src", "feature1.mjs"), "export const x = 'otro candidato';\n", "utf8");
  await assert.rejects(claimWorkItem({ project: data.root, id, owner: "aud-1", role: "auditor", ttlSeconds: 900 }),
    /^Error: CERTIFICATION-CANDIDATE-CHANGED: .*src\/feature1\.mjs/);
  assert.equal((await nextAction({ project: data.root })).next.command.startsWith(`nilo claim --id ${id} --owner aud-1`), false,
    "next no manda a firmar un candidato distinto del aprobado");

  const otro = await fixture("pass-ultimo-evento"); t.after(otro.cleanup);
  const developer = await claimWorkItem({ project: otro.root, id, owner: "dev-1", role: "developer", ttlSeconds: 60 });
  await recordHistory({ project: otro.root, id, role: "developer", outcome: "COMPLETED", runId: "entrega", agentId: "dev-1", evidence: ["entrega"] });
  await releaseClaim({ project: otro.root, id, claimId: developer.claim_id, owner: "dev-1" });
  await updateWorkItem(otro.root, id, { status: "AWAITING_ORCHESTRATOR" });
  await assert.rejects(claimWorkItem({ project: otro.root, id, owner: "aud-1", role: "auditor", ttlSeconds: 900 }),
    /^Error: CERTIFICATION-NOT-PENDING: .*developer\/COMPLETED/);
});

// El auditor chocaba con "Conflicto con claim activo" hasta que el developer
// soltaba su claim a mano. La ronda registrada ya es el traspaso.
test("code:run:develop suelta el claim del developer y un release repetido sale en verde", async (t) => {
  const data = await fixture("traspaso-develop"); t.after(data.cleanup);
  const documento = await startPersistedCodeRun({ project: data.root });
  const id = documento.unit_id;
  const developer = await claimWorkItem({ project: data.root, id, owner: "dev-1", role: "developer", ttlSeconds: 900 });
  const delegationId = await dispatchDelegation(data.root, id, "dev-1", "developer");
  await writeFile(join(data.root, "src", "feature.mjs"), "export const x = 1;\n", "utf8");

  // Una ronda que no se registra conserva el claim.
  await assert.rejects(rawRecordDeveloperRound({ project: data.root, id, agentId: "dev-1", claimId: developer.claim_id, delegationId,
    response: { ...respuesta(["src/feature.mjs"]), direct_tests: [] } }), /CODE-DEVELOPER-DIRECT-TESTS-REQUIRED/);
  assert.equal(JSON.parse(await readFile(join(harnessPaths(data.root).claims, `${id}.json`), "utf8")).claim_id, developer.claim_id);

  await rawRecordDeveloperRound({ project: data.root, id, agentId: "dev-1", claimId: developer.claim_id, delegationId,
    response: respuesta(["src/feature.mjs"]) });
  assert.equal((await listClaims(data.root)).some((claim) => claim.work_item_id === id), false, "no queda claim de developer");
  const auditor = await claimWorkItem({ project: data.root, id, owner: "aud-1", role: "auditor", ttlSeconds: 900 });
  assert.equal(auditor.role, "auditor", "el auditor entra a la primera");

  // El release que piden los prompts anteriores a 5.11.1 sigue en verde, aunque el auditor ya reclamó.
  const repetido = await releaseClaim({ project: data.root, id, claimId: developer.claim_id, owner: "dev-1" });
  assert.deepEqual([repetido.released, repetido.already, repetido.released_via], [true, true, "code:run:develop"]);
  // Otro owner, o un claim que nunca fue suyo, sigue fallando igual.
  await assert.rejects(releaseClaim({ project: data.root, id, claimId: developer.claim_id, owner: "dev-2" }), /El claim no pertenece al solicitante/);
  await assert.rejects(releaseClaim({ project: data.root, id, claimId: "claim-inventado", owner: "dev-1" }), /El claim no pertenece al solicitante/);
  assert.equal((await listClaims(data.root)).find((claim) => claim.work_item_id === id).claim_id, auditor.claim_id, "el claim del auditor sigue intacto");
});

// Un proyecto instalado con una versión anterior ya tiene units paradas en esa
// contradicción: reclamar es donde se nota y donde hay que repararla.
test("una unit heredada en contradicción con su run se reconcilia al reclamarla", async (t) => {
  const data = await fixture("reconciliacion-heredada"); t.after(data.cleanup);
  const documento = await startPersistedCodeRun({ project: data.root });
  const unitId = documento.unit_id;
  await entregar(data.root, unitId, ["src/feature1.mjs"]);
  await auditRound({ project: data.root, id: unitId, agentId: "aud-1", model: "modelo-y",
    checkResults: [fallo()], runCommand: ejecutorFalso({ exitCode: 1, stdout: "", stderr: "1 test fallido" }) });
  await entregar(data.root, unitId, ["src/feature2.mjs"]);
  await auditRound({ project: data.root, id: unitId, agentId: "aud-1", model: "modelo-y",
    checkResults: [fallo()], runCommand: ejecutorFalso({ exitCode: 1, stdout: "", stderr: "1 test fallido" }) });
  await releaseClaim({ project: data.root, id: unitId, claimId: "claim-auditor", owner: "aud-1" });

  // Estado tal como lo dejaba la versión anterior: run ESCALATED, unit READY.
  await updateWorkItem(data.root, unitId, { status: "READY" });
  const debuggerClaim = await claimWorkItem({ project: data.root, id: unitId, owner: "dbg-1", role: "debugger", ttlSeconds: 60 });
  assert.equal(debuggerClaim.previous_status, "BLOCKED", "el run manda sobre el estado heredado de la unit");
});


// Un fichero ajeno que ya estaba sin commitear antes de abrir la ronda no lo
// entregó la unit. Contarlo como suyo la reprobaba por alcance sin que nadie de
// la unit lo hubiera tocado, y la frecuencia de eso crece con el proyecto.
test("lo que ya estaba sucio al abrir la ronda no se le imputa a la unit", async (t) => {
  const data = await fixture("arbol-sucio-previo"); t.after(data.cleanup);
  // La nota del propietario existe ANTES de abrir el ciclo.
  await writeFile(join(data.root, "notas-del-propietario.md"), "recordatorio\n", "utf8");
  await mkdir(join(data.root, "scripts"), { recursive: true });
  await writeFile(join(data.root, "scripts", "deploy.sh"), "#!/bin/sh\n", "utf8");

  const documento = await startPersistedCodeRun({ project: data.root });
  const tras = await entregar(data.root, documento.unit_id, ["src/feature.mjs"]);
  const ronda = tras.rounds.at(-1);

  assert.deepEqual(ronda.developer.diff.changed_paths, ["src/feature.mjs"]);
  assert.deepEqual(ronda.developer.diff.pre_existing_dirty.sort(),
    ["notas-del-propietario.md", "scripts/deploy.sh"]);
  assert.equal(ronda.developer.scope_verification.ok, true);
  assert.equal(ronda.pending_scope_failure, undefined);
  // El descuento se declara, no se esconde: el auditor tiene que poder verlo.
  assert.ok(ronda.developer.diff.pre_existing_dirty.length);
});

// El descuento no es un permiso: si la ronda vuelve a tocar ese fichero, el
// hash cambia y cuenta entero.
test("volver a tocar un fichero preexistente lo devuelve al alcance de la unit", async (t) => {
  const data = await fixture("arbol-sucio-tocado"); t.after(data.cleanup);
  await writeFile(join(data.root, "notas-del-propietario.md"), "recordatorio\n", "utf8");
  const documento = await startPersistedCodeRun({ project: data.root });
  await writeFile(join(data.root, "notas-del-propietario.md"), "recordatorio editado por la ronda\n", "utf8");

  const tras = await entregar(data.root, documento.unit_id, ["src/feature.mjs"]);
  const ronda = tras.rounds.at(-1);
  assert.ok(ronda.developer.diff.changed_paths.includes("notas-del-propietario.md"));
  assert.deepEqual(ronda.developer.diff.pre_existing_dirty, []);
  assert.equal(ronda.developer.scope_verification.ok, false);
  assert.equal(ronda.pending_scope_failure.reason, "scope");
});

// Cada ronda parte de su propio estado: lo que el implementador dejó sin
// commitear en la ronda anterior es estado de partida de la siguiente, no una
// entrega nueva que el auditor tenga que volver a juzgar.
test("la foto del árbol se renueva al abrir cada ronda", async (t) => {
  const data = await fixture("arbol-sucio-por-ronda"); t.after(data.cleanup);
  const documento = await startPersistedCodeRun({ project: data.root });
  await entregar(data.root, documento.unit_id, ["src/feature1.mjs"]);
  const tras = await auditRound({ project: data.root, id: documento.unit_id, agentId: "aud-1", model: "modelo-y",
    checkResults: [fallo()], runCommand: ejecutorFalso({ exitCode: 1, stdout: "", stderr: "1 test fallido" }) });
  assert.equal(tras.state, "DEVELOPING");
  assert.ok(tras.baseline.entries.some((entry) => entry.path === "src/feature1.mjs"),
    "la entrega de la ronda anterior ya es estado de partida");

  const segunda = await entregar(data.root, documento.unit_id, ["src/feature2.mjs"]);
  assert.deepEqual(segunda.rounds.at(-1).developer.diff.changed_paths, ["src/feature2.mjs"]);
});


// El arnés pedía cinco campos para reprobar y ninguno para aprobar. Pedir rigor
// sólo al FAIL es lo que deja pasar un "PASS" con cifras que nadie midió.
test("un PASS también tiene que sostenerse con lo observado y su evidencia", async (t) => {
  const data = await fixture("pass-con-evidencia"); t.after(data.cleanup);
  const documento = await startPersistedCodeRun({ project: data.root });
  await entregar(data.root, documento.unit_id, ["src/feature.mjs"]);
  const base = { project: data.root, id: documento.unit_id, agentId: "aud-1", model: "modelo-y", runCommand: ejecutorFalso() };

  await assert.rejects(() => auditRound({ ...base, checkResults: [{ check: CHECK, status: "PASS" }] }),
    /CODE-AUDIT-REPORT-VAGUE: .*un PASS también necesita observed/);
  await assert.rejects(
    () => auditRound({ ...base, checkResults: [{ check: CHECK, status: "PASS", observed: "todo correcto y verde", evidence: "ok" }] }),
    /CODE-AUDIT-REPORT-VAGUE: .*un PASS también necesita evidence/);

  const aceptada = await auditRound({ ...base, checkResults: [aprobado()] });
  assert.equal(aceptada.state, "COMPLETED");
  assert.equal(aceptada.rounds.at(-1).audit.checks[0].evidence, "node --test test/helper.test.mjs: 2 pass, 0 fail (exit 0)");
});

// direct_tests no los ejecuta el arnés. Presentarlos como pruebas invita a
// darlos por verificados, que es justo como se firma lo que nadie midió.
test("los direct_tests se guardan como declaración del implementador, no como prueba", async (t) => {
  const data = await fixture("direct-tests-declarados"); t.after(data.cleanup);
  const documento = await startPersistedCodeRun({ project: data.root });
  const tras = await entregar(data.root, documento.unit_id, ["src/feature.mjs"]);
  const [prueba] = tras.rounds.at(-1).developer.response.direct_tests;
  assert.equal(prueba.source, "declared-by-developer");
  assert.equal(prueba.verified_by_harness, false);
});

// Cuando el implementador declara el mismo comando que la unit acepta, hay con
// qué contrastarlo: la única ejecución real del ciclo.
test("una declaración contradicha por la ejecución real queda escrita en la auditoría", async (t) => {
  const data = await fixture("declaracion-contradicha"); t.after(data.cleanup);
  const documento = await startPersistedCodeRun({ project: data.root });
  await writeFile(join(data.root, "src", "feature.mjs"), "export const x = 1;\n", "utf8");
  // El implementador afirma que el comando de aceptación de la unit sale en verde.
  await recordDeveloperRound({ project: data.root, id: documento.unit_id, agentId: "dev-1", model: "m",
    response: { summary: "Implementado el helper en src/feature.mjs sin tocar nada mas",
      files_changed: ["src/feature.mjs"], assumptions: ["La ruta llega como texto"],
      direct_tests: [{ command: "node --version", exit_code: 0, stdout: "v20", stderr: "" }] } });

  // Y la ejecución real dice otra cosa.
  const auditada = await auditRound({ project: data.root, id: documento.unit_id, agentId: "aud-1", model: "modelo-y",
    checkResults: [fallo()], runCommand: ejecutorFalso({ exitCode: 1, stdout: "", stderr: "1 test fallido" }) });
  const contradichas = auditada.rounds.at(-1).audit.contradicted_declarations;
  assert.equal(contradichas.length, 1);
  assert.equal(contradichas[0].declared_exit_code, 0);
  assert.equal(contradichas[0].observed_exit_code, 1);
  assert.match(contradichas[0].detail, /declaró exit code 0 .* y la ejecución real dio 1/);
});


// Una deuda con unit responsable no es un defecto de este candidato: el
// veredicto no la lee y verifyFindings no la bloquea. Lo que pasaba es que el
// auditor, además de registrarla, reprobaba el criterio por ella y consumía una
// ronda. El arnés no lee intenciones, pero deja las dos cosas en la misma
// evidencia para que mezclarlas se vea.
test("la auditoría registra la deuda ya encauzada junto a su veredicto", async (t) => {
  const data = await fixture("deuda-encauzada"); t.after(data.cleanup);
  const documento = await startPersistedCodeRun({ project: data.root });
  await entregar(data.root, documento.unit_id, ["src/feature.mjs"]);

  // Otra unit se hace responsable de la deuda.
  await addAuthorizedWorkItem({ project: data.root, id: "UNIT-DESTINO", goal: "Recoger la deuda que deja la unit de código",
    risk: "medium", readSet: ["src/**"], writeSet: [".Nilo/docs/DEUDA.md"], acceptance: ["queda recogida"], tests: ["node --version"] });
  await createFinding({ project: data.root, id: documento.unit_id, findingId: "DEUDA-VECINO",
    classification: "RELATED-FOLLOW-UP", targetId: "UNIT-DESTINO",
    summary: "El módulo vecino sigue exportando la firma antigua y no es alcance de esta unit",
    causality: "El helper nuevo deja al vecino con dos firmas y la vieja ya no tiene quien la mantenga",
    paths: ["src/vecino.mjs"], evidence: ["src/base.mjs"] });

  const auditada = await auditRound({ project: data.root, id: documento.unit_id, agentId: "aud-1", model: "modelo-y",
    checkResults: [aprobado()], runCommand: ejecutorFalso() });
  assert.equal(auditada.state, "COMPLETED", "la deuda encauzada no reprueba el candidato");
  const registradas = auditada.rounds.at(-1).audit.registered_follow_ups;
  assert.equal(registradas.length, 1);
  assert.equal(registradas[0].target_work_item_id, "UNIT-DESTINO");
});


// audit:create ya exigía un DIRECT-CANDIDATE para firmar un FAIL. La regla
// vivía sólo en el carril de gobierno, así que en el ciclo -donde se gastan las
// rondas- reprobar por deuda de otra unit salía gratis y acercaba la escalación
// sin que nadie pudiera arreglarlo desde aquí.
test("con deuda encauzada, reprobar exige nombrar el defecto de este candidato", async (t) => {
  const data = await fixture("fail-con-deuda"); t.after(data.cleanup);
  const documento = await startPersistedCodeRun({ project: data.root });
  await entregar(data.root, documento.unit_id, ["src/feature.mjs"]);
  await addAuthorizedWorkItem({ project: data.root, id: "UNIT-DESTINO-FAIL", goal: "Recoger la deuda que deja la unit de código",
    risk: "medium", readSet: ["src/**"], writeSet: [".Nilo/docs/DEUDA.md"], acceptance: ["queda recogida"], tests: ["node --version"] });
  await createFinding({ project: data.root, id: documento.unit_id, findingId: "DEUDA-AJENA",
    classification: "RELATED-FOLLOW-UP", targetId: "UNIT-DESTINO-FAIL",
    summary: "El módulo vecino sigue exportando la firma antigua y no es alcance de esta unit",
    causality: "El helper nuevo deja al vecino con dos firmas y la vieja ya no tiene quien la mantenga",
    paths: ["src/vecino.mjs"], evidence: ["src/base.mjs"] });

  const reprobar = { project: data.root, id: documento.unit_id, agentId: "aud-1", model: "modelo-y",
    checkResults: [fallo()], runCommand: ejecutorFalso({ exitCode: 1, stdout: "", stderr: "1 test fallido" }) };
  await assert.rejects(() => auditRound(reprobar), /CODE-AUDIT-FAIL-REQUIRES-DIRECT-CANDIDATE/);
  // Y el rechazo no escribe nada: la ronda sigue viva y el presupuesto intacto.
  const intacto = await readCodeRun(data.root, documento.unit_id);
  assert.equal(intacto.state, "AUDITING");
  assert.equal(intacto.round, 1);
  assert.equal(intacto.rounds.at(-1).audit, null);

  // Declarado el defecto del candidato, el mismo veredicto pasa.
  await createFinding({ project: data.root, id: documento.unit_id, findingId: "DEFECTO-PROPIO",
    classification: "DIRECT-CANDIDATE",
    summary: "normalizar() no cubre la ruta vacía y el criterio de aceptación la exige",
    causality: "La implementación entra al bucle sin comprobar la cadena vacía",
    paths: ["src/feature.mjs"], evidence: ["src/base.mjs"] });
  const auditada = await auditRound(reprobar);
  assert.equal(auditada.state, "DEVELOPING");
  assert.equal(auditada.rounds.at(-1).audit.result, "FAIL");
});

// La regla sólo se activa con deuda encauzada: un FAIL rutinario de la primera
// ronda no tiene que arrastrar un finding formal que luego habría que resolver
// con retest antes de cerrar.
test("sin deuda encauzada un FAIL de ronda no exige finding", async (t) => {
  const data = await fixture("fail-rutinario"); t.after(data.cleanup);
  const documento = await startPersistedCodeRun({ project: data.root });
  await entregar(data.root, documento.unit_id, ["src/feature.mjs"]);
  const auditada = await auditRound({ project: data.root, id: documento.unit_id, agentId: "aud-1", model: "modelo-y",
    checkResults: [fallo()], runCommand: ejecutorFalso({ exitCode: 1, stdout: "", stderr: "1 test fallido" }) });
  assert.equal(auditada.rounds.at(-1).audit.result, "FAIL");
});


// La auditoría ejecuta la aceptación por el gate: sin aprobación viva no hay
// veredicto posible. Eso se descubría al chocar, y el claim y la proposal
// caducaban mientras el propietario decidía, así que el primer aviso llegaba
// tarde y costaba una ronda de ida y vuelta.
test("next avisa de la ventana de ejecución antes de mandar a auditar, y luego la entrega", async (t) => {
  const data = await fixture("ventana-antes-de-auditar"); t.after(data.cleanup);
  const documento = await startPersistedCodeRun({ project: data.root });
  await entregar(data.root, documento.unit_id, ["src/feature.mjs"]);
  assert.equal((await readCodeRun(data.root, documento.unit_id)).state, "AUDITING");
  // La ronda ya soltó el claim del developer (H1): el paso es delegar al auditor, que reclama (#61).
  assert.match((await nextAction({ project: data.root })).next.command, /^nilo delegation:add --session-id (?!SESSION)\S+ --id CODE-UNIT-DEMO --role auditor /);

  // Un claim de developer que sigue vivo —de una versión anterior— se anuncia
  // como traspaso. El claim del fixture nace corto y `next` prioriza renovarlo;
  // aquí lo que se mide es el paso del ciclo, no el heartbeat.
  await actorBinding(data.root, documento.unit_id, "dev-1", "developer");
  await heartbeatClaim({ project: data.root, id: documento.unit_id, claimId: "claim-developer", owner: "dev-1", ttlSeconds: 900 });
  const traspaso = await nextAction({ project: data.root });
  assert.match(traspaso.next.do, /Soltar el claim de dev-1 \(developer\)/);
  assert.match(traspaso.next.command, /^nilo release --id CODE-UNIT-DEMO --claim-id claim-developer --owner dev-1$/);
  assert.match(traspaso.next.why, /nilo claim --id CODE-UNIT-DEMO --owner OWNER --role auditor/);
  await releaseClaim({ project: data.root, id: documento.unit_id, claimId: "claim-developer", owner: "dev-1" });
  await claimWorkItem({ project: data.root, id: documento.unit_id, owner: "aud-1", role: "auditor", ttlSeconds: 900 });

  // Sin runner no se pide una aprobación que tampoco concedería la ejecución (C1, 5.12.0).
  const sinVentana = await nextAction({ project: data.root });
  assert.equal(sinVentana.active.execution_window.ready, false);
  assert.match(sinVentana.next.do, /Aprovisionar el runner aislado/);
  assert.doesNotMatch(sinVentana.next.command, /execution:plan/);

  const claim = JSON.parse(await readFile(join(harnessPaths(data.root).claims, `${documento.unit_id}.json`), "utf8"));
  const proposal = await createExecutionProposal({ project: data.root, workItemId: documento.unit_id,
    command: "node --version", claimId: claim.claim_id, owner: claim.owner, expiresInSeconds: 3600 });
  const approval = await approveExecutionProposal({ project: data.root, proposal: proposal.path,
    approvedBy: "owner", apply: true });

  const conVentana = await nextAction({ project: data.root });
  assert.equal(conVentana.active.execution_window.ready, true);
  assert.match(conVentana.next.command, /code:run:audit --id CODE-UNIT-DEMO/);
  assert.ok(conVentana.next.command.includes(`--proposal ${proposal.path}`), conVentana.next.command);
  assert.ok(conVentana.next.command.includes(`--execution-approval ${approval.path}`), conVentana.next.command);
  assert.match(conVentana.next.why, /la aprobación vence en [0-9]+s/);
});

// R0 — el brief es el único contexto del developer: orden fijo, sólo lo necesario
// y salida idéntica a la que `code:run:develop` valida.
test("el brief sigue un orden fijo y su salida requerida coincide con la que valida develop", async (t) => {
  const data = await fixture("brief-orden"); t.after(data.cleanup);
  const inicial = await startPersistedCodeRun({ project: data.root });
  const { prompt } = await developerBrief({ project: data.root, id: inicial.unit_id });

  const secciones = ["## Tarea", "## Archivos a modificar", "## Lectura relevante", "## No objetivos y prohibiciones",
    "## Contrato", "## Guía de implementación", "## Aceptación", "## Salida requerida"];
  const posiciones = secciones.map((seccion) => prompt.indexOf(seccion));
  posiciones.forEach((posicion, index) => assert.notEqual(posicion, -1, `falta ${secciones[index]}`));
  assert.deepEqual([...posiciones].sort((a, b) => a - b), posiciones, "las secciones están fuera de orden");
  assert.equal(prompt.includes("## Ronda anterior"), false, "la primera ronda no arrastra historia");

  // Cada campo que develop exige está nombrado en la salida requerida.
  const salida = prompt.slice(prompt.indexOf("## Salida requerida"));
  for (const campo of Object.keys(respuesta(["src/feature.mjs"]))) assert.match(salida, new RegExp(`\`${campo}\``), `falta ${campo}`);
  for (const campo of ["command", "exit_code", "stdout", "stderr"]) assert.match(salida, new RegExp(`\`${campo}\``));
});

test("prompt_sha256 representa exactamente el brief entregado", async (t) => {
  const data = await fixture("brief-sha"); t.after(data.cleanup);
  const inicial = await startPersistedCodeRun({ project: data.root });
  const { prompt } = await developerBrief({ project: data.root, id: inicial.unit_id });
  const tras = await entregar(data.root, inicial.unit_id, ["src/feature.mjs"]);
  assert.equal(tras.rounds[0].developer.prompt_sha256, sha256(prompt));
});

test("el brief prioriza referencias y write-set al acotar la lectura, y pide ampliación en vez de adivinar", async (t) => {
  const data = await fixture("brief-lectura"); t.after(data.cleanup);
  for (let index = 0; index < 60; index += 1) {
    await writeFile(join(data.root, "src", `a-${String(index).padStart(2, "0")}.mjs`), "export {};\n", "utf8");
  }
  await writeFile(join(data.root, "src", "zzz-referencia.mjs"), "export {};\n", "utf8");
  const unit = unidad({ id: "CODE-UNIT-LECTURA", implementation_guidance: { required: ["Reutilizar la referencia"], forbidden: [], references: ["src/zzz-referencia.mjs"] } });
  const inicial = await startPersistedCodeRun({ project: data.root, unit });
  const { prompt, context } = await developerBrief({ project: data.root, id: inicial.unit_id });
  assert.ok(context.allowed_read_files.length <= 40);
  assert.equal(context.allowed_read_files[0], "src/zzz-referencia.mjs", "la referencia del contrato va primero aunque sea la última alfabéticamente");
  assert.ok(context.allowed_read_files_omitted > 0);
  assert.match(prompt, /pide ampliación justificada al orquestador; no lo adivines/);

  const orden = prioritizeReadFiles(["b.mjs", "a.mjs", "src/x.mjs"], unidad({ scope: { ...unidad().scope, write_paths: ["src/**"] },
    implementation_guidance: { required: [], forbidden: [], references: ["b.mjs"] } }), 2);
  assert.deepEqual(orden.files, ["b.mjs", "src/x.mjs"]);
  assert.equal(orden.omitted, 1);
});

test("el brief falla cerrado si la unit persistida no permite armarlo sin adivinar", async (t) => {
  const data = await fixture("brief-incompleto"); t.after(data.cleanup);
  const inicial = await startPersistedCodeRun({ project: data.root });
  const file = join(harnessPaths(data.root).codeRuns, `${inicial.unit_id}.json`);
  const original = JSON.parse(await readFile(file, "utf8"));
  const casos = {
    "objective.outcome": (unit) => { unit.objective.outcome = ""; },
    "scope.write_paths": (unit) => { unit.scope.write_paths = []; },
    "contract.outputs": (unit) => { unit.contract.outputs = []; },
    "acceptance.test_command": (unit) => { unit.acceptance.test_command = ""; },
    "implementation_guidance": (unit) => { delete unit.implementation_guidance; },
  };
  for (const [campo, romper] of Object.entries(casos)) {
    const dañado = structuredClone(original);
    romper(dañado.unit);
    await writeFile(file, JSON.stringify(dañado), "utf8");
    await assert.rejects(() => developerBrief({ project: data.root, id: inicial.unit_id }), new RegExp(`CODE-BRIEF-INCOMPLETE.*${campo.replace(".", "\.")}`));
  }
});

// R2 — cada FAIL o BLOCKED lleva una clase persistida, con origen y evidencia.
const audita = (data, id, options = {}) => auditRound({ project: data.root, id, agentId: "aud-1", runCommand: ejecutorFalso({ exitCode: 1, stderr: "1 test fallido" }),
  checkResults: [fallo()], ...options });

test("un FAIL funcional se clasifica LOCAL_IMPLEMENTATION por derivacion y la clase viaja al reintento", async (t) => {
  const data = await fixture("taxonomia-local"); t.after(data.cleanup);
  const inicial = await startPersistedCodeRun({ project: data.root });
  await entregar(data.root, inicial.unit_id, ["src/feature.mjs"]);
  const tras = await audita(data, inicial.unit_id);
  const audit = tras.rounds[0].audit;
  assert.equal(audit.result, "FAIL");
  assert.equal(audit.classification.class, "LOCAL_IMPLEMENTATION");
  assert.equal(audit.classification.origin, "derived");
  assert.equal(audit.classification.schema_version, "1.0.0");
  assert.deepEqual(audit.classification.evidence_refs, ["audit.failures[0]"]);
  assert.equal(audit.classification.declared, null);
  // El resultado original se conserva tal cual: la clase lo explica, no lo reemplaza.
  assert.equal(audit.failures[0].check, CHECK);
  assert.equal(tras.schema_version, "1.2.0");
  const brief = await developerBrief({ project: data.root, id: inicial.unit_id });
  assert.match(brief.prompt, /Clase del fallo: LOCAL_IMPLEMENTATION \(derived\)/);
  assert.equal(brief.context.previous.audit_report.classification.class, "LOCAL_IMPLEMENTATION");
});

test("un PASS no lleva clase", async (t) => {
  const data = await fixture("taxonomia-pass"); t.after(data.cleanup);
  const inicial = await startPersistedCodeRun({ project: data.root });
  await entregar(data.root, inicial.unit_id, ["src/feature.mjs"]);
  const cerrado = await auditRound({ project: data.root, id: inicial.unit_id, agentId: "aud-1", checkResults: [aprobado()], runCommand: ejecutorFalso() });
  assert.equal(cerrado.rounds[0].audit.classification, null);
});

test("la infraestructura se deriva de la salida del comando; una prueba que solo menciona red o timeout sigue siendo funcional", async (t) => {
  const data = await fixture("taxonomia-infra"); t.after(data.cleanup);
  const inicial = await startPersistedCodeRun({ project: data.root });
  await entregar(data.root, inicial.unit_id, ["src/feature.mjs"]);
  const funcional = await audita(data, inicial.unit_id, { runCommand: ejecutorFalso({ exitCode: 1, stderr: "AssertionError: el timeout de la red debe ser 30s, observado 5s" }) });
  assert.equal(funcional.rounds[0].audit.result, "FAIL");
  assert.equal(funcional.rounds[0].audit.classification.class, "LOCAL_IMPLEMENTATION");

  const infra = await fixture("taxonomia-infra-2"); t.after(infra.cleanup);
  const run = await startPersistedCodeRun({ project: infra.root });
  await entregar(infra.root, run.unit_id, ["src/feature.mjs"]);
  const bloqueado = await audita(infra, run.unit_id, { checkResults: [aprobado()], runCommand: ejecutorFalso({ exitCode: 1, stderr: "ECONNREFUSED: runner no disponible" }) });
  assert.equal(bloqueado.rounds[0].audit.result, "BLOCKED");
  const clase = bloqueado.rounds[0].audit.classification;
  assert.equal(clase.class, "INFRASTRUCTURE");
  assert.equal(clase.origin, "derived");
  assert.ok(clase.evidence_refs.includes("audit.commands[0]"));
});

test("una violacion de alcance se clasifica por derivacion sobre el diff, sin depender del auditor", async (t) => {
  const data = await fixture("taxonomia-alcance"); t.after(data.cleanup);
  const inicial = await startPersistedCodeRun({ project: data.root });
  await mkdir(join(data.root, "docs"), { recursive: true });
  await entregar(data.root, inicial.unit_id, ["src/feature.mjs", "docs/NOTAS.md"]);
  const tras = await auditRound({ project: data.root, id: inicial.unit_id, agentId: "aud-1", runCommand: ejecutorFalso() });
  const clase = tras.rounds[0].audit.classification;
  assert.equal(clase.class, "LOCAL_IMPLEMENTATION");
  assert.equal(clase.origin, "derived");
  assert.deepEqual(clase.evidence_refs, ["audit.scope_verification"]);
  assert.match(clase.basis, /write-set/);
});

test("el auditor declara una clase semantica que el arnes no puede deducir, y el resultado sigue siendo FAIL", async (t) => {
  for (const declared of ["CROSS_MODULE_REGRESSION", "SPEC_MISMATCH", "AMBIGUOUS_REQUIREMENT", "ARCHITECTURAL_CONFLICT"]) {
    const data = await fixture(`taxonomia-${declared.toLowerCase().replaceAll("_", "-")}`); t.after(data.cleanup);
    const inicial = await startPersistedCodeRun({ project: data.root });
    await entregar(data.root, inicial.unit_id, ["src/feature.mjs"]);
    const tras = await audita(data, inicial.unit_id, { checkResults: [{ ...fallo(), failure_class: declared }] });
    const audit = tras.rounds[0].audit;
    assert.equal(audit.result, "FAIL", declared);
    assert.equal(audit.classification.class, declared);
    assert.equal(audit.classification.origin, "auditor");
    assert.deepEqual(audit.classification.declared, { class: declared, checks: [CHECK] });
    assert.deepEqual(audit.classification.evidence_refs, [`audit.failures[check=${CHECK}]`]);
    assert.equal(audit.checks[0].failure_class, declared, "la declaracion queda en el check que la sostiene");
  }
});

test("una clasificacion invalida, vaga o contradictoria falla cerrado antes de ejecutar la suite", async (t) => {
  const data = await fixture("taxonomia-rechazos"); t.after(data.cleanup);
  const otroCheck = "El helper documenta sus casos borde";
  const dosChecks = unidad({ id: "CODE-UNIT-DOS", acceptance: { checks: [CHECK, otroCheck], test_command: "node --version" } });
  const inicial = await startPersistedCodeRun({ project: data.root, unit: dosChecks });
  await entregar(data.root, inicial.unit_id, ["src/feature.mjs"]);
  const ejecutor = ejecutorFalso({ exitCode: 1 });
  const intento = (checkResults) => auditRound({ project: data.root, id: inicial.unit_id, agentId: "aud-1", runCommand: ejecutor, checkResults });

  // INFRASTRUCTURE y REPEATED_FAILURE los deriva el arnes: declararlas esconderia un FAIL del candidato.
  await assert.rejects(() => intento([{ ...fallo(), failure_class: "INFRASTRUCTURE" }, aprobado(otroCheck)]), /CODE-AUDIT-CLASSIFICATION-INVALID.*lo deriva el arn/);
  await assert.rejects(() => intento([{ ...fallo(), failure_class: "REPEATED_FAILURE" }, aprobado(otroCheck)]), /CODE-AUDIT-CLASSIFICATION-INVALID.*lo deriva el arn/);
  await assert.rejects(() => intento([{ ...fallo(), failure_class: "OTRA_COSA" }, aprobado(otroCheck)]), /CODE-AUDIT-CLASSIFICATION-INVALID: clase desconocida/);
  // Una clase sobre un check aprobado no describe ningun fallo.
  await assert.rejects(() => intento([{ ...aprobado(), failure_class: "SPEC_MISMATCH" }, aprobado(otroCheck)]), /sólo se declara sobre un check FAIL/);
  // Dos clases distintas para el mismo veredicto.
  await assert.rejects(() => intento([{ ...fallo(), failure_class: "SPEC_MISMATCH" }, { ...fallo(otroCheck), failure_class: "AMBIGUOUS_REQUIREMENT" }]),
    /CODE-AUDIT-CLASSIFICATION-CONTRADICTORY/);
  // Una clase con un FAIL vago sigue rechazandose por vago: la clase no sustituye la evidencia.
  await assert.rejects(() => intento([{ ...fallo(), failure_class: "SPEC_MISMATCH", recommendation: "arregla el codigo" }, aprobado(otroCheck)]), /CODE-AUDIT-REPORT-VAGUE/);
  assert.equal(ejecutor.calls.length, 0, "ninguna clasificacion rechazada gasta la suite");
  assert.equal((await readCodeRun(data.root, inicial.unit_id)).state, "AUDITING", "y el run no se mueve");
});

test("el mismo fallo en una ronda posterior es REPEATED_FAILURE; un sintoma distinto es progreso", async (t) => {
  const data = await fixture("taxonomia-repetido"); t.after(data.cleanup);
  const inicial = await startPersistedCodeRun({ project: data.root });
  await entregar(data.root, inicial.unit_id, ["src/feature.mjs"]);
  await audita(data, inicial.unit_id);
  await entregar(data.root, inicial.unit_id, ["src/feature2.mjs"]);
  const repetido = await audita(data, inicial.unit_id);
  const clase = repetido.rounds[1].audit.classification;
  assert.equal(clase.class, "REPEATED_FAILURE");
  assert.equal(clase.origin, "derived");
  assert.deepEqual(clase.evidence_refs, ["audit.failures[0]", "round-1.audit.failures[0]"]);
  assert.match(clase.basis, /round-1/);

  const progreso = await fixture("taxonomia-progreso"); t.after(progreso.cleanup);
  const corrida = await startPersistedCodeRun({ project: progreso.root });
  await entregar(progreso.root, corrida.unit_id, ["src/feature.mjs"]);
  await audita(progreso, corrida.unit_id);
  await entregar(progreso.root, corrida.unit_id, ["src/feature2.mjs"]);
  const distinto = await audita(progreso, corrida.unit_id, { checkResults: [{ ...fallo(), observed: "ahora el modulo exporta normalizar() pero devuelve undefined para rutas relativas" }] });
  assert.equal(distinto.rounds[1].audit.classification.class, "LOCAL_IMPLEMENTATION", "otro observado no es repeticion");
});

// #77: cuando el auditor aprueba sus checks y la aceptación sale en rojo, el
// fallo lo escribe el arnés, y su observado era sólo el exit code. Dos causas
// distintas del mismo comando (jsdom contra Node 20; después un import no
// montado) contaban como el mismo fallo y el run escalaba como REPEATED_FAILURE.
test("el fallo del comando que escribe el arnés se repite sólo si su salida se repite", async (t) => {
  const salidas = {
    "misma salida": ["TypeError: webidl.util.markAsUncloneable is not a function", "TypeError: webidl.util.markAsUncloneable is not a function", "REPEATED_FAILURE"],
    "otra causa": ["TypeError: webidl.util.markAsUncloneable is not a function", "Error: Failed to resolve import \"@itresolve/page-components\"", "LOCAL_IMPLEMENTATION"],
    "mismo exit code, otro test": ["✖ calcula el total (1 fallo)", "✖ filtra por fecha (1 fallo)", "LOCAL_IMPLEMENTATION"],
  };
  for (const [caso, [primera, segunda, clase]] of Object.entries(salidas)) {
    const data = await fixture(`taxonomia-comando-${caso.replaceAll(" ", "-").replaceAll(",", "")}`); t.after(data.cleanup);
    const inicial = await startPersistedCodeRun({ project: data.root });
    await entregar(data.root, inicial.unit_id, ["src/feature.mjs"]);
    await audita(data, inicial.unit_id, { checkResults: [aprobado()], runCommand: ejecutorFalso({ exitCode: 1, stderr: primera }) });
    await entregar(data.root, inicial.unit_id, ["src/feature2.mjs"]);
    const tras = await audita(data, inicial.unit_id, { checkResults: [aprobado()], runCommand: ejecutorFalso({ exitCode: 1, stderr: segunda }) });
    const audit = tras.rounds[1].audit;
    assert.equal(audit.classification.class, clase, caso);
    assert.match(audit.failures[0].observed, new RegExp(segunda.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), `${caso}: el observado lleva el síntoma medido`);
  }
});

test("la repeticion pesa mas que LOCAL_IMPLEMENTATION declarado, pero no que una clase semantica declarada", async (t) => {
  const data = await fixture("taxonomia-precedencia"); t.after(data.cleanup);
  const inicial = await startPersistedCodeRun({ project: data.root });
  await entregar(data.root, inicial.unit_id, ["src/feature.mjs"]);
  await audita(data, inicial.unit_id);
  await entregar(data.root, inicial.unit_id, ["src/feature2.mjs"]);
  const declaraLocal = await audita(data, inicial.unit_id, { checkResults: [{ ...fallo(), failure_class: "LOCAL_IMPLEMENTATION" }] });
  const local = declaraLocal.rounds[1].audit.classification;
  assert.equal(local.class, "REPEATED_FAILURE", "el implementador ya lo intento localmente y el sintoma no cambio");
  assert.deepEqual(local.declared, { class: "LOCAL_IMPLEMENTATION", checks: [CHECK] }, "lo que declaro el auditor no se pierde");

  const ambiguo = await fixture("taxonomia-precedencia-2"); t.after(ambiguo.cleanup);
  const corrida = await startPersistedCodeRun({ project: ambiguo.root });
  await entregar(ambiguo.root, corrida.unit_id, ["src/feature.mjs"]);
  await audita(ambiguo, corrida.unit_id);
  await entregar(ambiguo.root, corrida.unit_id, ["src/feature2.mjs"]);
  const declaraSpec = await audita(ambiguo, corrida.unit_id, { checkResults: [{ ...fallo(), failure_class: "AMBIGUOUS_REQUIREMENT" }] });
  assert.equal(declaraSpec.rounds[1].audit.classification.class, "AMBIGUOUS_REQUIREMENT", "si el requisito es ambiguo, otro reintento local no lo arregla");
});

test("la clasificacion sobrevive a la escalacion y a un documento 1.1.0 se le lee sin inventarsela", async (t) => {
  const data = await fixture("taxonomia-escalacion"); t.after(data.cleanup);
  const { id } = await escalar(data.root, { maxRounds: 2 });
  const escalado = await readCodeRun(data.root, id);
  assert.equal(escalado.state, "ESCALATED");
  assert.deepEqual(escalado.rounds.map((round) => round.audit.classification.class), ["LOCAL_IMPLEMENTATION", "REPEATED_FAILURE"]);
  assert.deepEqual(escalado.escalation.audit_reports.map((report) => report.classification.class), ["LOCAL_IMPLEMENTATION", "REPEATED_FAILURE"]);
  // El historial de la unit conserva la clase junto al resultado. Registra un
  // evento por (run, rol, resultado, ronda) y deduplica el segundo FAIL de la misma
  // ronda, así que la evidencia completa vive en el documento del run, arriba.
  const historial = await readHistory(data.root, id);
  const auditorias = historial.events.filter((entry) => entry.role === "auditor").map((entry) => entry.evidence.join(" "));
  assert.match(auditorias[0], /= FAIL \(LOCAL_IMPLEMENTATION, derived\)/);

  // Un documento anterior no tiene clasificacion y se sigue leyendo.
  const legacy = await fixture("taxonomia-legacy"); t.after(legacy.cleanup);
  const inicial = await startPersistedCodeRun({ project: legacy.root });
  await entregar(legacy.root, inicial.unit_id, ["src/feature.mjs"]);
  await audita(legacy, inicial.unit_id);
  const file = join(harnessPaths(legacy.root).codeRuns, `${inicial.unit_id}.json`);
  const documento = JSON.parse(await readFile(file, "utf8"));
  delete documento.rounds[0].audit.classification;
  documento.schema_version = "1.1.0";
  await writeFile(file, JSON.stringify(documento), "utf8");
  const brief = await developerBrief({ project: legacy.root, id: inicial.unit_id });
  assert.equal(brief.prompt.includes("Clase del fallo"), false);
  assert.equal("classification" in brief.context.previous.audit_report, false);
});

// R3 — la clase decide la transicion: retry, escalamiento o decision del propietario.
// Un FAIL termina la fase del auditor: suelta su claim, como manda su prompt.
const soltarAuditor = (data, id) => releaseClaim({ project: data.root, id, claimId: "claim-auditor", owner: "aud-1" });
async function fallaConClase(data, id, failureClass, { round = 1 } = {}) {
  for (let ronda = 1; ronda <= round; ronda += 1) await entregar(data.root, id, [`src/feature${ronda}.mjs`]);
  return audita(data, id, { checkResults: [failureClass ? { ...fallo(), failure_class: failureClass } : fallo()] });
}

test("cada clase alcanza sólo su estado permitido y no consume ronda cuando no corresponde", async (t) => {
  const casos = [
    { clase: undefined, estado: "DEVELOPING", ronda: 2, accion: "retry", ruta: "developer", consume: true },
    { clase: "LOCAL_IMPLEMENTATION", estado: "DEVELOPING", ronda: 2, accion: "retry", ruta: "developer", consume: true },
    { clase: "SPEC_MISMATCH", estado: "DEVELOPING", ronda: 2, accion: "retry", ruta: "developer", consume: true },
    { clase: "AMBIGUOUS_REQUIREMENT", estado: "ESCALATED", ronda: 1, accion: "escalate", ruta: "planner-decision", gate: "role-decision" },
    { clase: "ARCHITECTURAL_CONFLICT", estado: "ESCALATED", ronda: 1, accion: "escalate", ruta: "architect-decision", gate: "role-decision" },
    { clase: "CROSS_MODULE_REGRESSION", estado: "ESCALATED", ronda: 1, accion: "escalate", ruta: "scope-decision", gate: "role-decision" },
  ];
  for (const caso of casos) {
    const data = await fixture(`recuperacion-${caso.clase ?? "default"}`.toLowerCase().replaceAll("_", "-")); t.after(data.cleanup);
    const inicial = await startPersistedCodeRun({ project: data.root });
    const tras = await fallaConClase(data, inicial.unit_id, caso.clase);
    const recovery = tras.rounds[0].audit.recovery;
    assert.equal(tras.state, caso.estado, String(caso.clase));
    assert.equal(tras.round, caso.ronda, `${caso.clase}: ${caso.estado === "ESCALATED" ? "escalar no consume ronda" : "el reintento abre la ronda siguiente"}`);
    assert.equal(recovery.action, caso.accion);
    assert.equal(recovery.route, caso.ruta);
    assert.equal(recovery.gate, caso.gate ?? null);
    assert.equal(recovery.consumes_round, caso.consume ?? false);
    assert.equal(recovery.schema_version, "1.0.0");
    assert.equal(tras.rounds[0].audit.result, "FAIL", "la politica no cambia el resultado");
    if (caso.estado === "ESCALATED") {
      assert.deepEqual(tras.escalation.recovery, recovery, "el dossier lleva la politica");
      assert.equal(tras.transitions.at(-1).event, "audit-escalate");
      assert.match(tras.transitions.at(-1).reason, new RegExp(`${caso.clase} → ${caso.ruta}`));
    }
  }
});

test("la infraestructura bloquea y anuncia configuracion sin consumir ronda; el fallo repetido abre debugger", async (t) => {
  const data = await fixture("recuperacion-infra"); t.after(data.cleanup);
  const inicial = await startPersistedCodeRun({ project: data.root });
  await entregar(data.root, inicial.unit_id, ["src/feature.mjs"]);
  const bloqueado = await audita(data, inicial.unit_id, { checkResults: [aprobado()], runCommand: ejecutorFalso({ exitCode: 1, stderr: "ECONNREFUSED: runner no disponible" }) });
  assert.equal(bloqueado.state, "ESCALATED");
  assert.equal(bloqueado.round, 1);
  assert.deepEqual([bloqueado.escalation.recovery.route, bloqueado.escalation.recovery.gate, bloqueado.escalation.recovery.consumes_round], ["configuration", "configuration", false]);
  assert.equal(bloqueado.transitions.at(-1).event, "audit-block");
  await soltarAuditor(data, inicial.unit_id);
  // La configuracion se anuncia, no se impone: el debugger puede re-auditar despues.
  const paso = (await nextAction({ project: data.root })).next;
  assert.equal(paso.command, "nilo tools:ensure runner --apply");
  assert.ok(!paso.owner_decision, "la configuración la aprovisiona Nilo");
  assert.match(paso.why, /INFRASTRUCTURE \(configuration\)/);
  assert.match(paso.why, /--role debugger/);
  assert.equal((await openDebuggingTask({ project: data.root, id: inicial.unit_id })).state, "DEBUGGING");

  const repetido = await fixture("recuperacion-repetido"); t.after(repetido.cleanup);
  const { id } = await escalar(repetido.root, { maxRounds: 2 });
  const escalado = await readCodeRun(repetido.root, id);
  assert.equal(escalado.escalation.recovery.class, "REPEATED_FAILURE");
  assert.deepEqual([escalado.escalation.recovery.route, escalado.escalation.recovery.gate], ["debugger", null]);
  assert.equal((await openDebuggingTask({ project: repetido.root, id })).state, "DEBUGGING");
});

// F1 (8.0.0): la decisión que exige una escalación es del rol dueño —planner o
// architect—, delegada y registrada por él; nunca espera al propietario.
test("una escalacion que exige decision no se abre al debugger hasta que el rol dueño la registra", async (t) => {
  const data = await fixture("recuperacion-decision"); t.after(data.cleanup);
  const inicial = await startPersistedCodeRun({ project: data.root });
  const id = inicial.unit_id;
  await fallaConClase(data, id, "AMBIGUOUS_REQUIREMENT");
  const rechazo = /CODE-RUN-DECISION-REQUIRED: .*AMBIGUOUS_REQUIREMENT \(planner-decision\).*el planner delegado.*nilo decision:record --id \S+ --role planner/;
  await assert.rejects(() => openDebuggingTask({ project: data.root, id }), rechazo);
  assert.equal((await readCodeRun(data.root, id)).state, "ESCALATED", "el rechazo no mueve el run");

  // next lo anticipa: se delega al planner, sin claim del orchestrator ni pregunta al propietario.
  await soltarAuditor(data, id);
  let paso = (await nextAction({ project: data.root })).next;
  assert.match(paso.command, /^nilo delegation:add .*--id \S+ --role planner .*Decidir la escalación AMBIGUOUS_REQUIREMENT/);
  assert.match(paso.why, /AMBIGUOUS_REQUIREMENT \(planner-decision\)/);
  assert.match(paso.why, /CODE-RUN-DECISION-REQUIRED/);
  assert.ok(!paso.owner_decision, "lo decide el planner, no el propietario");

  // Con la delegación abierta, el paso es que el planner registre su decisión.
  const delegations = join(data.root, ".Nilo", "runtime", "agents", "delegations");
  await mkdir(delegations, { recursive: true });
  await writeFile(join(delegations, "decide-planner.json"), JSON.stringify({ delegation_id: "decide-planner", work_item_id: id,
    from_role: "orchestrator", to_role: "planner", agent_id: "plan-1", status: "DISPATCHED" }), "utf8");
  paso = (await nextAction({ project: data.root })).next;
  assert.match(paso.command, new RegExp(`^nilo decision:record --id ${id} --role planner --agent-id plan-1 --delegation-id decide-planner --decision TEXT$`));
  await assert.rejects(recordRoleDecision({ project: data.root, id, role: "planner", agentId: "otro", delegationId: "decide-planner",
    decision: "Una decisión de quien no tiene la delegación" }), /ROLE-DECISION-DELEGATION-MISMATCH/);
  await assert.rejects(recordRoleDecision({ project: data.root, id, role: "architect", agentId: "plan-1", delegationId: "decide-planner",
    decision: "Un rol distinto del delegado no decide" }), /ROLE-DECISION-DELEGATION-MISMATCH/);
  await recordRoleDecision({ project: data.root, id, role: "planner", agentId: "plan-1", delegationId: "decide-planner",
    decision: "Solo rutas relativas al proyecto; las absolutas se rechazan." });
  paso = (await nextAction({ project: data.root })).next;
  // La decision elige una lectura del requisito: se aplica al contrato (#70), y la via del debugger queda nombrada.
  assert.match(paso.command, /^nilo work:amend --id /, "con la decision registrada el paso es enmendar el contrato");
  assert.match(paso.why, /AMBIGUOUS_REQUIREMENT \(planner-decision\)/);
  assert.match(paso.why, /--role debugger/);
  assert.equal((await openDebuggingTask({ project: data.root, id })).state, "DEBUGGING", "el gate ya no bloquea al debugger");
});

test("una escalacion persistida antes de 8.0.0 se lee con el rol que hoy la decide", () => {
  for (const [route, role] of [["planner-or-owner-decision", "planner"], ["architect-decision", "architect"], ["scope-decision", "planner"]]) {
    assert.deepEqual(decisionPolicy({ gate: "owner-decision", route }), { route: route === "planner-or-owner-decision" ? "planner-decision" : route, role });
  }
  assert.equal(decisionPolicy({ gate: "configuration", route: "configuration" }), null);
  assert.equal(decisionPolicy({ gate: null, route: "debugger" }), null);
});

test("una decision anterior a la escalacion no la satisface", () => {
  const item = { decisions: [{ role: "planner", agent_id: "plan-1", decision: "Una decisión de antes", decided_at: "2026-09-01T10:00:00.000Z" }] };
  assert.equal(decisionRecorded(item, "2026-09-02T10:00:00.000Z"), false);
  assert.equal(decisionRecorded(item, "2026-09-01T09:00:00.000Z"), true);
  assert.equal(decisionRecorded({}, "2026-09-01T09:00:00.000Z"), false);
});

test("la politica cubre cada clase y nunca reintenta lo que el developer no puede decidir", () => {
  const de = (clase, opciones = {}) => recoveryFor({ class: clase }, { round: 1, maxRounds: 2, ...opciones });
  assert.deepEqual(FAILURE_CLASSES.map((clase) => de(clase).class), FAILURE_CLASSES);
  for (const clase of FAILURE_CLASSES) assert.equal(de(clase).schema_version, "1.0.0");
  assert.equal(recoveryFor(null, { round: 1, maxRounds: 2 }), null);
  // Con presupuesto: sólo el fallo local y la desviacion dentro del write-set reintentan.
  assert.deepEqual(FAILURE_CLASSES.filter((clase) => de(clase).action === "retry"), ["LOCAL_IMPLEMENTATION", "SPEC_MISMATCH"]);
  // Sin presupuesto ninguna clase reintenta, y las locales pasan al debugger.
  for (const clase of FAILURE_CLASSES) assert.equal(de(clase, { round: 2 }).action, "escalate", clase);
  assert.equal(de("LOCAL_IMPLEMENTATION", { round: 2 }).route, "debugger");
  assert.equal(de("SPEC_MISMATCH", { round: 2 }).route, "debugger");
  // Una desviacion cuya correccion ya no cabe en el write-set se decide, no se reintenta.
  const fuera = de("SPEC_MISMATCH", { scopeOk: false });
  assert.deepEqual([fuera.action, fuera.route, fuera.actor, fuera.gate], ["escalate", "scope-decision", "planner", "role-decision"]);
  // Ninguna clase concede autoridad: la politica sólo elige estado y actor.
  for (const clase of FAILURE_CLASSES) {
    assert.deepEqual(Object.keys(de(clase)).sort().filter((key) => !["schema_version", "class", "action", "route", "actor", "gate", "consumes_round", "reason"].includes(key)), []);
  }
});

test("tras una vuelta del debugger un fallo local no reabre rondas del developer", async (t) => {
  const data = await fixture("recuperacion-debug"); t.after(data.cleanup);
  const inicial = await startPersistedCodeRun({ project: data.root });
  await fallaConClase(data, inicial.unit_id, "AMBIGUOUS_REQUIREMENT");
  await soltarAuditor(data, inicial.unit_id);
  await decideAsRole(data.root, inicial.unit_id, "planner", "La lectura estricta: se rechazan entradas vacias.");
  await openDebuggingTask({ project: data.root, id: inicial.unit_id });
  const diagnosis = { cause: "La ambiguedad se resolvio: se rechazan entradas vacias", minimal_reproduction: "ejecutar la prueba con ruta vacia", proposed_change: "validar la entrada antes de normalizar" };
  await writeFile(join(data.root, "src", "feature-debug.mjs"), "export const debug = 1;\n", "utf8");
  await recordDebuggerRound({ project: data.root, id: inicial.unit_id, agentId: "dbg-1", outcome: "AUDITING", diagnosis });
  const otra = await audita(data, inicial.unit_id);
  assert.equal(otra.state, "ESCALATED", "el presupuesto de rondas no se reabre despues del debugger");
  assert.equal(otra.debug_rounds.at(-1).audit.recovery.route, "debugger");
  assert.equal(otra.round, 1);
});

// R4 — el run se reconstruye sin leer conversaciones y los agregados no filtran datos.
// El fixture por defecto declara max_files_changed 5 y por eso es control; una unit
// rutinaria (<= 3 archivos, un modulo, aceptacion por comando) es la que enruta a execution.
const rutinaria = (id = "CODE-UNIT-RUTINA") => unidad({ id, scope: { ...unidad().scope, max_files_changed: 2 } });

const traza = async (data, id) => {
  const item = (await getWorkItem(data.root, id)).item;
  return buildRunTrace(await readCodeRun(data.root, id), { item });
};

test("un run con reintento exitoso se reconstruye: perfil, tier, clase, politica y transiciones", async (t) => {
  const data = await fixture("traza-reintento"); t.after(data.cleanup);
  const inicial = await startPersistedCodeRun({ project: data.root, unit: rutinaria() });
  await entregar(data.root, inicial.unit_id, ["src/feature.mjs"]);
  await audita(data, inicial.unit_id);
  await entregar(data.root, inicial.unit_id, ["src/feature2.mjs"]);
  await auditRound({ project: data.root, id: inicial.unit_id, agentId: "aud-1", checkResults: [aprobado()], runCommand: ejecutorFalso() });
  const trace = await traza(data, inicial.unit_id);

  assert.equal(trace.schema_version, "1.0.0");
  assert.equal(trace.nilo_version, VERSION);
  assert.equal(trace.state, "COMPLETED");
  assert.equal(trace.profile.route, "execution");
  assert.equal(trace.profile.source, "declared");
  assert.equal(trace.profile.scope.max_files_changed, 2);
  assert.deepEqual(trace.profile.acceptance.commands, ["node --version"]);
  assert.deepEqual([trace.tier_decision.reasoning_tier, trace.tier_decision.escalation, trace.tier_decision.route], ["execution", null, "execution"]);
  assert.deepEqual(trace.rounds.map((round) => round.audit.result), ["FAIL", "PASS"]);
  assert.deepEqual([trace.rounds[0].audit.classification.class, trace.rounds[0].audit.classification.origin], ["LOCAL_IMPLEMENTATION", "derived"]);
  assert.deepEqual([trace.rounds[0].audit.recovery.action, trace.rounds[0].audit.recovery.route, trace.rounds[0].audit.recovery.consumes_round], ["retry", "developer", true]);
  assert.deepEqual(trace.rounds[0].audit.failing_checks, [CHECK]);
  assert.equal(trace.rounds[1].audit.classification, null);
  assert.deepEqual(trace.transitions.map((entry) => entry.event), ["create", "start", "develop", "audit-fail", "develop", "audit-pass"]);
  assert.equal(trace.outcome.retries_attempted, 1);
  assert.equal(trace.outcome.retry_succeeded, true);
  assert.equal(trace.outcome.escalated, false);
  assert.deepEqual(trace.outcome.failure_classes, ["LOCAL_IMPLEMENTATION"]);
});

test("un run escalado o bloqueado por infraestructura conserva la ruta y la clase", async (t) => {
  const escalado = await fixture("traza-escalado"); t.after(escalado.cleanup);
  const { id } = await escalar(escalado.root, { maxRounds: 2 });
  const trace = await traza(escalado, id);
  assert.deepEqual([trace.outcome.escalated, trace.outcome.escalation_route, trace.outcome.retry_succeeded], [true, "debugger", false]);
  assert.deepEqual(trace.outcome.failure_classes, ["LOCAL_IMPLEMENTATION", "REPEATED_FAILURE"]);
  assert.equal(trace.rounds[1].audit.classification.evidence_refs.at(-1), "round-1.audit.failures[0]");

  const infra = await fixture("traza-infra"); t.after(infra.cleanup);
  const inicial = await startPersistedCodeRun({ project: infra.root });
  await entregar(infra.root, inicial.unit_id, ["src/feature.mjs"]);
  await audita(infra, inicial.unit_id, { checkResults: [aprobado()], runCommand: ejecutorFalso({ exitCode: 1, stderr: "ECONNREFUSED: runner no disponible" }) });
  const bloqueado = await traza(infra, inicial.unit_id);
  assert.equal(bloqueado.outcome.infrastructure_blocked, true);
  assert.equal(bloqueado.outcome.escalation_route, "configuration");
});

test("una unit de control o anterior al perfil lo dice en la traza y en la decision de tier", async (t) => {
  const data = await fixture("traza-control"); t.after(data.cleanup);
  const inicial = await startPersistedCodeRun({ project: data.root });
  const documento = await readCodeRun(data.root, inicial.unit_id);
  const { item } = await getWorkItem(data.root, inicial.unit_id);
  const legacy = { ...item };
  delete legacy.execution_profile;
  const heredada = buildRunTrace(documento, { item: legacy });
  assert.deepEqual([heredada.profile.source, heredada.profile.route, heredada.tier_decision.reasoning_tier, heredada.tier_decision.escalation],
    ["legacy-conservative", "control", "control", "unit-profile"]);
  const conRiesgo = buildRunTrace(documento, { item: { ...item, risk: "high" } });
  assert.equal(conRiesgo.tier_decision.escalation, "unit-risk");
  // Sin unit no hay perfil que inventar.
  assert.equal(buildRunTrace(documento).profile, null);
  // Las delegaciones de la unit viajan con su routing; las de otra unit no.
  const delegaciones = [
    { work_item_id: inicial.unit_id, delegation_id: "d-1", to_role: "developer", status: "DISPATCHED", model: "haiku",
      role_profile: { reasoning_tier: "execution" }, launch_contract: { routing: { route: "execution", source: "declared", reasons: ["bounded-scope"], reasoning_tier: "execution" } } },
    { work_item_id: "OTRA-UNIT", delegation_id: "d-2", to_role: "developer", status: "DISPATCHED", model: "sonnet" },
  ];
  const conDelegaciones = buildRunTrace(documento, { item, delegations: delegaciones });
  assert.deepEqual(conDelegaciones.delegations.map((entry) => [entry.delegation_id, entry.model, entry.reasoning_tier, entry.routing.route]), [["d-1", "haiku", "execution", "execution"]]);
});

test("la traza y los agregados no llevan salida de comandos, secretos ni texto libre de agentes", async (t) => {
  const data = await fixture("traza-privacidad"); t.after(data.cleanup);
  const inicial = await startPersistedCodeRun({ project: data.root });
  const respuestaConSecreto = { ...respuesta(["src/feature.mjs"]),
    summary: "Implementado el helper con la clave sk-live-SECRETO-DEL-AGENTE en el resumen",
    direct_tests: [{ command: "node --version", exit_code: 0, stdout: "STDOUT-DEL-DEVELOPER password=hunter2", stderr: "STDERR-DEL-DEVELOPER" }] };
  await writeFile(join(data.root, "src", "feature.mjs"), "export const x = 1;\n", "utf8");
  await recordDeveloperRound({ project: data.root, id: inicial.unit_id, agentId: "dev-1", response: respuestaConSecreto });
  await auditRound({ project: data.root, id: inicial.unit_id, agentId: "aud-1",
    runCommand: ejecutorFalso({ exitCode: 1, stdout: "STDOUT-DE-LA-SUITE token=abc123", stderr: "STDERR-DE-LA-SUITE" }), checkResults: [fallo()] });
  const trace = JSON.stringify(await traza(data, inicial.unit_id));
  const metricas = JSON.stringify((await collectMetrics(data.root)).routing);
  for (const salida of [trace, metricas]) {
    for (const prohibido of ["STDOUT", "STDERR", "SECRETO", "hunter2", "abc123", "1 test fallido", "src/feature.mjs"]) {
      assert.equal(salida.includes(prohibido), false, `filtra ${prohibido}`);
    }
  }
});

test("code:run:show incluye la traza y no rompe el documento del run", async (t) => {
  const data = await fixture("traza-cli"); t.after(data.cleanup);
  const inicial = await startPersistedCodeRun({ project: data.root });
  await entregar(data.root, inicial.unit_id, ["src/feature.mjs"]);
  const cli = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
  const salida = spawnSync(process.execPath, [cli, "code:run:show", "--id", inicial.unit_id, "--project", data.root], { encoding: "utf8" });
  assert.equal(salida.status, 0, salida.stderr);
  const documento = JSON.parse(salida.stdout);
  assert.equal(documento.unit_id, inicial.unit_id);
  assert.equal(documento.rounds.length, 1, "el documento sigue completo");
  assert.equal(documento.routing_trace.profile.route, "control");
  assert.match(documento.routing_trace.profile.reasons.join("\n"), /scope-wide/);
  assert.equal(documento.routing_trace.tier_decision.escalation, "unit-profile");
  assert.equal(documento.routing_trace.state, "AUDITING");
});

test("next lleva ruta, clase del ultimo fallo y hacia donde la lleva la politica", async (t) => {
  const data = await fixture("traza-next"); t.after(data.cleanup);
  const inicial = await startPersistedCodeRun({ project: data.root });
  assert.deepEqual((await nextAction({ project: data.root })).active.code_run, { state: "DEVELOPING", round: 1, max_rounds: 2, route: "control", failure_class: null, recovery: null });
  await fallaConClase(data, inicial.unit_id, "ARCHITECTURAL_CONFLICT");
  const code = (await nextAction({ project: data.root })).active.code_run;
  assert.deepEqual([code.state, code.failure_class, code.recovery], ["ESCALATED", "ARCHITECTURAL_CONFLICT", "architect-decision"]);
});

test("los agregados por release cuentan distribucion, fallos, reintentos, escalaciones y bloqueos", async (t) => {
  const data = await fixture("agregados"); t.after(data.cleanup);
  const inicial = await startPersistedCodeRun({ project: data.root, unit: rutinaria("CODE-UNIT-AGREGADO") });
  await entregar(data.root, inicial.unit_id, ["src/feature.mjs"]);
  await audita(data, inicial.unit_id);
  await entregar(data.root, inicial.unit_id, ["src/feature2.mjs"]);
  await auditRound({ project: data.root, id: inicial.unit_id, agentId: "aud-1", checkResults: [aprobado()], runCommand: ejecutorFalso() });

  const metricas = await collectMetrics(data.root);
  assert.equal(metricas.schema_version, "1.5.0");
  // Lo que ya existia sigue ahi.
  for (const clave of ["first_pass_acceptance_rate", "cycles_per_work_item", "debugger_escalation_rate", "per_work_item", "result_statuses", "measured_usage"]) {
    assert.ok(clave in metricas, clave);
  }
  const routing = metricas.routing;
  assert.equal(routing.scope, "local-project");
  assert.equal(routing.publishes_outside_project, false);
  assert.equal(routing.trust, "harness-derived");
  // La unit del fixture es de control (max_files_changed 5) y la del run, rutinaria.
  assert.deepEqual(routing.route_distribution, { execution: 1, control: 1, legacy_control: 0 });
  assert.deepEqual(routing.failures_by_class, { LOCAL_IMPLEMENTATION: 1 });
  assert.deepEqual(routing.retries, { attempted: 1, succeeded: 1 });
  assert.deepEqual(routing.escalations, { total: 0, by_route: {} });
  assert.equal(routing.infrastructure_blocks, 0);
  assert.equal(routing.runs, 1);
  assert.deepEqual(Object.keys(routing.by_release), [VERSION]);
  assert.deepEqual(routing.by_release[VERSION].retries, { attempted: 1, succeeded: 1 });

  // Un run anterior a 5.5.0 no registro la version y queda aparte, sin inventarsela.
  const heredado = await fixture("agregados-heredado"); t.after(heredado.cleanup);
  const { id } = await escalar(heredado.root, { maxRounds: 2 });
  const file = join(harnessPaths(heredado.root).codeRuns, `${id}.json`);
  const documento = JSON.parse(await readFile(file, "utf8"));
  delete documento.nilo_version;
  await writeFile(file, JSON.stringify(documento), "utf8");
  const heredadas = (await collectMetrics(heredado.root)).routing;
  assert.deepEqual(Object.keys(heredadas.by_release), ["unknown"]);
  assert.deepEqual(heredadas.escalations, { total: 1, by_route: { debugger: 1 } });
  assert.deepEqual(heredadas.failures_by_class, { LOCAL_IMPLEMENTATION: 1, REPEATED_FAILURE: 1 });
  assert.equal(heredadas.retries.attempted, 1);
  assert.equal(heredadas.retries.succeeded, 0);
});

test("las metricas de una unit legada de codigo cuentan como control heredado", async (t) => {
  const data = await fixture("agregados-legado"); t.after(data.cleanup);
  const { path, item } = await getWorkItem(data.root, unidad().id);
  const legacy = { ...item };
  delete legacy.execution_profile;
  await writeFile(path, JSON.stringify(legacy), "utf8");
  const routing = (await collectMetrics(data.root)).routing;
  assert.deepEqual(routing.route_distribution, { execution: 0, control: 0, legacy_control: 1 });
  assert.equal(routing.runs, 0);
});

// #38: el write-set de la unit incluye un repo hermano que el runner no monta.
// El ENOENT de ese fichero no se distingue por su texto de un fallo del
// candidato; el déficit de mount, en cambio, lo mide el arnés.
const ENOENT_HERMANO = "Error: ENOENT: no such file or directory, open '/workspace/core-data-service/database/schema.sql'";

async function unitConHermano(data, { mounts } = {}) {
  const unit = unidad({ id: "CODE-UNIT-HERMANO" });
  const knowledgePath = join(data.root, ".Nilo", "knowledge", "config.json");
  const knowledge = JSON.parse(await readFile(knowledgePath, "utf8"));
  knowledge.mode = "ecosystem"; knowledge.ecosystem_root = ".."; knowledge.authority_root = ".";
  await writeFile(knowledgePath, `${JSON.stringify(knowledge)}
`, "utf8");
  await addAuthorizedWorkItem({ project: data.root, id: unit.id, goal: "Desarrollar la unit con superficie en el repo hermano",
    kind: "code", codeUnit: unit, risk: "medium", readSet: unit.scope.read_paths,
    writeSet: [...unit.scope.write_paths, "../core-data-service/database/**"], acceptance: unit.acceptance.checks,
    tests: [unit.acceptance.test_command], assignedRole: "developer" });
  if (mounts) {
    const configPath = join(data.root, ".Nilo", "config.json");
    const config = JSON.parse(await readFile(configPath, "utf8"));
    config.execution ??= {}; config.execution.runners ??= {}; config.execution.runners.docker ??= {};
    config.execution.runners.docker.extra_mounts = mounts;
    await writeFile(configPath, JSON.stringify(config, null, 2), "utf8");
  }
  return startPersistedCodeRun({ project: data.root, unit });
}

test("un FAIL con la superficie externa sin montar se deriva INFRASTRUCTURE con los déficits como evidencia", async (t) => {
  const data = await fixture("mount-faltante"); t.after(data.cleanup);
  const inicial = await unitConHermano(data);
  await entregar(data.root, inicial.unit_id, ["src/feature.mjs"]);
  const bloqueado = await audita(data, inicial.unit_id, { runCommand: ejecutorFalso({ exitCode: 1, stderr: ENOENT_HERMANO }) });
  const audit = bloqueado.rounds[0].audit;
  assert.equal(audit.result, "BLOCKED");
  assert.equal(bloqueado.state, "ESCALATED");
  assert.equal(bloqueado.round, 1, "no consume ronda");
  assert.deepEqual([audit.classification.class, audit.classification.origin], ["INFRASTRUCTURE", "derived"]);
  assert.deepEqual(audit.mount_scope_deficits.map((entry) => [entry.code, entry.mode, entry.path]),
    [["EXTERNAL-MOUNT-REQUIRED", "write", "../core-data-service/database/**"]]);
  assert.deepEqual(audit.classification.evidence_refs, ["audit.mount_scope_deficits[0]"]);
  assert.match(audit.classification.basis, /no está montado.*EXTERNAL-MOUNT-REQUIRED write \.\.\/core-data-service\/database/);
  assert.deepEqual([bloqueado.escalation.recovery.route, bloqueado.escalation.recovery.gate], ["configuration", "configuration"]);

  // Un mount de sólo lectura no cubre una ruta de escritura.
  const lectura = await fixture("mount-solo-lectura"); t.after(lectura.cleanup);
  const corrida = await unitConHermano(lectura, { mounts: [{ host_path: "../core-data-service", read_only: true }] });
  await entregar(lectura.root, corrida.unit_id, ["src/feature.mjs"]);
  const soloLectura = await audita(lectura, corrida.unit_id, { runCommand: ejecutorFalso({ exitCode: 1, stderr: ENOENT_HERMANO }) });
  assert.equal(soloLectura.rounds[0].audit.mount_scope_deficits[0].code, "EXTERNAL-MOUNT-WRITE-REQUIRED");
});

// #76/#77: `file:/home/USER/page-components-service` enlaza en node_modules un
// directorio de fuera del proyecto. Sin mount, Vite no resuelve el import en el
// runner y la auditoría lo contaba como un FAIL del candidato, gastando rondas.
const IMPORT_SIN_RESOLVER = "Error: Failed to resolve import \"@itresolve/page-components\" from \"src/pages/N8nExpensesPage.jsx\"";

async function enlazarHermano(data) {
  const hermano = join(data.root, "..", "page-components-service");
  await mkdir(hermano, { recursive: true });
  await mkdir(join(data.root, "node_modules", "@itresolve"), { recursive: true });
  // Absoluto, como lo deja npm con `file:/ruta`; en Windows, una junction.
  await symlink(hermano, join(data.root, "node_modules", "@itresolve", "page-components"), "junction");
  await writeFile(join(data.root, ".git", "info", "exclude"), "node_modules/\n", "utf8");
}

test("una dependencia enlazada fuera del proyecto y sin mount bloquea la auditoría como infraestructura, sin gastar ronda", async (t) => {
  const data = await fixture("enlace-hermano"); t.after(data.cleanup);
  await enlazarHermano(data);
  const inicial = await startPersistedCodeRun({ project: data.root });
  await entregar(data.root, inicial.unit_id, ["src/feature.mjs"]);
  const bloqueado = await audita(data, inicial.unit_id, { runCommand: ejecutorFalso({ exitCode: 1, stderr: IMPORT_SIN_RESOLVER }) });
  const audit = bloqueado.rounds[0].audit;
  assert.equal(audit.result, "BLOCKED");
  assert.equal(bloqueado.round, 1, "no consume ronda");
  assert.equal(audit.classification.class, "INFRASTRUCTURE");
  assert.deepEqual(audit.mount_scope_deficits.map(({ code, path, link, source }) => ({ code, path, link, source })),
    [{ code: "EXTERNAL-MOUNT-REQUIRED", path: "../page-components-service", link: "node_modules/@itresolve/page-components", source: "dependency-link" }]);
  assert.match(audit.mount_scope_deficits[0].detail, /--extra-mount \.\.\/page-components-service:read-only/);

  // Con el mount, el enlace resuelve en el runner: el mismo FAIL vuelve a ser del candidato.
  const montado = await fixture("enlace-hermano-montado"); t.after(montado.cleanup);
  await enlazarHermano(montado);
  const configPath = join(montado.root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.execution.runners.docker.extra_mounts = [{ host_path: "../page-components-service", read_only: true }];
  await writeFile(configPath, JSON.stringify(config, null, 2), "utf8");
  const corrida = await startPersistedCodeRun({ project: montado.root });
  await entregar(montado.root, corrida.unit_id, ["src/feature.mjs"]);
  const fallo = await audita(montado, corrida.unit_id, { runCommand: ejecutorFalso({ exitCode: 1, stderr: IMPORT_SIN_RESOLVER }) });
  assert.equal(fallo.rounds[0].audit.result, "FAIL");
  assert.equal(fallo.rounds[0].audit.mount_scope_deficits, undefined);
});

test("con el mount completo el mismo FAIL sigue local y luego repetido, y un PASS con déficit sigue PASS", async (t) => {
  const data = await fixture("mount-completo"); t.after(data.cleanup);
  const inicial = await unitConHermano(data, { mounts: [{ host_path: "../core-data-service", read_only: false }] });
  await entregar(data.root, inicial.unit_id, ["src/feature.mjs"]);
  const primera = await audita(data, inicial.unit_id, { runCommand: ejecutorFalso({ exitCode: 1, stderr: ENOENT_HERMANO }) });
  assert.equal(primera.rounds[0].audit.classification.class, "LOCAL_IMPLEMENTATION");
  assert.equal("mount_scope_deficits" in primera.rounds[0].audit, false, "sin déficit el documento no cambia");
  await entregar(data.root, inicial.unit_id, ["src/feature2.mjs"]);
  const segunda = await audita(data, inicial.unit_id, { runCommand: ejecutorFalso({ exitCode: 1, stderr: ENOENT_HERMANO }) });
  assert.equal(segunda.rounds[1].audit.classification.class, "REPEATED_FAILURE");

  const aprobada = await fixture("mount-faltante-pass"); t.after(aprobada.cleanup);
  const corrida = await unitConHermano(aprobada);
  await entregar(aprobada.root, corrida.unit_id, ["src/feature.mjs"]);
  const pass = await audita(aprobada, corrida.unit_id, { checkResults: [aprobado()], runCommand: ejecutorFalso() });
  assert.equal(pass.rounds[0].audit.result, "PASS");
  assert.equal(pass.rounds[0].audit.classification, null);
  assert.equal("mount_scope_deficits" in pass.rounds[0].audit, false);
});

const diagnostico = { cause: "El helper no exporta normalizar y la suite lo importa", minimal_reproduction: "node --test test/helper.test.mjs importa undefined",
  proposed_change: "exportar normalizar desde src/fix.mjs y repetir la auditoría" };

test("un REPEATED_FAILURE rechaza COMPLETED sin escribir y AUDITING reabre la certificación normal", async (t) => {
  const data = await fixture("debug-completed-incertificable"); t.after(data.cleanup);
  const { id } = await escalar(data.root, { maxRounds: 2 });
  assert.equal((await readCodeRun(data.root, id)).escalation.recovery.class, "REPEATED_FAILURE");
  await soltarAuditor(data, id);
  await openDebuggingTask({ project: data.root, id });
  await claimWorkItem({ project: data.root, id, owner: "dbg-1", role: "debugger", ttlSeconds: 900 });
  const paso = (await nextAction({ project: data.root })).next;
  assert.match(paso.command, /--outcome AUDITING\|FAILED$/, "next no ofrece COMPLETED fuera del carril INFRASTRUCTURE");
  assert.match(paso.why, /COMPLETED no aplica/);

  await assert.rejects(recordDebuggerRound({ project: data.root, id, agentId: "dbg-1", outcome: "COMPLETED", diagnosis: diagnostico }),
    /CODE-DEBUG-COMPLETED-UNCERTIFIABLE: .*REPEATED_FAILURE.*--outcome AUDITING/);
  const intacto = await readCodeRun(data.root, id);
  assert.equal(intacto.state, "DEBUGGING");
  assert.equal(intacto.debug_rounds.length, 0, "el rechazo no escribe la vuelta");
  assert.equal(intacto.transitions.at(-1).event, "open-debug", "ni la transición");

  await writeFile(join(data.root, "src", "fix.mjs"), "export const normalizar = (p) => p;\n", "utf8");
  const reabierto = await recordDebuggerRound({ project: data.root, id, agentId: "dbg-1", outcome: "AUDITING", diagnosis: diagnostico });
  assert.equal(reabierto.state, "AUDITING");
  await releaseClaim({ project: data.root, id, claimId: "claim-debugger", owner: "dbg-1" });
  const cerrado = await auditRound({ project: data.root, id, agentId: "aud-2", checkResults: [aprobado()], runCommand: ejecutorFalso() });
  assert.equal(cerrado.state, "COMPLETED");
  const ventana = await auditorCertificationWindow(data.root, id, "aud-2");
  assert.deepEqual([ventana.ok, ventana.source], [true, "code-run-audit-pass"]);
});

test("el carril INFRASTRUCTURE sigue ofreciendo COMPLETED al debugger", async (t) => {
  const data = await fixture("debug-completed-infra"); t.after(data.cleanup);
  const inicial = await startPersistedCodeRun({ project: data.root });
  await entregar(data.root, inicial.unit_id, ["src/feature.mjs"]);
  await audita(data, inicial.unit_id, { checkResults: [aprobado()], runCommand: ejecutorFalso({ exitCode: 1, stderr: "ECONNREFUSED: runner no disponible" }) });
  await soltarAuditor(data, inicial.unit_id);
  await openDebuggingTask({ project: data.root, id: inicial.unit_id });
  await claimWorkItem({ project: data.root, id: inicial.unit_id, owner: "dbg-1", role: "debugger", ttlSeconds: 900 });
  assert.match((await nextAction({ project: data.root })).next.command, /--outcome AUDITING\|FAILED\|COMPLETED$/);
  const hecho = await recordDebuggerRound({ project: data.root, id: inicial.unit_id, agentId: "dbg-1", outcome: "COMPLETED", diagnosis: diagnostico });
  assert.equal(hecho.state, "COMPLETED");
});

test("un REPEATED_FAILURE con un mount externo que falta antepone la configuración en next", async (t) => {
  const data = await fixture("repetido-sin-mount"); t.after(data.cleanup);
  const inicial = await unitConHermano(data, { mounts: [{ host_path: "../core-data-service", read_only: false }] });
  for (const ronda of [1, 2]) {
    await entregar(data.root, inicial.unit_id, [`src/feature${ronda}.mjs`]);
    await audita(data, inicial.unit_id, { runCommand: ejecutorFalso({ exitCode: 1, stderr: ENOENT_HERMANO }) });
  }
  const escalado = await readCodeRun(data.root, inicial.unit_id);
  assert.equal(escalado.escalation.recovery.class, "REPEATED_FAILURE");
  // Como el run del informe: persistido como fallo repetido, y el mount no está.
  const configPath = join(data.root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.execution.runners.docker.extra_mounts = [];
  await writeFile(configPath, JSON.stringify(config, null, 2), "utf8");
  await soltarAuditor(data, inicial.unit_id);
  await claimWorkItem({ project: data.root, id: inicial.unit_id, owner: "dbg-1", role: "debugger", ttlSeconds: 900 });
  const paso = (await nextAction({ project: data.root })).next;
  assert.match(paso.command, /^nilo quality:runner:configure .*--extra-mount \.\.\/core-data-service\/database:read-write --apply$/);
  assert.match(paso.why, /REPEATED_FAILURE.*EXTERNAL-MOUNT-REQUIRED \.\.\/core-data-service\/database\/\*\*.*--outcome AUDITING/);
  assert.equal((await readCodeRun(data.root, inicial.unit_id)).escalation.recovery.class, "REPEATED_FAILURE", "no se reclasifica");
});

/**
 * #41: así quedaba un REPEATED_FAILURE cerrado con `code:run:debug --outcome
 * COMPLETED` antes de 5.11.0. Hoy ese cierre se rechaza, así que se escribe el
 * documento como lo dejó la versión anterior.
 */
async function completadoIncertificable(data) {
  const configPath = join(data.root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.quality.validations = ["unit", "integration", "build"].map((category) => ({ id: category, category, scope: "src", command: "node --version" }));
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  const base = gitEn(data.root, ["rev-parse", "HEAD"]);
  const { id } = await escalar(data.root, { maxRounds: 2 });
  await soltarAuditor(data, id);
  await openDebuggingTask({ project: data.root, id });
  const path = join(harnessPaths(data.root).codeRuns, `${id}.json`);
  const run = JSON.parse(await readFile(path, "utf8"));
  assert.equal(run.escalation.recovery.class, "REPEATED_FAILURE");
  const at = new Date().toISOString();
  run.debug_rounds.push({ index: 1, agent_id: "dbg-1", claim_id: "claim-debugger", delegation_id: "delegation-debugger-dbg-1", model: null,
    diagnosis: diagnostico, outcome: "COMPLETED", scope_authorization: null, diff: null, scope_verification: null, scope_used: null, audit: null, recorded_at: at });
  run.transitions.push({ from: "DEBUGGING", to: "COMPLETED", event: "debug-complete", actor: "dbg-1", reason: diagnostico.cause, at });
  run.state = "COMPLETED"; run.updated_at = at;
  await writeFile(path, JSON.stringify(run), "utf8");
  await updateWorkItem(data.root, id, { status: "AWAITING_ORCHESTRATOR" });
  return { id, base, runPath: path };
}

test("un COMPLETED sin ruta a la certificación se reabre hacia depuración y llega a DONE (#41)", async (t) => {
  const data = await fixture("reopen-41"); t.after(data.cleanup);
  const { id, base, runPath } = await completadoIncertificable(data);
  await assert.rejects(claimWorkItem({ project: data.root, id, owner: "aud-9", role: "auditor", ttlSeconds: 900 }), /no puede reclamar/);
  assert.equal((await nextAction({ project: data.root })).next.command, `nilo claim --id ${id} --owner OWNER --role orchestrator`);

  const orchestrator = await claimWorkItem({ project: data.root, id, owner: "orq-1", role: "orchestrator", ttlSeconds: 900 });
  assert.equal((await nextAction({ project: data.root })).next.command, `nilo code:run:reopen --id ${id} --agent-id orq-1 --claim-id ${orchestrator.claim_id} --reason TEXT`);
  const antes = await readFile(runPath, "utf8");
  await assert.rejects(reopenCodeRun({ project: data.root, id, agentId: "orq-2", claimId: orchestrator.claim_id, reason: "el cierre anterior no deja firmar" }),
    /^Error: CODE-RUN-REOPEN-CLAIM-INVALID/);
  assert.equal(await readFile(runPath, "utf8"), antes, "el rechazo no escribe");

  const reabierto = await reopenCodeRun({ project: data.root, id, agentId: "orq-1", claimId: orchestrator.claim_id,
    reason: "debug-complete con REPEATED_FAILURE no deja audit receipt posible" });
  assert.equal(reabierto.state, "DEBUGGING");
  assert.deepEqual(Object.fromEntries(["from", "to", "event", "actor", "nilo_version", "issue"].map((key) => [key, reabierto.transitions.at(-1)[key]])),
    { from: "COMPLETED", to: "DEBUGGING", event: "reopen-uncertifiable", actor: "orq-1", nilo_version: VERSION, issue: "#41" });
  assert.equal(reabierto.debug_rounds.length, 1, "el diagnóstico anterior se conserva");
  assert.equal(reabierto.rounds.length, 2, "las rondas anteriores se conservan");
  assert.equal((await getWorkItem(data.root, id)).item.status, "BLOCKED");
  assert.throws(() => nextState("COMPLETED", "open-debug"), /CODE-RUN-ILLEGAL-TRANSITION/, "la máquina de estados no se abre en general");

  assert.match((await nextAction({ project: data.root })).next.command, /^nilo release --id .* --owner orq-1$/);
  await releaseClaim({ project: data.root, id, claimId: orchestrator.claim_id, owner: "orq-1" });
  const debuggerClaim = await claimWorkItem({ project: data.root, id, owner: "dbg-2", role: "debugger", ttlSeconds: 900 });
  assert.match((await nextAction({ project: data.root })).next.command, /--outcome AUDITING\|FAILED$/);
  await writeFile(join(data.root, "src", "fix.mjs"), "export const normalizar = (p) => p;\n", "utf8");
  await rawRecordDebuggerRound({ project: data.root, id, agentId: "dbg-2", claimId: debuggerClaim.claim_id,
    delegationId: await dispatchDelegation(data.root, id, "dbg-2", "debugger"), outcome: "AUDITING", diagnosis: diagnostico });
  await releaseClaim({ project: data.root, id, claimId: debuggerClaim.claim_id, owner: "dbg-2" });

  const auditor = await claimWorkItem({ project: data.root, id, owner: "aud-2", role: "auditor", ttlSeconds: 900 });
  const cerrado = await rawAuditRound({ project: data.root, id, agentId: "aud-2", claimId: auditor.claim_id,
    delegationId: await dispatchDelegation(data.root, id, "aud-2", "auditor"), checkResults: [aprobado()], runCommand: ejecutorFalso() });
  assert.equal(cerrado.state, "COMPLETED");
  gitEn(data.root, ["add", "src"]); gitEn(data.root, ["commit", "-m", "candidato corregido"]);

  const plan = await buildQualityPlan({ project: data.root, id, base });
  const planPath = plan.path.slice(data.root.length + 1).replaceAll("\\", "/");
  const approval = await approveQualityExecution({ project: data.root, qualityPlan: planPath, approvedBy: "owner",
    allowUnrestrictedNetwork: true, apply: true, claimId: auditor.claim_id, owner: "aud-2" });
  await executeQualityPlan({ project: data.root, qualityPlan: planPath, role: "auditor", runId: "cert-41",
    executionApproval: approval.path, executionRunner: runnerConfiable(), claimId: auditor.claim_id, owner: "aud-2" });
  const receipt = await createAuditReceipt({ project: data.root, id, auditorAgent: "aud-2", verdict: "PASS", runId: "cert-41", qualityPlan: planPath });
  await releaseClaim({ project: data.root, id, claimId: auditor.claim_id, owner: "aud-2" });
  const cierre = await claimWorkItem({ project: data.root, id, owner: "orq-1", role: "orchestrator", ttlSeconds: 900 });
  const prepared = await prepareClose({ project: data.root, id, claimId: cierre.claim_id, owner: "orq-1",
    auditReceipt: receipt.path.slice(data.root.length + 1).replaceAll("\\", "/") });
  const closed = await closeProject({ project: data.root, proposal: prepared.path.slice(data.root.length + 1).replaceAll("\\", "/"), apply: true });
  assert.equal(closed.applied, true, closed.errors.join("\n"));
  assert.equal((await getWorkItem(data.root, id)).item.status, "DONE");
});

// Comprobado antes de implementar R1: code:run:start sí saca a la unit de ese
// estado, pero archiva el run con el diagnóstico y abre una ronda nueva del
// developer. Es una salida, no la corrección.
test("code:run:start sobre el COMPLETED de #41 archiva el diagnóstico y repite la ronda del developer", async (t) => {
  const data = await fixture("start-41"); t.after(data.cleanup);
  const { id } = await completadoIncertificable(data);
  const nuevo = await startPersistedCodeRun({ project: data.root });
  assert.deepEqual([nuevo.state, nuevo.round, nuevo.debug_rounds.length], ["DEVELOPING", 1, 0]);
  const archivo = nuevo.transitions[0].reason.split("archive/")[1];
  assert.ok(archivo, "el run anterior se archiva");
  const archived = JSON.parse(await readFile(join(harnessPaths(data.root).codeRuns, "archive", archivo), "utf8"));
  assert.equal(archived.debug_rounds[0].diagnosis.cause, diagnostico.cause);
  assert.equal(archived.unit_id, id);
});

test("code:run:reopen sólo reabre el COMPLETED que no deja certificar, y rechaza lo demás sin escribir", async (t) => {
  const reabrir = async (data, id, owner = "orq-1") => {
    const claim = await claimWorkItem({ project: data.root, id, owner, role: "orchestrator", ttlSeconds: 900 });
    const runPath = join(harnessPaths(data.root).codeRuns, `${id}.json`);
    const antes = await readFile(runPath, "utf8");
    const error = await reopenCodeRun({ project: data.root, id, agentId: owner, claimId: claim.claim_id, reason: "intento de reabrir un run que no aplica" })
      .then(() => null, (value) => value);
    assert.equal(await readFile(runPath, "utf8"), antes, "un rechazo no escribe el run");
    return error?.message ?? "";
  };

  const pass = await fixture("reopen-audit-pass"); t.after(pass.cleanup);
  await passSinCertificar(pass, unidad().id);
  await releaseClaim({ project: pass.root, id: unidad().id, claimId: "claim-auditor", owner: "aud-1" });
  assert.match(await reabrir(pass, unidad().id), /^CODE-RUN-REOPEN-NOT-APPLICABLE: .*terminó por audit-pass/);

  const infra = await fixture("reopen-infra"); t.after(infra.cleanup);
  const inicial = await startPersistedCodeRun({ project: infra.root });
  await entregar(infra.root, inicial.unit_id, ["src/feature.mjs"]);
  await audita(infra, inicial.unit_id, { checkResults: [aprobado()], runCommand: ejecutorFalso({ exitCode: 1, stderr: "ECONNREFUSED: runner no disponible" }) });
  await soltarAuditor(infra, inicial.unit_id);
  await openDebuggingTask({ project: infra.root, id: inicial.unit_id });
  await recordDebuggerRound({ project: infra.root, id: inicial.unit_id, agentId: "dbg-1", outcome: "COMPLETED", diagnosis: diagnostico });
  await releaseClaim({ project: infra.root, id: inicial.unit_id, claimId: "claim-debugger", owner: "dbg-1" });
  assert.match(await reabrir(infra, inicial.unit_id), /^CODE-RUN-REOPEN-NOT-APPLICABLE: .*carril INFRASTRUCTURE/);

  const fallido = await fixture("reopen-failed"); t.after(fallido.cleanup);
  const { id: failedId } = await escalar(fallido.root, { maxRounds: 2 });
  await soltarAuditor(fallido, failedId);
  await openDebuggingTask({ project: fallido.root, id: failedId });
  await recordDebuggerRound({ project: fallido.root, id: failedId, agentId: "dbg-1", outcome: "FAILED", diagnosis: diagnostico });
  await releaseClaim({ project: fallido.root, id: failedId, claimId: "claim-debugger", owner: "dbg-1" });
  assert.match(await reabrir(fallido, failedId), /^CODE-RUN-REOPEN-NOT-APPLICABLE: .*está en FAILED/);

  const recibo = await fixture("reopen-recibo"); t.after(recibo.cleanup);
  const { id: reciboId } = await completadoIncertificable(recibo);
  const audits = join(harnessPaths(recibo.root).runtime, "audits", reciboId);
  await mkdir(audits, { recursive: true });
  // Un recibo cuenta como emitido mientras su plan conserve los bytes que fijó (#55).
  const planPrevio = `.Nilo/runtime/quality/plans/${reciboId}.json`;
  await mkdir(join(recibo.root, ".Nilo", "runtime", "quality", "plans"), { recursive: true });
  await writeFile(join(recibo.root, planPrevio), "{}\n", "utf8");
  await writeFile(join(audits, "previo.json"), JSON.stringify({ body: { work_item_id: reciboId, verdict: "PASS", run_id: "previo",
    quality_plan: { path: planPrevio, sha256: sha256("{}\n") }, created_at: new Date().toISOString() } }), "utf8");
  assert.match(await reabrir(recibo, reciboId), /^CODE-RUN-REOPEN-NOT-APPLICABLE: .*ya tiene un audit receipt PASS/);

  const ajeno = await fixture("reopen-claim-ajeno"); t.after(ajeno.cleanup);
  const { id: ajenoId } = await completadoIncertificable(ajeno);
  await actorBinding(ajeno.root, ajenoId, "aud-1", "auditor");
  await assert.rejects(reopenCodeRun({ project: ajeno.root, id: ajenoId, agentId: "aud-1", claimId: "claim-auditor", reason: "un auditor intenta reabrir" }),
    /^Error: CODE-RUN-REOPEN-CLAIM-INVALID/);

  // Una unit que no exige recibo puede cerrar tras debug-complete: no hay nada que reabrir.
  assert.equal(completionLeavesNoCertification({ kind: "general", risk: "medium" }, "REPEATED_FAILURE"), false);
  assert.equal(completionLeavesNoCertification({ kind: "code", risk: "medium" }, "INFRASTRUCTURE"), false);
  assert.equal(completionLeavesNoCertification({ kind: "general", risk: "critical" }, "REPEATED_FAILURE"), true);
  const sinRecibo = await uncertifiableCompletion(ajeno.root, await readCodeRun(ajeno.root, ajenoId),
    { id: ajenoId, kind: "general", risk: "low", status: "AWAITING_ORCHESTRATOR" });
  assert.match(sinRecibo.detail, /no exige audit receipt/);
});

// C1 (5.12.0): con el runner aislado, la auditoría no pide proposal ni aprobación.
const DIGEST_FALSO = "d".repeat(64);

async function habilitarRunnerFalso(root) {
  const configPath = join(root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.execution.runners.docker.enabled = true;
  config.execution.runners.docker.image = `nilo-test@sha256:${DIGEST_FALSO}`;
  await writeFile(configPath, JSON.stringify(config, null, 2), "utf8");
  const calls = [];
  const invoke = async (executable, args) => {
    calls.push(args);
    const now = new Date().toISOString();
    return args[0] === "image"
      ? { exit_code: 0, stdout: `sha256:${DIGEST_FALSO}\n`, stderr: "", started_at: now, finished_at: now }
      : { exit_code: 0, stdout: "v20.0.0", stderr: "", started_at: now, finished_at: now };
  };
  return { runnerOptions: { invoke }, calls };
}

/** Claim de auditor como lo deja `claim`: con el write_set de la unit, que el gate de ejecución compara. */
async function auditorConWriteSet(root, id, agentId = "aud-1") {
  const actor = await actorBinding(root, id, agentId, "auditor");
  const claimPath = join(harnessPaths(root).claims, `${id}.json`);
  const claim = JSON.parse(await readFile(claimPath, "utf8"));
  await writeFile(claimPath, JSON.stringify({ ...claim, write_set: unidad().scope.write_paths }), "utf8");
  return actor;
}

test("con runner aislado, code:run:audit ejecuta la aceptación sin proposal ni aprobación (unit-local-isolated)", async (t) => {
  const data = await fixture("audit-unit-policy"); t.after(data.cleanup);
  const { runnerOptions, calls } = await habilitarRunnerFalso(data.root);
  const documento = await startPersistedCodeRun({ project: data.root });
  await entregar(data.root, documento.unit_id, ["src/feature1.mjs"]);
  const actor = await auditorConWriteSet(data.root, documento.unit_id);
  await heartbeatClaim({ project: data.root, id: documento.unit_id, claimId: actor.claimId, owner: "aud-1", ttlSeconds: 900 });

  // next ya no manda a planificar ni a aprobar: manda auditar.
  const paso = (await nextAction({ project: data.root })).next;
  assert.match(paso.command, /^nilo code:run:audit --id CODE-UNIT-DEMO /);
  assert.doesNotMatch(paso.command, /--proposal|--execution-approval/);

  const auditado = await rawAuditRound({ project: data.root, id: documento.unit_id, agentId: "aud-1", ...actor,
    checkResults: [aprobado()], runnerOptions });
  const comando = auditado.rounds.at(-1).audit.commands[0];
  assert.equal(comando.authorization_mode, "unit-local-isolated");
  assert.equal(comando.exit_code, 0);
  assert.equal(comando.enforcement.runner, "docker");
  assert.equal(auditado.state, "COMPLETED");
  // Sólo corrió la aceptación declarada, dentro del contenedor y sin red.
  const ejecucion = calls.find((args) => args[0] === "run");
  assert.equal(ejecucion[ejecucion.indexOf("--entrypoint") + 1], "node");
  assert.deepEqual(ejecucion.slice(-1), ["--version"]);
  assert.equal(ejecucion[ejecucion.indexOf("--network") + 1], "none");
  const aprobaciones = join(harnessPaths(data.root).runtime, "execution", "approvals");
  await assert.rejects(readFile(join(aprobaciones, "x.json")), /ENOENT/, "el carril no escribe aprobaciones");
});

test("sin runner, code:run:audit falla sin haber pedido antes ninguna aprobación", async (t) => {
  const data = await fixture("audit-sin-runner"); t.after(data.cleanup);
  const documento = await startPersistedCodeRun({ project: data.root });
  await entregar(data.root, documento.unit_id, ["src/feature1.mjs"]);
  const actor = await auditorConWriteSet(data.root, documento.unit_id);
  await heartbeatClaim({ project: data.root, id: documento.unit_id, claimId: actor.claimId, owner: "aud-1", ttlSeconds: 900 });

  const paso = (await nextAction({ project: data.root })).next;
  assert.doesNotMatch(paso.command, /execution:(plan|approve)/, "sin runner, una aprobación tampoco concedería la ejecución");
  assert.equal(paso.command, "nilo tools:ensure runner --apply", "Nilo aprovisiona el runner; no se pregunta a nadie");
  assert.ok(!paso.owner_decision);
  assert.match(paso.why, /segundo plano/);

  await assert.rejects(rawAuditRound({ project: data.root, id: documento.unit_id, agentId: "aud-1", ...actor,
    checkResults: [aprobado()], runner: null }), (error) => {
    assert.match(error.message, /^RUNNER-PROVISION-REQUIRED: no hay runner de aislamiento configurado/);
    assert.match(error.message, /`nilo tools:ensure runner --apply`/);
    assert.match(error.message, /contrato de CODE-UNIT-DEMO: code_unit\.acceptance\.runner: host con host_reason/);
    return true;
  });
  assert.equal((await readCodeRun(data.root, documento.unit_id)).state, "AUDITING", "un rechazo no escribe veredicto");
});

test("la vía con --proposal/--execution-approval sigue funcionando y registra su modo", async (t) => {
  const data = await fixture("audit-proposal"); t.after(data.cleanup);
  const { runnerOptions } = await habilitarRunnerFalso(data.root);
  const documento = await startPersistedCodeRun({ project: data.root });
  await entregar(data.root, documento.unit_id, ["src/feature1.mjs"]);
  const actor = await auditorConWriteSet(data.root, documento.unit_id);
  const proposal = await createExecutionProposal({ project: data.root, workItemId: documento.unit_id,
    command: unidad().acceptance.test_command, claimId: actor.claimId, owner: "aud-1" });
  const approval = await approveExecutionProposal({ project: data.root, proposal: proposal.path, approvedBy: "dueño", apply: true });

  // Una sola de las dos rutas no es ninguna vía.
  await assert.rejects(rawAuditRound({ project: data.root, id: documento.unit_id, agentId: "aud-1", ...actor,
    checkResults: [aprobado()], proposal: proposal.path, runnerOptions }), /van juntas/);

  const auditado = await rawAuditRound({ project: data.root, id: documento.unit_id, agentId: "aud-1", ...actor,
    checkResults: [aprobado()], proposal: proposal.path, approval: approval.path, runnerOptions });
  assert.equal(auditado.rounds.at(-1).audit.commands[0].authorization_mode, "unit-local-isolated");
  assert.equal(auditado.state, "COMPLETED");
});

// C2 (5.12.0): un PASS certifica en el mismo comando.
async function validacionesDeAceptacion(root, { scope = "." } = {}) {
  const configPath = join(root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.quality.validations = ["unit", "integration", "build"].map((category) => ({ id: category, category, scope, command: "node --version" }));
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

async function entregaCommiteada(data, files = ["src/feature1.mjs"]) {
  const documento = await startPersistedCodeRun({ project: data.root });
  await entregar(data.root, documento.unit_id, files);
  gitEn(data.root, ["add", ...files]); gitEn(data.root, ["commit", "-m", "candidato"]);
  return documento;
}

// #78: el developer verificaba en el host (Node 22) y el auditor certificaba en la
// imagen del runner (Node 20). code:run:try le da la ejecución de la auditoría.
test("code:run:try corre la aceptación en el runner de la auditoría sin tocar el run", async (t) => {
  const data = await fixture("probar-aceptacion"); t.after(data.cleanup);
  const { runnerOptions, calls } = await habilitarRunnerFalso(data.root);
  const documento = await startPersistedCodeRun({ project: data.root });
  const id = documento.unit_id;
  const actor = await actorBinding(data.root, id, "dev-1", "developer");
  const claimPath = join(harnessPaths(data.root).claims, `${id}.json`);
  await writeFile(claimPath, JSON.stringify({ ...JSON.parse(await readFile(claimPath, "utf8")), write_set: unidad().scope.write_paths }), "utf8");
  const antes = await readFile(join(harnessPaths(data.root).codeRuns, `${id}.json`), "utf8");

  const verde = await tryAcceptance({ project: data.root, id, agentId: "dev-1", ...actor, runnerOptions });
  assert.deepEqual([verde.exit_code, verde.runner, verde.round], [0, "docker", 1]);
  assert.deepEqual(verde.runner_diagnostics, []);
  assert.equal(calls.filter((args) => args[0] === "run").length, 1, "la aceptación corrió en el runner");
  assert.equal(await readFile(join(harnessPaths(data.root).codeRuns, `${id}.json`), "utf8"), antes, "el run no cambia");

  // Lo que la auditoría diagnosticaría del runner, lo ve el developer antes de entregar.
  const soloLectura = { invoke: async (executable, args) => {
    const now = new Date().toISOString();
    return args[0] === "image" ? { exit_code: 0, stdout: `sha256:${DIGEST_FALSO}\n`, stderr: "", started_at: now, finished_at: now }
      : { exit_code: 1, stdout: "", stderr: "Error: EROFS: read-only file system, open '/workspace/src/.cache/x'", started_at: now, finished_at: now };
  } };
  const rojo = await tryAcceptance({ project: data.root, id, agentId: "dev-1", ...actor, runnerOptions: soloLectura });
  assert.equal(rojo.exit_code, 1);
  assert.match(rojo.output_tail, /EROFS/);
  assert.deepEqual(rojo.runner_diagnostics.map((entry) => entry.code), ["RUNNER-READ-ONLY-PATH"]);

  // Sólo el developer de la ronda: ni otro agente ni otro rol.
  await assert.rejects(tryAcceptance({ project: data.root, id, agentId: "intruso", ...actor, runnerOptions }), /CODE-RUN-ACTOR-CLAIM-MISMATCH/);
  const auditor = await actorBinding(data.root, id, "aud-1", "auditor");
  await assert.rejects(tryAcceptance({ project: data.root, id, agentId: "aud-1", ...auditor, runnerOptions }), /CODE-RUN-ACTOR-/);
});

// 7.1.0: la suite `unit` registrada corría en la certificación de cada unit.
// Ahora la corre la unit que cierra su bloque; las demás certifican con su aceptación.
test("la certificación corre la suite unit sólo cuando ninguna otra unit del bloque sigue en desarrollo", async (t) => {
  for (const [otra, ejecuciones] of [["READY", 1], ["AWAITING_ORCHESTRATOR", 2]]) {
    const data = await fixture(`regresion-bloque-${otra.toLowerCase()}`); t.after(data.cleanup);
    const { runnerOptions, calls } = await habilitarRunnerFalso(data.root);
    const configPath = join(data.root, ".Nilo", "config.json");
    const config = JSON.parse(await readFile(configPath, "utf8"));
    config.quality.validations = [{ id: "suite", category: "unit", scope: ".", command: "node --test" }];
    await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
    const hermana = unidad({ id: "CODE-UNIT-HERMANA", title: "Anadir el formateador de rutas" });
    await addAuthorizedWorkItem({ project: data.root, id: hermana.id, goal: "Desarrollar otra unit del mismo bloque", kind: "code", codeUnit: hermana,
      risk: "medium", readSet: hermana.scope.read_paths, writeSet: hermana.scope.write_paths, acceptance: hermana.acceptance.checks,
      tests: [hermana.acceptance.test_command], assignedRole: "developer" });
    await updateWorkItem(data.root, hermana.id, { status: otra });
    const documento = await entregaCommiteada(data);
    const actor = await auditorConWriteSet(data.root, documento.unit_id);
    const auditado = await rawAuditRound({ project: data.root, id: documento.unit_id, agentId: "aud-1", ...actor, checkResults: [aprobado()], runnerOptions });
    const certificacion = auditado.rounds.at(-1).audit.certification;
    assert.equal(certificacion.status, "CERTIFIED", `${otra}: ${JSON.stringify(certificacion)}`);
    assert.equal(calls.filter((args) => args[0] === "run").length, ejecuciones, `${otra}: aceptación${ejecuciones > 1 ? " y suite" : " sola"}`);
    const plan = JSON.parse(await readFile(join(data.root, certificacion.quality_plan), "utf8"));
    assert.equal(plan.block_regression.closes_block, otra !== "READY", otra);
    assert.equal(Boolean(plan.deferred_categories), otra === "READY", otra);
  }
});

test("con runner aislado, un único code:run:audit certifica el PASS y la unit queda lista para cerrar", async (t) => {
  const data = await fixture("certifica-en-el-mismo-comando"); t.after(data.cleanup);
  const { runnerOptions, calls } = await habilitarRunnerFalso(data.root);
  await validacionesDeAceptacion(data.root);
  const documento = await entregaCommiteada(data);
  const id = documento.unit_id;
  const actor = await auditorConWriteSet(data.root, id);

  const auditado = await rawAuditRound({ project: data.root, id, agentId: "aud-1", ...actor, checkResults: [aprobado()], runnerOptions });
  const certificacion = auditado.rounds.at(-1).audit.certification;
  assert.equal(certificacion.status, "CERTIFIED", JSON.stringify(certificacion));
  // Las tres validaciones declaran el mismo comando: la primera reutiliza la aceptación y las otras se deduplican sobre ella.
  assert.equal(certificacion.reused_from_acceptance.length, 1, "la validación requerida reutiliza la aceptación");
  // La aceptación corrió una sola vez: las validaciones idénticas se deduplican sobre ella.
  assert.equal(calls.filter((args) => args[0] === "run").length, 1);

  const verificado = await verifyAuditReceipt(data.root, certificacion.receipt, { id });
  assert.equal(verificado.ok, true, verificado.errors.join("; "));
  assert.equal(verificado.receipt.body.certification_source, "code-run-audit-pass");
  const run = JSON.parse(await readFile(join(data.root, certificacion.quality_run), "utf8"));
  assert.deepEqual(run.results.filter((result) => result.reused_from === "acceptance").map((result) => result.id), certificacion.reused_from_acceptance);
  assert.ok(run.results.every((result) => ["PASS", "CACHED"].includes(result.result_status)));
  assert.equal(run.enforcement.isolation_verified, true);

  // Con el recibo emitido el auditor soltó su claim: lo que queda es del orquestador.
  assert.equal((await listClaims(data.root)).some((claim) => claim.work_item_id === id), false);
  assert.equal((await nextAction({ project: data.root })).next.command, `nilo claim --id ${id} --owner OWNER --role orchestrator`);
  const orquestador = await claimWorkItem({ project: data.root, id, owner: "owner", role: "orchestrator", ttlSeconds: 900 });
  assert.equal((await nextAction({ project: data.root })).next.command,
    `nilo close:prepare --id ${id} --claim-id ${orquestador.claim_id} --owner owner --audit-receipt ${certificacion.receipt}`);
  const preparado = await prepareClose({ project: data.root, id, claimId: orquestador.claim_id, owner: "owner", auditReceipt: certificacion.receipt });
  const cerrado = await closeProject({ project: data.root, proposal: preparado.path.slice(data.root.length + 1).replaceAll("\\", "/"), apply: true });
  assert.equal(cerrado.applied, true, cerrado.errors.join("\n"));
  assert.equal((await getWorkItem(data.root, id)).item.status, "DONE");
});

test("con CONFIGURATION_REQUIRED el PASS se conserva, la certificación queda PENDING y next conduce la secuencia", async (t) => {
  const data = await fixture("certificacion-pendiente"); t.after(data.cleanup);
  const { runnerOptions } = await habilitarRunnerFalso(data.root);
  const documento = await entregaCommiteada(data);
  const id = documento.unit_id;
  const actor = await auditorConWriteSet(data.root, id);
  await heartbeatClaim({ project: data.root, id, claimId: actor.claimId, owner: "aud-1", ttlSeconds: 900 });

  const auditado = await rawAuditRound({ project: data.root, id, agentId: "aud-1", ...actor, checkResults: [aprobado()], runnerOptions });
  assert.equal(auditado.state, "COMPLETED");
  const certificacion = auditado.rounds.at(-1).audit.certification;
  assert.equal(certificacion.status, "PENDING");
  assert.equal(certificacion.code, "QUALITY-CONFIGURATION-REQUIRED");
  // El claim sigue con el auditor: sin él no podría certificar después.
  assert.equal((await listClaims(data.root)).find((claim) => claim.work_item_id === id)?.owner, "aud-1");
  const payload = await nextAction({ project: data.root });
  assert.ok(payload.blockers.some((entry) => entry.code === "QUALITY-VALIDATION-REQUIRED"), JSON.stringify(payload.blockers));
  assert.match(payload.next.command, /^nilo delegation:add .*--role architect/);
});

test("un candidato sin commitear deja la certificación PENDING y next dice por qué", async (t) => {
  const data = await fixture("certificacion-sin-commit"); t.after(data.cleanup);
  const { runnerOptions } = await habilitarRunnerFalso(data.root);
  await validacionesDeAceptacion(data.root);
  const documento = await startPersistedCodeRun({ project: data.root });
  await entregar(data.root, documento.unit_id, ["src/feature1.mjs"]);
  const actor = await auditorConWriteSet(data.root, documento.unit_id);
  const auditado = await rawAuditRound({ project: data.root, id: documento.unit_id, agentId: "aud-1", ...actor, checkResults: [aprobado()], runnerOptions });
  assert.equal(auditado.rounds.at(-1).audit.certification.code, "CERTIFICATION-CANDIDATE-UNCOMMITTED");
  await heartbeatClaim({ project: data.root, id: documento.unit_id, claimId: actor.claimId, owner: "aud-1", ttlSeconds: 900 });
  const paso = (await nextAction({ project: data.root })).next;
  assert.match(paso.command, /^nilo audit:create /);
  assert.match(paso.why, /quedó PENDING \(CERTIFICATION-CANDIDATE-UNCOMMITTED\)/);
});

test("un FAIL no certifica nada", async (t) => {
  const data = await fixture("fail-sin-certificado"); t.after(data.cleanup);
  const { runnerOptions } = await habilitarRunnerFalso(data.root);
  await validacionesDeAceptacion(data.root);
  const documento = await entregaCommiteada(data);
  const actor = await auditorConWriteSet(data.root, documento.unit_id);
  const auditado = await rawAuditRound({ project: data.root, id: documento.unit_id, agentId: "aud-1", ...actor, checkResults: [fallo()], runnerOptions });
  assert.equal(auditado.rounds[0].audit.result, "FAIL");
  assert.equal(auditado.rounds[0].audit.certification, undefined);
  await assert.rejects(readFile(join(harnessPaths(data.root).runtime, "quality", "plans", `${documento.unit_id}.json`)), /ENOENT/);
  await assert.rejects(readFile(join(harnessPaths(data.root).runtime, "audits", documento.unit_id, "x.json")), /ENOENT/);
});

// #55: repetir quality:plan tras el recibo sobrescribía el plan que el recibo
// fija por sha256, y close:prepare ya no lo aceptaba.
test("con el recibo emitido, quality:plan devuelve el plan fijado y no acepta otra base (#55)", async (t) => {
  const data = await fixture("plan-fijado"); t.after(data.cleanup);
  const { runnerOptions } = await habilitarRunnerFalso(data.root);
  await validacionesDeAceptacion(data.root);
  const inicial = gitEn(data.root, ["rev-parse", "HEAD"]).trim();
  await writeFile(join(data.root, "notas.md"), "notas\n", "utf8");
  gitEn(data.root, ["add", "notas.md"]); gitEn(data.root, ["commit", "-m", "otro commit"]);
  const documento = await entregaCommiteada(data);
  const id = documento.unit_id;
  const actor = await auditorConWriteSet(data.root, id);
  const certificacion = (await rawAuditRound({ project: data.root, id, agentId: "aud-1", ...actor, checkResults: [aprobado()], runnerOptions }))
    .rounds.at(-1).audit.certification;
  assert.equal(certificacion.status, "CERTIFIED", JSON.stringify(certificacion));
  const planFile = join(data.root, certificacion.quality_plan);
  const bytes = await readFile(planFile, "utf8");
  const fijado = JSON.parse(bytes);

  const repetido = await buildQualityPlan({ project: data.root, id, base: fijado.base_sha });
  assert.equal(repetido.pinned_by, certificacion.receipt);
  assert.equal(projectForAgent("quality:plan", repetido).pinned_by, certificacion.receipt);
  assert.equal(repetido.plan.plan_sha256, fijado.plan_sha256);
  assert.equal(await readFile(planFile, "utf8"), bytes, "el plan fijado no se reescribe");
  const verificado = await verifyAuditReceipt(data.root, certificacion.receipt, { id });
  assert.equal(verificado.ok, true, verificado.errors.join("; "));

  await assert.rejects(buildQualityPlan({ project: data.root, id, base: inicial }), (error) => {
    assert.match(error.message, /^QUALITY-PLAN-PINNED: /);
    assert.ok(error.message.includes(certificacion.receipt), error.message);
    assert.match(error.message, new RegExp(`nilo close:prepare --id ${id} .*--audit-receipt ${certificacion.receipt}`));
    return true;
  });
  assert.equal(await readFile(planFile, "utf8"), bytes, "el rechazo no escribe");
});

// #55: con el plan ya sobrescrito (lo que dejaba 5.15.1), el recibo no cerraba
// y tampoco dejaba firmar otro: CERTIFICATION-RECEIPT-ISSUED y ventana cerrada.
test("un recibo cuyo plan se reescribió deja que el auditor del PASS vuelva a certificar, y la unit llega a DONE (#55)", async (t) => {
  const data = await fixture("plan-reescrito"); t.after(data.cleanup);
  const { runnerOptions } = await habilitarRunnerFalso(data.root);
  await validacionesDeAceptacion(data.root);
  const documento = await entregaCommiteada(data);
  const id = documento.unit_id;
  const actor = await auditorConWriteSet(data.root, id);
  const certificacion = (await rawAuditRound({ project: data.root, id, agentId: "aud-1", ...actor, checkResults: [aprobado()], runnerOptions }))
    .rounds.at(-1).audit.certification;
  assert.equal(certificacion.status, "CERTIFIED", JSON.stringify(certificacion));
  const planFile = join(data.root, certificacion.quality_plan);
  const plan = JSON.parse(await readFile(planFile, "utf8"));
  await writeFile(planFile, JSON.stringify({ ...plan, validation_budget: { ...plan.validation_budget, sample_size: 99 } }, null, 2), "utf8");

  const orquestador = await claimWorkItem({ project: data.root, id, owner: "owner", role: "orchestrator", ttlSeconds: 900 });
  await assert.rejects(prepareClose({ project: data.root, id, claimId: orquestador.claim_id, owner: "owner", auditReceipt: certificacion.receipt }),
    (error) => {
      assert.match(error.message, /quality plan ausente o modificado/);
      assert.ok(error.message.includes(certificacion.quality_plan), error.message);
      assert.ok(error.message.includes(`nilo claim --id ${id} --owner aud-1 --role auditor`), error.message);
      return true;
    });
  await releaseClaim({ project: data.root, id, claimId: orquestador.claim_id, owner: "owner" });
  assert.equal((await nextAction({ project: data.root })).next.command, `nilo claim --id ${id} --owner aud-1 --role auditor`);

  // La ventana sigue exigiendo el mismo candidato que juzgó el PASS.
  const original = await readFile(join(data.root, "src", "feature1.mjs"), "utf8");
  await writeFile(join(data.root, "src", "feature1.mjs"), "export const x = 2;\n", "utf8");
  await assert.rejects(claimWorkItem({ project: data.root, id, owner: "aud-1", role: "auditor", ttlSeconds: 900 }), /^Error: CERTIFICATION-CANDIDATE-CHANGED: /);
  await writeFile(join(data.root, "src", "feature1.mjs"), original, "utf8");

  await assert.rejects(claimWorkItem({ project: data.root, id, owner: "aud-2", role: "auditor", ttlSeconds: 900 }), /^Error: CERTIFICATION-OTHER-AUDITOR: /);
  const auditor = await claimWorkItem({ project: data.root, id, owner: "aud-1", role: "auditor", ttlSeconds: 900 });
  const nuevo = await buildQualityPlan({ project: data.root, id, base: plan.base_sha });
  assert.equal(nuevo.pinned_by, undefined, "un plan que ya no coincide con el recibo no está fijado");
  const planPath = certificacion.quality_plan;
  const approval = await approveQualityExecution({ project: data.root, qualityPlan: planPath, approvedBy: "owner",
    allowUnrestrictedNetwork: true, apply: true, claimId: auditor.claim_id, owner: "aud-1" });
  await executeQualityPlan({ project: data.root, qualityPlan: planPath, role: "auditor", runId: "recert-55",
    executionApproval: approval.path, executionRunner: runnerConfiable(), claimId: auditor.claim_id, owner: "aud-1" });
  const receipt = await createAuditReceipt({ project: data.root, id, auditorAgent: "aud-1", verdict: "PASS", runId: "recert-55", qualityPlan: planPath });
  assert.equal(receipt.receipt.body.certification_source, "code-run-audit-pass");
  const receiptPath = receipt.path.slice(data.root.length + 1).replaceAll("\\", "/");
  await releaseClaim({ project: data.root, id, claimId: auditor.claim_id, owner: "aud-1" });

  const cierre = await claimWorkItem({ project: data.root, id, owner: "owner", role: "orchestrator", ttlSeconds: 900 });
  assert.equal((await nextAction({ project: data.root })).next.command,
    `nilo close:prepare --id ${id} --claim-id ${cierre.claim_id} --owner owner --audit-receipt ${receiptPath}`);
  const preparado = await prepareClose({ project: data.root, id, claimId: cierre.claim_id, owner: "owner", auditReceipt: receiptPath });
  const cerrado = await closeProject({ project: data.root, proposal: preparado.path.slice(data.root.length + 1).replaceAll("\\", "/"), apply: true });
  assert.equal(cerrado.applied, true, cerrado.errors.join("\n"));
  assert.equal((await getWorkItem(data.root, id)).item.status, "DONE");
});

// #64: el prompt del developer le pide commitear antes de entregar, y la ronda
// medía sólo el árbol sucio: con la entrega commiteada salía vacía y el alcance
// pasaba sin medir nada. La ronda se mide desde el HEAD con que se abrió.
test("una entrega commiteada antes de code:run:develop se mide desde la apertura de la ronda (#64)", async (t) => {
  const data = await fixture("entrega-commiteada"); t.after(data.cleanup);
  const inicial = await startPersistedCodeRun({ project: data.root });
  const id = inicial.unit_id;
  const commitear = async (files, message) => {
    for (const file of files) await writeFile(join(data.root, file), `export const x = "${file}:${message}";\n`, "utf8");
    gitEn(data.root, ["add", ...files]); gitEn(data.root, ["commit", "-m", message]);
  };
  await commitear(["src/uno.mjs", "src/dos.mjs"], "ronda 1");
  const primera = await recordDeveloperRound({ project: data.root, id, agentId: "dev-1", response: respuesta(["src/uno.mjs", "src/dos.mjs"]) });
  const ronda1 = primera.rounds.at(-1).developer;
  assert.deepEqual([...ronda1.diff.changed_paths].sort(), ["src/dos.mjs", "src/uno.mjs"]);
  assert.equal(ronda1.diff.base, inicial.base_commit, "desde el HEAD con que se abrió la ronda");
  assert.equal(ronda1.scope_verification.ok, true);
  assert.equal(ronda1.scope_verification.changed_count, 2, "el alcance midió lo commiteado");

  // Un FAIL reabre la ronda: la segunda sólo cuenta lo que se commiteó después, y el alcance lo mide.
  await auditRound({ project: data.root, id, agentId: "aud-1", checkResults: [fallo()], runCommand: ejecutorFalso({ exitCode: 1 }) });
  assert.equal((await readCodeRun(data.root, id)).state, "DEVELOPING");
  await commitear(["src/prohibido.mjs"], "ronda 2");
  const segunda = await recordDeveloperRound({ project: data.root, id, agentId: "dev-1", response: respuesta(["src/prohibido.mjs"]) });
  const ronda2 = segunda.rounds.at(-1).developer;
  assert.deepEqual(ronda2.diff.changed_paths, ["src/prohibido.mjs"]);
  assert.equal(ronda2.scope_verification.ok, false, "una ruta prohibida commiteada no pasa en vacío");
});
