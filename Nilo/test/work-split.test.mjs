import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { getWorkItem, updateWorkItem } from "#work/work-items";
import { archiveDoneWork } from "#work/work-plan";
import { archivedUnitLocations, unitLocations } from "#work/unit-storage";
import { unitFile } from "#work/unit-ref";
import { startCodeRun } from "#execution/code-run";
import { addAuthorizedWorkItem, addCodeUnit, planningSession } from "./support/planning.mjs";
import { initRepository } from "./support/git-repo.mjs";

// PL2 (1.4.1): 19.0.0 dejaba partir una initiative que mezcla propósitos con work:update y placement, pero una unit
// con referencia <initiative>/U-000 no cambia de initiative (UNIT-PLACE-CROSS-INITIATIVE) y work:plan:write no mueve
// units: el remedio no existía. work:split recrea lo no empezado en una initiative nueva y retira lo original con su
// enlace; lo cerrado se queda. Todo o nada.
const unit = (name) => ({ goal: `Preparar ${name} de manera verificable`, kind: "general", assignedRole: "orchestrator", risk: "low",
  readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["Queda preparado"], tests: ["node --version"] });

async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-split-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const project = join(parent, "proyecto");
  await mkdir(project);
  initRepository(project);
  await applyInstallPlan(await buildInstallPlan({ project, name: "Partición" }));
  const root = await resolveProject(project);
  return root;
}

async function split(root, initiative, ids) {
  const session = await planningSession(root);
  const cli = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
  return spawnSync(process.execPath, [cli, "work:split", "--project", root, "--session-id", session, "--initiative", initiative,
    "--units", ids.join(","), "--title", "Lectura de facturas", "--initiative-purpose", "Leer las facturas recibidas",
    "--initiative-release", "La lectura de facturas disponible"], { encoding: "utf8" });
}

async function snapshot(root) {
  const files = {};
  async function walk(directory) {
    if (!(await exists(directory))) return;
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (path !== harnessPaths(root).locks) await walk(path);
      } else files[path] = await readFile(path, "utf8");
    }
  }
  await walk(harnessPaths(root).work);
  await walk(harnessPaths(root).runtime);
  files[harnessPaths(root).manifest] = await readFile(harnessPaths(root).manifest, "utf8");
  return files;
}

test("work:split conserva lo cerrado y recrea las units pendientes", async (t) => {
  const root = await fixture(t);
  const done = await addAuthorizedWorkItem({ project: root, initiativeId: "origen", ...unit("lo terminado") });
  const first = await addAuthorizedWorkItem({ project: root, initiativeId: "origen", ...unit("lo primero") });
  const second = await addAuthorizedWorkItem({ project: root, initiativeId: "origen", ...unit("lo segundo") });
  await updateWorkItem(root, done.id, { status: "DONE" });
  await archiveDoneWork({ project: root });
  const result = await split(root, "origen", [first.id, second.id]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal((await getWorkItem(root, done.id)).item.status, "DONE");
  const live = [...(await unitLocations(root)).values()];
  const moved = live.filter((entry) => entry.initiative_id !== "origen" && [first.goal, second.goal].includes(entry.item.goal));
  assert.equal(moved.length, 2);
  assert.equal(new Set(moved.map((entry) => entry.initiative_id)).size, 1);
  const archived = await archivedUnitLocations(root);
  for (const source of [first, second]) {
    const replacement = moved.find((entry) => entry.item.goal === source.goal);
    assert.notEqual(replacement.item.id, source.id);
    assert.equal(archived.get(source.id).item.status, "REMOVED");
    assert.equal(archived.get(source.id).item.removal.moved_to, replacement.item.id);
    assert.equal(replacement.item.moved_from.work_item_id, source.id);
  }
  const output = JSON.parse(result.stdout);
  assert.equal(output.initiative, "lectura-de-facturas");
  const target = JSON.parse(await readFile(join(harnessPaths(root).queue, "lectura-de-facturas", "initiative.json"), "utf8"));
  const origin = JSON.parse(await readFile(join(harnessPaths(root).work, "history", "origen", "initiative.json"), "utf8"));
  assert.deepEqual([target.title, target.purpose, target.release], ["Lectura de facturas", "Leer las facturas recibidas", "La lectura de facturas disponible"]);
  assert.equal(target.stream, origin.stream, "sigue en el mismo frente");
  assert.equal(target.phases.length, 1);
  assert.deepEqual(target.phases[0].blocks[0].units.map((entry) => entry.work_item_id), moved.map((entry) => entry.item.id).sort());
  assert.equal(await exists(join(harnessPaths(root).queue, "origen")), false, "sin units vivas, la de origen sale de queue/");
});

test("work:split lleva las dependencias entre las que se van a sus referencias nuevas y deja las de lo cerrado", async (t) => {
  const root = await fixture(t);
  const done = await addAuthorizedWorkItem({ project: root, initiativeId: "origen", ...unit("la base cerrada") });
  const first = await addAuthorizedWorkItem({ project: root, initiativeId: "origen", ...unit("la primera parte"), dependsOn: [done.id] });
  const second = await addAuthorizedWorkItem({ project: root, initiativeId: "origen", ...unit("la segunda parte"), dependsOn: [first.id] });
  await addAuthorizedWorkItem({ project: root, initiativeId: "origen", ...unit("lo que se queda") });
  await updateWorkItem(root, done.id, { status: "DONE" });
  const result = await split(root, "origen", [second.id, first.id]);
  assert.equal(result.status, 0, result.stderr);
  const { moved } = JSON.parse(result.stdout);
  const to = Object.fromEntries(moved.map((entry) => [entry.from, entry.to]));
  assert.deepEqual((await getWorkItem(root, to[first.id])).item.depends_on, [done.id], "lo cerrado satisface la dependencia desde la otra initiative");
  assert.deepEqual((await getWorkItem(root, to[second.id])).item.depends_on, [to[first.id]]);
  assert.ok(to[first.id] < to[second.id], "se numeran en el orden del árbol de origen, no en el pedido");
});

for (const status of ["AWAITING_AUDIT", "DONE"]) {
  test(`work:split rechaza ${status} sin escribir`, async (t) => {
    const root = await fixture(t);
    const item = await addAuthorizedWorkItem({ project: root, initiativeId: "origen", ...unit("lo rechazado") });
    await updateWorkItem(root, item.id, { status });
    await planningSession(root);
    const before = await snapshot(root);
    const result = await split(root, "origen", [item.id]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, new RegExp(status));
    assert.deepEqual(await snapshot(root), before);
  });
}

test("work:split rechaza un claim vivo sin escribir", async (t) => {
  const root = await fixture(t);
  const item = await addAuthorizedWorkItem({ project: root, initiativeId: "origen", ...unit("lo reclamado") });
  const claim = { claim_id: "claim-vivo", work_item_id: item.id, owner: "agente", role: "orchestrator",
    expires_at: new Date(Date.now() + 600000).toISOString() };
  await mkdir(harnessPaths(root).claims, { recursive: true });
  await writeFile(unitFile(harnessPaths(root).claims, item.id), JSON.stringify(claim));
  await planningSession(root);
  const before = await snapshot(root);
  const result = await split(root, "origen", [item.id]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /claim-vivo/);
  assert.deepEqual(await snapshot(root), before);
});

test("work:split rechaza un run abierto sin escribir", async (t) => {
  const root = await fixture(t);
  const item = await addCodeUnit({ project: root, command: "node --version" });
  const run = await startCodeRun({ project: root, workItemId: item.id });
  await planningSession(root);
  const before = await snapshot(root);
  const result = await split(root, "fixture", [item.id]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, new RegExp(run.run_id));
  assert.deepEqual(await snapshot(root), before);
});

test("work:split rechaza una dependencia sin terminar entre las initiatives sin escribir", async (t) => {
  const root = await fixture(t);
  const moved = await addAuthorizedWorkItem({ project: root, initiativeId: "origen", ...unit("la dependencia") });
  await addAuthorizedWorkItem({ project: root, initiativeId: "origen", ...unit("la dependiente"), dependsOn: [moved.id] });
  await planningSession(root);
  const before = await snapshot(root);
  const result = await split(root, "origen", [moved.id]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /WORK-DEPENDENCY-CROSS-INITIATIVE/);
  assert.deepEqual(await snapshot(root), before);
});
