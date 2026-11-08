import test from "node:test";
import { adoptWorkStore } from "#work/store-journal";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { updateWorkItem } from "#work/work-items";
import { startAgentSession } from "#agents/agents";
import { claimWorkItem } from "#work/claims";
import { workTreeOrder } from "#work/work-plan";
import { addAuthorizedWorkItem, placeAuthorizedUnit, withClosedSibling } from "./support/planning.mjs";
import { checkedNextAction } from "./support/next-contract.mjs";

async function fixture() {
  const parent = await mkdtemp(join(tmpdir(), "nilo-next-order-"));
  const created = join(parent, "project");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "NextOrder" }));
  return { parent, root: await resolveProject(created) };
}

const unit = (initiativeId, goal) => ({ initiativeId, goal: `Objetivo verificable: ${goal}`, kind: "general", assignedRole: "orchestrator", risk: "low",
  readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["Queda verificado"], tests: ['node -e "process.exit(0)"'] });
const PHASE = { phaseTitle: "Análisis", phaseKind: "planeacion", blockTitle: "Bloque" };
const treePath = (root, initiative) => join(root, ".Nilo", "work", "queue", initiative, "initiative.json");

test("next trabaja en orden del árbol: P-000/…/U-001 antes que P-001/…/U-000, y una initiative tras otra", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  const first = await addAuthorizedWorkItem({ project: root, ...unit("alfa", "la primera creada"), ...PHASE });
  const second = await addAuthorizedWorkItem({ project: root, ...unit("alfa", "la segunda creada"), phase: "P-000", block: "B-000" });
  // La primera se reubica en una fase posterior y conserva su número: queda P-001/…/U-000.
  await placeAuthorizedUnit({ project: root, id: first.id, initiativeId: "alfa", phaseTitle: "Análisis posterior", phaseKind: "planeacion",
    blockTitle: "Bloque posterior" });
  await addAuthorizedWorkItem({ project: root, ...unit("beta", "otra initiative"), ...PHASE });
  // Cada bloque con una hermana ya cerrada: un bloque se lanza con al menos dos units (A3, 9.0.0).
  for (const id of [second.id, first.id, "beta/U-000"]) await withClosedSibling(root, id);
  assert.deepEqual([...(await workTreeOrder(root)).keys()], ["alfa/U-001", "alfa/U-000", "beta/U-000"]);
  // Sin foco: las sesiones de planificación del fixture fijarían el de beta, la última planificada (#79).
  await new Promise((resolve) => { setTimeout(resolve, 5); });
  await startAgentSession({ project: root, provider: "claude", sessionId: "sin-foco", supportsSubagents: true });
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
  // Así lo dejó el upgrade: el diario lo adopta, como `upgrade` con el almacén que encuentra (I1, 10.0.0).
  await adoptWorkStore(root);

  const working = await checkedNextAction({ project: root });
  assert.equal(working.active.unit_id, created.id, "sus units en curso siguen elegibles");
  assert.deepEqual(working.restructure, [{ initiative_id: "legada", reason: "fases anteriores al estándar",
    errors: ["WORK-TREE-DECLARATION: la fase P-000 «Análisis» no declara su tipo (--phase-kind exploracion|planeacion|diseno|desarrollo|verificacion|entrega)"] }]);
  await assert.rejects(addAuthorizedWorkItem({ project: root, ...unit("legada", "trabajo nuevo"), phase: "P-000", block: "B-000" }),
    /WORK-TREE-RESTRUCTURE-REQUIRED: legada/);

  // Sin trabajo elegible, el paso es reestructurar, no abrir otra unit.
  await updateWorkItem(root, created.id, { status: "DONE" });
  const idle = await checkedNextAction({ project: root });
  assert.equal(idle.active, null);
  assert.match(idle.next.command, /^nilo work:plan:write --plan PATH --session-id \S+$/);
  assert.match(idle.next.why, /legada es un árbol anterior al estándar vigente \(fases anteriores al estándar\).*Le falta: WORK-TREE-DECLARATION: la fase P-000/);
});

test("sin árboles marcados next no añade restructure al payload", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  await addAuthorizedWorkItem({ project: root, ...unit("tipada", "trabajo normal"), ...PHASE });
  assert.equal("restructure" in (await checkedNextAction({ project: root })), false);
});

// #79: next ofrecía una unit de backlog de otra initiative, anterior en el árbol,
// mientras la sesión del orchestrator trabajaba otra por orden del propietario.
test("next prioriza la initiative de la sesión indicada y sólo sale de ella cuando no tiene nada elegible", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  const backlog = await addAuthorizedWorkItem({ project: root, ...unit("backlog", "un follow-up sin relación"), ...PHASE });
  const marco = await addAuthorizedWorkItem({ project: root, ...unit("upg-gastos-marco", "la unit que pidió el propietario"), ...PHASE });
  for (const id of [backlog.id, marco.id]) await withClosedSibling(root, id);
  assert.deepEqual([...(await workTreeOrder(root)).keys()], [backlog.id, marco.id], "backlog va antes en el árbol");
  // La sesión más reciente decide el foco; dos abiertas en el mismo milisegundo no se pueden ordenar.
  const abrir = async (options) => { await new Promise((resolve) => { setTimeout(resolve, 5); });
    return startAgentSession({ project: root, provider: "claude", supportsSubagents: true, ...options }); };

  // Una sesión sin unit ni contexto no fija foco: orden del árbol.
  await abrir({ sessionId: "sesion-libre" });
  const libre = await checkedNextAction({ project: root });
  assert.equal(libre.active.unit_id, backlog.id);
  assert.equal(libre.active.focus, undefined);

  await abrir({ sessionId: "sesion-marco", workItemId: marco.id });
  assert.equal((await checkedNextAction({ project: root })).active.unit_id, backlog.id, "sin identidad no adopta una sesión histórica");
  const enFoco = await checkedNextAction({ project: root, sessionId: "sesion-marco" });
  assert.equal(enFoco.active.unit_id, marco.id);
  assert.deepEqual(enFoco.active.focus, { initiative_id: "upg-gastos-marco", session_id: "sesion-marco", outside: false });
  // Un claim vivo fuera del foco no se lo lleva.
  await claimWorkItem({ project: root, id: backlog.id, owner: "planner-otro", role: "orchestrator", ttlSeconds: 300 });
  assert.equal((await checkedNextAction({ project: root, sessionId: "sesion-marco" })).active.unit_id, marco.id);

  // Sin nada elegible en el foco, sigue lo demás y lo dice.
  await updateWorkItem(root, marco.id, { status: "DONE" });
  const fuera = await checkedNextAction({ project: root, sessionId: "sesion-marco" });
  assert.equal(fuera.active.unit_id, backlog.id);
  assert.equal(fuera.active.focus.outside, true);
});
