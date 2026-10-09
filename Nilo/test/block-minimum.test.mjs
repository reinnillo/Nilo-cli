import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { claimWorkItem } from "#work/claims";
import { updateWorkItem } from "#work/work-items";
import { singleUnitBlocks } from "#work/work-plan";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";
import { addAuthorizedWorkItem, placeAuthorizedUnit, withClosedSibling } from "./support/planning.mjs";

/**
 * Un bloque se lanza con al menos dos units (A3, 9.0.0): el bloque es la unidad
 * de paralelo y de auditoría, y con una unit no hay ni lo uno ni lo otro. El
 * árbol crece de a una unit, así que `work:add` lo admite; `next` no lo lanza,
 * lo deja esperando en el lote y, si es lo único que queda, lo devuelve al
 * planner con dónde sumarla.
 */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-block-minimum-${process.pid}`);

const INITIATIVE = "bloques-de-dos";

async function proyecto(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-block-minimum-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "project");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Bloques de dos" }));
  return resolveProject(created);
}

const unit = (name, extra = {}) => ({ initiativeId: INITIATIVE, goal: `Objetivo verificable de la unit ${name}`, kind: "general", assignedRole: "planner",
  risk: "low", readSet: ["docs/**"], writeSet: [`docs/${name}.md`], acceptance: ["Queda entregado"], tests: ['node -e "process.exit(0)"'], ...extra });

const PHASE = { phaseTitle: "Planeación", phaseKind: "planeacion" };

test("una unit sola en su bloque no se lanza: next la devuelve al planner con cómo completar el bloque", async (t) => {
  const root = await proyecto(t);
  const sola = await addAuthorizedWorkItem({ project: root, ...unit("sola"), ...PHASE, blockTitle: "Bloque solo", blockScope: ["docs/**"] });
  const payload = await nextAction({ project: root });
  assert.equal(payload.active, null, "no hay nada que lanzar");
  assert.equal(payload.launch, undefined);
  assert.match(payload.next.do, /^Completar el bloque B-000 de bloques-de-dos/);
  // Sin otro bloque donde quepa, completar el suyo con otra unit.
  assert.match(payload.next.command, /^nilo work:add --from PATH --agent-id \S+ --claim-id \S+ --delegation-id \S+ --planning-context bloques-de-dos$/);
  assert.match(payload.next.why, new RegExp(`^WORK-TREE-BLOCK-SINGLE: el bloque B-000 «Bloque solo» de P-000 en ${INITIATIVE} tiene una sola unit \\(${sola.id.replace("/", "\\/")}\\)`));
  // claim no lo comprueba: es la forma del plan, y la corrige el planner.
  assert.equal((await claimWorkItem({ project: root, id: sola.id, owner: "planner-x", role: "planner" })).work_item_id, sola.id);
});

test("el lote deja esperando el bloque de una unit, y next la suma al bloque de su fase que la admite", async (t) => {
  const root = await proyecto(t);
  const a = await addAuthorizedWorkItem({ project: root, ...unit("a"), ...PHASE, blockTitle: "Bloque ancho", blockScope: ["docs/**"] });
  const b = await addAuthorizedWorkItem({ project: root, ...unit("b"), phase: "P-000", block: "B-000" });
  const sola = await addAuthorizedWorkItem({ project: root, ...unit("sola"), phase: "P-000", blockTitle: "Bloque de una", blockScope: ["docs/sola.md"] });

  const payload = await nextAction({ project: root });
  assert.ok([a.id, b.id].includes(payload.active.unit_id), "se trabaja el bloque de dos");
  assert.deepEqual(payload.launch.units.map((entry) => entry.unit), [a.id, b.id]);
  assert.deepEqual(payload.launch.waiting, [{ unit: sola.id, reason: "block-single", block: "B-001" }]);

  // Cerrado lo demás, lo que queda es sumarla a B-000, cuyo ámbito la cubre.
  for (const id of [a.id, b.id]) await updateWorkItem(root, id, { status: "DONE" });
  const step = (await nextAction({ project: root })).next;
  assert.match(step.command, new RegExp(`^nilo work:update --id ${sola.id.replace("/", "\\/")} --from PATH --reason TEXT --agent-id \\S+ --claim-id \\S+ --delegation-id \\S+ --planning-context ${INITIATIVE}$`));
  assert.match(step.why, /súmala a B-000, de su misma fase/);
  assert.ok(step.why.includes(`PATH trae {"placement":{"initiative":"${INITIATIVE}","phase":"P-000","block":"B-000"}}`), step.why);
  await placeAuthorizedUnit({ project: root, id: sola.id, initiativeId: INITIATIVE, phase: "P-000", block: "B-000" });
  const placed = await nextAction({ project: root });
  assert.equal(placed.active.unit_id, sola.id);
  assert.deepEqual(placed.launch.units.map((entry) => entry.unit), [sola.id]);
});

test("el bloque cuenta lo archivado, lo ya abierto sigue y un árbol marcado no tiene mínimo", async (t) => {
  const root = await proyecto(t);
  const terminada = await addAuthorizedWorkItem({ project: root, ...unit("terminada"), ...PHASE, blockTitle: "Bloque", blockScope: ["docs/**"] });
  const abierta = await addAuthorizedWorkItem({ project: root, ...unit("abierta"), phase: "P-000", blockTitle: "Otro bloque", blockScope: ["docs/abierta.md"] });
  assert.deepEqual([...(await singleUnitBlocks(root)).keys()].sort(), [terminada.id, abierta.id].sort());

  // Una hermana que terminó y se archivó no deja el bloque en una unit.
  await withClosedSibling(root, terminada.id);
  assert.deepEqual([...(await singleUnitBlocks(root)).keys()], [abierta.id]);
  // Una unit ya abierta no se retiene: la regla impide lanzar, no para trabajo.
  await claimWorkItem({ project: root, id: abierta.id, owner: "planner-y", role: "planner" });
  assert.deepEqual([...(await singleUnitBlocks(root)).keys()], []);

  const otra = await addAuthorizedWorkItem({ project: root, ...unit("otra"), phase: "P-000", blockTitle: "Tercer bloque", blockScope: ["docs/otra.md"] });
  assert.deepEqual([...(await singleUnitBlocks(root)).keys()], [otra.id]);
  const path = join(root, ".Nilo", "work", "queue", INITIATIVE, "initiative.json");
  const tree = JSON.parse(await readFile(path, "utf8"));
  await writeFile(path, JSON.stringify({ ...tree, restructure_required: { reason: "anterior al estándar", marked_at: "2026-10-06T00:00:00.000Z" } }, null, 2));
  assert.equal((await singleUnitBlocks(root)).size, 0, "un árbol anterior al estándar no tiene mínimo de bloque");
});
