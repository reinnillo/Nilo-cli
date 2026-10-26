import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { harnessPaths } from "#core/paths";
import { getWorkItem, updateWorkItem } from "#work/work-items";
import { updateWorkUnit } from "#work/work-update";
import { openDebuggingTask, readCodeRun, recordDebuggerRound, recordDeveloperRound, startCodeRun } from "#execution/code-run";
import { claimBlock, claimWorkItem } from "#work/claims";
import { blockOf } from "#work/blocks";
import { acceptFindingLimitation, createFinding, verifyFindings } from "#governance/findings";
import {
  ACTORS, CODE_UNIT, DIAGNOSIS, FAIL_CHECK, PASS_CHECK, UNIT, auditar, auditarBloque, claimVivo, delegar, ejecuta, entregar, agotarRondas,
  proyecto, reclamar, soltar, vencer,
} from "./support/code-cycle.mjs";
import { decideAsRole, updateAuthorizedUnit } from "./support/planning.mjs";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";

/**
 * El contrato de una unit existente (#70): la decisión que cambia lo que la
 * unit entrega llega a su contrato por `work:update` (10.0.0; antes
 * `work:amend`), queda constancia en `changes[]` y el run que auditaba el
 * contrato anterior se cierra. Lo que el cambio no admite se rechaza sin tocar
 * la unit, el run ni su log.
 */

const REASON = "El propietario sacó el router de App.jsx del alcance de la unit";

const AMENDED = Object.freeze({
  ...CODE_UNIT,
  contract: { ...CODE_UNIT.contract, outputs: ["Una funcion normalizar, sin cambios en el router"] },
  acceptance: { ...CODE_UNIT.acceptance, checks: ["La suite del helper termina en verde"] },
});

async function fixture(t, name, options) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-contract-amendment-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  return proyecto(parent, name, options);
}

async function fallarPorDebugger(root) {
  await agotarRondas(root);
  await reclamar(root, "debugger");
  await openDebuggingTask({ project: root, id: UNIT });
  const claim = await claimVivo(root);
  await recordDebuggerRound({ project: root, id: UNIT, agentId: claim.owner, claimId: claim.claim_id,
    delegationId: await delegar(root, claim.owner, "debugger"), diagnosis: DIAGNOSIS, outcome: "FAILED" });
  await soltar(root);
}

/** Cada estado desde el que se enmienda, con el estado del run que deja el montaje. */
const DESDE = [
  ["sin run", async () => {}, null],
  ["DEVELOPING", (root) => startCodeRun({ project: root, workItemId: UNIT }), "DEVELOPING"],
  ["AUDITING", async (root) => { await entregar(root); await soltar(root); }, "AUDITING"],
  ["ESCALATED", async (root) => { await agotarRondas(root); await soltar(root); }, "ESCALATED"],
  ["DEBUGGING con el claim del debugger vencido", async (root) => {
    await agotarRondas(root); await reclamar(root, "debugger"); await openDebuggingTask({ project: root, id: UNIT }); await vencer(root);
  }, "DEBUGGING"],
  ["FAILED", fallarPorDebugger, "FAILED"],
];

for (const [label, montar, state] of DESDE) {
  test(`work:update del contrato desde ${label}: contrato nuevo, constancia y un ciclo que audita el contrato enmendado`, async (t) => {
    const root = await fixture(t, "desde");
    await montar(root);
    const before = await getWorkItem(root, UNIT);
    const run = await readCodeRun(root, UNIT).catch(() => null);
    assert.equal(run?.state ?? null, state);

    const result = await updateAuthorizedUnit({ project: root, id: UNIT, spec: { code_unit: AMENDED }, reason: REASON });

    const { item } = await getWorkItem(root, UNIT);
    assert.deepEqual(item.code_unit.contract.outputs, AMENDED.contract.outputs);
    assert.deepEqual(item.acceptance, AMENDED.acceptance.checks, "lo derivado del code_unit sigue al contrato");
    assert.equal(item.changes.length, 1);
    const [amendment] = item.changes;
    assert.deepEqual(amendment.previous.code_unit, before.item.code_unit, "la constancia conserva el contrato anterior");
    assert.deepEqual(amendment.fields, ["acceptance", "code_unit"], "cambian el code_unit y lo que se deriva de él");
    assert.deepEqual(amendment.previous.acceptance, before.item.acceptance);
    assert.notEqual(amendment.from_sha256, amendment.to_sha256);
    assert.equal(amendment.reason, REASON);
    assert.equal(amendment.agent_id, "test-planner");
    assert.equal(amendment.status_when_changed, before.item.status);
    assert.deepEqual(amendment.run, run ? { run_id: run.run_id, state: run.state, round: run.round } : null);
    assert.deepEqual(result.change, amendment);

    const after = await readCodeRun(root, UNIT).catch(() => null);
    if (!run) {
      assert.equal(after, null);
      assert.equal(item.status, before.item.status, "sin run la fase no cambia");
    } else if (state === "FAILED") {
      assert.equal(after.transitions.length, run.transitions.length, "un run terminado no se toca");
    } else {
      assert.equal(after.state, "FAILED", "el run que auditaba el contrato anterior se cierra");
      const last = after.transitions.at(-1);
      assert.equal(last.event, "contract-amend");
      assert.equal(last.from, state);
      assert.equal(last.contract_sha256, amendment.to_sha256);
      assert.equal(item.status, "BLOCKED", "la unit queda en la fase que dicta el run");
    }

    const next = await startCodeRun({ project: root, workItemId: UNIT });
    assert.deepEqual(next.unit.contract.outputs, AMENDED.contract.outputs, "el ciclo nuevo congela el contrato enmendado");
    assert.deepEqual(next.unit.acceptance.checks, AMENDED.acceptance.checks);
    assert.equal(next.state, "DEVELOPING");
  });
}

async function snapshot(root) {
  const { path } = await getWorkItem(root, UNIT);
  const paths = harnessPaths(root);
  const read = (file) => readFile(file, "utf8").catch(() => null);
  return { unit: await read(path), run: await read(join(paths.codeRuns, `${UNIT}.json`)),
    log: await read(join(paths.codeRuns, "logs", `${UNIT}.jsonl`)) };
}

const RECHAZOS = [
  ["sin autoridad de planner", async () => {}, (root) => updateWorkUnit({ project: root, id: UNIT, spec: { code_unit: AMENDED }, reason: REASON }),
    /agent-id|PLANNING-AUTHORITY/],
  ["con una razón corta", async () => {}, (root) => updateAuthorizedUnit({ project: root, id: UNIT, spec: { code_unit: AMENDED }, reason: "corta" }),
    /reason/],
  ["con un code_unit inválido", async () => {}, (root) => updateAuthorizedUnit({ project: root, id: UNIT,
    spec: { code_unit: { ...AMENDED, acceptance: { test_command: "node --version" } } }, reason: REASON }), /acceptance\.checks/],
  ["con un campo que se deriva del code_unit", async () => {}, (root) => updateAuthorizedUnit({ project: root, id: UNIT,
    spec: { code_unit: AMENDED, write_set: ["src/**"] }, reason: REASON }), /WORK-UPDATE-FIELD: .*\n  - write_set: en kind=code se deriva del code_unit/],
  ["con el contrato vigente", async () => {}, (root) => updateAuthorizedUnit({ project: root, id: UNIT,
    spec: { code_unit: CODE_UNIT }, reason: REASON }), /WORK-UPDATE-UNCHANGED/],
  ["con un alcance por encima del riesgo declarado", async () => {}, (root) => updateAuthorizedUnit({ project: root, id: UNIT,
    spec: { code_unit: { ...AMENDED, scope: { ...AMENDED.scope, read_paths: ["src/auth/**"], write_paths: ["src/auth/**"] } } }, reason: REASON }),
    /WORK-UPDATE-INVALID: .*por debajo/],
  ["con el PASS del run, que la cierra", async (root) => { await entregar(root); await auditar(root); },
    (root) => updateAuthorizedUnit({ project: root, id: UNIT, spec: { code_unit: AMENDED }, reason: REASON }), /WORK-UPDATE-CLOSED/],
  ["con la unit DONE", (root) => updateWorkItem(root, UNIT, { status: "DONE" }),
    (root) => updateAuthorizedUnit({ project: root, id: UNIT, spec: { code_unit: AMENDED }, reason: REASON }), /WORK-UPDATE-CLOSED/],
  ["con el claim vivo del developer", async (root) => { await startCodeRun({ project: root, workItemId: UNIT }); await reclamar(root, "developer"); },
    (root) => updateAuthorizedUnit({ project: root, id: UNIT, spec: { code_unit: AMENDED }, reason: REASON }), /WORK-UPDATE-CLAIM-LIVE: .*developer/],
  ["con el claim vivo del auditor", async (root) => { await entregar(root);
    await claimBlock({ project: root, block: (await blockOf(root, UNIT)).ref, owner: ACTORS.auditor, role: "auditor", ttlSeconds: 900 }); },
    (root) => updateAuthorizedUnit({ project: root, id: UNIT, spec: { code_unit: AMENDED }, reason: REASON }), /WORK-UPDATE-CLAIM-LIVE: .*auditor/],
  ["con el claim vivo del debugger", async (root) => { await agotarRondas(root); await reclamar(root, "debugger"); },
    (root) => updateAuthorizedUnit({ project: root, id: UNIT, spec: { code_unit: AMENDED }, reason: REASON }), /WORK-UPDATE-CLAIM-LIVE: .*debugger/],
];

for (const [label, montar, enmendar, error] of RECHAZOS) {
  test(`work:update del contrato se rechaza ${label} sin tocar la unit, el run ni su log`, async (t) => {
    const root = await fixture(t, "rechazo");
    await montar(root);
    const before = await snapshot(root);
    await assert.rejects(enmendar(root), error);
    assert.deepEqual(await snapshot(root), before);
  });
}

test("work:update cambia el contrato de una unit kind=general", async (t) => {
  const root = await fixture(t, "general", { kind: "general", writeSet: ["docs/**"] });
  const before = (await getWorkItem(root, UNIT)).item;
  await updateAuthorizedUnit({ project: root, id: UNIT, reason: REASON,
    spec: { acceptance: ["La guía nombra el comando work:update"], write_set: ["docs/guia.md"] } });
  const { item } = await getWorkItem(root, UNIT);
  assert.deepEqual(item.acceptance, ["La guía nombra el comando work:update"]);
  assert.deepEqual(item.write_set, ["docs/guia.md"]);
  assert.deepEqual(item.changes[0].previous.acceptance, before.acceptance);
  assert.deepEqual(item.changes[0].fields, ["acceptance", "write_set"]);
  assert.equal(item.changes[0].run, null);
  await assert.rejects(updateAuthorizedUnit({ project: root, id: UNIT, reason: REASON, spec: { code_unit: AMENDED } }),
    /WORK-UPDATE-FIELD: .*\n  - code_unit: sólo se admite con kind=code/);
});

// A2 — `next` lleva la decisión hasta el contrato y el ciclo nuevo.

async function escalarPorClase(root, failureClass) {
  await entregar(root);
  await auditarBloque(root, { checks: [{ ...FAIL_CHECK, failure_class: failureClass }], runCommand: ejecuta({ exitCode: 1 }) });
  const run = await readCodeRun(root, UNIT);
  assert.equal(run.state, "ESCALATED");
  return run;
}

/** El auditor suelta la unit escalada y el rol dueño registra su decisión (F1): nadie pregunta al propietario. */
async function decidir(root, role = "planner") {
  await soltar(root);
  await decideAsRole(root, UNIT, role, "El router sale del alcance; la unit entrega sólo el helper.");
}

async function aceptarLimitacion(root, findingId) {
  await createFinding({ project: root, id: UNIT, findingId, classification: "DIRECT-CANDIDATE", summary: "El router quedó fuera del alcance",
    causality: "El candidato no toca el router que el contrato pedía", paths: ["src/base.mjs"], evidence: ["src/base.mjs"] });
  await acceptFindingLimitation({ project: root, id: UNIT, findingId, approvedBy: "propietario", apply: true,
    reason: "El propietario saca el router del alcance de la unit", evidence: ["src/base.mjs"] });
}

function assertAmendStep(step) {
  assert.match(step.command, new RegExp(`^nilo work:update --id ${UNIT} --from PATH --reason TEXT --agent-id \\S+ --claim-id \\S+ --delegation-id \\S+ --planning-context fixture$`));
  // El planner de la initiative ya está delegado: no se pide otra delegación, sino
  // que él reclame el contexto (S2, 14.0.0), relanzándolo si no está en marcha.
  const prerequisites = step.prerequisites.map((entry) => entry.command).join("\n");
  assert.doesNotMatch(prerequisites, /nilo delegation:add/);
  const claim = step.prerequisites.find((entry) => entry.command.startsWith("nilo claim:planning --planning-context fixture"));
  assert.deepEqual(claim.actor, { role: "planner", agent_id: "test-planner" });
  assert.match(claim.why, /relánzalo con su launch_prompt/);
}

for (const [failureClass, route] of [["AMBIGUOUS_REQUIREMENT", "planner-decision"], ["CROSS_MODULE_REGRESSION", "scope-decision"]]) {
  test(`next: con la decisión de ${route} registrada, el paso es enmendar el contrato y después abrir el ciclo nuevo`, async (t) => {
    const root = await fixture(t, "decision");
    await escalarPorClase(root, failureClass);
    await decidir(root);
    const step = (await nextAction({ project: root })).next;
    assertAmendStep(step);
    assert.match(step.why, new RegExp(`${failureClass} \\(${route}\\)`));
    assert.match(step.why, /--role debugger/, "si la decisión mantiene el contrato, la vía del debugger sigue nombrada");
    assert.ok(!step.owner_decision, "la decisión ya está tomada: aplicarla es trabajo del planner");

    await updateAuthorizedUnit({ project: root, id: UNIT, spec: { code_unit: AMENDED }, reason: REASON });
    const after = (await nextAction({ project: root })).next;
    assert.equal(after.command, `nilo code:run:start --id ${UNIT}`);
    assert.match(after.why, /enmendado/);
  });
}

test("next: tras una decisión de arquitectura sigue la vía del debugger", async (t) => {
  const root = await fixture(t, "arquitectura");
  await escalarPorClase(root, "ARCHITECTURAL_CONFLICT");
  await decidir(root, "planner");
  const step = (await nextAction({ project: root })).next;
  assert.doesNotMatch(step.command, /work:update/);
  // N2 (9.0.0): abrir va antes de reclamar.
  assert.equal(step.command, `nilo code:run:debug:open --id ${UNIT}`, "con la decisión registrada sigue el debugger");
  assert.ok(!step.owner_decision);
});

test("next: un run FAILED por el debugger va al planner con la causa, y su decisión de mantener el contrato reabre el ciclo (N1)", async (t) => {
  const root = await fixture(t, "fallido");
  await fallarPorDebugger(root);
  const payload = await nextAction({ project: root });
  assert.match(payload.next.command, new RegExp(`^nilo delegation:add .*--id ${UNIT} --role planner `));
  assert.match(payload.next.why, /LOCAL_IMPLEMENTATION/);
  assert.ok(payload.next.why.includes(DIAGNOSIS.cause), payload.next.why);
  assert.match(payload.next.why, /work:update/);
  assert.match(payload.next.why, new RegExp(`code:run:show --id ${UNIT}`), "el planner decide con el dossier");
  assert.ok(!payload.next.owner_decision, "enmendar o mantener el contrato lo decide el planner, no el propietario");
  // Una decisión anterior al fallo responde a otra pregunta; la de después mantiene el contrato y reabre el ciclo.
  await decidir(root);
  assert.equal((await nextAction({ project: root })).next.command, `nilo code:run:start --id ${UNIT}`);
});

test("next: un run FAILED con la delegación del planner abierta le pide registrar su decisión", async (t) => {
  const root = await fixture(t, "fallido-delegado");
  await fallarPorDebugger(root);
  const delegationId = await delegar(root, ACTORS.planner, "planner");
  const step = (await nextAction({ project: root })).next;
  assert.equal(step.command, `nilo decision:record --id ${UNIT} --role planner --agent-id ${ACTORS.planner} --delegation-id ${delegationId} --decision TEXT`);
  assert.match(step.why, /work:update/);
});

test("next: la limitación aceptada de un run FAILED se nombra", async (t) => {
  const root = await fixture(t, "fallido-aceptado");
  await fallarPorDebugger(root);
  await aceptarLimitacion(root, "ROUTER-SCOPE-01");
  const accepted = (await nextAction({ project: root })).next;
  assert.match(accepted.why, /ROUTER-SCOPE-01/, "la limitación aceptada que el contrato todavía exige se nombra");
});

test("next: un run FAILED tras una escalación de requisito sin enmienda propone enmendar el contrato", async (t) => {
  const root = await fixture(t, "fallido-decision");
  await escalarPorClase(root, "AMBIGUOUS_REQUIREMENT");
  await decidir(root);
  await reclamar(root, "debugger");
  await openDebuggingTask({ project: root, id: UNIT });
  const claim = await claimVivo(root);
  await recordDebuggerRound({ project: root, id: UNIT, agentId: claim.owner, claimId: claim.claim_id,
    delegationId: await delegar(root, claim.owner, "debugger"), diagnosis: DIAGNOSIS, outcome: "FAILED" });
  await soltar(root);
  const step = (await nextAction({ project: root })).next;
  assertAmendStep(step);
  assert.match(step.why, /FAILED/);
});

// P2 (9.0.0): sin run que la gobierne, lo que la bloqueó lo decide el planner, no un paso genérico.
test("next: una unit BLOCKED sin run va a la decisión del planner, no a enmendar un contrato", async (t) => {
  const root = await fixture(t, "sin-run", { kind: "general", writeSet: ["docs/**"] });
  await updateWorkItem(root, UNIT, { status: "BLOCKED" });
  const step = (await nextAction({ project: root })).next;
  assert.match(step.command, new RegExp(`^nilo delegation:add .*--id ${UNIT} --role planner `));
  assert.doesNotMatch(step.command, /work:update/);
});

test("next: con una limitación aceptada durante el run, una escalación del debugger pasa antes por enmendar el contrato", async (t) => {
  const root = await fixture(t, "escalado-aceptado");
  await agotarRondas(root);
  await soltar(root);
  assert.equal((await nextAction({ project: root })).next.command, `nilo code:run:debug:open --id ${UNIT}`, "sin decisión, la vía es la del debugger");
  await aceptarLimitacion(root, "ROUTER-SCOPE-01");
  const step = (await nextAction({ project: root })).next;
  assertAmendStep(step);
  assert.match(step.why, /ROUTER-SCOPE-01/);
  assert.match(step.why, /--role debugger/);
});

async function auditarCon(root, checkResults, exitCode) {
  await auditarBloque(root, { checks: checkResults, runCommand: ejecuta({ exitCode }) });
  return readCodeRun(root, UNIT);
}

test("#70: una reducción de alcance decidida a mitad de ciclo llega al contrato y el ciclo nuevo audita el contrato enmendado", async (t) => {
  const root = await fixture(t, "issue-70");
  // El caso de #70 agotó su presupuesto en la segunda ronda.
  await startCodeRun({ project: root, workItemId: UNIT, maxRounds: 2 });
  const developer = await reclamar(root, "developer");
  // Ronda 1: el developer tocó el router, fuera del write-set.
  await writeFile(join(root, "App.jsx"), "export const router = 1;\n", "utf8");
  await recordDeveloperRound({ project: root, id: UNIT, agentId: developer.owner, claimId: developer.claim_id,
    delegationId: await delegar(root, developer.owner, "developer"),
    response: { summary: "Implementado el helper y el router en App.jsx", files_changed: ["App.jsx"], assumptions: [],
      direct_tests: [{ command: "node --version", exit_code: 0, stdout: "v", stderr: "" }] } });
  assert.equal((await auditarCon(root, [FAIL_CHECK], 1)).state, "DEVELOPING");
  // Ronda 2: revierte App.jsx y entrega dentro del write-set, pero el contrato sigue pidiendo el router.
  await rm(join(root, "App.jsx"));
  await entregar(root);
  const escalated = await auditarCon(root, [{ ...FAIL_CHECK, failure_class: "SPEC_MISMATCH" }], 1);
  assert.deepEqual([escalated.state, escalated.round, escalated.escalation.recovery.class], ["ESCALATED", 2, "SPEC_MISMATCH"]);
  // El debugger no puede cambiar lo que el contrato pide: FAILED.
  await reclamar(root, "debugger");
  await openDebuggingTask({ project: root, id: UNIT });
  const debuggerClaim = await claimVivo(root);
  await recordDebuggerRound({ project: root, id: UNIT, agentId: debuggerClaim.owner, claimId: debuggerClaim.claim_id,
    delegationId: await delegar(root, debuggerClaim.owner, "debugger"), outcome: "FAILED",
    diagnosis: { cause: "El contrato pide el router, que está fuera del write-set", minimal_reproduction: "auditar contract.outputs",
      proposed_change: "actualizar contract.outputs y acceptance.checks" } });
  await soltar(root);
  // El propietario acepta la limitación; antes, next repetía el paso genérico del bloqueo.
  await aceptarLimitacion(root, "VISTAS-ROUTER-SCOPE-01");
  const step = (await nextAction({ project: root })).next;
  assertAmendStep(step);
  assert.match(step.why, /VISTAS-ROUTER-SCOPE-01/);

  await updateAuthorizedUnit({ project: root, id: UNIT, spec: { code_unit: AMENDED }, reason: REASON });
  assert.equal((await nextAction({ project: root })).next.command, `nilo code:run:start --id ${UNIT}`);
  const fresh = await startCodeRun({ project: root, workItemId: UNIT });
  assert.deepEqual(fresh.unit.acceptance.checks, AMENDED.acceptance.checks);
  await entregar(root);
  await auditarBloque(root, { checks: [{ ...PASS_CHECK, check: AMENDED.acceptance.checks[0] }] });
  const passed = await readCodeRun(root, UNIT);
  assert.equal(passed.state, "COMPLETED", "el ciclo nuevo audita los checks del contrato enmendado");
  const findings = await verifyFindings(root, UNIT);
  assert.equal(findings.ok, true, findings.errors.join("; "));
});
