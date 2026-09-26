import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { harnessPaths } from "#core/paths";
import { getWorkItem, updateWorkItem } from "#work/work-items";
import { amendWorkContract } from "#work/contract-amendment";
import { openDebuggingTask, readCodeRun, recordDebuggerRound, startCodeRun } from "#execution/code-run";
import {
  CODE_UNIT, DIAGNOSIS, UNIT, auditar, claimVivo, delegar, entregar, escalarRepetido, proyecto, reclamar, soltar, vencer,
} from "./support/code-cycle.mjs";
import { amendAuthorizedContract } from "./support/planning.mjs";

/**
 * El contrato de una unit existente (#70): la decisión que cambia lo que la
 * unit entrega llega a su contrato por `work:amend`, queda constancia y el run
 * que auditaba el contrato anterior se cierra. Lo que la enmienda no admite se
 * rechaza sin tocar la unit, el run ni su log.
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
  await escalarRepetido(root);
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
  ["ESCALATED", async (root) => { await escalarRepetido(root); await soltar(root); }, "ESCALATED"],
  ["DEBUGGING con el claim del debugger vencido", async (root) => {
    await escalarRepetido(root); await reclamar(root, "debugger"); await openDebuggingTask({ project: root, id: UNIT }); await vencer(root);
  }, "DEBUGGING"],
  ["FAILED", fallarPorDebugger, "FAILED"],
];

for (const [label, montar, state] of DESDE) {
  test(`work:amend desde ${label}: contrato nuevo, constancia y un ciclo que audita el contrato enmendado`, async (t) => {
    const root = await fixture(t, "desde");
    await montar(root);
    const before = await getWorkItem(root, UNIT);
    const run = await readCodeRun(root, UNIT).catch(() => null);
    assert.equal(run?.state ?? null, state);

    const result = await amendAuthorizedContract({ project: root, id: UNIT, contract: { code_unit: AMENDED }, reason: REASON });

    const { item } = await getWorkItem(root, UNIT);
    assert.deepEqual(item.code_unit.contract.outputs, AMENDED.contract.outputs);
    assert.deepEqual(item.acceptance, AMENDED.acceptance.checks, "lo derivado del code_unit sigue al contrato");
    assert.equal(item.contract_amendments.length, 1);
    const [amendment] = item.contract_amendments;
    assert.deepEqual(amendment.previous.code_unit, before.item.code_unit, "la constancia conserva el contrato anterior");
    assert.ok(amendment.changed.includes("code_unit.contract.outputs"), amendment.changed.join(", "));
    assert.ok(amendment.changed.includes("code_unit.acceptance.checks"), amendment.changed.join(", "));
    assert.ok(amendment.changed.includes("acceptance"), amendment.changed.join(", "));
    assert.notEqual(amendment.from_sha256, amendment.to_sha256);
    assert.equal(amendment.reason, REASON);
    assert.equal(amendment.amended_by, "test-planner");
    assert.equal(amendment.status_when_amended, before.item.status);
    assert.deepEqual(amendment.run, run ? { run_id: run.run_id, state: run.state, round: run.round } : null);
    assert.deepEqual(result.amendment, amendment);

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
  ["sin autoridad de planner", async () => {}, (root) => amendWorkContract({ project: root, id: UNIT, contract: { code_unit: AMENDED }, reason: REASON }),
    /agent-id|PLANNING-AUTHORITY/],
  ["con una razón corta", async () => {}, (root) => amendAuthorizedContract({ project: root, id: UNIT, contract: { code_unit: AMENDED }, reason: "corta" }),
    /reason/],
  ["con un code_unit inválido", async () => {}, (root) => amendAuthorizedContract({ project: root, id: UNIT,
    contract: { code_unit: { ...AMENDED, acceptance: { test_command: "node --version" } } }, reason: REASON }), /acceptance\.checks/],
  ["con un campo que se deriva del code_unit", async () => {}, (root) => amendAuthorizedContract({ project: root, id: UNIT,
    contract: { code_unit: AMENDED, write_set: ["src/**"] }, reason: REASON }), /CONTRACT-AMEND-INVALID: write_set/],
  ["con el contrato vigente", async () => {}, (root) => amendAuthorizedContract({ project: root, id: UNIT,
    contract: { code_unit: CODE_UNIT }, reason: REASON }), /CONTRACT-AMEND-UNCHANGED/],
  ["con un alcance por encima del riesgo declarado", async () => {}, (root) => amendAuthorizedContract({ project: root, id: UNIT,
    contract: { code_unit: { ...AMENDED, scope: { ...AMENDED.scope, read_paths: ["src/auth/**"], write_paths: ["src/auth/**"] } } }, reason: REASON }),
    /CONTRACT-AMEND-INVALID: .*por debajo/],
  ["con el PASS del run (AWAITING_ORCHESTRATOR)", async (root) => { await entregar(root); await auditar(root); await soltar(root); },
    (root) => amendAuthorizedContract({ project: root, id: UNIT, contract: { code_unit: AMENDED }, reason: REASON }), /CONTRACT-AMEND-CERTIFIED/],
  ["con la unit DONE", (root) => updateWorkItem(root, UNIT, { status: "DONE" }),
    (root) => amendAuthorizedContract({ project: root, id: UNIT, contract: { code_unit: AMENDED }, reason: REASON }), /CONTRACT-AMEND-CERTIFIED/],
  ["con el claim vivo del developer", async (root) => { await startCodeRun({ project: root, workItemId: UNIT }); await reclamar(root, "developer"); },
    (root) => amendAuthorizedContract({ project: root, id: UNIT, contract: { code_unit: AMENDED }, reason: REASON }), /CONTRACT-AMEND-CLAIM-LIVE: .*developer/],
  ["con el claim vivo del auditor", async (root) => { await entregar(root); await reclamar(root, "auditor"); },
    (root) => amendAuthorizedContract({ project: root, id: UNIT, contract: { code_unit: AMENDED }, reason: REASON }), /CONTRACT-AMEND-CLAIM-LIVE: .*auditor/],
  ["con el claim vivo del debugger", async (root) => { await escalarRepetido(root); await reclamar(root, "debugger"); },
    (root) => amendAuthorizedContract({ project: root, id: UNIT, contract: { code_unit: AMENDED }, reason: REASON }), /CONTRACT-AMEND-CLAIM-LIVE: .*debugger/],
];

for (const [label, montar, enmendar, error] of RECHAZOS) {
  test(`work:amend se rechaza ${label} sin tocar la unit, el run ni su log`, async (t) => {
    const root = await fixture(t, "rechazo");
    await montar(root);
    const before = await snapshot(root);
    await assert.rejects(enmendar(root), error);
    assert.deepEqual(await snapshot(root), before);
  });
}

test("work:amend enmienda el contrato de una unit kind=general", async (t) => {
  const root = await fixture(t, "general", { kind: "general", writeSet: ["docs/**"] });
  const before = (await getWorkItem(root, UNIT)).item;
  await amendAuthorizedContract({ project: root, id: UNIT, reason: REASON,
    contract: { acceptance: ["La guía nombra el comando work:amend"], write_set: ["docs/guia.md"] } });
  const { item } = await getWorkItem(root, UNIT);
  assert.deepEqual(item.acceptance, ["La guía nombra el comando work:amend"]);
  assert.deepEqual(item.write_set, ["docs/guia.md"]);
  assert.deepEqual(item.contract_amendments[0].previous.acceptance, before.acceptance);
  assert.deepEqual(item.contract_amendments[0].changed, ["acceptance", "write_set"]);
  assert.equal(item.contract_amendments[0].run, null);
  await assert.rejects(amendAuthorizedContract({ project: root, id: UNIT, reason: REASON, contract: { code_unit: AMENDED } }),
    /CONTRACT-AMEND-INVALID: code_unit/);
});
