import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { harnessPaths } from "#core/paths";
import { getWorkItem } from "#work/work-items";
import { showWorkItem } from "#work/work-show";
import { startCodeRun } from "#execution/code-run";
import { runCli } from "#cli/cli";
import { UNIT, proyecto, reclamar } from "./support/code-cycle.mjs";
import { addAuthorizedWorkItem, withClosedSibling } from "./support/planning.mjs";

/**
 * `work:show` (C2, 10.0.0) es la R del CRUD de units: la unit entera y lo que la
 * rodea, leído sin escribir nada. Para replanificar, el planner tiene que ver qué
 * depende de una unit antes de cambiarla o retirarla.
 */
async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-work-show-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "show");
  const sibling = await withClosedSibling(root, UNIT);
  const { item, initiative_id: initiativeId } = await getWorkItem(root, UNIT);
  const dependent = await addAuthorizedWorkItem({ project: root, initiativeId, phase: "P-000", block: "B-000",
    goal: "Unit que espera a la del helper y a su hermana cerrada", kind: "code", assignedRole: "developer", risk: "low",
    readSet: item.read_set, writeSet: item.write_set, acceptance: item.acceptance, tests: item.tests, codeUnit: item.code_unit,
    dependsOn: [UNIT, sibling.id] });
  await startCodeRun({ project: root, workItemId: UNIT });
  await reclamar(root, "developer");
  return { root, initiativeId, sibling, dependent };
}

/** El almacén de trabajo y el runtime, byte a byte: work:show no puede cambiar nada. */
async function snapshot(root) {
  const paths = harnessPaths(root);
  const files = {};
  const walk = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else files[path] = await readFile(path, "utf8");
    }
  };
  await walk(paths.work);
  await walk(paths.runtime);
  return files;
}

test("una unit viva da su contrato, ubicación, dependientes, run, claim y reserva, sin escribir nada", async (t) => {
  const { root, initiativeId, dependent } = await fixture(t);
  const before = await snapshot(root);
  const shown = await showWorkItem({ project: root, id: UNIT });
  assert.deepEqual(await snapshot(root), before, "work:show es de lectura");
  assert.deepEqual(shown.unit, (await getWorkItem(root, UNIT)).item, "la unit entera, con created_by y sus constancias");
  assert.equal(shown.unit.created_by.agent_id.length > 0, true);
  assert.deepEqual(shown.location, { initiative_id: initiativeId, archived: false, path: `queue/${initiativeId}/units/${shown.location.path.split("/").pop()}`,
    phase: { id: "P-000", title: shown.location.phase.title, kind: shown.location.phase.kind }, block: { id: "B-000", title: shown.location.block.title } });
  assert.deepEqual(shown.dependencies, []);
  assert.deepEqual(shown.dependents, [{ id: dependent.id, initiative_id: initiativeId, status: "READY", archived: false }]);
  assert.equal(shown.run.state, "DEVELOPING", "el claim del developer abrió la ronda");
  assert.equal(typeof shown.run.run_id, "string");
  assert.equal(shown.claim.role, "developer");
  assert.equal(shown.claim.owner, "dev-a");
  assert.deepEqual(shown.reservation.patterns, ["src/**"]);
  assert.equal(shown.reservation.holder.role, "developer");
});

test("las dependencias llevan su estado y si ya se satisfacen", async (t) => {
  const { root, sibling, dependent } = await fixture(t);
  const shown = await showWorkItem({ project: root, id: dependent.id });
  // En el orden de depends_on.
  assert.deepEqual(shown.dependencies, [
    { id: UNIT, kind: "unit", status: "IN_PROGRESS", satisfied: false, archived: false },
    { id: sibling.id, kind: "unit", status: "DONE", satisfied: true, archived: true },
  ]);
  assert.equal(shown.run, null, "sin run abierto");
  assert.equal(shown.claim, null);
  assert.equal(shown.reservation, null);
});

test("una unit archivada se lee igual que una viva, con su ubicación en el árbol archivado", async (t) => {
  const { root, initiativeId, sibling, dependent } = await fixture(t);
  const shown = await showWorkItem({ project: root, id: sibling.id });
  assert.equal(shown.unit.status, "DONE");
  assert.equal(shown.location.archived, true);
  assert.equal(shown.location.initiative_id, initiativeId);
  assert.match(shown.location.path, new RegExp(`^history/${initiativeId}/units/`));
  assert.equal(shown.location.phase.id, "P-000");
  assert.equal(shown.location.block.id, "B-000");
  assert.deepEqual(shown.dependents.map((entry) => entry.id), [dependent.id]);
});

test("una unit inexistente da Work-item inexistente; la CLI la muestra por --id", async (t) => {
  const { root, initiativeId } = await fixture(t);
  await assert.rejects(showWorkItem({ project: root, id: `${initiativeId}/U-999` }), /Work-item inexistente/);
  let salida = "";
  const original = console.log;
  console.log = (value) => { salida += value; };
  try { await runCli(["work:show", "--id", UNIT, "--project", root]); } finally { console.log = original; }
  assert.equal(JSON.parse(salida).unit.id, UNIT);
});
