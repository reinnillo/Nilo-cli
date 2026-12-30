import { UNIT_SCHEMA_VERSION } from "#work/unit-fields";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { harnessPaths, resolveProject } from "#core/paths";
import { sha256 } from "#core/json";
import { claimBlock, claimWorkItem, listClaims, releaseClaim } from "#work/claims";
import { getWorkItem, updateWorkItem } from "#work/work-items";
import { recordHistory } from "#work/history";
import { readHistory } from "#work/history-store";
import {
  DEFAULT_MAX_ROUNDS, developerBrief, nextState, prioritizeReadFiles, openDebuggingTask, readCodeRun, readCodeRunLog, endRunByPlanning, codeRunPath,
  recordDebuggerRound as rawRecordDebuggerRound, recordDeveloperRound as rawRecordDeveloperRound, recoverCodeRun, startCodeRun, tryAcceptance,
} from "#execution/code-run";
import { redactSecrets } from "#execution/redact-secrets";
import { createFinding } from "#governance/findings";
import { auditBlock } from "#execution/block-audit";
import { blockOf } from "#work/blocks";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";
import { buildRunTrace } from "#execution/routing-trace";
import { collectMetrics } from "#runtime/metrics";
import { readStages } from "#runtime/timing-ledger";
import { VERSION } from "#core/version";
import { FAILURE_CLASSES } from "#execution/failure-taxonomy";
import { decisionPolicy, decisionRecorded, recoveryFor } from "#execution/failure-taxonomy";
import { recordDecision } from "#work/role-decision";
import { addAuthorizedWorkItem, decideAsOrchestrator, planningSession } from "./support/planning.mjs";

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

/**
 * La auditoría de la unit es la de su bloque (U1, 9.0.0), con la identidad que
 * trae la prueba: los checks llevan la unit que juzgan. Devuelve el run de la unit.
 */
async function rawAuditRound({ project, id, checkResults, ...options }) {
  const block = await blockOf(project, id);
  await auditBlock({ ...options, project, block: block.ref,
    checkResults: Array.isArray(checkResults) ? checkResults.map((entry) => ({ unit: id, ...entry })) : checkResults });
  return readCodeRun(project, id);
}

/** La identidad del auditor de la unit: su claim es el del bloque, que `code:block:audit` suelta con un FAIL. */
async function auditorBinding(project, id, agentId) {
  const binding = await actorBinding(project, id, agentId, "auditor");
  const claimPath = join(harnessPaths(project).claims, `${id}.json`);
  const claim = JSON.parse(await readFile(claimPath, "utf8"));
  if (claim.role === "auditor") await writeFile(claimPath, JSON.stringify({ ...claim, block: (await blockOf(project, id)).ref }), "utf8");
  return binding;
}

async function auditRound(options) {
  return rawAuditRound({ ...options, ...await auditorBinding(options.project, options.id, options.agentId) });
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

async function fixture(name, { risk = "medium" } = {}) {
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
    risk,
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

test("los dueños de claim y ciclo registran apertura y relevo sin retrocompletar historia", async (t) => {
  const data = await fixture("timing-cycle-claim"); t.after(data.cleanup);
  const run = await startPersistedCodeRun({ project: data.root });
  const cycle = (await readStages(data.root, { kind: "cycle" })).at(-1);
  assert.equal(cycle?.state, "DEVELOPING");
  assert.equal(cycle.ended_at, null);
  const claim = await claimWorkItem({ project: data.root, id: unidad().id, owner: "dev-timing", role: "developer" });
  const claimStage = (await readStages(data.root, { kind: "claim" }))[0];
  assert.equal(claimStage?.started_at, claim.acquired_at);
  const delegationId = await dispatchDelegation(data.root, unidad().id, "dev-timing", "developer");
  const direct = spawnSync(process.execPath, ["--version"], { encoding: "utf8" });
  await rawRecordDeveloperRound({ project: data.root, id: unidad().id, agentId: "dev-timing", claimId: claim.claim_id,
    delegationId, response: { summary: "Entrega para probar las fronteras de tiempo", files_changed: [], assumptions: [],
      direct_tests: [{ command: "node --version", exit_code: direct.status, stdout: direct.stdout, stderr: direct.stderr }],
      started_at: new Date().toISOString(), finished_at: new Date().toISOString() } });
  const stages = await readStages(data.root);
  assert.ok(stages.find((stage) => stage.id === cycle.id).ended_at);
  assert.equal(stages.filter((stage) => stage.kind === "cycle").at(-1).state, "AUDITING");
  assert.ok(stages.find((stage) => stage.id === claimStage.id).ended_at);
  assert.ok(stages.filter((stage) => stage.kind === "cycle").every((stage) => stage.run_id === run.run_id));
});

test("un final fallido cierra el tramo del ciclo; un run antiguo sin instrumentación conserva su historia sin etapas", async (t) => {
  const data = await fixture("timing-cycle-failed"); t.after(data.cleanup);
  const run = await startPersistedCodeRun({ project: data.root });
  await endRunByPlanning({ project: data.root, id: run.unit_id, runId: run.run_id, actor: "orchestrator",
    event: "contract-amend", reason: "Se enmienda el contrato de la unit" });
  const events = await readStages(data.root, { kind: "cycle" });
  assert.equal(events.at(-1).outcome, "FAILED");
  assert.ok(events.every((stage) => stage.ended_at));
  const legacy = await fixture("timing-cycle-legacy"); t.after(legacy.cleanup);
  const oldRun = await startPersistedCodeRun({ project: legacy.root });
  delete oldRun.timing_transition;
  await writeFile(codeRunPath(legacy.root, oldRun.unit_id), JSON.stringify(oldRun));
  await rm(join(harnessPaths(legacy.root).runtime, "metrics", "stages.jsonl"));
  await endRunByPlanning({ project: legacy.root, id: oldRun.unit_id, runId: oldRun.run_id, actor: "orchestrator",
    event: "contract-amend", reason: "Se enmienda un contrato anterior a la instrumentación" });
  assert.deepEqual(await readStages(legacy.root), []);
});

test("dos ciclos con el mismo run_id declarado conservan sus etapas por separado", async (t) => {
  const data = await fixture("timing-cycle-identity"); t.after(data.cleanup);
  await startPersistedCodeRun({ project: data.root, runId: "shared" });
  await startPersistedCodeRun({ project: data.root, runId: "shared", unit: unidad({ id: "CODE-OTHER",
    scope: { ...unidad().scope, read_paths: ["lib/**"], write_paths: ["lib/**"] } }) });
  const stages = await readStages(data.root, { kind: "cycle" });
  assert.equal(new Set(stages.map((stage) => stage.unit)).size, 2);
  assert.equal(stages.filter((stage) => !stage.ended_at).length, 2);
});

test("history:record conserva la ventana de auditoría para code low/medium", async (t) => {
  const data = await fixture("history-code-audit"); t.after(data.cleanup);
  const developer = await claimWorkItem({ project: data.root, id: unidad().id, owner: "developer-1", role: "developer", ttlSeconds: 60 });
  await recordHistory({ project: data.root, id: unidad().id, role: "developer", outcome: "COMPLETED",
    runId: "generic-history-delivery", agentId: "developer-1", evidence: ["quality PASS"] });
  assert.equal((await getWorkItem(data.root, unidad().id)).item.status, "AWAITING_AUDIT");
  await releaseClaim({ project: data.root, id: unidad().id, claimId: developer.claim_id, owner: "developer-1" });
  // Sin un run con su entrega no hay candidato que juzgar: nadie la toma, y la negativa lo dice.
  await assert.rejects(claimBlock({ project: data.root, block: (await blockOf(data.root, unidad().id)).ref, owner: "auditor-1", role: "auditor", ttlSeconds: 60 }),
    new RegExp(`BLOCK-CLAIM-EMPTY: [\\s\\S]*${unidad().id}: sin entregar \\(sin run\\)`));
});

async function startPersistedCodeRun({ project, unit = unidad(), maxRounds, runId } = {}) {
  try {
    await getWorkItem(project, unit.id);
  } catch (error) {
    if (!/Work-item inexistente/.test(error.message)) throw error;
    await addAuthorizedWorkItem({
      project,
      id: unit.id,
      // Su propio bloque: el de la fixture se audita cuando entrega también su unit (U1, 9.0.0).
      initiativeId: "fixture", phase: "P-000", blockTitle: `Bloque de ${unit.id}`,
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
  const run = async ({ root, command, argv, against }) => {
    calls.push({ root, command, argv });
    return { exit_code: against === "base" ? 0 : exitCode, stdout, stderr, started_at: new Date(Date.now() - 5).toISOString(),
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
  // El debugger no cierra el run: lo que corrige vuelve al auditor (9.0.0).
  assert.throws(() => nextState("DEBUGGING", "debug-complete", { round: 3, maxRounds: 3 }), /CODE-RUN-UNKNOWN-EVENT: debug-complete/);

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
    $schema: "../schema/work-item.schema.json", schema_version: UNIT_SCHEMA_VERSION, id: "LEGACY-DEMO",
    goal: "Conservar una unit anterior para probar su rechazo", status: "READY", risk: "medium",
    read_set: ["docs/**"], write_set: ["docs/**"], acceptance: [], tests: [], relations: [],
    assigned_role: null, depends_on: [], security: null, human_gate: null, created_by: null, changes: [],
    created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  };
  // Una unit sin kind, de antes de 5.0.0 y ya migrada al schema vigente: se siembra en disco porque `work:add` ya no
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
  // El documento de entrada cae dentro de la reserva: es lo único que lo haría pasar por candidato.
  await writeFile(join(data.root, "src", "response.json"), JSON.stringify(respuesta(["src/feature.mjs"])), "utf8");
  await writeFile(join(data.root, "src", "unexpected.json"), '{"this":"is a real change"}\n', "utf8");

  const recorded = await recordDeveloperRound({ project: data.root, id: initial.unit_id, agentId: "dev-1",
    response: respuesta(["src/feature.mjs"]), cliInputPaths: ["src/response.json"] });
  const diff = recorded.rounds[0].developer.diff;
  assert.deepEqual(diff.excluded_cli_input_paths, ["src/response.json"]);
  assert.deepEqual(diff.changed_paths, ["src/feature.mjs", "src/unexpected.json"], "src/unexpected.json sigue siendo parte del candidato");
  assert.doesNotMatch(diff.stat, /response\.json/);
  assert.equal(recorded.rounds[0].developer.candidate.files.some((entry) => entry.path === "src/response.json"), false);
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
  // El PASS del auditor independiente lleva la unit a DONE en el mismo paso y suelta su claim.
  assert.equal((await getWorkItem(data.root, inicial.unit_id)).item.status, "DONE");
  assert.equal((await listClaims(data.root)).some((claim) => claim.work_item_id === inicial.unit_id), false);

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
  const auditBinding = await auditorBinding(data.root, inicial.unit_id, "aud-bound");
  await assert.rejects(() => rawAuditRound({ ...audit, ...auditBinding, claimId: "claim-ajeno" }), /CODE-RUN-ACTOR-CLAIM-MISMATCH/);
  const developerBinding = await actorBinding(data.root, inicial.unit_id, "dev-bound", "developer");
  await assert.rejects(() => rawAuditRound({ ...audit, ...developerBinding, delegationId: auditBinding.delegationId }), /CODE-RUN-ACTOR-CLAIM-MISMATCH/);
  const otherAuditorBinding = await auditorBinding(data.root, inicial.unit_id, "aud-other");
  await assert.rejects(() => rawAuditRound({ ...audit, ...otherAuditorBinding }), /CODE-RUN-ACTOR-CLAIM-MISMATCH/);
  const restoredAuditBinding = await auditorBinding(data.root, inicial.unit_id, "aud-bound");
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
  const tras = await entregar(data.root, inicial.unit_id, ["src/feature.mjs", "src/prohibido.mjs"]);
  assert.equal(tras.state, "AUDITING", "una infraccion va igualmente a auditoria, como fallo");
  assert.equal(tras.rounds[0].developer.scope_verification.ok, false);

  // El bloque valida los checks de todas sus units antes de juzgar ninguna (U1, 9.0.0): el auditor los trae aunque el alcance ya repruebe.
  const ejecutor = ejecutorFalso();
  const fallado = await auditRound({ project: data.root, id: inicial.unit_id, agentId: "aud-1", checkResults: [aprobado()], runCommand: ejecutor });
  assert.equal(ejecutor.calls.length, 0, "gastar la suite sobre un diff fuera de contrato mide otra cosa");
  const auditoria = fallado.rounds[0].audit;
  assert.equal(auditoria.result, "FAIL");
  assert.deepEqual(auditoria.commands, []);
  const violacion = auditoria.failures.find((entry) => entry.observed === "src/prohibido.mjs");
  assert.equal(violacion.expected, "ninguna ruta dentro de forbidden_paths: src/prohibido.mjs");
  assert.match(violacion.recommendation, /revierte src\/prohibido\.mjs/);
  assert.match(violacion.constraint, /forbidden_paths: src\/prohibido\.mjs/);
  assert.match(violacion.evidence, /src\/prohibido\.mjs/);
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
  await writeFile(join(data.root, "src", "prohibido.mjs"), "export const x = 1;\n", "utf8");
  const diagnosis = {
    cause: "El helper falla porque la ruta vacia no se normaliza antes de comparar",
    minimal_reproduction: "node -e importar el helper y llamar normalizar('')",
    proposed_change: "Normalizar la ruta vacia a '.' antes de comparar prefijos",
  };

  await assert.rejects(() => recordDebuggerRound({ project: data.root, id, agentId: "dbg-1", outcome: "AUDITING", diagnosis }),
    /CODE-DEBUG-SCOPE-AUTHORIZATION-REQUIRED: src\/prohibido\.mjs/);
  assert.equal((await readCodeRun(data.root, id)).state, "DEBUGGING", "un rechazo no mueve el estado");
  await rm(join(data.root, "src", "prohibido.mjs"));

  const autorizado = await recordDebuggerRound({ project: data.root, id, agentId: "dbg-1", outcome: "AUDITING", diagnosis,
    scopeAuthorization: { authorized_by: "orchestrator", reason: "La causa esta documentada fuera del write-set", paths: ["docs/**"] } });
  assert.equal(autorizado.state, "AUDITING");
  const ronda = autorizado.debug_rounds.at(-1);
  assert.equal(ronda.scope_authorization.authorized_by, "orchestrator");
  assert.deepEqual(ronda.scope_authorization.paths, ["docs/**"]);
  assert.ok(ronda.scope_paths.includes("docs/NOTAS.md"), "la autorización suma docs/** a la reserva con que se mide");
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

test("el presupuesto son 3 FAIL de auditoría: el tercero escala, y el mismo fallo repetido no lo adelanta (N1)", async (t) => {
  const data = await fixture("presupuesto"); t.after(data.cleanup);
  assert.equal(DEFAULT_MAX_ROUNDS, 3);
  // `escalar` repite el mismo check con el mismo observado en cada ronda.
  const { id } = await escalar(data.root);
  const escalado = await readCodeRun(data.root, id);
  assert.equal(escalado.max_rounds, 3);
  assert.equal(escalado.state, "ESCALATED");
  assert.equal(escalado.rounds.length, 3, "el tercer FAIL escala, ni antes ni después");
  assert.deepEqual(escalado.rounds.map((round) => round.audit.recovery.action), ["retry", "retry", "escalate"]);

  const otro = await fixture("presupuesto-defecto"); t.after(otro.cleanup);
  assert.equal((await startPersistedCodeRun({ project: otro.root })).max_rounds, 3);
  await assert.rejects(() => startPersistedCodeRun({ project: otro.root, maxRounds: 4 }),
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
  assert.equal(runner.calls.length, 3, "candidato, repetición y base, sin reintentos adicionales");
});

test("un fallo de aserción que menciona read-only sigue siendo del candidato", async (t) => {
  const data = await fixture("runner-read-only-funcional"); t.after(data.cleanup);
  const initial = await startPersistedCodeRun({ project: data.root });
  await entregar(data.root, initial.unit_id, ["src/feature.mjs"]);
  const runner = ejecutorFalso({ exitCode: 1, stdout: "",
    stderr: "AssertionError: expected the field to be read-only but it was writable" });
  const failed = await auditRound({ project: data.root, id: initial.unit_id, agentId: "aud-1", checkResults: [aprobado()], runCommand: runner });
  assert.equal(failed.state, "DEVELOPING");
  assert.equal(failed.round, 2);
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
  assert.equal(runner.calls.length, 3, "candidato, repetición y base, sin reintentos adicionales");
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
  for (const nombre of ["API_TOKEN", "DB_PASSWORD", "AWS_SECRET_ACCESS_KEY", "JWT_SECRET_KEY", "x-api-key"]) {
    for (const entrada of [`${nombre}=SECRETO123 fin`, `{"${nombre}": "SECRETO123"} fin`]) {
      const salida = redactSecrets(entrada);
      assert.doesNotMatch(salida, /SECRETO123/, entrada);
      assert.match(salida, / fin$/);
      assert.equal(redactSecrets(salida), salida);
    }
  }
  assert.equal(redactSecrets("max_tokens: 500, tokenizer=bpe"), "max_tokens: 500, tokenizer=bpe", "lo que sólo se parece se queda");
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
    paths: ["docs/**"],
  }), "utf8");
  // Una ruta prohibida es lo que el debugger no puede entregar sin que lo autoricen.
  await writeFile(join(data.root, "src", "prohibido.mjs"), "export const x = 1;\n", "utf8");

  const cli = (args) => spawnSync(process.execPath, [BINARIO, ...args], { cwd: data.root, encoding: "utf8" });
  const binding = await actorBinding(data.root, id, "dbg-1", "debugger");

  const ayuda = cli(["help", "--all"]);
  assert.equal(ayuda.status, 0);
  assert.match(ayuda.stdout, /code:run:debug .*--scope-authorization PATH/);

  const sin = cli(["code:run:debug", "--project", data.root, "--id", id, "--agent-id", "dbg-1",
    "--claim-id", binding.claimId, "--delegation-id", binding.delegationId,
    "--outcome", "AUDITING", "--diagnosis", "diagnostico.json"]);
  assert.notEqual(sin.status, 0, "sin autorizacion el debugger sigue sujeto al alcance");
  assert.match(`${sin.stdout}${sin.stderr}`, /CODE-DEBUG-SCOPE-AUTHORIZATION-REQUIRED/);
  assert.equal((await readCodeRun(data.root, id)).state, "DEBUGGING", "un rechazo no mueve el estado");
  await rm(join(data.root, "src", "prohibido.mjs"));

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
  assert.deepEqual(ronda.scope_authorization.paths, ["docs/**"]);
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
  const audBinding = await auditorBinding(data.root, unitId, "aud-1");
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
  const audBinding2 = await auditorBinding(data.root, unitId, "aud-1");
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

  // El claim del auditor lo soltó la auditoría del bloque con el FAIL; el debugger
  // reclama por la API pública desde BLOCKED, sin editar runtime.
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

// El presupuesto de rondas lo define el run; quién puede reclamar la unit lo
// decide `item.status`. Mientras cada uno se escribió por su lado, agotar el
// presupuesto dejaba el run en ESCALATED con la unit en READY: el debugger sólo
// reclama desde BLOCKED, así que el ciclo se paraba sin rol que lo continuara.
test("agotar el presupuesto deja la unit donde el debugger sí puede reclamarla", async (t) => {
  const data = await fixture("escalacion-reclamable"); t.after(data.cleanup);
  const documento = await startPersistedCodeRun({ project: data.root, maxRounds: 2 });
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
  assert.equal((await claimWorkItem({ project: data.root, id: unitId, owner: "dbg-1", role: "debugger", ttlSeconds: 60 })).role, "debugger");
});

function gitEn(root, args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

// #43: instalaciones que ya perdieron el evento del developer antes de H1. El
// run conserva la entrega; el historial ya no nombra a quien la hizo.
test("el developer de la entrega no puede auditarla aunque el historial perdió su evento (#43)", async (t) => {
  const data = await fixture("historial-sin-developer"); t.after(data.cleanup);
  const id = unidad().id;
  await startPersistedCodeRun({ project: data.root });
  await entregar(data.root, id, ["src/feature1.mjs"]);
  const historyPath = join(harnessPaths(data.root).workHistoryEvents, `${id}.json`);
  const history = JSON.parse(await readFile(historyPath, "utf8"));
  await writeFile(historyPath, JSON.stringify({ ...history, events: history.events.filter((event) => event.role !== "developer") }), "utf8");
  assert.equal((await getWorkItem(data.root, id)).item.status, "AWAITING_AUDIT");
  // La independencia se lee del run, no del historial que perdió el evento.
  const block = (await blockOf(data.root, id)).ref;
  await assert.rejects(claimBlock({ project: data.root, block, owner: "dev-1", role: "auditor", ttlSeconds: 900 }),
    /AUDITOR-NOT-INDEPENDENT: Rol auditor no puede reclamar/);
  assert.equal((await claimBlock({ project: data.root, block, owner: "aud-1", role: "auditor", ttlSeconds: 900 })).role, "auditor");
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
  const auditor = await claimBlock({ project: data.root, block: (await blockOf(data.root, id)).ref, owner: "aud-1", role: "auditor", ttlSeconds: 900 });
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
  const documento = await startPersistedCodeRun({ project: data.root, maxRounds: 2 });
  const unitId = documento.unit_id;
  await entregar(data.root, unitId, ["src/feature1.mjs"]);
  await auditRound({ project: data.root, id: unitId, agentId: "aud-1", model: "modelo-y",
    checkResults: [fallo()], runCommand: ejecutorFalso({ exitCode: 1, stdout: "", stderr: "1 test fallido" }) });
  await entregar(data.root, unitId, ["src/feature2.mjs"]);
  await auditRound({ project: data.root, id: unitId, agentId: "aud-1", model: "modelo-y",
    checkResults: [fallo()], runCommand: ejecutorFalso({ exitCode: 1, stdout: "", stderr: "1 test fallido" }) });

  // Estado tal como lo dejaba la versión anterior: run ESCALATED, unit READY.
  await updateWorkItem(data.root, unitId, { status: "READY" });
  const debuggerClaim = await claimWorkItem({ project: data.root, id: unitId, owner: "dbg-1", role: "debugger", ttlSeconds: 60 });
  assert.equal(debuggerClaim.previous_status, "BLOCKED", "el run manda sobre el estado heredado de la unit");
});

// Lo que una unit cambió es lo que cubre su reserva (L2, 9.0.0). Un fichero
// ajeno sin commitear no es suyo, lo tocara antes de abrir la ronda o durante
// ella: hasta 8.1.0 se descontaba con una foto del árbol, y volver a tocarlo lo
// cargaba a la unit aunque fuera de otro.
test("lo que queda fuera de la reserva no es de la unit, esté sucio desde antes o lo toque alguien durante la ronda", async (t) => {
  const data = await fixture("arbol-sucio-previo"); t.after(data.cleanup);
  await writeFile(join(data.root, "notas-del-propietario.md"), "recordatorio\n", "utf8");
  await mkdir(join(data.root, "scripts"), { recursive: true });
  await writeFile(join(data.root, "scripts", "deploy.sh"), "#!/bin/sh\n", "utf8");

  const documento = await startPersistedCodeRun({ project: data.root });
  await writeFile(join(data.root, "notas-del-propietario.md"), "recordatorio editado durante la ronda\n", "utf8");
  await writeFile(join(data.root, "otro.mjs"), "export const otro = 1;\n", "utf8");
  const tras = await entregar(data.root, documento.unit_id, ["src/feature.mjs"]);
  const ronda = tras.rounds.at(-1);

  assert.deepEqual(ronda.developer.diff.changed_paths, ["src/feature.mjs"]);
  assert.equal(ronda.developer.diff.pre_existing_dirty, undefined, "no hay foto que descontar");
  assert.equal(ronda.developer.scope_verification.ok, true);
  assert.equal(ronda.pending_scope_failure, undefined);
  assert.equal(tras.baseline, undefined);
});

// El candidato es todo lo que la unit cambió frente a su base, no la última
// ronda: lo que dejó la anterior sigue en él y el auditor lo vuelve a juzgar.
test("cada ronda entrega el candidato entero frente a su base", async (t) => {
  const data = await fixture("arbol-sucio-por-ronda"); t.after(data.cleanup);
  const documento = await startPersistedCodeRun({ project: data.root });
  await entregar(data.root, documento.unit_id, ["src/feature1.mjs"]);
  const tras = await auditRound({ project: data.root, id: documento.unit_id, agentId: "aud-1", model: "modelo-y",
    checkResults: [fallo()], runCommand: ejecutorFalso({ exitCode: 1, stdout: "", stderr: "1 test fallido" }) });
  assert.equal(tras.state, "DEVELOPING");

  const segunda = await entregar(data.root, documento.unit_id, ["src/feature2.mjs"]);
  const ronda = segunda.rounds.at(-1).developer;
  assert.deepEqual(ronda.diff.changed_paths, ["src/feature1.mjs", "src/feature2.mjs"]);
  assert.equal(ronda.diff.base, documento.base_commit);
  // Lo que entregó la ronda anterior es contexto de la siguiente.
  assert.ok(segunda.read_files.files.includes("src/feature1.mjs"));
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

// Hasta 8.1.0, audit:create exigía un DIRECT-CANDIDATE para firmar un FAIL. La regla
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

// La auditoría ejecuta la aceptación por el carril de la unit: en el host por
// defecto, sin runner que aprovisionar (H1, 9.0.0).
// Con riesgo alto el bloque lo juzga un auditor (A1, 20.0.0).
test("next lleva al auditor del bloque, sin aprovisionar nada", async (t) => {
  const data = await fixture("ventana-antes-de-auditar", { risk: "high" }); t.after(data.cleanup);
  const documento = await startPersistedCodeRun({ project: data.root });
  const block = (await blockOf(data.root, documento.unit_id)).ref;
  await entregar(data.root, documento.unit_id, ["src/feature.mjs"]);
  assert.equal((await readCodeRun(data.root, documento.unit_id)).state, "AUDITING");
  // La ronda ya soltó el claim del developer (H1): el paso es delegar el bloque a su auditor, que lo reclama (#61; U1, 9.0.0).
  assert.match((await nextAction({ project: data.root, sessionId: await planningSession(data.root) })).next.command,
    new RegExp(`^nilo delegation:add --session-id (?!SESSION)\\S+ --block ${block} --role auditor `));

  // Un claim de developer que sigue vivo —de una versión anterior— se anuncia
  // como traspaso.
  await actorBinding(data.root, documento.unit_id, "dev-1", "developer");
  const traspaso = await nextAction({ project: data.root });
  assert.match(traspaso.next.do, /Soltar el claim de dev-1 \(developer\) para que el auditor de /);
  assert.match(traspaso.next.command, /^nilo release --id CODE-UNIT-DEMO --claim-id claim-developer --owner dev-1$/);
  await releaseClaim({ project: data.root, id: documento.unit_id, claimId: "claim-developer", owner: "dev-1" });
  await claimBlock({ project: data.root, block, owner: "aud-1", role: "auditor", ttlSeconds: 900 });

  const enHost = await nextAction({ project: data.root });
  assert.match(enHost.next.command, new RegExp(`^nilo code:block:audit --block ${block} --agent-id aud-1 `));
  assert.doesNotMatch(JSON.stringify(enHost), /tools:ensure/);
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
  await entregar(data.root, inicial.unit_id, ["src/feature.mjs", "src/prohibido.mjs"]);
  const tras = await auditRound({ project: data.root, id: inicial.unit_id, agentId: "aud-1", checkResults: [aprobado()], runCommand: ejecutorFalso() });
  const clase = tras.rounds[0].audit.classification;
  assert.equal(clase.class, "LOCAL_IMPLEMENTATION");
  assert.equal(clase.origin, "derived");
  assert.deepEqual(clase.evidence_refs, ["audit.scope_verification"]);
  assert.match(clase.basis, /alcance/);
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

  // INFRASTRUCTURE la deriva el arnes: declararla esconderia un FAIL del candidato.
  await assert.rejects(() => intento([{ ...fallo(), failure_class: "INFRASTRUCTURE" }, aprobado(otroCheck)]), /CODE-AUDIT-CLASSIFICATION-INVALID.*lo deriva el arn/);
  // N1 (9.0.0): la repetición ya no es una clase.
  await assert.rejects(() => intento([{ ...fallo(), failure_class: "REPEATED_FAILURE" }, aprobado(otroCheck)]), /CODE-AUDIT-CLASSIFICATION-INVALID: clase desconocida "REPEATED_FAILURE"/);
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

// N1 (9.0.0): lo que acota los intentos es el presupuesto; el mismo fallo en otra
// ronda no escala antes de agotarlo.
test("el mismo fallo en una ronda posterior sigue siendo local y reintenta mientras quede presupuesto", async (t) => {
  const data = await fixture("taxonomia-repetido"); t.after(data.cleanup);
  const inicial = await startPersistedCodeRun({ project: data.root });
  await entregar(data.root, inicial.unit_id, ["src/feature.mjs"]);
  await audita(data, inicial.unit_id);
  await entregar(data.root, inicial.unit_id, ["src/feature2.mjs"]);
  const repetido = await audita(data, inicial.unit_id);
  const audit = repetido.rounds[1].audit;
  assert.equal(audit.classification.class, "LOCAL_IMPLEMENTATION");
  assert.equal(audit.recovery.action, "retry");
  assert.deepEqual([repetido.state, repetido.round], ["DEVELOPING", 3]);
});

// #77: cuando el auditor aprueba sus checks y la aceptación sale en rojo, el
// fallo lo escribe el arnés, y su observado era sólo el exit code. El developer
// recibe ese observado en su brief: tiene que llevar el síntoma medido.
test("el fallo del comando que escribe el arnés lleva en su observado el síntoma medido", async (t) => {
  const salidas = {
    "misma salida": ["TypeError: webidl.util.markAsUncloneable is not a function", "TypeError: webidl.util.markAsUncloneable is not a function", "LOCAL_IMPLEMENTATION"],
    "otra causa": ["TypeError: webidl.util.markAsUncloneable is not a function", "Error: Failed to resolve import \"@itresolve/page-components\"", "LOCAL_IMPLEMENTATION"],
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

test("la clase que declara el auditor en una ronda posterior se respeta: la local reintenta y la semántica escala", async (t) => {
  const data = await fixture("taxonomia-precedencia"); t.after(data.cleanup);
  const inicial = await startPersistedCodeRun({ project: data.root });
  await entregar(data.root, inicial.unit_id, ["src/feature.mjs"]);
  await audita(data, inicial.unit_id);
  await entregar(data.root, inicial.unit_id, ["src/feature2.mjs"]);
  const declaraLocal = await audita(data, inicial.unit_id, { checkResults: [{ ...fallo(), failure_class: "LOCAL_IMPLEMENTATION" }] });
  const local = declaraLocal.rounds[1].audit.classification;
  assert.deepEqual([local.class, local.origin], ["LOCAL_IMPLEMENTATION", "auditor"]);
  assert.deepEqual(local.declared, { class: "LOCAL_IMPLEMENTATION", checks: [CHECK] }, "lo que declaro el auditor no se pierde");
  assert.equal(declaraLocal.state, "DEVELOPING");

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
  assert.deepEqual(escalado.rounds.map((round) => round.audit.classification.class), ["LOCAL_IMPLEMENTATION", "LOCAL_IMPLEMENTATION"]);
  assert.deepEqual(escalado.escalation.audit_reports.map((report) => report.classification.class), ["LOCAL_IMPLEMENTATION", "LOCAL_IMPLEMENTATION"]);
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
    { clase: "ARCHITECTURAL_CONFLICT", estado: "ESCALATED", ronda: 1, accion: "escalate", ruta: "architecture-decision", gate: "role-decision" },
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

test("la infraestructura bloquea y anuncia configuracion sin consumir ronda; agotar el presupuesto abre debugger", async (t) => {
  const data = await fixture("recuperacion-infra"); t.after(data.cleanup);
  const inicial = await startPersistedCodeRun({ project: data.root });
  await entregar(data.root, inicial.unit_id, ["src/feature.mjs"]);
  const bloqueado = await audita(data, inicial.unit_id, { checkResults: [aprobado()], runCommand: ejecutorFalso({ exitCode: 1, stderr: "ECONNREFUSED: runner no disponible" }) });
  assert.equal(bloqueado.state, "ESCALATED");
  assert.equal(bloqueado.round, 1);
  assert.deepEqual([bloqueado.escalation.recovery.route, bloqueado.escalation.recovery.gate, bloqueado.escalation.recovery.consumes_round], ["configuration", "configuration", false]);
  assert.equal(bloqueado.transitions.at(-1).event, "audit-block");
  // La configuracion se anuncia, no se impone: el debugger puede re-auditar despues.
  const paso = (await nextAction({ project: data.root })).next;
  // Sin un comando concreto que configurar, next no manda a aprovisionar: sigue el debugger, que diagnostica.
  assert.doesNotMatch(paso.command, /tools:ensure|execution:doctor/);
  assert.match(paso.command, /code:run:debug:open|--role debugger/);
  assert.ok(!paso.owner_decision);
  assert.equal((await openDebuggingTask({ project: data.root, id: inicial.unit_id })).state, "DEBUGGING");

  const repetido = await fixture("recuperacion-agotado"); t.after(repetido.cleanup);
  const { id } = await escalar(repetido.root);
  const escalado = await readCodeRun(repetido.root, id);
  assert.equal(escalado.escalation.recovery.class, "LOCAL_IMPLEMENTATION");
  assert.deepEqual([escalado.escalation.recovery.route, escalado.escalation.recovery.gate], ["debugger", null]);
  assert.equal((await openDebuggingTask({ project: repetido.root, id })).state, "DEBUGGING");
});

// F1 (8.0.0): la decisión que exige una escalación es del rol dueño —el planner,
// desde 9.0.0 también la de arquitectura—, delegada y registrada por él; nunca
// espera al propietario.
// P1 (20.0.0): la decisión la registra la sesión del orchestrator, sin delegar a un planner.
test("una escalacion que exige decision no se abre al debugger hasta que la sesión la registra", async (t) => {
  const data = await fixture("recuperacion-decision"); t.after(data.cleanup);
  const inicial = await startPersistedCodeRun({ project: data.root });
  const id = inicial.unit_id;
  await fallaConClase(data, id, "AMBIGUOUS_REQUIREMENT");
  const rechazo = /CODE-RUN-DECISION-REQUIRED: .*AMBIGUOUS_REQUIREMENT \(planner-decision\).*la sesión del orchestrator.*nilo decision:record --id \S+ --session-id SESSION/;
  await assert.rejects(() => openDebuggingTask({ project: data.root, id }), rechazo);
  assert.equal((await readCodeRun(data.root, id)).state, "ESCALATED", "el rechazo no mueve el run");

  // next lo anticipa: decide la sesión, sin delegación, sin claim y sin preguntar al propietario.
  const sessionId = await planningSession(data.root);
  const paso1 = (await nextAction({ project: data.root, sessionId })).next;
  assert.equal(paso1.command, `nilo decision:record --id ${id} --session-id ${sessionId} --decision TEXT`);
  assert.match(paso1.why, /AMBIGUOUS_REQUIREMENT \(planner-decision\)/);
  assert.match(paso1.why, /CODE-RUN-DECISION-REQUIRED/);
  assert.ok(!paso1.owner_decision, "lo decide la sesión, no el propietario");
  await assert.rejects(recordDecision({ project: data.root, id, sessionId: "sesion-inventada",
    decision: "Una decisión de quien no es la sesión del orchestrator" }), /PLANNING-AUTHORITY-SESSION-REQUIRED/);
  await assert.rejects(recordDecision({ project: data.root, id, role: "planner", agentId: "plan-1", delegationId: "d-1",
    decision: "Una decisión del planner, que ya no decide" }), /ROLE-RETIRED: planner es un rol retirado; su trabajo es del orchestrator/);
  const decided = await recordDecision({ project: data.root, id, sessionId, decision: "Solo rutas relativas al proyecto; las absolutas se rechazan." });
  assert.deepEqual(Object.keys(decided.decisions.at(-1)).sort(), ["agent_id", "decided_at", "decision", "role", "session_id"]);
  assert.equal(decided.decisions.at(-1).role, "orchestrator");
  const paso = (await nextAction({ project: data.root })).next;
  // La decision elige una lectura del requisito: se aplica al contrato (#70), y la via del debugger queda nombrada.
  assert.match(paso.command, /^nilo work:update --id /, "con la decision registrada el paso es enmendar el contrato");
  assert.match(paso.why, /AMBIGUOUS_REQUIREMENT \(planner-decision\)/);
  assert.match(paso.why, /--role debugger/);
  assert.equal((await openDebuggingTask({ project: data.root, id })).state, "DEBUGGING", "el gate ya no bloquea al debugger");
});

test("una escalacion persistida antes de 8.0.0 se lee con el rol que hoy la decide", () => {
  const today = { "planner-or-owner-decision": "planner-decision", "architect-decision": "architecture-decision" };
  for (const route of ["planner-or-owner-decision", "architect-decision", "scope-decision"]) {
    assert.deepEqual(decisionPolicy({ gate: "owner-decision", route }), { route: today[route] ?? route, role: "orchestrator" });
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
  for (const clase of FAILURE_CLASSES) assert.equal(de(clase, { round: 2 }).action, clase === "INESTABLE" ? "hold" : "escalate", clase);
  assert.equal(de("LOCAL_IMPLEMENTATION", { round: 2 }).route, "debugger");
  assert.equal(de("SPEC_MISMATCH", { round: 2 }).route, "debugger");
  // Una desviacion cuya correccion ya no cabe en el write-set se decide, no se reintenta.
  const fuera = de("SPEC_MISMATCH", { scopeOk: false });
  assert.deepEqual([fuera.action, fuera.route, fuera.actor, fuera.gate], ["escalate", "scope-decision", "orchestrator", "role-decision"]);
  // Ninguna clase concede autoridad: la politica sólo elige estado y actor.
  for (const clase of FAILURE_CLASSES) {
    assert.deepEqual(Object.keys(de(clase)).sort().filter((key) => !["schema_version", "class", "action", "route", "actor", "gate", "consumes_round", "reason"].includes(key)), []);
  }
});

const diagnosticoDebug = { cause: "La ambiguedad se resolvio: se rechazan entradas vacias", minimal_reproduction: "ejecutar la prueba con ruta vacia",
  proposed_change: "validar la entrada antes de normalizar" };

// N1 (9.0.0): el presupuesto cuenta los FAIL de auditoría, haya entrado o no el
// debugger. Hasta 8.1.0, tras su vuelta se juzgaba como si ya estuviera gastado.
test("tras una vuelta del debugger con presupuesto, un fallo local es un FAIL más y vuelve al developer", async (t) => {
  const data = await fixture("recuperacion-debug"); t.after(data.cleanup);
  const inicial = await startPersistedCodeRun({ project: data.root });
  await fallaConClase(data, inicial.unit_id, "AMBIGUOUS_REQUIREMENT");
  await decideAsOrchestrator(data.root, inicial.unit_id, "La lectura estricta: se rechazan entradas vacias.");
  await openDebuggingTask({ project: data.root, id: inicial.unit_id });
  await writeFile(join(data.root, "src", "feature-debug.mjs"), "export const debug = 1;\n", "utf8");
  await recordDebuggerRound({ project: data.root, id: inicial.unit_id, agentId: "dbg-1", outcome: "AUDITING", diagnosis: diagnosticoDebug });
  const otra = await audita(data, inicial.unit_id);
  assert.deepEqual([otra.state, otra.round], ["DEVELOPING", 2], "el FAIL tras el debugger gasta la ronda siguiente, no el presupuesto entero");
  assert.equal(otra.debug_rounds.at(-1).audit.recovery.action, "retry");
});

test("sin presupuesto, un FAIL tras la segunda sesión del debugger termina el run y deja al planner hallazgos y diagnósticos (N1, N2)", async (t) => {
  const data = await fixture("recuperacion-planner"); t.after(data.cleanup);
  const { id } = await escalar(data.root);
  for (const sesion of [1, 2]) {
    await openDebuggingTask({ project: data.root, id });
    await writeFile(join(data.root, "src", `feature-debug${sesion}.mjs`), `export const debug = ${sesion};\n`, "utf8");
    await recordDebuggerRound({ project: data.root, id, agentId: "dbg-1", outcome: "AUDITING", diagnosis: diagnosticoDebug });
    const auditado = await audita(data, id);
    if (sesion === 1) assert.equal(auditado.state, "ESCALATED", "con una sesión por gastar, el FAIL vuelve al debugger");
  }
  const terminado = await readCodeRun(data.root, id);
  assert.equal(terminado.state, "FAILED", "el debugger no vuelve a entrar: la unit la decide la sesión");
  assert.equal(terminado.transitions.at(-1).event, "audit-fail");
  assert.equal((await getWorkItem(data.root, id)).item.status, "BLOCKED");
  assert.equal(terminado.escalation.audit_reports.length, 5, "las tres rondas y las dos vueltas del debugger");
  assert.deepEqual(terminado.escalation.audit_reports.slice(-2).map((report) => report.debug), [1, 2]);
  assert.deepEqual(terminado.escalation.diagnoses.map((entry) => entry.diagnosis.cause), [diagnosticoDebug.cause, diagnosticoDebug.cause]);
  assert.match((await nextAction({ project: data.root })).next.command, /^nilo decision:record --id \S+ --session-id \S+ --decision TEXT$/);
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
  assert.deepEqual([trace.tier_decision.reasoning_tier, trace.tier_decision.reason, trace.tier_decision.route], ["basic", null, "execution"]);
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
  assert.deepEqual(trace.outcome.failure_classes, ["LOCAL_IMPLEMENTATION"]);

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
  assert.deepEqual([heredada.profile.source, heredada.profile.route, heredada.tier_decision.reasoning_tier, heredada.tier_decision.reason],
    ["legacy-conservative", "control", "basic", null]);
  const conRiesgo = buildRunTrace(documento, { item: { ...item, risk: "high" } });
  assert.deepEqual([conRiesgo.tier_decision.reasoning_tier, conRiesgo.tier_decision.reason], ["basic", null]);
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
  assert.deepEqual([documento.routing_trace.tier_decision.reasoning_tier, documento.routing_trace.tier_decision.reason], ["basic", null]);
  assert.equal(documento.routing_trace.state, "AUDITING");
});

test("next lleva ruta, clase del ultimo fallo y hacia donde la lleva la politica", async (t) => {
  const data = await fixture("traza-next"); t.after(data.cleanup);
  const inicial = await startPersistedCodeRun({ project: data.root });
  assert.deepEqual((await nextAction({ project: data.root })).active.code_run, { state: "DEVELOPING", round: 1, max_rounds: 3, route: "control", failure_class: null, recovery: null });
  await fallaConClase(data, inicial.unit_id, "ARCHITECTURAL_CONFLICT");
  const code = (await nextAction({ project: data.root })).active.code_run;
  assert.deepEqual([code.state, code.failure_class, code.recovery], ["ESCALATED", "ARCHITECTURAL_CONFLICT", "architecture-decision"]);
});

test("los agregados por release cuentan distribucion, fallos, reintentos, escalaciones y bloqueos", async (t) => {
  const data = await fixture("agregados"); t.after(data.cleanup);
  const inicial = await startPersistedCodeRun({ project: data.root, unit: rutinaria("CODE-UNIT-AGREGADO") });
  await entregar(data.root, inicial.unit_id, ["src/feature.mjs"]);
  await audita(data, inicial.unit_id);
  await entregar(data.root, inicial.unit_id, ["src/feature2.mjs"]);
  // La distribución cuenta las units de código abiertas del proyecto; el PASS
  // lleva la rutinaria a DONE y la archiva, así que se mide antes.
  // La unit del fixture es de control (max_files_changed 5) y la del run, rutinaria.
  assert.deepEqual((await collectMetrics(data.root)).routing.route_distribution, { execution: 1, control: 1, legacy_control: 0 });
  await auditRound({ project: data.root, id: inicial.unit_id, agentId: "aud-1", checkResults: [aprobado()], runCommand: ejecutorFalso() });

  const metricas = await collectMetrics(data.root);
  assert.equal(metricas.schema_version, "2.0.0");
  // Las métricas por rol, el enrutamiento y los subagentes; el uso y la telemetría del Quality Plan salen en 13.0.0.
  for (const clave of ["first_pass_acceptance_rate", "cycles_per_work_item", "debugger_escalation_rate", "per_work_item", "routing", "subagents"]) {
    assert.ok(clave in metricas, clave);
  }
  for (const clave of ["measured_usage", "observed_timing", "result_statuses", "validation_latency"]) assert.equal(clave in metricas, false, clave);
  const routing = metricas.routing;
  assert.equal(routing.scope, "local-project");
  assert.equal(routing.publishes_outside_project, false);
  assert.equal(routing.trust, "harness-derived");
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
  assert.deepEqual(heredadas.failures_by_class, { LOCAL_IMPLEMENTATION: 2 });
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

async function unitConHermano(data) {
  const unit = unidad({ id: "CODE-UNIT-HERMANO" });
  // La superficie del repo hermano, bajo la instalación, se lee. Su bloque es
  // propio, como lo era cuando su write_set salía del de la demo.
  const demo = await blockOf(data.root, unidad().id);
  await addAuthorizedWorkItem({ project: data.root, id: unit.id, goal: "Desarrollar la unit con superficie en el repo hermano",
    initiativeId: demo.initiative_id, phase: demo.path.split("/")[0], blockTitle: "Bloque de la superficie hermana",
    kind: "code", codeUnit: unit, risk: "medium", readSet: [...unit.scope.read_paths, "core-data-service/database/**"],
    writeSet: unit.scope.write_paths, acceptance: unit.acceptance.checks,
    tests: [unit.acceptance.test_command], assignedRole: "developer" });
  return startPersistedCodeRun({ project: data.root, unit });
}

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

// En el host una ruta hermana se lee tal cual (13.0.0: no hay runner que montar): el mismo FAIL es del candidato,
// y next no pide configurar nada.
test("en el host, la superficie hermana y la dependencia enlazada no piden mount: el FAIL es del candidato", async (t) => {
  const data = await fixture("hermano-en-host"); t.after(data.cleanup);
  await enlazarHermano(data);
  const inicial = await unitConHermano(data);
  await entregar(data.root, inicial.unit_id, ["src/feature.mjs"]);
  const fallo = await audita(data, inicial.unit_id, { runCommand: ejecutorFalso({ exitCode: 1, stderr: ENOENT_HERMANO }) });
  assert.equal(fallo.rounds[0].audit.result, "FAIL");
  assert.equal(fallo.rounds[0].audit.mount_scope_deficits, undefined);
  assert.doesNotMatch(JSON.stringify(await nextAction({ project: data.root })), /EXTERNAL-MOUNT|extra-mount|quality:runner:configure/);
});

const diagnostico = { cause: "El helper no exporta normalizar y la suite lo importa", minimal_reproduction: "node --test test/helper.test.mjs importa undefined",
  proposed_change: "exportar normalizar desde src/fix.mjs y repetir la auditoría" };

// El debugger no cierra el run (9.0.0), sea cual sea la clase que lo escaló: lo
// que corrige vuelve al auditor independiente, y sólo su PASS lleva a DONE.
test("el debugger no cierra el run: COMPLETED se rechaza sin escribir y AUDITING vuelve al auditor", async (t) => {
  const escalaciones = {
    LOCAL_IMPLEMENTATION: async (data) => (await escalar(data.root, { maxRounds: 2 })).id,
    INFRASTRUCTURE: async (data) => {
      const inicial = await startPersistedCodeRun({ project: data.root });
      await entregar(data.root, inicial.unit_id, ["src/feature.mjs"]);
      await audita(data, inicial.unit_id, { checkResults: [aprobado()], runCommand: ejecutorFalso({ exitCode: 1, stderr: "ECONNREFUSED: runner no disponible" }) });
      return inicial.unit_id;
    },
  };
  for (const [clase, escalacion] of Object.entries(escalaciones)) {
    const data = await fixture(`debug-sin-cierre-${clase.toLowerCase()}`); t.after(data.cleanup);
    const id = await escalacion(data);
    assert.equal((await readCodeRun(data.root, id)).escalation.recovery.class, clase);
    await openDebuggingTask({ project: data.root, id });
    await claimWorkItem({ project: data.root, id, owner: "dbg-1", role: "debugger", ttlSeconds: 900 });
    const paso = (await nextAction({ project: data.root })).next;
    assert.match(paso.command, /--outcome AUDITING\|FAILED$/, `${clase}: next no ofrece COMPLETED`);
    assert.match(paso.why, /vuelve al auditor \(AUDITING\)/);

    await assert.rejects(recordDebuggerRound({ project: data.root, id, agentId: "dbg-1", outcome: "COMPLETED", diagnosis: diagnostico }),
      /CODE-DEBUG-OUTCOME-INVALID: COMPLETED no está en AUDITING\|FAILED/);
    const intacto = await readCodeRun(data.root, id);
    assert.equal(intacto.state, "DEBUGGING", clase);
    assert.equal(intacto.debug_rounds.length, 0, "el rechazo no escribe la vuelta");
    assert.equal(intacto.transitions.at(-1).event, "open-debug", "ni la transición");

    await writeFile(join(data.root, "src", "fix.mjs"), "export const normalizar = (p) => p;\n", "utf8");
    const reabierto = await recordDebuggerRound({ project: data.root, id, agentId: "dbg-1", outcome: "AUDITING", diagnosis: diagnostico });
    assert.equal(reabierto.state, "AUDITING");
    await releaseClaim({ project: data.root, id, claimId: "claim-debugger", owner: "dbg-1" });
    const cerrado = await auditRound({ project: data.root, id, agentId: "aud-2", checkResults: [aprobado()], runCommand: ejecutorFalso() });
    assert.equal(cerrado.state, "COMPLETED");
    assert.equal((await getWorkItem(data.root, id)).item.status, "DONE", `${clase}: el PASS del auditor lleva la unit a DONE`);
  }
});

// C1 (5.12.0): la auditoría no pide proposal ni aprobación; desde 13.0.0 corre en el host.

/** Claim de auditor como lo deja `claim`: con el write_set de la unit, que el gate de ejecución compara. */
async function auditorConWriteSet(root, id, agentId = "aud-1") {
  const actor = await auditorBinding(root, id, agentId);
  const claimPath = join(harnessPaths(root).claims, `${id}.json`);
  const claim = JSON.parse(await readFile(claimPath, "utf8"));
  await writeFile(claimPath, JSON.stringify({ ...claim, write_set: unidad().scope.write_paths }), "utf8");
  return actor;
}

test("code:block:audit ejecuta la aceptación en el host sin proposal ni aprobación (unit-local-host)", async (t) => {
  const data = await fixture("audit-unit-policy", { risk: "high" }); t.after(data.cleanup);
  const documento = await startPersistedCodeRun({ project: data.root });
  await entregar(data.root, documento.unit_id, ["src/feature1.mjs"]);
  const actor = await auditorConWriteSet(data.root, documento.unit_id);

  // next ya no manda a planificar ni a aprobar: manda auditar.
  const paso = (await nextAction({ project: data.root })).next;
  assert.match(paso.command, /^nilo code:block:audit --block fixture\/B-000 /);
  assert.doesNotMatch(paso.command, /--proposal|--execution-approval/);

  const auditado = await rawAuditRound({ project: data.root, id: documento.unit_id, agentId: "aud-1", ...actor,
    checkResults: [aprobado()] });
  const comando = auditado.rounds.at(-1).audit.commands[0];
  assert.equal(comando.authorization_mode, "unit-local-host");
  assert.equal(comando.exit_code, 0);
  assert.deepEqual(comando.argv, ["node", "--version"], "sólo corrió la aceptación declarada");
  assert.equal(comando.enforcement.status, "UNVERIFIED");
  assert.equal(auditado.state, "COMPLETED");
});

// #78: code:run:try le da al developer la ejecución de la auditoría antes de entregar.
test("code:run:try corre la aceptación como la auditoría sin registrar ronda ni mover el run", async (t) => {
  const data = await fixture("probar-aceptacion"); t.after(data.cleanup);
  const documento = await startPersistedCodeRun({ project: data.root });
  const id = documento.unit_id;
  const actor = await actorBinding(data.root, id, "dev-1", "developer");
  const claimPath = join(harnessPaths(data.root).claims, `${id}.json`);
  await writeFile(claimPath, JSON.stringify({ ...JSON.parse(await readFile(claimPath, "utf8")), write_set: unidad().scope.write_paths }), "utf8");

  const verde = await tryAcceptance({ project: data.root, id, agentId: "dev-1", ...actor });
  assert.deepEqual([verde.exit_code, verde.round], [0, 1]);
  assert.match(verde.output_tail, /^v\d+/, "la aceptación corrió de verdad");
  const despues = await readCodeRun(data.root, id);
  assert.deepEqual([despues.state, despues.round, despues.rounds.length], ["DEVELOPING", 1, 0], "ni ronda ni transición");
  assert.equal(despues.acceptance_try.exit_code, 0, "la ejecución queda en la ronda abierta (EF1, 1.3.0)");

  // Lo que la auditoría vería de un fallo, lo ve el developer antes de entregar.
  const rojo = await tryAcceptance({ project: data.root, id, agentId: "dev-1", ...actor,
    runCommand: ejecutorFalso({ exitCode: 1, stderr: "AssertionError: normalizar devolvió undefined" }) });
  assert.equal(rojo.exit_code, 1);
  assert.match(rojo.output_tail, /normalizar devolvió undefined/);
  assert.match(rojo.note, /Sin árbol aislado no se compara el fallo con la base/);

  // Sólo el developer de la ronda: ni otro agente ni otro rol.
  await assert.rejects(tryAcceptance({ project: data.root, id, agentId: "intruso", ...actor }), /CODE-RUN-ACTOR-CLAIM-MISMATCH/);
  const auditor = await auditorBinding(data.root, id, "aud-1");
  await assert.rejects(tryAcceptance({ project: data.root, id, agentId: "aud-1", ...auditor }), /CODE-RUN-ACTOR-/);
});

// EN6 (1.8.4): quien trabaja en su propio proceso sólo puede lanzar órdenes de Nilo, y con ésta ve lo que lo va a juzgar.
test("code:run:try --checks corre las validaciones registradas que aplican a lo que cambió la unit, y nada más", async (t) => {
  const data = await fixture("probar-checks"); t.after(data.cleanup);
  const id = (await startPersistedCodeRun({ project: data.root })).unit_id;
  const actor = await actorBinding(data.root, id, "dev-1", "developer");
  const claimPath = join(harnessPaths(data.root).claims, `${id}.json`);
  await writeFile(claimPath, JSON.stringify({ ...JSON.parse(await readFile(claimPath, "utf8")), write_set: unidad().scope.write_paths }), "utf8");
  await writeFile(join(data.root, "src/feature.mjs"), "export const feature = 1;\n", "utf8");
  const configPath = harnessPaths(data.root).config;
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.quality.validations = [["suite", "unit", "src"], ["tipos", "typecheck", "src"], ["estilo", "lint", "."], ["web", "lint", "web"], ["compilar", "build", "src"]]
    .map(([name, category, scope]) => ({ id: name, category, scope, command: `node --version ${name}` }));
  await writeFile(configPath, JSON.stringify(config), "utf8");
  const corridas = [];
  const runCommand = async ({ command, tree }) => {
    corridas.push(command); assert.equal(tree, null, "en la carpeta donde trabaja, no en una copia");
    return { exit_code: command.endsWith("tipos") ? 2 : 0, stdout: "ok", stderr: command.endsWith("tipos") ? "TS2322: no es asignable" : "" };
  };
  const pide = (extra) => tryAcceptance({ project: data.root, id, agentId: "dev-1", ...actor, runCommand, ...extra });

  const sola = await pide({});
  assert.equal(sola.validations, undefined);
  assert.equal(corridas.length, 1, "sin la opción, sólo la aceptación, como siempre");
  const visto = await pide({ checks: true });
  assert.equal(visto.exit_code, 0, "el exit code sigue siendo el de la aceptación");
  assert.deepEqual(visto.validations.map(({ id: name, exit_code: code, judged }) => [name, code, judged]), [["suite", 0, undefined], ["tipos", 2, false], ["estilo", 0, false]]);
  assert.match(visto.validations[1].output_tail, /TS2322/);
  assert.deepEqual(visto.validations_skipped.map((entry) => entry.id), ["web"], "lo que no toca se dice y no corre; lo que nadie pide, ni se nombra");
  assert.deepEqual((await readCodeRun(data.root, id)).acceptance_try.validations.map((entry) => entry.exit_code), [0, 2, 0], "queda en la ronda");
  const real = await tryAcceptance({ project: data.root, id, agentId: "dev-1", ...actor, checks: true });
  assert.deepEqual(real.validations.map((entry) => entry.exit_code), [0, 0, 0], "por el carril de verdad, con el mismo claim");
  await pide({ checks: true });
  // Coincide con el juicio: las mismas que pide el riesgo, sin las que son sólo para quien desarrolla.
  const { auditValidationPlan } = await import("#quality/audit-validations");
  const juicio = await auditValidationPlan(data.root, config, [{ id, risk: "medium" }], { paths: ["src/feature.mjs"] });
  assert.deepEqual(juicio.validations.map((entry) => entry.id), visto.validations.filter((entry) => entry.judged !== false).map((entry) => entry.id));
  const entregado = await rawRecordDeveloperRound({ project: data.root, id, agentId: "dev-1", ...actor, response: { ...respuesta(["src/feature.mjs"]), direct_tests: [] } });
  assert.deepEqual(entregado.rounds.at(-1).developer.response.direct_tests[0].validations, [{ id: "suite", exit_code: 0 }, { id: "tipos", exit_code: 2 }, { id: "estilo", exit_code: 0 }]);
  await assert.rejects(tryAcceptance({ project: data.root, id, agentId: "intruso", ...actor, checks: true }), /CODE-RUN-/);
});

// EF1 (1.3.0): lo que el developer corrió con Nilo es evidencia de su entrega, si es la misma entrega.
test("la ejecución de code:run:try entra en la entrega como verificada sólo si nada cambió después; las declaradas siguen sin verificar", async (t) => {
  const { roleBrief } = await import("#agents/briefs");
  const preparar = async (nombre) => {
    const data = await fixture(nombre); t.after(data.cleanup);
    const id = (await startPersistedCodeRun({ project: data.root })).unit_id;
    const actor = await actorBinding(data.root, id, "dev-1", "developer");
    const claimPath = join(harnessPaths(data.root).claims, `${id}.json`);
    await writeFile(claimPath, JSON.stringify({ ...JSON.parse(await readFile(claimPath, "utf8")), write_set: unidad().scope.write_paths }), "utf8");
    await writeFile(join(data.root, "src/feature.mjs"), "export const feature = 1;\n", "utf8");
    return { root: data.root, id, actor };
  };
  const entregarCon = (root, id, actor, directTests) => rawRecordDeveloperRound({ project: root, id, agentId: "dev-1", ...actor,
    response: { ...respuesta(["src/feature.mjs"]), direct_tests: directTests } });

  // Sin cambios tras try: entra sola, verificada, delante de las declaradas.
  const igual = await preparar("try-misma-entrega");
  await tryAcceptance({ project: igual.root, id: igual.id, agentId: "dev-1", ...igual.actor });
  const entregado = await entregarCon(igual.root, igual.id, igual.actor, []);
  const [verificada] = entregado.rounds.at(-1).developer.response.direct_tests;
  assert.deepEqual([verificada.command, verificada.exit_code, verificada.source, verificada.verified_by_harness], ["node --version", 0, "code:run:try", true]);
  assert.match(verificada.stdout, /^v\d+/);
  const brief = await roleBrief({ project: igual.root, role: "auditor", id: igual.id });
  assert.deepEqual(brief.direct_tests, [{ command: "node --version", exit_code: 0, verified: true, source: "code:run:try" }]);

  // Con un cambio después de try: no cuenta, y sin otras pruebas la entrega se rechaza.
  const cambiado = await preparar("try-entrega-cambiada");
  await tryAcceptance({ project: cambiado.root, id: cambiado.id, agentId: "dev-1", ...cambiado.actor });
  await writeFile(join(cambiado.root, "src/feature.mjs"), "export const feature = 2;\n", "utf8");
  await assert.rejects(entregarCon(cambiado.root, cambiado.id, cambiado.actor, []), /CODE-DEVELOPER-DIRECT-TESTS-REQUIRED: .*code:run:try/);
  const declarada = { command: "node --test", exit_code: 0, stdout: "ok", stderr: "" };
  const soloDeclarada = await entregarCon(cambiado.root, cambiado.id, cambiado.actor, [declarada]);
  assert.deepEqual(soloDeclarada.rounds.at(-1).developer.response.direct_tests.map((test) => [test.command, test.verified_by_harness, test.source]),
    [["node --test", false, "declared-by-developer"]]);

  // Sin try, como siempre: hace falta declarar.
  const sinTry = await preparar("sin-try");
  await assert.rejects(entregarCon(sinTry.root, sinTry.id, sinTry.actor, []), /CODE-DEVELOPER-DIRECT-TESTS-REQUIRED/);
});

// 9.0.0: el PASS del auditor independiente es el cierre de la unit. Aunque el
// proyecto declare validaciones de calidad, code:block:audit no lanza otra
// ejecución detrás de la aceptación ni deja una firma pendiente.
test("un único code:block:audit lleva el PASS a DONE", async (t) => {
  const data = await fixture("pass-a-done-en-el-mismo-comando"); t.after(data.cleanup);
  const configPath = join(data.root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.quality.validations = ["unit", "integration", "build"].map((category) => ({ id: category, category, scope: ".", command: "node --version" }));
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  const documento = await startPersistedCodeRun({ project: data.root });
  const id = documento.unit_id;
  await entregar(data.root, id, ["src/feature1.mjs"]);
  const actor = await auditorConWriteSet(data.root, id);

  const bloque = await auditBlock({ project: data.root, block: (await blockOf(data.root, id)).ref, agentId: "aud-1", ...actor,
    checkResults: [{ unit: id, ...aprobado() }] });
  const auditado = await readCodeRun(data.root, id);
  assert.equal(auditado.state, "COMPLETED");
  assert.equal("certification" in auditado.rounds.at(-1).audit, false, "el PASS no deja una certificación aparte");
  // H2 (9.0.0): la aceptación y, una vez por bloque, la validación que pide su riesgo (unit); integration y build no.
  assert.deepEqual(bloque.suite.map((entry) => [entry.id, entry.exit_code]), [["unit", 0]]);
  assert.equal((await getWorkItem(data.root, id)).item.status, "DONE");
  assert.equal((await listClaims(data.root)).some((claim) => claim.work_item_id === id), false, "DONE suelta el claim del auditor");
});

// #64: el prompt del developer le pide commitear antes de entregar, y la ronda
// medía sólo el árbol sucio: con la entrega commiteada salía vacía y el alcance
// pasaba sin medir nada. La ronda se mide desde el HEAD con que se abrió.
test("una entrega commiteada antes de code:run:develop se mide desde la base del candidato (#64)", async (t) => {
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
  assert.equal(ronda1.diff.base, inicial.base_commit, "desde la base del candidato: el HEAD con que se abrió el run");
  assert.equal(ronda1.scope_verification.ok, true);
  assert.equal(ronda1.scope_verification.changed_count, 2, "el alcance midió lo commiteado");

  // Un FAIL reabre la ronda: la segunda entrega el candidato entero desde la misma base, y el alcance lo mide.
  await auditRound({ project: data.root, id, agentId: "aud-1", checkResults: [fallo()], runCommand: ejecutorFalso({ exitCode: 1 }) });
  assert.equal((await readCodeRun(data.root, id)).state, "DEVELOPING");
  await commitear(["src/prohibido.mjs"], "ronda 2");
  const segunda = await recordDeveloperRound({ project: data.root, id, agentId: "dev-1", response: respuesta(["src/prohibido.mjs"]) });
  const ronda2 = segunda.rounds.at(-1).developer;
  assert.deepEqual(ronda2.diff.changed_paths, ["src/dos.mjs", "src/prohibido.mjs", "src/uno.mjs"]);
  assert.equal(ronda2.diff.base, inicial.base_commit);
  assert.equal(ronda2.diff.mode, "commit-range", "todo commiteado: la entrega es el rango");
  assert.equal(ronda2.scope_verification.ok, false, "una ruta prohibida commiteada no pasa en vacío");
});

test("JU3: una entrega fuera de alcance vuelve también con los defectos que vio el auditor, y sin correr la prueba", async (t) => {
  const data = await fixture("alcance-y-defectos"); t.after(data.cleanup);
  const checks = ["El error se lee", "La carga se lee", "El título se lee"];
  const unit = unidad({ id: "ALCANCE-DEFECTOS", acceptance: { ...unidad().acceptance, checks } });
  const { unit_id: id } = await startPersistedCodeRun({ project: data.root, unit });
  await entregar(data.root, id, ["src/prohibido.mjs"]);
  const runCommand = ejecutorFalso();
  const reprobada = await auditRound({ project: data.root, id, agentId: "aud-1", checkResults: [fallo(checks[0]), aprobado(checks[1]), fallo(checks[2])], runCommand });
  assert.deepEqual(runCommand.calls, [], "se ahorra la prueba, no el juicio ya hecho");
  const { audit } = reprobada.rounds[0];
  assert.equal(audit.result, "FAIL");
  assert.deepEqual(audit.failures.map((entry) => [entry.cause, entry.check]),
    [["scope", audit.failures[0].check], ["criterion", checks[0]], ["criterion", checks[2]]]);
  assert.match(audit.failures[0].check, /forbidden-path/);
  assert.deepEqual(audit.checks.map((entry) => entry.status), ["FAIL", "PASS", "FAIL"], "lo aprobado queda como observación; la siguiente se vuelve a juzgar entera");
  assert.equal(audit.classification.class, "LOCAL_IMPLEMENTATION");
  const { prompt } = await developerBrief({ project: data.root, id });
  for (const texto of ["forbidden-path", checks[0], checks[2], audit.failures[1].recommendation]) assert.ok(prompt.includes(texto), texto);
});

// T1 (22.8.0): la entrega guarda su peso. Partir un archivo en otros nuevos
// dentro de la reserva cabe en max_files_changed; hacer crecer uno pesado queda
// medido como grew_heavy en la entrega y en el historial, sin reprobar.
test("la entrega guarda su peso: partir no agranda la unit y crecer un archivo pesado queda medido", async (t) => {
  const data = await fixture("peso"); t.after(data.cleanup);
  const lineas = (count) => Array.from({ length: count }, (_, index) => `export const v${index} = ${index};`).join("\n") + "\n";
  await mkdir(join(data.root, "src", "pages"), { recursive: true });
  await writeFile(join(data.root, "src", "pages", "UsoFotos.mjs"), lineas(450), "utf8");
  execFileSync("git", ["add", "."], { cwd: data.root }); execFileSync("git", ["commit", "-qm", "pantalla"], { cwd: data.root });

  const crecer = unidad({ id: "PESO-CRECE", scope: { read_paths: ["src/**"], write_paths: ["src/pages/**"], forbidden_paths: [], max_files_changed: 1 } });
  const inicial = await startPersistedCodeRun({ project: data.root, unit: crecer });
  await writeFile(join(data.root, "src", "pages", "UsoFotos.mjs"), lineas(760), "utf8");
  const crecida = await recordDeveloperRound({ project: data.root, id: inicial.unit_id, agentId: "dev-1", response: respuesta(["src/pages/UsoFotos.mjs"]) });
  const entrega = crecida.rounds[0].developer;
  assert.deepEqual(entrega.weight, [{ path: "src/pages/UsoFotos.mjs", status: "changed", lines_before: 450, lines_after: 760, grew_heavy: true }]);
  assert.equal(entrega.scope_verification.ok, true, "crecer no reprueba: es la medida que leen la inspección y structure:check");
  const historia = await readHistory(data.root, inicial.unit_id);
  assert.match(JSON.stringify(historia), /peso: src\/pages\/UsoFotos\.mjs creció de 450 a 760 líneas/);
});

test("una entrega que parte un archivo en cinco nuevos de su reserva cabe en max_files_changed 1", async (t) => {
  const data = await fixture("partir"); t.after(data.cleanup);
  await mkdir(join(data.root, "src", "pages"), { recursive: true });
  await writeFile(join(data.root, "src", "pages", "Lista.mjs"), "export const lista = [];\n".repeat(30), "utf8");
  execFileSync("git", ["add", "."], { cwd: data.root }); execFileSync("git", ["commit", "-qm", "lista"], { cwd: data.root });
  const partir = unidad({ id: "PESO-PARTE", scope: { read_paths: ["src/**"], write_paths: ["src/pages/**"], forbidden_paths: [], max_files_changed: 1 } });
  const inicial = await startPersistedCodeRun({ project: data.root, unit: partir });
  const partes = ["Cabecera", "Filtros", "Tabla", "Pie", "Estado"].map((name) => `src/pages/${name}.mjs`);
  const tras = await entregar(data.root, inicial.unit_id, ["src/pages/Lista.mjs", ...partes]);
  const entrega = tras.rounds[0].developer;
  assert.equal(entrega.scope_verification.ok, true, JSON.stringify(entrega.scope_verification.violations));
  assert.deepEqual(entrega.scope_verification.files_created, [...partes].sort());
  assert.equal(entrega.weight.filter((file) => file.status === "created").length, 5);
  // El auditor lo vuelve a medir con el mismo peso y no reprueba por alcance.
  const cerrado = await auditRound({ project: data.root, id: inicial.unit_id, agentId: "aud-1", checkResults: [aprobado()], runCommand: ejecutorFalso() });
  assert.equal(cerrado.rounds[0].audit.result, "PASS");
});
