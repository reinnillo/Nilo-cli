import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createDelegation } from "#agents/agents";
import { syncAgentIntegration } from "#agents/hooks";
import { confirmDelegationLaunch, launchHook, listDelegations, markHolderDelegationsEnded, settleDelegation } from "#agents/delegation-store";
import { bindClaim, claimBlock, claimWorkItem, releaseAgentClaims } from "#work/claims";
import { escalateCodeRun, findCodeRun, openDebuggingTask, readCodeRun, recordDeveloperRound } from "#execution/code-run";
import { debugOutcomes } from "#execution/code-run-status";
import { blockOf } from "#work/blocks";
import { withLock } from "#core/lock";
import { harnessPaths } from "#core/paths";
import { readStages } from "#runtime/timing-ledger";
import { nextAction } from "#work/next";
import { recordDecision } from "#work/role-decision";
import { CODE_UNIT, UNIT, auditar, ejecutar, entregar, escribir, proyecto, reclamar } from "./support/code-cycle.mjs";
import { startAgentSession } from "./support/simulated-delegation.mjs";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

/**
 * Lanzar una unit es un comando y la llamada al agente (VF3, 1.7.0): delegarla
 * abre su ciclo, el hook del host anota el arranque por el `delegation_id` del
 * prompt y lo que termina el encargo cierra la delegación. Hasta 1.6.1 cada uno
 * de esos registros era un comando que la sesión tenía que recordar.
 */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-delegation-launch-${process.pid}`);

async function escenario(t, name) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-delegation-launch-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, name);
  await syncAgentIntegration({ project: root, apply: true });
  const session = await startAgentSession({ project: root, provider: "claude", sessionId: `sesion-${name}` });
  return { root, sessionId: session.session_id };
}

const delegarUnit = (root, sessionId, id = UNIT, extra = {}) => createDelegation({ project: root, sessionId, id, role: "developer", agentId: `dev-${id.toLowerCase()}`,
  objective: "Implementar la unit con su contrato", ...extra });
/** Lo que el host entrega al hook tras lanzar: la forma observada en Claude Code 2.1.355. */
const lanzado = (delegation, agentId, extra = {}) => ({ hook_event_name: "PostToolUse", tool_name: "Agent", session_id: delegation.session_id,
  tool_input: { description: "Trabajar developer", prompt: delegation.launch_prompt, subagent_type: "nilo-developer" },
  tool_response: { isAsync: true, status: "async_launched", agentId, prompt: delegation.launch_prompt }, ...extra });
const guardada = async (root, id) => (await listDelegations(root)).find((entry) => entry.delegation_id === id);

test("VF3: next da una sola orden para una unit lista, y delegarla abre su ciclo", async (t) => {
  const { root, sessionId } = await escenario(t, "orden");
  const paso = (await nextAction({ project: root, sessionId })).next;
  assert.match(paso.command, new RegExp(`^nilo delegation:add --session-id ${sessionId} --id ${UNIT} --role developer `));
  assert.equal(await findCodeRun(root, UNIT), null, "consultar no abre nada");

  const delegation = await delegarUnit(root, sessionId);
  const run = await readCodeRun(root, UNIT);
  assert.equal(run.state, "DEVELOPING");
  assert.equal(delegation.code_run, run.run_id);
  assert.match(delegation.launch_prompt, /response-r1\.json/, "entrega en la ronda del ciclo que se acaba de abrir");
  // Con el ciclo ya abierto, a mano o por otra delegación, se usa el que hay.
  await launchHook({ project: root, input: lanzado(delegation, "a1") });
  const otra = await delegarUnit(root, sessionId);
  assert.equal(otra.code_run, undefined);
  assert.equal((await readCodeRun(root, UNIT)).run_id, run.run_id);
});

test("VF3: una delegación que se rechaza no deja un ciclo abierto", async (t) => {
  const { root } = await escenario(t, "rechazo");
  const muda = await startAgentSession({ project: root, provider: "claude", sessionId: "sesion-muda", withoutSubagents: true });
  await assert.rejects(() => delegarUnit(root, muda.session_id), /DELEGATION-BLOCKED/);
  assert.equal(await findCodeRun(root, UNIT), null);
  assert.deepEqual(await listDelegations(root), []);
});

test("EN4: con el registro de tiempos ocupado se delega, se reclama y se entrega igual", async (t) => {
  const { root, sessionId } = await escenario(t, "ocupado");
  const delegation = await withLock(harnessPaths(root).locks, "timing-ledger", async () => {
    const preparada = await delegarUnit(root, sessionId);
    await launchHook({ project: root, input: lanzado(preparada, "a1") });
    await claimWorkItem({ project: root, id: UNIT, owner: preparada.agent_id, role: "developer" });
    assert.equal((await nextAction({ project: root, sessionId })).in_flight.length, 1);
    return preparada;
  });
  assert.equal((await guardada(root, delegation.delegation_id)).status, "DISPATCHED");
  const medidas = (await readStages(root)).map((stage) => stage.source);
  assert.ok(medidas.includes("delegation") && medidas.includes("claim"), `ninguna medida se perdió: ${medidas}`);
});

test("EN4: una preparada que venció sin lanzarse no impide otra; una vigente sí", async (t) => {
  const { root, sessionId } = await escenario(t, "vencida");
  const primera = await delegarUnit(root, sessionId);
  await assert.rejects(delegarUnit(root, sessionId, UNIT, { agentId: "dev-otra" }), /DELEGATION-PREPARED/);
  const path = join(harnessPaths(root).runtime, "agents", "delegations", `${primera.delegation_id}.json`);
  await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, "utf8")), prepared_at: new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString() }));
  const segunda = await delegarUnit(root, sessionId, UNIT, { agentId: "dev-otra" });
  assert.equal(segunda.status, "PREPARED");
  const vencida = await guardada(root, primera.delegation_id);
  assert.equal(vencida.status, "FAILED");
  assert.match(vencida.evidence.join(" "), new RegExp(segunda.delegation_id));
});

test("VF3: dos agentes lanzados a la vez quedan cada uno con su delegación, llegue antes el que llegue", async (t) => {
  const { root, sessionId } = await escenario(t, "dos");
  await addAuthorizedWorkItem({ project: root, id: "UNIT-DOS", goal: "La otra unit que se lanza a la vez", kind: "code", risk: "medium",
    readSet: ["lib/**"], writeSet: ["lib/**"], acceptance: ["La suite termina en verde"], tests: ["node --test test/dos.test.mjs"], assignedRole: "developer",
    codeUnit: { ...CODE_UNIT, id: "UNIT-DOS", scope: { ...CODE_UNIT.scope, read_paths: ["lib/**"], write_paths: ["lib/**"] },
      acceptance: { ...CODE_UNIT.acceptance, test_command: "node --test test/dos.test.mjs" } } });
  const primera = await delegarUnit(root, sessionId);
  const segunda = await delegarUnit(root, sessionId, "UNIT-DOS");
  await Promise.all([launchHook({ project: root, input: lanzado(segunda, "agente-b") }), launchHook({ project: root, input: lanzado(primera, "agente-a") })]);
  assert.equal((await guardada(root, primera.delegation_id)).runtime_agent_id, "agente-a");
  const dos = await guardada(root, segunda.delegation_id);
  assert.equal(dos.runtime_agent_id, "agente-b");
  assert.equal(dos.status, "DISPATCHED");
  assert.equal(dos.launch_evidence.source, "host_hook");
  // El comando de siempre, después del hook, no choca ni la cambia.
  const aMano = await confirmDelegationLaunch({ project: root, sessionId, delegationId: segunda.delegation_id, runtimeAgentId: "agente-b" });
  assert.equal(aMano.launch_evidence.source, "host_hook");
  await assert.rejects(() => confirmDelegationLaunch({ project: root, sessionId, delegationId: segunda.delegation_id, runtimeAgentId: "agente-c" }), /ya consta lanzada con agente-b/);
});

test("VF3: lo que no es el lanzamiento de una delegación de la sesión no registra nada", async (t) => {
  const { root, sessionId } = await escenario(t, "ajeno");
  const delegation = await delegarUnit(root, sessionId);
  const entradas = {
    "otro prompt": lanzado(delegation, "x", { tool_input: { prompt: "Eres el developer de la unit UNIT-DONE. Hazla." } }),
    "otra sesión": lanzado(delegation, "x", { session_id: "otra-sesion" }),
    "otra herramienta": lanzado(delegation, "x", { tool_name: "Bash" }),
    "un host que no da el id": lanzado(delegation, "x", { tool_response: "lanzado" }),
    "sin entrada": {},
  };
  for (const [caso, input] of Object.entries(entradas)) {
    assert.deepEqual(await launchHook({ project: root, input }), { confirmed: null }, caso);
    assert.equal((await guardada(root, delegation.delegation_id)).status, "PREPARED", caso);
  }
  // Sin hook, el paso lo dice y el comando de siempre la confirma.
  assert.match((await nextAction({ project: root, sessionId })).next.why, /delegation:started/);
  await confirmDelegationLaunch({ project: root, sessionId, delegationId: delegation.delegation_id, runtimeAgentId: "a-mano" });
  assert.equal((await guardada(root, delegation.delegation_id)).launch_evidence.source, "caller_report");
});

test("VF3: quien releva a un agente parado consta sin otra delegación, y uno que volvió ya terminado consta parado", async (t) => {
  const { root, sessionId } = await escenario(t, "relevo");
  const delegation = await delegarUnit(root, sessionId);
  await launchHook({ project: root, input: lanzado(delegation, "primero", { tool_response: { status: "completed", agentId: "primero" } }) });
  const parada = await guardada(root, delegation.delegation_id);
  assert.equal(parada.status, "DISPATCHED");
  assert.ok(parada.agent_ended_at, "en primer plano vuelve cuando el agente ya terminó");
  await launchHook({ project: root, input: lanzado(delegation, "segundo") });
  const relevada = await guardada(root, delegation.delegation_id);
  assert.equal(relevada.runtime_agent_id, "segundo");
  assert.equal(relevada.agent_ended_at, undefined);
  assert.equal(relevada.dispatched_at, parada.dispatched_at, "la espera del primer lanzamiento no se vuelve a contar");
  await markHolderDelegationsEnded(root, { agentIds: ["segundo"] });
  assert.ok((await guardada(root, delegation.delegation_id)).agent_ended_at);
});

test("VF3: el hook instalado anota el arranque antes de recalcular el estado", async (t) => {
  const { root, sessionId } = await escenario(t, "hook");
  const delegation = await delegarUnit(root, sessionId);
  const salida = await new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [join(root, ".Nilo", "hooks", "claude-context-hook.mjs")], { cwd: root },
      (error, stdout) => (error ? reject(error) : resolve(JSON.parse(stdout))));
    child.stdin.end(JSON.stringify({ cwd: root, ...lanzado(delegation, "agente-real") }));
  });
  assert.equal((await guardada(root, delegation.delegation_id)).runtime_agent_id, "agente-real");
  assert.doesNotMatch(salida.hookSpecificOutput.additionalContext, /Resolver la delegación preparada/);
});

test("VF3: un ciclo que termina sin arreglo cierra su delegación, y con la decisión basta otra para abrir el siguiente", async (t) => {
  const { root, sessionId } = await escenario(t, "ciclo");
  const delegation = await delegarUnit(root, sessionId);
  await launchHook({ project: root, input: lanzado(delegation, "agente-a") });
  const claim = await claimWorkItem({ project: root, id: UNIT, owner: delegation.agent_id, role: "developer", ttlSeconds: 900 });
  await escalateCodeRun({ project: root, id: UNIT, agentId: delegation.agent_id, claimId: claim.claim_id, delegationId: delegation.delegation_id,
    reason: "El contrato pide algo que la reserva no permite tocar" });
  const cerrada = await guardada(root, delegation.delegation_id);
  assert.equal(cerrada.status, "BLOCKED");
  assert.match(cerrada.evidence[0], /^code:run .* FAILED \(escalate-planner\)$/);
  // Sin decidirlo, delegar no repite el mismo ciclo; con la decisión, la orden es una y abre otro.
  const primero = await readCodeRun(root, UNIT);
  await recordDecision({ project: root, id: UNIT, sessionId, decision: "Se mantiene el contrato: la reserva ya cubre lo que falta" });
  const paso = (await nextAction({ project: root, sessionId })).next;
  assert.match(paso.command, /^nilo delegation:add /);
  const segunda = await delegarUnit(root, sessionId);
  const run = await readCodeRun(root, UNIT);
  assert.notEqual(run.run_id, primero.run_id);
  assert.equal(segunda.code_run, run.run_id);
});

test("VF3: el FAIL de un auditor y el diagnóstico de un debugger cierran su encargo; el de quien implementa sigue abierto", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-delegation-launch-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "veredictos", { risk: "high" });
  await entregar(root);
  await auditar(root, { result: "FAIL" });
  const de = async (role) => (await listDelegations(root)).filter((entry) => entry.to_role === role).map((entry) => entry.status);
  assert.deepEqual(await de("auditor"), ["COMPLETED"]);
  assert.deepEqual(await de("developer"), ["DISPATCHED"], "el FAIL se la devuelve");

  await openDebuggingTask({ project: root, id: UNIT, reason: "El developer se traba con el helper" });
  await reclamar(root, "debugger");
  await ejecutar(root, `nilo code:run:debug --id ${UNIT} --outcome ${debugOutcomes(await readCodeRun(root, UNIT))[0]}`);
  assert.deepEqual(await de("debugger"), ["COMPLETED"]);
});

/** El agente toma su unit y entrega, sin que la sesión anote nada: lo que hace con las órdenes de su encargo. */
async function trabaja(root, delegation, agentId) {
  const claim = await claimWorkItem({ project: root, id: UNIT, owner: delegation.agent_id, role: "developer", ttlSeconds: 900 });
  if (agentId) await bindClaim({ project: root, claimId: claim.claim_id, agentId });
  const path = await escribir(root, "entrega");
  return recordDeveloperRound({ project: root, id: UNIT, agentId: delegation.agent_id, claimId: claim.claim_id, delegationId: delegation.delegation_id,
    response: { summary: `Implementado el helper en ${path}`, files_changed: [path], assumptions: [], direct_tests: [{ command: "node --version", exit_code: 0, stdout: "v", stderr: "" }] } });
}

for (const [caso, agente, vuelta] of [["en primer plano", "a-1", { status: "completed", agentId: "a-1" }], ["en segundo plano", "a-1", { status: "async_launched", agentId: "a-1" }], ["en un host sin hooks", null, null]]) {
  test(`DG1: lanzado ${caso}, entrega desde que toma su unit; el hook que llega después no cambia nada`, async (t) => {
    const { root, sessionId } = await escenario(t, "arranque");
    const delegation = await delegarUnit(root, sessionId);
    assert.equal((await trabaja(root, delegation, agente)).state, "AUDITING");
    const confirmada = await guardada(root, delegation.delegation_id);
    assert.deepEqual([confirmada.status, confirmada.launch_evidence.source, confirmada.runtime_agent_id ?? null], ["DISPATCHED", "claim", agente]);
    if (!agente) return;
    await releaseAgentClaims({ project: root, agentId: agente });
    const parada = await guardada(root, delegation.delegation_id);
    assert.ok(parada.agent_ended_at, "su final queda anotado");
    if (vuelta.status === "completed") {
      await launchHook({ project: root, input: lanzado(delegation, agente, { tool_response: vuelta }) });
      assert.deepEqual(await guardada(root, delegation.delegation_id), parada, "la vuelta de la herramienta deja lo mismo");
    }
  });
}

test("DG1: un mensaje a un agente que ya existe confirma su encargo nuevo y sustituye al anterior", async (t) => {
  const { root, sessionId } = await escenario(t, "mensaje");
  const primera = await delegarUnit(root, sessionId);
  await launchHook({ project: root, input: lanzado(primera, "a-1") });
  const segunda = await delegarUnit(root, sessionId);
  assert.equal(segunda.status, "PREPARED");
  assert.equal((await trabaja(root, segunda, "a-1")).state, "AUDITING");
  assert.equal((await guardada(root, segunda.delegation_id)).status, "DISPATCHED");
  const sustituida = await guardada(root, primera.delegation_id);
  assert.equal(sustituida.status, "COMPLETED");
  assert.match(sustituida.evidence[0], new RegExp(segunda.delegation_id));
  await assert.rejects(() => confirmDelegationLaunch({ project: root, sessionId, delegationId: primera.delegation_id, runtimeAgentId: "a-9" }),
    new RegExp(`terminó COMPLETED .*nilo delegation:add --session-id ${sessionId} --id ${UNIT} --role developer`));
});

test("DG1: el claim de otro agente no confirma el encargo, y la negativa dice su estado y la orden", async (t) => {
  const { root, sessionId } = await escenario(t, "ajeno-claim");
  const delegation = await delegarUnit(root, sessionId);
  const claim = await claimWorkItem({ project: root, id: UNIT, owner: "otro-agente", role: "developer", ttlSeconds: 900 });
  await bindClaim({ project: root, claimId: claim.claim_id, agentId: "a-9" });
  assert.equal((await guardada(root, delegation.delegation_id)).status, "PREPARED");
  const entrega = (delegationId) => recordDeveloperRound({ project: root, id: UNIT, agentId: "otro-agente", claimId: claim.claim_id, delegationId,
    response: { summary: "Entrega de otro agente", files_changed: [], assumptions: [], direct_tests: [] } });
  await assert.rejects(() => entrega(delegation.delegation_id), (error) => /CODE-RUN-ACTOR-DELEGATION-INACTIVE/.test(error.message)
    && error.message.includes(`nilo delegation:started --session-id ${sessionId} --delegation-id ${delegation.delegation_id}`));
  await assert.rejects(() => entrega("no-existe"), /CODE-RUN-ACTOR-DELEGATION-INACTIVE: no hay ninguna delegación no-existe: .*nilo delegation:add/);
});

test("DG1: el auditor de un bloque confirma la suya al tomarlo, y si ya juzgó, la vuelta de la herramienta no falla", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-delegation-launch-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "bloque", { risk: "high" });
  await syncAgentIntegration({ project: root, apply: true });
  const { session_id: sessionId } = await startAgentSession({ project: root, provider: "claude", sessionId: "sesion-bloque" });
  await entregar(root);
  const block = (await blockOf(root, UNIT)).ref;
  const delegation = await createDelegation({ project: root, sessionId, block, role: "auditor", agentId: "aud-1", objective: "Juzgar lo entregado del bloque" });
  const claim = await claimBlock({ project: root, block, owner: "aud-1", role: "auditor", ttlSeconds: 900 });
  await bindClaim({ project: root, claimId: claim.claim_id, agentId: "a-aud" });
  const confirmada = await guardada(root, delegation.delegation_id);
  assert.deepEqual([confirmada.status, confirmada.runtime_agent_id], ["DISPATCHED", "a-aud"]);
  await settleDelegation(root, delegation.delegation_id);
  await launchHook({ project: root, input: lanzado(delegation, "a-aud", { tool_response: { status: "completed", agentId: "a-aud" } }) });
  assert.equal((await guardada(root, delegation.delegation_id)).status, "COMPLETED");
});
