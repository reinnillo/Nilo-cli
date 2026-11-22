import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { updateWorkItem } from "#work/work-items";
import { startAgentSession } from "#agents/agents";
import { setInitiativePriority, workTreeOrder } from "#work/work-plan";
import { numberInitiativeTree } from "#work/unit-placement";
import { compareInitiatives, comparePriority } from "#work/priority";
import { storeDrift } from "#work/store-journal";
import { addAuthorizedWorkItem, withClosedSibling } from "./support/planning.mjs";
import { checkedNextAction } from "./support/next-contract.mjs";

const unit = (initiativeId, goal) => ({ initiativeId, goal: `Objetivo verificable: ${goal}`, kind: "general", assignedRole: "orchestrator", risk: "low",
  readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["Queda verificado"], tests: ['node -e "process.exit(0)"'] });
const PHASE = { phaseTitle: "Análisis", phaseKind: "planeacion", blockTitle: "Bloque" };
const treePath = (root, initiative) => join(root, ".Nilo", "work", "queue", initiative, "initiative.json");

async function fixture(t, initiatives) {
  const parent = await mkdtemp(join(tmpdir(), "nilo priority "));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "project");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Priority" }));
  const root = await resolveProject(created);
  const units = {};
  for (const initiative of initiatives) {
    const added = await addAuthorizedWorkItem({ project: root, ...unit(initiative, `trabajo de ${initiative}`), ...PHASE });
    await withClosedSibling(root, added.id);
    units[initiative] = added.id;
  }
  return { root, units };
}

test("prioridades distintas, iguales y sin prioridad: next trabaja en el mismo orden que da el comparador (P1)", async (t) => {
  const { root, units } = await fixture(t, ["alfa", "beta", "delta", "gamma"]);
  await setInitiativePriority({ project: root, initiativeId: "gamma", priority: "1" });
  await setInitiativePriority({ project: root, initiativeId: "delta", priority: "2" });
  const set = await setInitiativePriority({ project: root, initiativeId: "beta", priority: "2" });
  assert.equal(set.previous, null);
  // El comparador sobre las prioridades: 1, después los 2 por id, y sin prioridad al final.
  const expected = [{ id: "alfa" }, { id: "beta", priority: 2 }, { id: "delta", priority: 2 }, { id: "gamma", priority: 1 }].sort(compareInitiatives).map((entry) => entry.id);
  assert.deepEqual(expected, ["gamma", "beta", "delta", "alfa"]);
  assert.deepEqual(set.order.map((entry) => entry.initiative_id), expected, "lo que responde el comando es ese orden");
  assert.deepEqual([...(await workTreeOrder(root)).keys()], expected.map((initiative) => units[initiative]), "el orden del plan es el del comparador");
  assert.equal(comparePriority(undefined, undefined), 0);
  assert.equal(comparePriority(3, undefined) < 0, true);
  // next lo sigue: cada vez la primera abierta según el comparador.
  await new Promise((resolve) => { setTimeout(resolve, 5); });
  await startAgentSession({ project: root, provider: "claude", sessionId: "sin-foco" });
  for (const initiative of expected) {
    assert.equal((await checkedNextAction({ project: root })).active.unit_id, units[initiative]);
    await updateWorkItem(root, units[initiative], { status: "DONE" });
  }
  assert.deepEqual(await storeDrift(root), [], "fijarla pasa por el diario del almacén: no es una edición por fuera");
});

test("la prioridad es del propietario: quitarla, valores fuera de rango, una sesión desatendida y una reescritura del árbol (P1)", async (t) => {
  const { root } = await fixture(t, ["alfa"]);
  await setInitiativePriority({ project: root, initiativeId: "alfa", priority: "3" });
  assert.equal(JSON.parse(await readFile(treePath(root, "alfa"), "utf8")).priority, 3);
  for (const bad of ["0", "10", "1.5", "alta", undefined]) {
    await assert.rejects(setInitiativePriority({ project: root, initiativeId: "alfa", priority: bad }), /INITIATIVE-PRIORITY-INVALID/);
  }
  await assert.rejects(setInitiativePriority({ project: root, initiativeId: "nada", priority: "1" }), /INITIATIVE-UNKNOWN/);
  await assert.rejects(setInitiativePriority({ project: root, initiativeId: "alfa", priority: "1", env: { NILO_UNATTENDED: "una-x-0a" } }), /AUTONOMY-UNATTENDED-FORBIDDEN/);
  // Quien reescribe el árbol la conserva sin nombrarla, y no puede cambiarla.
  const current = JSON.parse(await readFile(treePath(root, "alfa"), "utf8"));
  const { priority: _priority, ...rewritten } = current;
  assert.equal(numberInitiativeTree(rewritten, current).priority, 3);
  assert.throws(() => numberInitiativeTree({ ...rewritten, priority: 1 }, current), /INITIATIVE-PRIORITY-OWNER/);
  assert.equal(numberInitiativeTree({ ...rewritten, priority: 3 }, current).priority, 3, "repetir la que tiene no es cambiarla");
  const removed = await setInitiativePriority({ project: root, initiativeId: "alfa", priority: "none" });
  assert.deepEqual([removed.priority, removed.previous], [null, 3]);
  assert.equal(Object.hasOwn(JSON.parse(await readFile(treePath(root, "alfa"), "utf8")), "priority"), false);
});
