import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pidExists } from "#core/process-table";
import { harnessPaths } from "#core/paths";
import { blockRunStatus, launchBlockRun, launchDeliveredBlock, superviseBlockRun } from "#execution/block-run";
import { settleStaleBlockRuns } from "#work/block-run-settle";
import { readBlockRunRecord, writeBlockRun } from "#work/block-runs";
import { blockAuditState } from "#work/block-state";
import { blockOf } from "#work/blocks";
import { claimBlock, listClaims, releaseAgentClaims, releaseHolderClaims } from "#work/claims";
import { nextAction } from "#work/next";
import { ACTORS, PASS_CHECK, UNIT, delegar, ejecuta, entregar, proyecto } from "./support/code-cycle.mjs";
import { planningSession } from "./support/planning.mjs";
import "./support/without-agents.mjs";

// BL2 (1.3.0): la aceptación y la auditoría de un bloque corren desacopladas del
// agente que las pide. Su vida no es la del comando: el run late, tiene el claim
// del bloque y lo suelta al cerrarse o, si muere, quien lo lee sin latido.

async function listo(t, risk = "low") {
  const parent = await mkdtemp(join(tmpdir(), "nilo-blkrun-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "bloque", { risk });
  await entregar(root);
  return { root, block: (await blockOf(root, UNIT)).ref };
}

/** Un supervisor que no arranca: el run queda como lo deja quien lo lanzó (el agente cortado a mitad). */
const sinSupervisor = async () => {};
const blockClaims = async (root, block) => (await listClaims(root)).filter((claim) => claim.block === block);

test("la aceptación se lanza, devuelve su run al momento y el veredicto se lee de él; nada queda tomado", async (t) => {
  const { root, block } = await listo(t);
  const sessionId = await planningSession(root);
  let supervised = null;
  const detach = async (projectRoot, runId) => { supervised = superviseBlockRun({ project: projectRoot, runId, runCommand: ejecuta() }); };
  const launched = await launchBlockRun({ project: root, kind: "accept", block, sessionId, detach });
  assert.equal(launched.status, "RUNNING");
  assert.match(launched.run_id, /^blk-/);
  assert.equal(launched.next, `nilo code:block:status --run ${launched.run_id} --wait`);
  await supervised;
  const done = await blockRunStatus({ project: root, runId: launched.run_id, wait: true });
  assert.deepEqual([done.status, done.verdict], ["COMPLETED", "PASS"]);
  assert.deepEqual(await blockClaims(root, block), []);
});

test("el agente cortado a mitad no cambia nada: el run sigue con el claim del bloque y su cierre registra el veredicto y lo suelta", async (t) => {
  const { root, block } = await listo(t, "high");
  const claim = await claimBlock({ project: root, block, owner: ACTORS.auditor, role: "auditor", ttlSeconds: 900 });
  const delegationId = await delegar(root, ACTORS.auditor, "auditor", UNIT, { block, units: claim.work_item_ids });
  const checkResults = claim.work_item_ids.map((unit) => ({ unit, ...PASS_CHECK }));
  const launched = await launchBlockRun({ project: root, kind: "audit", block, agentId: ACTORS.auditor, claimId: claim.claim_id, delegationId,
    checkResults, detach: sinSupervisor });
  // El subagente termina su turno (SubagentStop) mientras el run late: el claim es del run.
  await releaseAgentClaims({ project: root, agentId: claim.agent_id ?? ACTORS.auditor });
  await releaseHolderClaims({ project: root, owners: [ACTORS.auditor], via: "subagent-stop" });
  assert.equal((await blockClaims(root, block)).length, claim.work_item_ids.length, "el claim sigue vivo mientras el run late");
  // next espera el veredicto en vez de relanzar.
  assert.equal((await blockAuditState(root, block)).runs[0].run_id, launched.run_id);
  const payload = await nextAction({ project: root });
  assert.equal(payload.next.command, `nilo code:block:status --run ${launched.run_id} --wait`);
  const closed = await superviseBlockRun({ project: root, runId: launched.run_id, runCommand: ejecuta() });
  assert.deepEqual([closed.status, closed.verdict], ["COMPLETED", "PASS"]);
  assert.deepEqual(await blockClaims(root, block), []);
});

test("dos lanzamientos del mismo bloque devuelven el mismo run; lo que lo impide se dice al pedirlo, sin escribir un run", async (t) => {
  const { root, block } = await listo(t);
  const sessionId = await planningSession(root);
  const first = await launchBlockRun({ project: root, kind: "accept", block, sessionId, detach: sinSupervisor });
  const second = await launchBlockRun({ project: root, kind: "accept", block, sessionId, detach: sinSupervisor });
  assert.equal(second.run_id, first.run_id);
  assert.equal(second.reused, true);

  const audited = await listo(t, "high");
  await assert.rejects(launchBlockRun({ project: audited.root, kind: "accept", block: audited.block, sessionId: await planningSession(audited.root), detach: sinSupervisor }),
    /BLOCK-NEEDS-AUDITOR/);
  assert.equal((await blockAuditState(audited.root, audited.block)).runs, undefined);
});

test("con el supervisor muerto el run se lee INTERRUPTED, su claim se suelta y el bloque se puede volver a juzgar", async (t) => {
  const { root, block } = await listo(t);
  const sessionId = await planningSession(root);
  const launched = await launchBlockRun({ project: root, kind: "accept", block, sessionId, detach: sinSupervisor });
  // El supervisor tomó el bloque y murió sin cerrar (kill -9): el latido deja de avanzar.
  const claim = await claimBlock({ project: root, block, owner: "orchestrator", role: "orchestrator" });
  const record = await readBlockRunRecord(root, launched.run_id);
  const old = new Date(Date.now() - 10 * 60_000).toISOString();
  await writeBlockRun(root, { ...record, claim_id: claim.claim_id, started_at: old, heartbeat_at: old });
  assert.equal((await blockAuditState(root, block)).runs, undefined, "un run sin latido no retiene el bloque");
  const status = await blockRunStatus({ project: root, runId: launched.run_id });
  assert.equal(status.status, "INTERRUPTED");
  assert.equal(status.interrupted.by, "heartbeat");
  assert.deepEqual(await blockClaims(root, block), []);
  assert.deepEqual(await settleStaleBlockRuns(root), [], "asentarlo una vez basta");
  // Se vuelve a lanzar: un run nuevo.
  const again = await launchBlockRun({ project: root, kind: "accept", block, sessionId, detach: sinSupervisor });
  assert.notEqual(again.run_id, launched.run_id);
});

test("un supervisor que no arranca cierra el run con su motivo y no deja nada tomado", async (t) => {
  const { root, block } = await listo(t);
  const failed = await launchBlockRun({ project: root, kind: "accept", block, sessionId: await planningSession(root),
    detach: async () => { throw new Error("systemd-run no está"); } });
  assert.equal(failed.status, "FAILED");
  assert.match(failed.error, /el supervisor no arrancó: systemd-run no está/);
  assert.deepEqual(await blockClaims(root, block), []);
  assert.equal((await blockAuditState(root, block)).runs, undefined);
});

test("por la CLI, el supervisor vive fuera del comando: code:block:accept --wait devuelve el veredicto del proceso desacoplado", async (t) => {
  const { execFile } = await import("node:child_process");
  const { NILO_BIN } = await import("#agents/external-agents");
  const { root, block } = await listo(t);
  const sessionId = await planningSession(root);
  const cli = (args) => new Promise((resolve) => {
    execFile(process.execPath, [NILO_BIN, ...args, "--project", root], { cwd: root, env: { ...process.env, CLAUDECODE: "", CODEX_THREAD_ID: "" } },
      (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }));
  });
  const accepted = await cli(["code:block:accept", "--block", block, "--session-id", sessionId, "--wait"]);
  assert.equal(accepted.code, 0, accepted.stderr);
  const result = JSON.parse(accepted.stdout);
  assert.deepEqual([result.status, result.verdict], ["COMPLETED", "PASS"]);
  const record = await readBlockRunRecord(root, result.run_id);
  assert.notEqual(record.runner.pid, process.pid, "lo juzgó el supervisor, no quien lo pidió");
  // El veredicto llega antes de que él termine: suelta lo suyo y mira si sigue otro.
  while (pidExists(record.runner.pid)) await new Promise((done) => { setTimeout(done, 50); });
  assert.deepEqual(await blockClaims(root, block), []);
});

// VF1 (1.6.1): el juicio de un bloque sin riesgo alto lo lanza su última entrega, sin esperar a que la sesión lo pida.
async function delegada(root) {
  const delegationId = await delegar(root, ACTORS.developer, "developer");
  const path = join(harnessPaths(root).agents, "delegations", `${delegationId}.json`);
  const document = JSON.parse(await readFile(path, "utf8"));
  await writeFile(path, JSON.stringify({ ...document, session_id: await planningSession(root) }));
  return delegationId;
}

test("la última entrega lanza el juicio de su bloque una sola vez, firmado por la sesión que delegó, y su PASS lo cierra (VF1)", async (t) => {
  const { root, block } = await listo(t);
  const delegationId = await delegada(root);
  const deliver = () => launchDeliveredBlock({ project: root, unit: UNIT, delegationId, env: {}, detach: sinSupervisor });
  // Dos entregas que terminan a la vez ven las dos el bloque listo.
  const [one, two] = await Promise.all([deliver(), deliver()]);
  assert.deepEqual([one.launched, one.block, two.run_id], [true, block, one.run_id]);
  assert.equal((await readBlockRunRecord(root, one.run_id)).requested_by.session_id, await planningSession(root));
  assert.equal((await nextAction({ project: root })).next.command, one.next, "next lee su veredicto en vez de lanzarlo");
  const closed = await superviseBlockRun({ project: root, runId: one.run_id, runCommand: ejecuta() });
  assert.deepEqual([closed.status, closed.verdict], ["COMPLETED", "PASS"]);
  assert.equal((await deliver()).launched, false, "cerrado, no se vuelve a juzgar");
});

test("no se lanza con riesgo alto, dentro de la otra CLI, ni sin una sesión que lo firme, y la entrega sigue en pie (VF1)", async (t) => {
  const high = await listo(t, "high");
  assert.match((await launchDeliveredBlock({ project: high.root, unit: UNIT, delegationId: await delegada(high.root), env: {}, detach: sinSupervisor })).reason, /auditor/);
  const { root, block } = await listo(t);
  const delegationId = await delegada(root);
  const launch = (options) => launchDeliveredBlock({ project: root, unit: UNIT, delegationId, env: {}, detach: sinSupervisor, ...options });
  assert.match((await launch({ env: { NILO_ROLE_AGENT: "dev-a" } })).reason, /supervisor/);
  assert.equal((await launch({ delegationId: await delegar(root, ACTORS.developer, "developer") })).launched, false);
  assert.equal((await launch({ delegationId: "no-existe" })).launched, false);
  assert.equal((await blockAuditState(root, block)).runs, undefined);
  const broken = await launch({ detach: async () => { throw new Error("sin memoria"); } });
  assert.deepEqual([broken.launched, /sin memoria/.test(broken.reason)], [false, true]);
  assert.equal((await blockAuditState(root, block)).ready, "audit", "el bloque se puede volver a lanzar");
});
