import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { readCodeRun } from "#execution/code-run";
import { blockOf } from "#work/blocks";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import { UNIT, auditar, entregar, proyecto, ejecutar } from "./support/code-cycle.mjs";
import { initRepository } from "./support/git-repo.mjs";

/**
 * Bloques de una unit (F2, 15.0.0). Hasta 14.x un bloque se lanzaba con al
 * menos dos units (A3, 9.0.0) y el de una volvía al planner, que tenía que
 * inventar trabajo para completarlo. Un pedido suelto es un bloque de una unit:
 * se lanza como cualquier otro y se juzga en cuanto entrega: sin riesgo alto, con
 * su aceptación y la sesión (A1, 20.0.0).
 */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-block-single-${process.pid}`);

const INITIATIVE = "bloques-de-una";

async function instalado(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-block-single-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "project");
  await mkdir(created);
  initRepository(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Bloques de una" }));
  return resolveProject(created);
}

const unit = (name, extra = {}) => ({ initiativeId: INITIATIVE, goal: `Objetivo verificable de la unit ${name}`, kind: "general", assignedRole: "orchestrator",
  risk: "low", readSet: ["docs/**"], writeSet: [`docs/${name}.md`], acceptance: ["Queda entregado"], tests: ['node -e "process.exit(0)"'], ...extra });

const PHASE = { phaseTitle: "Planeación", phaseKind: "planeacion" };

test("una unit sola en su bloque se lanza: es la activa y el lote la incluye, sin nada esperando", async (t) => {
  const root = await instalado(t);
  const sola = await addAuthorizedWorkItem({ project: root, ...unit("sola"), ...PHASE, blockTitle: "Bloque solo", blockScope: ["docs/**"] });
  const payload = await nextAction({ project: root });
  assert.equal(payload.active.unit_id, sola.id);
  assert.deepEqual(payload.launch.units.map((entry) => entry.unit), [sola.id]);
  assert.equal(payload.launch.waiting, undefined);
  assert.doesNotMatch(JSON.stringify({ ...payload, project: null }), /BLOCK-SINGLE|block-single|al menos dos/);
});

test("varios bloques de una unit en la misma fase salen juntos en el lote", async (t) => {
  const root = await instalado(t);
  const a = await addAuthorizedWorkItem({ project: root, ...unit("a"), ...PHASE, blockTitle: "Bloque a", blockScope: ["docs/a.md"] });
  const b = await addAuthorizedWorkItem({ project: root, ...unit("b"), phase: "P-000", blockTitle: "Bloque b", blockScope: ["docs/b.md"] });
  const payload = await nextAction({ project: root });
  assert.deepEqual(payload.launch.units.map((entry) => entry.unit), [a.id, b.id]);
});

test("una unit de código sola en su bloque se juzga en cuanto entrega, y su PASS la cierra", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-block-single-code-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "codigo-solo");
  const block = await blockOf(root, UNIT);
  assert.equal(block.units.length, 1, "el fixture deja la unit sola en su bloque");
  await entregar(root);
  const step = (await nextAction({ project: root })).next;
  assert.equal(step.do, `Cerrar lo entregado del bloque ${block.ref} con su aceptación`);
  await ejecutar(root, step.command);
  const run = await readCodeRun(root, UNIT);
  assert.equal(run.state, "COMPLETED");
  assert.equal((await readCodeRun(root, UNIT)).state, "COMPLETED");
});
