import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { superviseExternalRun } from "#agents/external-agents";
import { readExternalRun, writeExternalRun } from "#agents/external-runs";
import { openDebuggingTask, recordDeveloperRound, startCodeRun } from "#execution/code-run";
import { blockDeliveryPath, unitDeliveryPath } from "#execution/delivery-input";
import { pendingDelivery } from "#execution/pending-delivery";
import { joinUsage } from "#runtime/usage-formats";
import { readUsage } from "#runtime/usage-ledger";
import { blockOf } from "#work/blocks";
import { areaDecision, harnessArea } from "#work/harness-areas";
import { bindClaim, claimBlock, claimWorkItem } from "#work/claims";
import { getWorkItem } from "#work/work-items";
import { UNIT, claimVivo, delegar, escribir, proyecto } from "./support/code-cycle.mjs";
import { fakeClis } from "./support/fake-cli.mjs";

/** FE2 (1.7.4): un agente no termina con el trabajo hecho y sin entregarlo. */
const HOST = "ag-host";

async function ronda(t, name) {
  const parent = await mkdtemp(join(tmpdir(), "nilo entrega "));
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 5 }));
  const root = await proyecto(parent, name);
  await startCodeRun({ project: root, workItemId: UNIT });
  const claim = await claimWorkItem({ project: root, id: UNIT, owner: "dev-a", role: "developer", ttlSeconds: 900 });
  await bindClaim({ project: root, claimId: claim.claim_id, agentId: HOST });
  return { parent, root, claim, delegationId: await delegar(root, "dev-a", "developer") };
}

async function escrita(root, path, { at = null } = {}) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), "{}", "utf8");
  if (at) await utimes(join(root, path), at, at);
}

/** El hook como lo ejecuta Claude Code: lo que contesta, o null si no dice nada. */
function termina(root, more = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [join(root, ".Nilo", "hooks", "claude-subagent-hook.mjs")], { cwd: root },
      (error, stdout) => (error ? reject(error) : resolve(stdout ? JSON.parse(stdout) : null)));
    child.stdin.end(JSON.stringify({ hook_event_name: "SubagentStop", cwd: root, session_id: "S", agent_id: HOST, agent_type: "nilo-developer", stop_hook_active: false, ...more }));
  });
}

test("con la respuesta escrita y sin entregar, no se va: recibe la orden exacta y conserva su claim; a la segunda termina", async (t) => {
  const { root, claim, delegationId } = await ronda(t, "hook");
  await escrita(root, unitDeliveryPath(UNIT, "response", 1));
  const parado = await termina(root);
  assert.equal(parado.decision, "block");
  assert.ok(parado.reason.includes(`nilo code:run:develop --id ${UNIT} --agent-id dev-a --claim-id ${claim.claim_id} --delegation-id ${delegationId} --response ${unitDeliveryPath(UNIT, "response", 1)}`), parado.reason);
  assert.equal((await claimVivo(root))?.claim_id, claim.claim_id, "sin claim no podría entregar");

  assert.equal(await termina(root, { stop_hook_active: true }), null, "una sola vez");
  assert.equal(await claimVivo(root), null);
  assert.equal((await getWorkItem(root, UNIT)).item.status, "READY");
});

test("la protección deja escribir cada fichero que se entrega, y nada más de esas carpetas", async () => {
  const unit = "pagos/U-001"; const block = "pagos/B-001";
  for (const path of [unitDeliveryPath(unit, "response", 1), unitDeliveryPath(unit, "diagnosis", 12), unitDeliveryPath(UNIT, "response", 2), blockDeliveryPath(block, "check-results"), blockDeliveryPath(block, "diagnosis")]) {
    assert.equal(areaDecision(harnessArea(path), path).decision, "allow", path);
  }
  const run = dirname(unitDeliveryPath(unit, "response", 1)); const audit = dirname(blockDeliveryPath(block, "diagnosis"));
  for (const path of [`${run}.json`, `${run}/run.json`, `${run}/response-r1.json.bak`, `${run}/mas/response-r1.json`, `${audit}.json`, `${audit}/verdict.json`, ".Nilo/runtime/claims/response-r1.json"]) {
    assert.equal(areaDecision(harnessArea(path), path).decision, "deny", path);
  }
});

test("sigue la orden y la entrega entra: ya no hay nada que recordarle", async (t) => {
  const { root, claim, delegationId } = await ronda(t, "entrega");
  const path = await escribir(root, "helper");
  await escrita(root, unitDeliveryPath(UNIT, "response", 1));
  assert.ok(await pendingDelivery({ project: root, agentId: HOST }));
  await recordDeveloperRound({ project: root, id: UNIT, agentId: "dev-a", claimId: claim.claim_id, delegationId,
    response: { summary: "Añade el helper de rutas", files_changed: [path], assumptions: [], direct_tests: [{ command: "node --version", exit_code: 0, stdout: "v24", stderr: "" }] } });
  assert.equal(await pendingDelivery({ project: root, agentId: HOST }), null);
  assert.equal(await termina(root), null);
});

test("termina como hoy sin respuesta, con una que dejó otro, en otra ronda, sin delegación o si no es suya", async (t) => {
  const { root, delegationId } = await ronda(t, "nada");
  const mine = { project: root, agentId: HOST };
  assert.equal(await pendingDelivery(mine), null, "sin escribir");
  await escrita(root, unitDeliveryPath(UNIT, "response", 2));
  await escrita(root, unitDeliveryPath(UNIT, "diagnosis", 1));
  assert.equal(await pendingDelivery(mine), null, "ni otra ronda ni otro fichero");
  await escrita(root, unitDeliveryPath(UNIT, "response", 1), { at: new Date(Date.now() - 3_600_000) });
  assert.equal(await pendingDelivery(mine), null, "la dejó quien tuvo la ronda antes");
  await escrita(root, unitDeliveryPath(UNIT, "response", 1));
  assert.ok(await pendingDelivery(mine));
  assert.equal(await pendingDelivery({ project: root, agentId: "otro" }), null);
  assert.equal(await pendingDelivery({ project: root }), null);
  await rm(join(root, ".Nilo", "runtime", "agents", "delegations", `${delegationId}.json`));
  assert.equal(await pendingDelivery(mine), null, "la CLI rechazaría su entrega");
  assert.equal(await termina(root), null);
  assert.equal(await claimVivo(root), null, "y su claim se suelta");
});

test("quien juzga un bloque y quien diagnostica también reciben su orden", async (t) => {
  const { root, claim, delegationId } = await ronda(t, "bloque");
  const path = await escribir(root, "helper");
  await recordDeveloperRound({ project: root, id: UNIT, agentId: "dev-a", claimId: claim.claim_id, delegationId,
    response: { summary: "Añade el helper de rutas", files_changed: [path], assumptions: [], direct_tests: [{ command: "node --version", exit_code: 0, stdout: "v24", stderr: "" }] } });
  const { ref } = await blockOf(root, UNIT);
  const taken = await claimBlock({ project: root, block: ref, owner: "juez", role: "auditor", ttlSeconds: 900 });
  await delegar(root, "juez", "auditor", UNIT, { block: ref, units: taken.work_item_ids });
  assert.equal(await pendingDelivery({ project: root, owner: "juez" }), null);
  await escrita(root, blockDeliveryPath(ref, "check-results"));
  const pending = await pendingDelivery({ project: root, owner: "juez" });
  assert.equal(pending.of, ref);
  assert.match(pending.command, /^nilo code:block:audit --block \S+ --agent-id juez --claim-id \S+ --delegation-id \S+ --check-results \S+check-results\.json$/);
});

test("el debugger de una unit recibe la suya, con los resultados que admite", async (t) => {
  const { root, claim } = await ronda(t, "debugger");
  await openDebuggingTask({ project: root, id: UNIT, claimId: claim.claim_id, reason: "La suite falla y no se ve la causa en el helper" });
  await claimWorkItem({ project: root, id: UNIT, owner: "dbg-a", role: "debugger", ttlSeconds: 900 });
  await delegar(root, "dbg-a", "debugger");
  await escrita(root, unitDeliveryPath(UNIT, "diagnosis", 1));
  const pending = await pendingDelivery({ project: root, owner: "dbg-a" });
  assert.match(pending.command, /^nilo code:run:debug --id \S+ --agent-id dbg-a .* --diagnosis \S+diagnosis-r1\.json --outcome DEVELOPING/);
});

for (const provider of ["claude", "codex"]) {
  test(`un run de rol en ${provider} que acaba sin entregar se reanuda una vez, en su sesión, con el mismo mensaje`, async (t) => {
    const { root, parent } = await ronda(t, `run-${provider}`);
    const clis = await fakeClis(parent, [provider]);
    const start = async (runId, delivered) => {
      await writeExternalRun(root, { schema_version: "1.0.0", run_id: runId, session_id: "S", initiative_id: "fixture", work_item_id: UNIT, provider, access: "role",
        confinement: "nilo-hooks", role_run: { delegation_id: "D", role: "developer", agent_id: "dev-a" }, profile: { name: "equilibrado", model: "modelo-x", effort: null },
        out: `.Nilo/runtime/external-runs/${runId}/out`, provider_session: "0199aaaa-1111-7222-8333-444455556666", cwd: ".", timeout_minutes: 5, task: "la tarea",
        command: provider === "claude" ? ["claude", "-p", "--output-format", "json", "--session-id", "0199aaaa-1111-7222-8333-444455556666"] : ["codex", "exec", "--json", "-"],
        status: "RUNNING", started_at: new Date().toISOString(), runner: null, heartbeat_at: new Date().toISOString() });
      if (!delivered) await escrita(root, unitDeliveryPath(UNIT, "response", 1));
      const closed = await superviseExternalRun({ project: root, runId, env: clis.env });
      const [usage] = (await readUsage(root, { source: "external-run" })).filter((entry) => entry.run_id === runId);
      return { closed, usage, call: JSON.parse(await readFile(clis.log(provider), "utf8")) };
    };
    const once = await start("ext-uno-abcdef", true);
    assert.equal(once.call.stdin, "la tarea", "sin nada escrito, termina como hoy");
    assert.equal(once.closed.delivery_reminded, undefined);

    // El run anterior soltó el claim al terminar: quien sigue toma la ronda y esta vez deja su respuesta.
    await claimWorkItem({ project: root, id: UNIT, owner: "dev-a", role: "developer", ttlSeconds: 900 });
    await delegar(root, "dev-a", "developer");
    const twice = await start("ext-dos-abcdef", false);
    assert.match(twice.call.stdin, /^Nilo: aún no has terminado[\s\S]*nilo code:run:develop --id/);
    assert.ok(twice.call.args.includes("0199aaaa-1111-7222-8333-444455556666") && twice.call.args.some((arg) => /resume/.test(arg)), twice.call.args.join(" "));
    assert.ok(twice.call.args.includes("modelo-x"), "con el mismo modelo");
    assert.equal(twice.call.role_agent, "dev-a");
    assert.deepEqual([twice.closed.status, (await readExternalRun(root, "ext-dos-abcdef")).delivery_reminded], ["COMPLETED", true]);
    assert.equal(twice.usage.turns, 2 * once.usage.turns, "su consumo es el de las dos partes");
    assert.equal(twice.usage.tokens.output, 2 * once.usage.tokens.output);
    assert.equal(await claimVivo(root), null, "y al terminar suelta su claim, haya entregado o no");
  });
}

test("sumar dos partes de una ejecución no pierde la que sí se midió", () => {
  const measured = { tokens: { input: 1, output: 2, cache_read: 0, cache_write: 0, reasoning: 0 }, model: "a", models: null, cost_usd: 0.5, duration_ms: 10, turns: 1 };
  const none = { tokens: null, unmeasured: "no trajo su uso" };
  assert.deepEqual([joinUsage(measured, none), joinUsage(none, measured), joinUsage(none, none)], [measured, measured, none]);
  assert.deepEqual(joinUsage(measured, measured).tokens, { input: 2, output: 4, cache_read: 0, cache_write: 0, reasoning: 0 });
  assert.equal(joinUsage(measured, measured).cost_usd, 1);
});
