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
import { addAuthorizedWorkItem, removeAuthorizedUnit, updateAuthorizedUnit } from "./support/planning.mjs";
import { UNIT, proyecto, reclamar } from "./support/code-cycle.mjs";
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

test("un claim vivo la sostiene: el rechazo lo nombra con su remedio y no escribe nada", async (t) => {
  const { root } = await fixture(t, "claim");
  await reclamar(root, "developer");
  const before = await snapshot(root);
  await assert.rejects(remove(root), (error) => {
    assert.match(error.message, /^WORK-REMOVE-REFERENCED: 1 referencia/);
    assert.equal(error.references[0].kind, "claim");
    assert.match(error.references[0].remedy, /nilo release --id UNIT-DONE --claim-id /);
    return true;
  });
  assert.deepEqual(await snapshot(root), before);
});
