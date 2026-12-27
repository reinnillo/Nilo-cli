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
  gitIn, proyecto, reclamar, soltar, vencer,
} from "./support/code-cycle.mjs";
import { decideAsOrchestrator, planningSession, updateAuthorizedUnit } from "./support/planning.mjs";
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

/** Delegar la unit abre su ciclo nuevo (VF3, 1.7.0): `next` da esa única orden. */
const ABRE_CICLO = new RegExp(`^nilo delegation:add --session-id \\S+ --id ${UNIT} --role developer `);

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
    assert.equal(amendment.agent_id, "orchestrator");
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
  ["sin la sesión del orchestrator", async () => {}, (root) => updateWorkUnit({ project: root, id: UNIT, spec: { code_unit: AMENDED }, reason: REASON }),
    /session-id|PLANNING-AUTHORITY/],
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

/** El auditor suelta la unit escalada y la sesión registra su decisión (F1; P1 de 20.0.0): nadie pregunta al propietario. */
async function decidir(root) {
  await soltar(root);
  await decideAsOrchestrator(root, UNIT, "El router sale del alcance; la unit entrega sólo el helper.");
}

async function aceptarLimitacion(root, findingId) {
  await createFinding({ project: root, id: UNIT, findingId, classification: "DIRECT-CANDIDATE", summary: "El router quedó fuera del alcance",
    causality: "El candidato no toca el router que el contrato pedía", paths: ["src/base.mjs"], evidence: ["src/base.mjs"] });
  await acceptFindingLimitation({ project: root, id: UNIT, findingId, approvedBy: "propietario", apply: true,
    reason: "El propietario saca el router del alcance de la unit", evidence: ["src/base.mjs"] });
}

/** La sesión enmienda el contrato con su --session-id: sin delegación ni claim de contexto (P1, 20.0.0). */
async function assertAmendStep(root, step) {
  assert.equal(step.command, `nilo work:update --id ${UNIT} --from PATH --reason TEXT --session-id ${await planningSession(root)}`);
  assert.equal(step.prerequisites, undefined, "con la sesión abierta no hace falta nada antes");
}

for (const [failureClass, route] of [["AMBIGUOUS_REQUIREMENT", "planner-decision"], ["CROSS_MODULE_REGRESSION", "scope-decision"]]) {
  test(`next: con la decisión de ${route} registrada, el paso es enmendar el contrato y después abrir el ciclo nuevo`, async (t) => {
    const root = await fixture(t, "decision");
    await escalarPorClase(root, failureClass);
    await decidir(root);
    const step = (await nextAction({ project: root, sessionId: await planningSession(root) })).next;
    await assertAmendStep(root, step);
    assert.match(step.why, new RegExp(`${failureClass} \\(${route}\\)`));
    assert.match(step.why, /--role debugger/, "si la decisión mantiene el contrato, la vía del debugger sigue nombrada");
    assert.ok(!step.owner_decision, "la decisión ya está tomada: aplicarla es trabajo de la sesión");

    await updateAuthorizedUnit({ project: root, id: UNIT, spec: { code_unit: AMENDED }, reason: REASON });
    const after = (await nextAction({ project: root, sessionId: await planningSession(root) })).next;
    assert.match(after.command, ABRE_CICLO);
    assert.match(after.why, /enmendado/);
  });
}

test("next: tras una decisión de arquitectura sigue la vía del debugger", async (t) => {
  const root = await fixture(t, "arquitectura");
  await escalarPorClase(root, "ARCHITECTURAL_CONFLICT");
  await decidir(root);
  const step = (await nextAction({ project: root, sessionId: await planningSession(root) })).next;
  assert.doesNotMatch(step.command, /work:update/);
  // N2 (9.0.0): abrir va antes de reclamar.
  assert.equal(step.command, `nilo code:run:debug:open --id ${UNIT}`, "con la decisión registrada sigue el debugger");
  assert.ok(!step.owner_decision);
});

test("next: un run FAILED por el debugger lo decide la sesión con la causa, y su decisión de mantener el contrato reabre el ciclo (N1)", async (t) => {
  const root = await fixture(t, "fallido");
  await fallarPorDebugger(root);
  const payload = await nextAction({ project: root, sessionId: await planningSession(root) });
  assert.equal(payload.next.command, `nilo decision:record --id ${UNIT} --session-id ${await planningSession(root)} --decision TEXT`);
  assert.match(payload.next.why, /LOCAL_IMPLEMENTATION/);
  assert.ok(payload.next.why.includes(DIAGNOSIS.cause), payload.next.why);
  assert.match(payload.next.why, /work:update/);
  assert.match(payload.next.why, new RegExp(`code:run:show --id ${UNIT}`), "la sesión decide con el dossier");
  assert.ok(!payload.next.owner_decision, "enmendar o mantener el contrato lo decide la sesión, no el propietario");
  // Una decisión anterior al fallo responde a otra pregunta; la de después mantiene el contrato y reabre el ciclo.
  await decidir(root);
  assert.match((await nextAction({ project: root, sessionId: await planningSession(root) })).next.command, ABRE_CICLO);
});

test("next: la limitación aceptada de un run FAILED se nombra", async (t) => {
  const root = await fixture(t, "fallido-aceptado");
  await fallarPorDebugger(root);
  await aceptarLimitacion(root, "ROUTER-SCOPE-01");
  const accepted = (await nextAction({ project: root, sessionId: await planningSession(root) })).next;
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
  const step = (await nextAction({ project: root, sessionId: await planningSession(root) })).next;
  await assertAmendStep(root, step);
  assert.match(step.why, /FAILED/);
});

// P2 (9.0.0): sin run que la gobierne, lo que la bloqueó se decide, no es un paso genérico; desde 20.0.0 lo decide la sesión.
test("next: una unit BLOCKED sin run va a la decisión de la sesión, no a enmendar un contrato", async (t) => {
  const root = await fixture(t, "sin-run", { kind: "general", writeSet: ["docs/**"] });
  await updateWorkItem(root, UNIT, { status: "BLOCKED" });
  const step = (await nextAction({ project: root, sessionId: await planningSession(root) })).next;
  assert.match(step.command, new RegExp(`^nilo decision:record --id ${UNIT} --session-id `));
  assert.doesNotMatch(step.command, /work:update/);
});

test("next: con una limitación aceptada durante el run, una escalación del debugger pasa antes por enmendar el contrato", async (t) => {
  const root = await fixture(t, "escalado-aceptado");
  await agotarRondas(root);
  await soltar(root);
  assert.equal((await nextAction({ project: root, sessionId: await planningSession(root) })).next.command, `nilo code:run:debug:open --id ${UNIT}`, "sin decisión, la vía es la del debugger");
  await aceptarLimitacion(root, "ROUTER-SCOPE-01");
  const step = (await nextAction({ project: root, sessionId: await planningSession(root) })).next;
  await assertAmendStep(root, step);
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
  // Ronda 1: el developer tocó el router, fuera del write-set, y dice por qué (AM1, 1.8.2: sin motivo se rechaza).
  await writeFile(join(root, "App.jsx"), "export const router = 1;\n", "utf8");
  await recordDeveloperRound({ project: root, id: UNIT, agentId: developer.owner, claimId: developer.claim_id,
    delegationId: await delegar(root, developer.owner, "developer"),
    response: { summary: "Implementado el helper y el router en App.jsx", files_changed: ["App.jsx"], assumptions: [],
      extensions: [{ path: "App.jsx", reason: "el contrato pide el router" }],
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
  const step = (await nextAction({ project: root, sessionId: await planningSession(root) })).next;
  await assertAmendStep(root, step);
  assert.match(step.why, /VISTAS-ROUTER-SCOPE-01/);

  await updateAuthorizedUnit({ project: root, id: UNIT, spec: { code_unit: AMENDED }, reason: REASON });
  assert.match((await nextAction({ project: root, sessionId: await planningSession(root) })).next.command, ABRE_CICLO);
  const fresh = await startCodeRun({ project: root, workItemId: UNIT });
  assert.deepEqual(fresh.unit.acceptance.checks, AMENDED.acceptance.checks);
  await entregar(root);
  await auditarBloque(root, { checks: [{ ...PASS_CHECK, check: AMENDED.acceptance.checks[0] }] });
  const passed = await readCodeRun(root, UNIT);
  assert.equal(passed.state, "COMPLETED", "el ciclo nuevo audita los checks del contrato enmendado");
  const findings = await verifyFindings(root, UNIT);
  assert.equal(findings.ok, true, findings.errors.join("; "));
});

/*
 * C1 (20.1.0): un work:update que sólo amplía el alcance enmienda el run en su
 * sitio. Ampliar no puede hacer que una entrega que cumplía deje de cumplir; lo
 * que estrecha algo o cambia otro campo del contrato sigue cerrando el run.
 */
const conAlcance = (scope) => ({ ...CODE_UNIT, scope: { ...CODE_UNIT.scope, ...scope } });
const BASE_SCOPE = { read_paths: ["src/x/**"], write_paths: ["src/x/**"], forbidden_paths: ["src/x/legacy/**"], max_files_changed: 3 };
const CAMBIOS_DE_ALCANCE = [
  ["más write_paths", { write_paths: ["src/**"] }, true],
  ["más read_paths", { read_paths: ["src/**"] }, true],
  ["menos forbidden_paths", { forbidden_paths: [] }, true],
  ["max_files_changed mayor", { max_files_changed: 5 }, true],
  ["write_paths estrechado", { write_paths: ["src/x/a.mjs"] }, false],
  ["read_paths estrechado", { read_paths: ["src/x/a.mjs"] }, false],
  ["un forbidden más", { forbidden_paths: ["src/x/legacy/**", "src/x/old/**"] }, false],
  ["max_files_changed menor", { max_files_changed: 2 }, false],
  ["ampliado y estrechado a la vez", { read_paths: ["src/**"], max_files_changed: 2 }, false],
];

for (const [label, cambio, amplia] of CAMBIOS_DE_ALCANCE) {
  test(`C1: ${label} ${amplia ? "enmienda el run abierto en su sitio" : "cierra el run abierto"}`, async (t) => {
    const root = await fixture(t, "alcance");
    await updateAuthorizedUnit({ project: root, id: UNIT, spec: { code_unit: conAlcance(BASE_SCOPE) }, reason: "Acotar el alcance antes de abrir el ciclo" });
    const run = await startCodeRun({ project: root, workItemId: UNIT });
    const result = await updateAuthorizedUnit({ project: root, id: UNIT, spec: { code_unit: conAlcance({ ...BASE_SCOPE, ...cambio }) }, reason: REASON });
    const after = await readCodeRun(root, UNIT);
    if (amplia) {
      assert.deepEqual([after.run_id, after.state, after.round], [run.run_id, "DEVELOPING", run.round], "el mismo run, en su estado y su ronda");
      assert.deepEqual(after.unit.scope, { ...BASE_SCOPE, ...cambio }, "con el contrato nuevo congelado");
      assert.equal(after.contract_amendments.length, 1);
      assert.deepEqual(after.contract_amendments[0].previous_scope, BASE_SCOPE);
      assert.equal(after.transitions.length, run.transitions.length, "sin cambiar de estado no hay transición");
      assert.equal(result.next, null);
      assert.equal(result.change.run.widened, true);
    } else {
      assert.equal(after.state, "FAILED");
      assert.equal(after.transitions.at(-1).event, "contract-amend");
      assert.match(result.next, /^nilo next --session-id /);
    }
  });
}

test("C1: ampliar el alcance y cambiar otra cosa del contrato cierra el run", async (t) => {
  const root = await fixture(t, "alcance-y-contrato");
  await startCodeRun({ project: root, workItemId: UNIT });
  await updateAuthorizedUnit({ project: root, id: UNIT, spec: { code_unit: { ...AMENDED, scope: { ...CODE_UNIT.scope, max_files_changed: 9 } } }, reason: REASON });
  assert.equal((await readCodeRun(root, UNIT)).state, "FAILED");
});

test("C1: una entrega reprobada por max_files_changed vuelve a juzgarse al subir el máximo, sin ronda nueva ni debugger", async (t) => {
  const root = await fixture(t, "max-files");
  await updateAuthorizedUnit({ project: root, id: UNIT, spec: { code_unit: conAlcance({ max_files_changed: 1 }) }, reason: "El helper cabe en un fichero" });
  // Dos archivos que ya existían: los nuevos de la reserva no cuentan en max_files_changed (T1, 22.8.0).
  await writeFile(join(root, "src", "normalizar.mjs"), "export const normalizar = null;\n", "utf8");
  gitIn(root, ["add", "src"]); gitIn(root, ["commit", "-qm", "normalizar existente"]);
  await startCodeRun({ project: root, workItemId: UNIT });
  const developer = await reclamar(root, "developer");
  await writeFile(join(root, "src", "base.mjs"), "export const base = 2;\n", "utf8");
  await writeFile(join(root, "src", "normalizar.mjs"), "export const normalizar = (ruta) => ruta;\n", "utf8");
  await recordDeveloperRound({ project: root, id: UNIT, agentId: developer.owner, claimId: developer.claim_id,
    delegationId: await delegar(root, developer.owner, "developer"),
    response: { summary: "Helper en dos ficheros: base y normalizar", files_changed: ["src/base.mjs", "src/normalizar.mjs"], assumptions: [],
      direct_tests: [{ command: "node --version", exit_code: 0, stdout: "v", stderr: "" }] } });
  const failed = await auditarCon(root, [FAIL_CHECK], 1);
  assert.deepEqual([failed.state, failed.round], ["DEVELOPING", 2], "hoy el FAIL por alcance gasta la ronda 1 y pide otra");
  assert.equal(failed.rounds[0].audit.scope_verification.violations[0].kind, "max-files-changed");

  const result = await updateAuthorizedUnit({ project: root, id: UNIT, spec: { code_unit: conAlcance({ max_files_changed: 2 }) },
    reason: "El helper necesita su propio fichero además de base" });
  const widened = await readCodeRun(root, UNIT);
  assert.deepEqual([widened.run_id, widened.state, widened.round, widened.escalation], [failed.run_id, "AUDITING", 1, null]);
  assert.equal(widened.transitions.at(-1).event, "contract-widen");
  assert.equal(widened.rounds.length, 1, "la misma entrega, sin ronda nueva");
  assert.equal(widened.rounds[0].audit, null);
  assert.equal(widened.rounds[0].superseded_audits[0].result, "FAIL", "la auditoría que la reprobó queda como constancia");
  assert.equal(widened.debug_rounds.length, 0);
  assert.equal(result.change.run.state_after, "AUDITING");
  assert.equal((await getWorkItem(root, UNIT)).item.status, "AWAITING_AUDIT");
  assert.match((await nextAction({ project: root, sessionId: await planningSession(root) })).next.command, /--block|code:block:accept/, "lo siguiente es juzgar el bloque");

  const passed = await auditarCon(root, [PASS_CHECK], 0);
  assert.deepEqual([passed.state, passed.round], ["COMPLETED", 1]);
});
