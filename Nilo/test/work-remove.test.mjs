import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { harnessPaths } from "#core/paths";
import { getWorkItem, listWorkItems, updateWorkItem } from "#work/work-items";
import { listClaims } from "#work/claims";
import { completeUnitDelegations } from "#agents/delegation-store";
import { blockAuditState } from "#work/block-state";
import { blockOf } from "#work/blocks";
import { buildConsumerStatus } from "#ui/consumer-status";
import { collectMetrics } from "#runtime/metrics";
import { showWorkItem } from "#work/work-show";
import { readCodeRun, startCodeRun } from "#execution/code-run";
import { readInitiativeTree, locateUnitInTree, readArchivedTree } from "#work/unit-placement";
import { createFinding, acceptFindingLimitation } from "#governance/findings";
import { openFollowUps } from "#work/block-record";
import { answerQuestions, pendingQuestions, readHumanGate } from "#work/human-gate";
import { completeDelegation } from "#agents/delegation-store";
import { addAuthorizedWorkItem, declareHumanGateAsPlanner, removeAuthorizedUnit, updateAuthorizedUnit } from "./support/planning.mjs";
import { UNIT, delegar, proyecto, reclamar, soltar } from "./support/code-cycle.mjs";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";

/**
 * `work:remove` (B1, 10.0.0) es la D del CRUD de units: el planner retira una
 * unit sin trabajo entregado. Queda `REMOVED`, fuera del árbol, con su run
 * cerrado y su constancia, y se conserva en el historial; lo entregado no se
 * retira. Lo que no se admite se rechaza sin escribir.
 */

const REASON = "La replanificación del Human-Gate deja la unit sin sentido";

async function fixture(t, name, options = { kind: "general", writeSet: ["docs/**"] }, { sibling = true } = {}) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-work-remove-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, name, options);
  // Una hermana en el mismo bloque: el árbol sigue vivo al retirar la unit.
  const other = sibling ? (await addAuthorizedWorkItem({ project: root, goal: "Unit hermana que sigue en el plan", risk: "low", kind: "general",
    readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["La hermana sigue"], tests: ["node --version"] })).id : null;
  return { root, other };
}

const remove = (root, id = UNIT) => removeAuthorizedUnit({ project: root, id, reason: REASON });

/** Los bytes del almacén de trabajo y del runtime: un rechazo no los cambia. */
async function snapshot(root) {
  const files = {};
  const walk = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (!path.includes(`${join("runtime", "claims")}`) && !path.includes("locks")) files[path] = await readFile(path, "utf8");
    }
  };
  await walk(harnessPaths(root).work);
  await walk(harnessPaths(root).codeRuns);
  return files;
}

const TABLE = [
  ["READY", null],
  ["IN_PROGRESS", null],
  ["BLOCKED", null],
  ["AWAITING_AUDIT", /WORK-REMOVE-DELIVERED: UNIT-DONE está en AWAITING_AUDIT/],
  ["AWAITING_SECURITY_RETEST", /WORK-REMOVE-DELIVERED/],
  ["DONE", /WORK-REMOVE-DELIVERED/],
];

for (const [status, outcome] of TABLE) {
  test(`work:remove desde ${status}: ${outcome ? "se rechaza sin escribir" : "queda REMOVED, en el historial y fuera del árbol"}`, async (t) => {
    const { root, other } = await fixture(t, "tabla");
    if (status !== "READY") await updateWorkItem(root, UNIT, { status });
    if (outcome) {
      const before = await snapshot(root);
      await assert.rejects(remove(root), outcome);
      assert.deepEqual(await snapshot(root), before);
      return;
    }
    const result = await remove(root);
    const found = await getWorkItem(root, UNIT);
    assert.equal(found.item.status, "REMOVED");
    assert.equal(found.archived, true, "la unit retirada se lee del historial");
    assert.deepEqual(found.item.removal, result.removal);
    assert.equal(result.removal.reason, REASON);
    assert.equal(result.removal.agent_id, "test-planner");
    assert.equal(result.removal.status_when_removed, status);
    assert.equal(result.removal.run, null);
    assert.deepEqual(result.removal.working_tree_changes, []);
    assert.equal(result.queue_removed, false);
    const { tree } = await readInitiativeTree(root, found.initiative_id);
    assert.equal(locateUnitInTree(tree, UNIT), null, "sale del árbol vivo");
    assert.ok(locateUnitInTree(tree, other), "la hermana sigue en su bloque");
    assert.ok(!(await listWorkItems(root)).some((item) => item.id === UNIT), "ya no está entre las vivas");
    await assert.rejects(remove(root), /WORK-REMOVE-CLOSED: UNIT-DONE ya está REMOVED/);
  });
}

test("una unit de código en curso: el run se cierra FAILED con unit-remove, la reserva se suelta y sus cambios se listan sin revertirlos", async (t) => {
  const { root } = await fixture(t, "codigo", { kind: "code" });
  await startCodeRun({ project: root, workItemId: UNIT });
  await updateWorkItem(root, UNIT, { status: "IN_PROGRESS" });
  const run = await readCodeRun(root, UNIT);
  await writeFile(join(root, "src", "base.mjs"), "export const base = 2;\n", "utf8");

  const result = await remove(root);

  const after = await readCodeRun(root, UNIT);
  assert.equal(after.state, "FAILED");
  const last = after.transitions.at(-1);
  assert.equal(last.event, "unit-remove");
  assert.equal(last.from, run.state);
  assert.equal(last.contract_sha256, undefined, "retirar no cambia el contrato");
  assert.deepEqual(result.removal.run, { run_id: run.run_id, state: run.state, round: run.round });
  assert.deepEqual(result.working_tree_changes, ["src/base.mjs"]);
  assert.deepEqual(result.removal.working_tree_changes, ["src/base.mjs"]);
  assert.match(result.next, /Nilo no las revierte/);
  assert.equal(await readFile(join(root, "src", "base.mjs"), "utf8"), "export const base = 2;\n", "lo escrito sigue en el árbol de trabajo");
  const { item } = await getWorkItem(root, UNIT);
  assert.equal(item.status, "REMOVED", "el estado que dicta el run cerrado no se queda: la unit está retirada");
  await assert.rejects(readFile(join(harnessPaths(root).reservations, "UNIT-DONE.json")), "la reserva se soltó");
});

test("la última unit de su initiative: la initiative sale de queue/ y su número no se reutiliza", async (t) => {
  const { root } = await fixture(t, "ultima", undefined, { sibling: false });
  const first = await addAuthorizedWorkItem({ project: root, initiativeId: "sola", goal: "La única unit de su initiative", risk: "low", kind: "general", assignedRole: "planner",
    readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["Existe"], tests: ["node --version"] });
  assert.equal(first.id, "sola/U-000");

  const result = await remove(root, first.id);

  assert.equal(result.queue_removed, true);
  assert.equal(await readInitiativeTree(root, "sola"), null);
  const manifest = JSON.parse(await readFile(harnessPaths(root).workPlan, "utf8"));
  assert.ok(!manifest.initiatives.includes("sola"), "el manifiesto deja de listarla");
  const archived = await readArchivedTree(root, "sola");
  assert.equal(archived.sequences.unit, 1, "el árbol archivado guarda la secuencia");
  assert.deepEqual(archived.phases, [], "la unit retirada no entra en el árbol de lo hecho");
  const again = await addAuthorizedWorkItem({ project: root, initiativeId: "sola", goal: "Otra unit de la initiative reabierta", risk: "low", kind: "general", assignedRole: "planner",
    readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["Existe"], tests: ["node --version"] });
  assert.equal(again.id, "sola/U-001");
  assert.equal((await getWorkItem(root, "sola/U-000")).item.status, "REMOVED");
});

test("con una unit retirada, los lectores no lanzan y un dependiente no la cuenta como satisfecha", async (t) => {
  const { root, other } = await fixture(t, "lectores");
  const block = await blockOf(root, other);
  await remove(root);

  await listClaims(root);
  assert.deepEqual(await completeUnitDelegations({ project: root, id: UNIT }), []);
  assert.ok(!(await blockAuditState(root, block.ref)).units.some((entry) => entry.unit === UNIT));
  const status = await buildConsumerStatus(root);
  assert.ok(!status.initiatives.flatMap((entry) => entry.phases.flatMap((phase) => phase.units)).some((unit) => unit.id === UNIT),
    "la proyección del plan no la lista");
  assert.equal(status.summary.units_total, 1);
  await collectMetrics(root);
  const next = await nextAction({ project: root });
  assert.ok(!JSON.stringify(next).includes(UNIT), "next no la lanza");

  const shown = await showWorkItem({ project: root, id: UNIT });
  assert.equal(shown.unit.status, "REMOVED");
  assert.equal(shown.location.archived, true);
  assert.equal(shown.location.phase, null);
  assert.equal(shown.run, null);

  await assert.rejects(updateAuthorizedUnit({ project: root, id: other, spec: { depends_on: [UNIT] }, reason: REASON }),
    /WORK-UPDATE-DEPENDENCY: .*\n.*UNIT-DONE: está REMOVED y no se va a terminar/);
});

/**
 * B2 (10.0.0): cada referencia abierta a la unit, la guarde el módulo que la
 * guarde, rechaza la retirada nombrándola con su remedio y sin escribir nada; con
 * la referencia cerrada, la retirada pasa. `cerrar: null` es una referencia que
 * sólo se cierra terminando la unit.
 */
const pregunta = (affects) => ({ header: "Alcance", question: "¿Sigue haciendo falta esta parte del plan?",
  options: [{ label: "Sí", description: "La unit sigue en el plan" }, { label: "No", description: "La unit sale del plan" }], recommended: "No", affects });
const responder = async (root) => answerQuestions(root, "fixture", pendingQuestions(await readHumanGate(root, "fixture"))
  .map((question) => ({ question_id: question.id, choice: "No" })), { via: "ask" });
const DIRECTO = { findingId: "DIRECT-R", classification: "DIRECT-CANDIDATE", summary: "La base no valida su entrada vacía",
  causality: "El candidato usa la entrada sin comprobarla", paths: ["src/base.mjs"], evidence: ["src/base.mjs"] };

const REFERENCIAS = [
  ["un dependiente abierto", "dependiente", (data) => data.other,
    (data) => updateAuthorizedUnit({ project: data.root, id: data.other, spec: { depends_on: [UNIT] }, reason: REASON }),
    (data) => updateAuthorizedUnit({ project: data.root, id: data.other, spec: { depends_on: [] }, reason: REASON }), /nilo work:update --id \S+ --from FILE/],
  ["un hallazgo directo abierto con origen en ella", "hallazgo", () => "DIRECT-R",
    (data) => createFinding({ project: data.root, id: UNIT, ...DIRECTO }),
    (data) => acceptFindingLimitation({ project: data.root, id: UNIT, findingId: "DIRECT-R", approvedBy: "propietario", apply: true,
      reason: "La validación de la entrada sale del plan con la unit", evidence: ["src/base.mjs"] }), /finding:accept-limitation --id UNIT-DONE/],
  ["un hallazgo con destino en ella", "hallazgo", () => "RELATED-R",
    (data) => createFinding({ project: data.root, id: data.other, findingId: "RELATED-R", classification: "RELATED-FOLLOW-UP", targetId: UNIT,
      summary: "La hermana deja deuda que asume la unit", causality: "La hermana no cubre la ruta vacía de la base", paths: ["src/base.mjs"], evidence: ["src/base.mjs"] }),
    null, /lleva UNIT-DONE a DONE con ese trabajo/],
  ["un seguimiento abierto del bloque", "seguimiento", (data) => data.followUp,
    async (data) => { [{ id: data.followUp }] = await openFollowUps(data.root, (await blockOf(data.root, UNIT)).ref,
      [{ kind: "finding", finding: "F-SEG", units: [UNIT], detail: "F-SEG de UNIT-DONE: deuda sin unit que la asuma" }]); },
    (data) => createFinding({ project: data.root, id: UNIT, findingId: data.followUp, classification: "RELATED-FOLLOW-UP", targetId: data.other,
      summary: "La hermana asume el seguimiento", causality: "La deuda del seguimiento pasa a la hermana", paths: ["src/base.mjs"], evidence: ["src/base.mjs"] }),
    /nilo finding:add --id UNIT-DONE --finding-id FU-/],
  ["una pregunta pendiente del Human-Gate que la nombra", "pregunta", () => "Q-001",
    (data) => declareHumanGateAsPlanner({ project: data.root, initiative: "fixture", questions: [pregunta([UNIT])] }), (data) => responder(data.root),
    /nilo human-gate:answer --initiative fixture --question Q-001/],
  ["un claim vivo", "claim", (data) => data.claim,
    async (data) => { data.claim = (await reclamar(data.root, "developer")).claim_id; }, (data) => soltar(data.root), /nilo release --id UNIT-DONE --claim-id /],
  ["una delegación DISPATCHED", "delegación", (data) => data.delegation,
    async (data) => { data.delegation = await delegar(data.root, "dev-delegado", "developer"); },
    (data) => completeDelegation({ project: data.root, delegationId: data.delegation, outcome: "FAILED" }), /nilo delegation:complete --delegation-id /],
];

for (const [label, kind, ref, abrir, cerrar, remedio] of REFERENCIAS) {
  test(`${label} sostiene la unit: WORK-REMOVE-REFERENCED la nombra con su remedio y no escribe; ${cerrar ? "cerrada, la retirada pasa" : "sólo se cierra terminándola"}`, async (t) => {
    const data = await fixture(t, "referencias");
    await abrir(data);
    const before = await snapshot(data.root);
    await assert.rejects(remove(data.root), (error) => {
      assert.match(error.message, /^WORK-REMOVE-REFERENCED: 1 referencia\(s\) abiertas a UNIT-DONE; no se retiró nada/);
      assert.equal(error.references.length, 1, JSON.stringify(error.references));
      assert.equal(error.references[0].kind, kind);
      assert.equal(error.references[0].ref, ref(data));
      assert.match(error.references[0].remedy, remedio);
      return true;
    });
    assert.deepEqual(await snapshot(data.root), before);
    if (!cerrar) return;
    await cerrar(data);
    assert.equal((await remove(data.root)).item.status, "REMOVED");
  });
}

test("una pregunta sobre toda la initiative sostiene su última unit, no una que tiene hermanas; todas las referencias salen juntas", async (t) => {
  const sola = await fixture(t, "ultima-unit", undefined, { sibling: false });
  await declareHumanGateAsPlanner({ project: sola.root, initiative: "fixture", questions: [pregunta([])] });
  await assert.rejects(remove(sola.root), (error) => {
    assert.deepEqual(error.references.map((entry) => [entry.kind, entry.ref]), [["pregunta", "Q-001"]]);
    assert.match(error.references[0].detail, /sobre toda la initiative, y UNIT-DONE es su última unit viva/);
    return true;
  });

  const data = await fixture(t, "con-hermana");
  await declareHumanGateAsPlanner({ project: data.root, initiative: "fixture", questions: [pregunta([])] });
  await updateAuthorizedUnit({ project: data.root, id: data.other, spec: { depends_on: [UNIT] }, reason: REASON });
  await createFinding({ project: data.root, id: UNIT, ...DIRECTO });
  await reclamar(data.root, "developer");
  await assert.rejects(remove(data.root), (error) => {
    assert.match(error.message, /^WORK-REMOVE-REFERENCED: 3 referencia/);
    assert.deepEqual(error.references.map((entry) => entry.kind), ["dependiente", "hallazgo", "claim"]);
    return true;
  });
  await soltar(data.root);
  await updateAuthorizedUnit({ project: data.root, id: data.other, spec: { depends_on: [] }, reason: REASON });
  await acceptFindingLimitation({ project: data.root, id: UNIT, findingId: "DIRECT-R", approvedBy: "propietario", apply: true,
    reason: "La validación de la entrada sale del plan con la unit", evidence: ["src/base.mjs"] });
  assert.equal((await remove(data.root)).item.status, "REMOVED", "con hermanas, la pregunta de toda la initiative no la sostiene");
});
