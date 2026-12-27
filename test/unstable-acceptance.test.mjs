import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDelegation } from "#agents/agents";
import { listDelegations, settleDelegation } from "#agents/delegation-store";
import { acceptBlock } from "#execution/block-audit";
import { developerBrief, readCodeRun, recordDeveloperRound } from "#execution/code-run";
import { MAX_STABILIZATIONS } from "#execution/code-run-status";
import { blockOf } from "#work/blocks";
import { blockAuditState } from "#work/block-state";
import { claimBlock, claimWorkItem } from "#work/claims";
import { getWorkItem } from "#work/work-items";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";
import { UNIT, ejecuta, entregar, escribir, proyecto } from "./support/code-cycle.mjs";
import { startAgentSession } from "./support/simulated-delegation.mjs";

/**
 * Una prueba que unas veces pasa y otras no (IE1, 1.8.2): el veredicto INESTABLE
 * nombraba un trabajo y nadie tenía permiso para hacerlo. Vuelve al rol de la
 * unit, sin gastar intento y un número de veces que no crece.
 */
process.env.NILO_HOME = join(tmpdir(), `nilo-home-unstable-${process.pid}`);

async function caso(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-unstable-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "inestable");
  const sessionId = "session-inestable";
  await startAgentSession({ project: root, sessionId, provider: "claude", role: "orchestrator", purpose: "work" });
  await entregar(root);
  return { root, sessionId, block: (await blockOf(root, UNIT)).ref };
}

/** La aceptación falla una vez y pasa la siguiente, con el mismo candidato. */
async function inestable({ root, sessionId, block }) {
  let calls = 0;
  const result = await acceptBlock({ project: root, block, sessionId, runCommand: async ({ against } = {}) => {
    calls += against === "base" ? 0 : 1;
    return { exit_code: against === "base" || calls > 1 ? 0 : 1, stdout: "", stderr: calls > 1 ? "" : "llegó tarde el temporizador" };
  } });
  assert.equal(result.verdict, "BLOCKED");
}

/** Su agente la reclama, la corrige y la entrega. */
async function corregir({ root }, delegation, agentId, reclamada = async () => {}) {
  const claim = await claimWorkItem({ project: root, id: UNIT, owner: agentId, role: "developer" });
  await reclamada();
  const path = await escribir(root, "estable");
  await recordDeveloperRound({ project: root, id: UNIT, agentId, claimId: claim.claim_id, delegationId: delegation.delegation_id,
    response: { summary: `La prueba ya no depende del reloj (${path})`, files_changed: [path], assumptions: [],
      direct_tests: [{ command: "node --version", exit_code: 0, stdout: "v", stderr: "" }] } });
}

/** La sesión cierra el encargo de quien entregó, como cuando su agente ya no existe. */
async function sinAgente(root) {
  for (const entry of await listDelegations(root)) if (entry.status === "DISPATCHED") await settleDelegation(root, entry.delegation_id);
}
const paso = async ({ root, sessionId }) => (await nextAction({ project: root, sessionId })).next;
const texto = async (root) => JSON.stringify(await developerBrief({ project: root, id: UNIT }));

test("IE1: el mismo agente la reclama, la corrige y se juzga sin gastar intento", async (t) => {
  const data = await caso(t);
  await inestable(data);
  const step = await paso(data);
  assert.equal(step.command, `nilo claim --id ${UNIT} --owner dev-a --role developer`);
  assert.match(step.why, /exit 1, exit 0/);
  assert.match(step.why, /nilo code:block:accept --block/, "repetir, si era el entorno, sigue siendo una salida");

  const antes = await readCodeRun(data.root, UNIT);
  const [abierta] = (await listDelegations(data.root)).filter((entry) => entry.status === "DISPATCHED");
  await corregir(data, abierta, "dev-a", async () => {
    const abierto = await readCodeRun(data.root, UNIT);
    assert.equal(abierto.state, "DEVELOPING");
    assert.equal((await getWorkItem(data.root, UNIT)).item.status, "IN_PROGRESS");
    assert.equal(abierto.max_rounds - abierto.round, antes.max_rounds - antes.round, "le quedan los mismos intentos");
    assert.match(await texto(data.root), /resultados distintos: exit 1, exit 0/);
    assert.match(await texto(data.root), /llegó tarde el temporizador/);
  });
  assert.equal((await blockAuditState(data.root, data.block)).instability, undefined, "lo que se vuelve a entregar ya no es lo inestable");
  assert.match((await paso(data)).command, /code:block:accept/);
  assert.equal((await acceptBlock({ project: data.root, block: data.block, sessionId: data.sessionId, runCommand: ejecuta() })).verdict, "PASS");
  assert.equal((await getWorkItem(data.root, UNIT)).item.status, "DONE");
});

test("IE1: si quien entregó ya no está, next la delega, y su encargo nombra la ronda que va a abrir", async (t) => {
  const data = await caso(t);
  await inestable(data);
  await sinAgente(data.root);
  assert.match((await paso(data)).command, new RegExp(`^nilo delegation:add --session-id ${data.sessionId} --id ${UNIT} --role developer `));
  const delegation = await createDelegation({ project: data.root, sessionId: data.sessionId, id: UNIT, role: "developer", agentId: "dev-b",
    objective: "Estabilizar la prueba que cambia de resultado" });
  assert.equal((await readCodeRun(data.root, UNIT)).state, "AUDITING", "la devuelve quien la reclama, no el encargo");
  await corregir(data, delegation, "dev-b", async () => {
    assert.match(delegation.launch_prompt, new RegExp(`response-r${(await readCodeRun(data.root, UNIT)).round}\\.json`));
  });
  assert.equal((await readCodeRun(data.root, UNIT)).state, "AUDITING");
});

test("IE1: otro rol no la abre, y su rechazo nombra el paso y quién lo da", async (t) => {
  const data = await caso(t);
  await inestable(data);
  for (const role of ["ui-ux", "debugger"]) {
    await assert.rejects(claimWorkItem({ project: data.root, id: UNIT, owner: "suelto", role }), (error) => {
      assert.doesNotMatch(error.message, /no está en ningún bloque/);
      assert.match(error.message, /lo continúa el developer: .*nilo claim --id .* --role developer/);
      return true;
    });
  }
  assert.equal((await readCodeRun(data.root, UNIT)).state, "AUDITING");
});

test("IE1: una entrega que sólo espera su juicio no vuelve a desarrollo, y el rechazo dice su bloque", async (t) => {
  const data = await caso(t);
  await assert.rejects(claimWorkItem({ project: data.root, id: UNIT, owner: "suelto", role: "developer" }), (error) => {
    assert.doesNotMatch(error.message, /no está en ningún bloque/);
    assert.match(error.message, new RegExp(`nilo code:block:show --block ${data.block}`));
    return true;
  });
});

test("IE1: mientras alguien la juzga no se le quita", async (t) => {
  const data = await caso(t);
  await inestable(data);
  await claimBlock({ project: data.root, block: data.block, owner: data.sessionId, role: "orchestrator" });
  await assert.rejects(claimWorkItem({ project: data.root, id: UNIT, owner: "dev-a", role: "developer" }), /claim/);
  assert.equal((await readCodeRun(data.root, UNIT)).state, "AUDITING");
});

test("IE1: al llegar al tope decide la sesión, y no se devuelve otra vez", async (t) => {
  const data = await caso(t);
  await inestable(data);
  const [abierta] = (await listDelegations(data.root)).filter((entry) => entry.status === "DISPATCHED");
  for (let vuelta = 0; vuelta < MAX_STABILIZATIONS; vuelta += 1) {
    await corregir(data, abierta, "dev-a");
    await inestable(data);
  }
  const antes = await readCodeRun(data.root, UNIT);
  await assert.rejects(claimWorkItem({ project: data.root, id: UNIT, owner: "dev-a", role: "developer" }), /code:run:debug:open/);
  assert.deepEqual(await readCodeRun(data.root, UNIT), antes);
  const step = await paso(data);
  assert.match(step.command, /code:run:debug:open/);
  assert.match(step.why, /nilo work:update/);
  assert.equal((await acceptBlock({ project: data.root, block: data.block, sessionId: data.sessionId, runCommand: ejecuta() })).verdict, "PASS", "repetir sigue valiendo");
});
