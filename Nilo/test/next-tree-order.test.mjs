import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { updateWorkItem } from "#work/work-items";
import { workTreeOrder } from "#work/work-plan";
import { addAuthorizedWorkItem, placeAuthorizedWorkItem } from "./support/planning.mjs";
import { checkedNextAction } from "./support/next-contract.mjs";

async function fixture() {
  const parent = await mkdtemp(join(tmpdir(), "nilo-next-order-"));
  const created = join(parent, "project");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "NextOrder" }));
  return { parent, root: await resolveProject(created) };
}

const unit = (initiativeId, goal) => ({ initiativeId, goal: `Objetivo verificable: ${goal}`, kind: "general", assignedRole: "planner", risk: "low",
  readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["Queda verificado"], tests: ['node -e "process.exit(0)"'] });
const PHASE = { phaseTitle: "Análisis", phaseKind: "analisis", sessionTitle: "Sesión", blockTitle: "Bloque" };
const treePath = (root, initiative) => join(root, ".Nilo", "work", "queue", initiative, "initiative.json");

test("next trabaja en orden del árbol: P-000/…/U-001 antes que P-001/…/U-000, y una initiative tras otra", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  const first = await addAuthorizedWorkItem({ project: root, ...unit("alfa", "la primera creada"), ...PHASE });
  const second = await addAuthorizedWorkItem({ project: root, ...unit("alfa", "la segunda creada"), phase: "P-000", session: "S-000", block: "B-000" });
  // La primera se reubica en una fase posterior y conserva su número: queda P-001/…/U-000.
  await placeAuthorizedWorkItem({ project: root, id: first.id, initiativeId: "alfa", phaseTitle: "Análisis posterior", phaseKind: "analisis",
    sessionTitle: "Sesión posterior", blockTitle: "Bloque posterior", apply: true });
  await addAuthorizedWorkItem({ project: root, ...unit("beta", "otra initiative"), ...PHASE });
  assert.deepEqual([...(await workTreeOrder(root)).keys()], ["alfa/U-001", "alfa/U-000", "beta/U-000"]);
  assert.equal((await checkedNextAction({ project: root })).active.unit_id, second.id);
  // Terminada la de P-000, sigue la de P-001 y después la otra initiative.
  await updateWorkItem(root, second.id, { status: "DONE" });
  assert.equal((await checkedNextAction({ project: root })).active.unit_id, first.id);
  await updateWorkItem(root, first.id, { status: "DONE" });
  assert.equal((await checkedNextAction({ project: root })).active.unit_id, "beta/U-000");
});

test("una initiative marcada sigue trabajando sus units, lo dice en next y pide reestructurarla antes de planificar más", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = await addAuthorizedWorkItem({ project: root, ...unit("legada", "trabajo en curso"), ...PHASE });
  // Así la deja el upgrade: sin tipo de fase y marcada.
  const tree = JSON.parse(await readFile(treePath(root, "legada"), "utf8"));
  await writeFile(treePath(root, "legada"), JSON.stringify({ ...tree, restructure_required: { reason: "fases anteriores al estándar", marked_at: "2026-09-27T00:00:00.000Z" },
    phases: tree.phases.map((phase) => ({ ...phase, kind: null })) }, null, 2));

  const working = await checkedNextAction({ project: root });
  assert.equal(working.active.unit_id, created.id, "sus units en curso siguen elegibles");
  assert.deepEqual(working.restructure, [{ initiative_id: "legada", reason: "fases anteriores al estándar",
    errors: ["WORK-TREE-DECLARATION: la fase P-000 «Análisis» no declara su tipo (--phase-kind analisis|diseno|desarrollo|verificacion|entrega)"] }]);
  await assert.rejects(addAuthorizedWorkItem({ project: root, ...unit("legada", "trabajo nuevo"), phase: "P-000", session: "S-000", block: "B-000" }),
    /WORK-TREE-RESTRUCTURE-REQUIRED: legada/);

  // Sin trabajo elegible, el paso es reestructurar, no abrir otra unit.
  await updateWorkItem(root, created.id, { status: "DONE" });
  const idle = await checkedNextAction({ project: root });
  assert.equal(idle.active, null);
  assert.match(idle.next.command, /^nilo work:plan:write --plan PATH --agent-id \S+ --claim-id \S+ --delegation-id \S+ --planning-context legada$/);
  assert.match(idle.next.why, /legada es un árbol anterior al estándar de fases \(fases anteriores al estándar\).*Le falta: WORK-TREE-DECLARATION: la fase P-000/);
});

test("sin árboles marcados next no añade restructure al payload", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  await addAuthorizedWorkItem({ project: root, ...unit("tipada", "trabajo normal"), ...PHASE });
  assert.equal("restructure" in (await checkedNextAction({ project: root })), false);
});
