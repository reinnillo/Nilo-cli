import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withLock } from "#core/lock";
import { harnessPaths } from "#core/paths";
import { launchBlockRun, superviseBlockRun } from "#execution/block-run";
import { readUnitCodeRun } from "#work/candidate";
import { bindClaim, claimBlock, claimWorkItem, listClaims, releaseAgentClaims, releaseClaim, resumeIdleAgent } from "#work/claims";
import { blockRunClosing, closingDue, noteClosing, openClosings, updateClosing } from "#work/closings";
import { withControl } from "#work/control";
import { blockOf } from "#work/blocks";
import { getWorkItem } from "#work/work-items";
import { applyNextEffects, nextDecision } from "#work/next";
import { ACTORS, PASS_CHECK, UNIT, delegar, ejecuta, entregar, proyecto } from "./support/code-cycle.mjs";
import "./support/without-agents.mjs";

/**
 * CA1 (1.8.5): el fin de un agente o de una revisión que encuentra a Nilo ocupado queda apuntado, y lo termina quien toma
 * `control` después. Hasta 1.8.4 se perdía: la tarea seguía tomada y lo siguiente no se lanzaba.
 */
async function caso(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-closings-"));
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return proyecto(parent, "cierres", { risk: "low" });
}

const status = async (root) => (await getWorkItem(root, UNIT)).item.status;
const taken = async (root) => (await listClaims(root)).map((claim) => claim.claim_id);
async function working(root, agentId = "ag-1") {
  const claim = await claimWorkItem({ project: root, id: UNIT, owner: "dev-a", role: "developer", ttlSeconds: 900 });
  await bindClaim({ project: root, claimId: claim.claim_id, agentId });
  return claim;
}
/** Otro proceso de los de antes, que tiene `control` y no sabe de cierres, mientras corre `during`. */
const busy = (root, during) => withLock(harnessPaths(root).locks, "control", during, { staleMs: 60_000 });

test("con Nilo ocupado, el agente que termina no falla y su tarea queda libre en cuanto alguien toma el candado", async (t) => {
  const root = await caso(t);
  const claim = await working(root);
  assert.equal(await status(root), "IN_PROGRESS");
  const stopped = await busy(root, () => releaseAgentClaims({ project: root, agentId: "ag-1" }));
  assert.deepEqual(stopped, { agent_id: "ag-1", released: [] });
  assert.deepEqual(await taken(root), [claim.claim_id], "aún no se pudo");
  assert.equal((await openClosings(root)).length, 1);
  let seen = null;
  await withControl(root, async () => { seen = [await status(root), await taken(root)]; });
  assert.deepEqual(seen, ["READY", []], "quien toma el candado ya la encuentra libre");
  assert.deepEqual(await openClosings(root), []);
  const recovered = (await readdir(harnessPaths(root).recovery)).filter((name) => name.endsWith("-released.json"));
  await withControl(root, () => {});
  assert.deepEqual((await readdir(harnessPaths(root).recovery)).filter((name) => name.endsWith("-released.json")), recovered, "nada se hace dos veces");
});

test("quien tenía el candado termina, al soltarlo, el cierre que no pudo entrar", async (t) => {
  const root = await caso(t);
  await working(root);
  await withControl(root, async () => { assert.deepEqual((await releaseAgentClaims({ project: root, agentId: "ag-1" })).released, []); });
  assert.deepEqual([await status(root), await taken(root), await openClosings(root)], ["READY", [], []]);
});

test("el fin de una fase también queda apuntado; quien suelta a mano recibe el error, que repite", async (t) => {
  const root = await caso(t);
  const claim = await working(root);
  const own = { project: root, id: UNIT, claimId: claim.claim_id, owner: "dev-a" };
  await busy(root, () => assert.rejects(releaseClaim(own), { code: "LOCK-BUSY" }));
  assert.deepEqual(await openClosings(root), []);
  const pending = await busy(root, () => releaseClaim({ ...own, via: "code:run:develop" }));
  assert.deepEqual([pending.released, pending.pending], [false, true]);
  assert.equal((await releaseClaim(own)).already, true, "al pedirlo después ya está hecho");
  assert.deepEqual(await taken(root), []);
});

test("lo pendiente no toca la tarea si ya la tiene otro, ni al agente que volvió a empezar", async (t) => {
  const root = await caso(t);
  const first = await working(root);
  await busy(root, () => releaseAgentClaims({ project: root, agentId: "ag-1" }));
  await resumeIdleAgent(root, "ag-1");
  await withControl(root, () => {});
  assert.deepEqual(await taken(root), [first.claim_id], "sigue siendo suya: paró un momento y siguió");
  await releaseClaim({ project: root, id: UNIT, claimId: first.claim_id, owner: "dev-a" });
  const second = await working(root, "ag-2");
  await noteClosing(root, { release: { claims: [{ id: UNIT, claim_id: first.claim_id, agent_id: "ag-1" }], agent_ids: ["ag-1"], owners: [], via: "subagent-stop" } });
  await withControl(root, () => {});
  assert.deepEqual(await taken(root), [second.claim_id]);
  assert.deepEqual([await status(root), await openClosings(root)], ["IN_PROGRESS", []]);
});

test("un corte después de apartar el claim se termina igual", async (t) => {
  const root = await caso(t);
  const claim = await working(root);
  const paths = harnessPaths(root);
  const [name] = (await readdir(paths.claims)).filter((entry) => entry.endsWith(".json"));
  await noteClosing(root, { release: { claims: [{ id: UNIT, claim_id: claim.claim_id, agent_id: "ag-1" }], agent_ids: ["ag-1"], owners: [], via: "subagent-stop" } });
  // Murió aquí: el claim ya no está y la unit sigue en curso.
  await mkdir(paths.recovery, { recursive: true });
  await rename(join(paths.claims, name), join(paths.recovery, `${Date.now()}-${name.slice(0, -5)}-released.json`));
  assert.equal(await status(root), "IN_PROGRESS");
  await withControl(root, () => {});
  assert.deepEqual([await status(root), await openClosings(root)], ["READY", []]);
});

test("un cierre que falla por otra cosa se dice y no se repite sin fin, y no estorba a quien toma el candado", async (t) => {
  const root = await caso(t);
  await noteClosing(root, { release: { claims: [{ id: UNIT, claim_id: "x", agent_id: null }], agent_ids: ["ag-9"], owners: [], via: "subagent-stop" } });
  const delegations = join(harnessPaths(root).agents, "delegations");
  await rm(delegations, { recursive: true, force: true });
  await writeFile(delegations, "no es una carpeta");
  assert.equal(await withControl(root, () => "lo mío"), "lo mío");
  assert.deepEqual(await openClosings(root), []);
  const folder = join(harnessPaths(root).runtime, "closings");
  const [kept] = await readdir(folder);
  assert.ok(JSON.parse(await readFile(join(folder, kept), "utf8")).error);
});

test("next termina lo apuntado aunque nadie más tome el candado", async (t) => {
  const root = await caso(t);
  await working(root);
  await busy(root, () => releaseAgentClaims({ project: root, agentId: "ag-1" }));
  const { effects } = await nextDecision({ project: root });
  assert.equal(effects.closings, true);
  await applyNextEffects(root, effects);
  assert.deepEqual([await status(root), await taken(root)], ["READY", []]);
});

test("la revisión que se cierra con Nilo ocupado da su veredicto y lo que le falta lo termina otro supervisor, una vez", async (t) => {
  const root = await caso(t);
  await entregar(root);
  const block = (await blockOf(root, UNIT)).ref;
  const { planningSession } = await import("./support/planning.mjs");
  const run = await launchBlockRun({ project: root, kind: "accept", block, sessionId: await planningSession(root), detach: async () => {} });
  const closing = await noteClosing(root, { block_run: run.run_id });
  assert.equal(closingDue(closing), false, "mientras lo hace quien lo apuntó, nadie más");
  assert.equal(closingDue(closing, Date.now() + 10 * 60_000), true, "si murió, otro");
  assert.equal(closingDue({ ...closing, waiting: true }), true, "o si dijo que no pudo");
  assert.equal(closingDue({ ...closing, waiting: true, tries: 3 }), false, "pero no sin fin");
  await rm(join(harnessPaths(root).runtime, "closings", `${closing.closing_id}.json`));

  const closed = await superviseBlockRun({ project: root, runId: run.run_id, runCommand: ejecuta() });
  assert.deepEqual([closed.status, closed.verdict], ["COMPLETED", "PASS"]);
  assert.deepEqual(await openClosings(root), []);
  // Su cierre quedó a medias: el supervisor que arranca de nuevo no vuelve a juzgar.
  await updateClosing(root, { ...closing, waiting: true });
  const again = await superviseBlockRun({ project: root, runId: run.run_id, runCommand: async () => { throw new Error("no se juzga dos veces"); } });
  assert.deepEqual([again.status, again.verdict], ["COMPLETED", "PASS"]);
  assert.equal(await blockRunClosing(root, run.run_id), null);
  assert.equal((await readUnitCodeRun(root, UNIT)).state, "COMPLETED");
  // Y de verdad: quien toma el candado arranca ese supervisor en otro proceso, que lo termina.
  await updateClosing(root, { ...closing, waiting: true });
  await withControl(root, () => {});
  const until = Date.now() + 60_000;
  while (await blockRunClosing(root, run.run_id) && Date.now() < until) await new Promise((done) => { setTimeout(done, 100); });
  assert.equal(await blockRunClosing(root, run.run_id), null);
});

test("con el bloque aún tomado no lanza lo siguiente: deja dicho que falta", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-closings-high-"));
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const root = await proyecto(parent, "cierres", { risk: "high" });
  await entregar(root);
  const block = (await blockOf(root, UNIT)).ref;
  const claim = await claimBlock({ project: root, block, owner: ACTORS.auditor, role: "auditor", ttlSeconds: 900 });
  const delegationId = await delegar(root, ACTORS.auditor, "auditor", UNIT, { block, units: claim.work_item_ids });
  // Los checks no valen: la auditoría se corta con error, y el claim del auditor queda por soltar.
  const run = await launchBlockRun({ project: root, kind: "audit", block, agentId: ACTORS.auditor, claimId: claim.claim_id, delegationId, checkResults: claim.work_item_ids.map((unit) => ({ unit, ...PASS_CHECK })), detach: async () => {} });
  let release;
  const held = new Promise((done) => { release = done; });
  let holder;
  const closed = await superviseBlockRun({ project: root, runId: run.run_id, auditor: async () => { throw new Error("no se lanza nada"); },
    runCommand: async () => { holder ??= busy(root, () => held); throw new Error("la máquina falló"); } });
  assert.equal(closed.status, "FAILED");
  assert.deepEqual(await taken(root), [claim.claim_id]);
  assert.equal((await blockRunClosing(root, run.run_id)).waiting, true);
  release(); await holder;
  const again = await superviseBlockRun({ project: root, runId: run.run_id, auditor: async () => null });
  assert.equal(again.status, "FAILED");
  assert.deepEqual([await taken(root), await openClosings(root)], [[], []]);
});
