import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { claimWorkItem } from "#work/claims";
import { listWorkItems, updateWorkItem } from "#work/work-items";
import { phaseGate } from "#work/work-plan";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import { CODE_UNIT } from "./support/code-cycle.mjs";
import { startCodeRun } from "#execution/code-run";
import { initRepository } from "./support/git-repo.mjs";

/**
 * Las fases son etapas y se trabajan en orden (A2, 9.0.0): la fase abierta de
 * una initiative es la primera, por número, con una unit sin DONE, y ninguna
 * unit READY de una fase posterior se abre. Hasta 8.x el orden del árbol sólo
 * ordenaba: en cuanto la fase en curso tenía algo bloqueado o retenido, `next`
 * ofrecía trabajo de la siguiente y `claim` lo admitía.
 */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-phase-order-${process.pid}`);

const INITIATIVE = "fases-en-orden";
const KINDS = ["exploracion", "planeacion", "entrega"];

async function proyecto(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-phase-order-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "project");
  await mkdir(created);
  initRepository(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Fases en orden" }));
  return resolveProject(created);
}

const unit = (phase, n) => ({ initiativeId: INITIATIVE, goal: `Objetivo verificable de la fase ${phase}, parte ${n}`, kind: "general",
  assignedRole: "orchestrator", risk: "low", readSet: ["docs/**"], writeSet: [`docs/${phase}-${n}.md`], acceptance: ["Queda entregado"],
  tests: ['node -e "process.exit(0)"'] });

/** Tres fases, P-000 a P-002, con un bloque de dos units cada una: `ids[fase][n]`. */
async function arbol(root) {
  const ids = [];
  for (const [index, kind] of KINDS.entries()) {
    const first = await addAuthorizedWorkItem({ project: root, ...unit(index, 0), phaseTitle: `Fase de ${kind}`, phaseKind: kind,
      blockTitle: `Bloque de ${kind}`, blockScope: ["docs/**"] });
    const phase = first.placement_review.placement.phase.id;
    const block = first.placement_review.placement.block.id;
    const second = await addAuthorizedWorkItem({ project: root, ...unit(index, 1), phase, block });
    ids.push([first.id, second.id]);
  }
  return ids;
}

// Lo que la regla dice, escrito aparte: la primera fase con algo sin DONE está
// abierta, y se retienen las units READY de las fases que vienen detrás.
function oracle(ids, status) {
  const open = ids.findIndex((units) => units.some((id) => status.get(id) !== "DONE"));
  if (open < 0) return new Map();
  return new Map(ids.flatMap((units, phase) => (phase > open ? units.filter((id) => status.get(id) === "READY") : [])
    .map((id) => [id, `P-00${phase}>P-00${open}`])));
}

test("para todo estado de las units, phaseGate retiene exactamente las READY de las fases posteriores a la abierta", async (t) => {
  const root = await proyecto(t);
  const ids = await arbol(root);
  const base = await listWorkItems(root);
  // Cada fase en uno de cinco patrones: las 5³ combinaciones de tres fases.
  const patterns = [["READY", "READY"], ["DONE", "READY"], ["DONE", "DONE"], ["IN_PROGRESS", "READY"], ["BLOCKED", "DONE"]];
  let checked = 0;
  for (const a of patterns) for (const b of patterns) for (const c of patterns) {
    const status = new Map([a, b, c].flatMap((pattern, phase) => pattern.map((value, n) => [ids[phase][n], value])));
    const items = base.map((item) => ({ ...item, status: status.get(item.id) ?? item.status }));
    const held = await phaseGate(root, items);
    const actual = new Map([...held].map(([id, gate]) => [id, `${gate.phase}>${gate.open}`]));
    assert.deepEqual(actual, oracle(ids, status), JSON.stringify([a, b, c]));
    for (const gate of held.values()) assert.ok(gate.pending.length && gate.pending.every((id) => status.get(id) !== "DONE"), "nombra lo que le falta a la abierta");
    checked += 1;
  }
  assert.equal(checked, 125);
});

test("claim no abre una unit de una fase posterior y next no la ofrece ni la lanza, aunque la fase abierta tenga algo bloqueado", async (t) => {
  const root = await proyecto(t);
  const [primera, segunda] = await arbol(root);

  await assert.rejects(claimWorkItem({ project: root, id: segunda[0], owner: "planner-2", role: "orchestrator" }),
    new RegExp(`^Error: WORK-PHASE-NOT-OPEN: ${segunda[0].replace("/", "\\/")} es de la fase P-001 de ${INITIATIVE} y la fase P-000 sigue abierta `
      + `\\(${primera.join(", ").replace(/\//g, "\\/")} sin DONE\\)`));
  const fresh = await nextAction({ project: root });
  assert.ok(primera.includes(fresh.active.unit_id), `next ofrece ${fresh.active.unit_id}, de una fase posterior`);
  assert.deepEqual(fresh.launch.units.map((entry) => entry.unit).sort(), [...primera].sort(), "el lote es de la fase abierta");

  // El hueco de 8.x: con la fase abierta bloqueada, next saltaba a la siguiente.
  await updateWorkItem(root, primera[0], { status: "DONE" });
  await updateWorkItem(root, primera[1], { status: "BLOCKED" });
  const blocked = await nextAction({ project: root });
  assert.equal(blocked.active.unit_id, primera[1], "lo que queda es la unit bloqueada de la fase abierta");
  assert.equal((blocked.launch?.units ?? []).some((entry) => segunda.includes(entry.unit)), false, "no lanza la fase siguiente");
  await assert.rejects(claimWorkItem({ project: root, id: segunda[1], owner: "planner-2", role: "orchestrator" }), /WORK-PHASE-NOT-OPEN/);

  // Cerrada la fase, la siguiente se abre: se ofrece, se lanza y se reclama.
  await updateWorkItem(root, primera[1], { status: "DONE" });
  const opened = await nextAction({ project: root });
  assert.ok(segunda.includes(opened.active.unit_id));
  assert.deepEqual(opened.launch.units.map((entry) => entry.unit).sort(), [...segunda].sort());
  const claim = await claimWorkItem({ project: root, id: segunda[0], owner: "planner-2", role: "orchestrator" });
  assert.equal(claim.work_item_id, segunda[0]);
});

test("lo ya abierto sigue, y un árbol marcado para reestructurar no tiene orden de fases", async (t) => {
  const root = await proyecto(t);
  const [primera, segunda] = await arbol(root);
  // Una unit de la fase siguiente que ya estaba en curso no se retiene: la regla impide abrir, no para trabajo.
  await updateWorkItem(root, segunda[0], { status: "IN_PROGRESS" });
  const held = await phaseGate(root);
  assert.equal(held.has(segunda[0]), false);
  assert.equal(held.has(segunda[1]), true);
  assert.equal(held.get(segunda[1]).open, "P-000");
  assert.deepEqual(held.get(segunda[1]).pending, primera);

  const path = join(root, ".Nilo", "work", "queue", INITIATIVE, "initiative.json");
  const tree = JSON.parse(await readFile(path, "utf8"));
  await writeFile(path, JSON.stringify({ ...tree, restructure_required: { reason: "anterior al estándar", marked_at: "2026-10-06T00:00:00.000Z" } }, null, 2));
  assert.equal((await phaseGate(root)).size, 0, "un árbol anterior al estándar no ordena sus fases");
});

// Abrir el ciclo de código también abre la unit, y una de código vuelve a READY
// sin claim entre rondas: «por abrir» es READY y sin ciclo empezado.
test("code:run:start no abre una unit de una fase posterior, y una con su ciclo empezado ya no se retiene", async (t) => {
  const root = await proyecto(t);
  const general = await addAuthorizedWorkItem({ project: root, ...unit(0, 0), phaseTitle: "Planeación", phaseKind: "planeacion",
    blockTitle: "Decidir", blockScope: ["docs/**"] });
  await addAuthorizedWorkItem({ project: root, ...unit(0, 1), phase: "P-000", block: "B-000" });
  const code = (n, placement) => addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, goal: `Construir la parte ${n} del producto`, kind: "code",
    risk: "medium", readSet: [`src/${n}/**`], writeSet: [`src/${n}/**`], acceptance: CODE_UNIT.acceptance.checks, tests: [CODE_UNIT.acceptance.test_command],
    assignedRole: "developer", codeUnit: { ...CODE_UNIT, scope: { ...CODE_UNIT.scope, read_paths: [`src/${n}/**`], write_paths: [`src/${n}/**`] } }, ...placement });
  const [x, y] = [await code("x", { phaseTitle: "Construcción", phaseKind: "desarrollo", blockTitle: "Construir", blockScope: ["src/**"] }),
    await code("y", { phase: "P-001", block: "B-001" })];

  await assert.rejects(startCodeRun({ project: root, workItemId: x.id }), /^Error: WORK-PHASE-NOT-OPEN: .* es de la fase P-001 .* la fase P-000 sigue abierta/);
  for (const item of await listWorkItems(root)) if (item.id.endsWith("U-000") || item.id.endsWith("U-001")) await updateWorkItem(root, item.id, { status: "DONE" });
  assert.equal((await startCodeRun({ project: root, workItemId: x.id })).state, "DEVELOPING");
  assert.equal((await listWorkItems(root)).find((item) => item.id === x.id).status, "READY", "con su ciclo empezado sigue READY, sin claim");
  // Con la fase anterior abierta otra vez (su estado reabierto en la consulta), la empezada sigue y la otra espera.
  const items = (await listWorkItems(root)).map((item) => (item.id === general.id ? { ...item, status: "READY" } : item));
  const held = await phaseGate(root, items);
  assert.deepEqual([...held.keys()], [y.id]);
});
