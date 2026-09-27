import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdtemp, mkdir, rename, rm, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildInstallPlan, applyInstallPlan } from "#install/install";
import { addWorkItem, getWorkItem, reviewWorkItems } from "#work/work-items";
import { generateWorkIndex, migrateWorkPlan, readWorkPlan, reconcileWorkTree, searchWork, setHierarchicalStatus, verifyWorkTree, writeWorkPlan } from "#work/work-plan";
import { validateProject } from "#validation/validate";
import { migrateHistoryEvents, readHistory } from "#work/history";
import { addAuthorizedWorkItem, writeAuthorizedWorkPlan } from "./support/planning.mjs";

async function fixture() {
  const parent = await mkdtemp(join(tmpdir(), "nilo-work-plan-"));
  const root = join(parent, "project");
  await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Work plan" }));
  await addAuthorizedWorkItem({ project: root, id: "UNIT-ONE", goal: "Implementar una unit jerárquica verificable", risk: "low", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["Funciona"], tests: ["node --test"] });
  await addAuthorizedWorkItem({ project: root, id: "UNIT-TWO", goal: "Implementar una segunda unit verificable", risk: "low", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["Funciona"], tests: ["node --test"] });
  return { root, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

test("el workspace se genera del arbol y no crea copias de la unit", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const result = await migrateWorkPlan({ project: data.root });
  // Desde 5.0.0 toda unit nace dentro de una initiative con arbol, asi que el
  // plan curado existe desde el principio y no hay nada que migrar a LEGACY-*.
  assert.equal(result.plan.initiatives[0].id, "fixture");
  assert.equal(Object.keys(result.index.units).length, 2);
  // El indice apunta al fichero que ES la unit; no hay markdown espejo.
  const unit = result.index.units["UNIT-ONE"];
  assert.match(unit.path, /^queue\/[a-zA-Z-]+\/units\/unit-one\.json$/);
  const stored = JSON.parse(await readFile(join(data.root, ".Nilo", "work", unit.path), "utf8"));
  assert.equal(stored.id, "UNIT-ONE");
  assert.deepEqual(stored.depends_on, []);
});

test("work:add registra la initiative y los gates detectan directorios huérfanos", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await addAuthorizedWorkItem({ project: data.root, id: "UNIT-REGISTERED", goal: "Registrar una initiative verificable con su primera unit",
    risk: "low", readSet: ["src/**"], writeSet: ["src/registered.js"], acceptance: ["Funciona"], tests: ["node --test"], initiativeId: "init-real" });
  assert.ok((await readWorkPlan(data.root)).initiatives.some((entry) => entry.id === "init-real"));
  await assert.rejects(addAuthorizedWorkItem({ project: data.root, id: "UNIT-BAD", goal: "Rechazar initiative inválida antes de crear archivos", risk: "low",
    readSet: ["src/**"], writeSet: ["src/bad.js"], acceptance: ["Funciona"], tests: ["node --test"], initiativeId: "Init-Mayuscula" }), /INITIATIVE-SLUG-REQUIRED/);
  await assert.rejects(access(join(data.root, ".Nilo", "work", "queue", "Init-Mayuscula")));

  const original = (await getWorkItem(data.root, "UNIT-ONE")).path;
  const ghost = join(data.root, ".Nilo", "work", "queue", "GHOST-INIT", "units", "unit-one.json");
  await mkdir(join(data.root, ".Nilo", "work", "queue", "GHOST-INIT", "units"), { recursive: true });
  await rename(original, ghost);
  const review = await reviewWorkItems(data.root);
  assert.equal(review.reviews.find((entry) => entry.id === "UNIT-ONE").ok, false);
  assert.match(review.reviews.find((entry) => entry.id === "UNIT-ONE").blocking.join("\n"), /initiative no registrada: GHOST-INIT/);
  const validation = await validateProject(data.root);
  assert.match(validation.errors.join("\n"), /initiative no registrada: GHOST-INIT/);
});

test("estado del padre se deriva de sus hijos y persiste sólo en la unit", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await writeAuthorizedWorkPlan({ project: data.root, plan: { $schema: "../schema/work-plan.schema.json", schema_version: "2.0.0", initiatives: [{ id: "fixture", title: "Entrega de autenticación", status: "READY", phases: [{ id: "PHASE-ONE", title: "Entrega de autenticación", status: "READY", sessions: [{ id: "SESSION-ONE", title: "Implementación", status: "READY", blocks: [{ id: "BLOCK-ONE", title: "Tokens", status: "READY", units: [
    { id: "NODE-ONE", title: "Primera unit", status: "READY", work_item_id: "UNIT-ONE" },
    { id: "NODE-TWO", title: "Segunda unit", status: "READY", work_item_id: "UNIT-TWO" },
  ] }] }] }] }] } });
  let plan = await setHierarchicalStatus({ project: data.root, id: "NODE-ONE", status: "ACTIVE" });
  assert.equal(plan.initiatives[0].status, "ACTIVE");
  plan = await setHierarchicalStatus({ project: data.root, id: "UNIT-TWO", status: "BLOCKED" });
  assert.equal(plan.initiatives[0].status, "BLOCKED");
  await setHierarchicalStatus({ project: data.root, id: "UNIT-ONE", status: "DONE" });
  plan = await setHierarchicalStatus({ project: data.root, id: "UNIT-TWO", status: "DONE" });
  assert.equal(plan.initiatives.length, 0);
  assert.equal(JSON.parse(await readFile(join(data.root, ".Nilo", "work", "history", "fixture", "units", "unit-one.json"), "utf8")).status, "DONE");
  assert.equal((await getWorkItem(data.root, "UNIT-ONE")).item.status, "DONE");
});

test("reconciliation recovers only verifiable hierarchy and is idempotent", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const work = join(data.root, ".Nilo", "work");
  await unlink(join(work, "queue", "fixture", "initiative.json"));
  await writeFile(join(work, "work-plan.json"), `${JSON.stringify({ $schema: "../schema/work-plan.schema.json", schema_version: "3.0.0", initiatives: ["GHOST"] }, null, 2)}\n`);
  const before = await reconcileWorkTree({ project: data.root });
  assert.equal(before.applied, false);
  assert.ok(before.actions.some((action) => action.action === "create-tree"));
  assert.deepEqual(JSON.parse(await readFile(join(work, "work-plan.json"), "utf8")).initiatives, ["GHOST"]);
  const repaired = await reconcileWorkTree({ project: data.root, apply: true });
  assert.ok(repaired.actions.some((action) => action.action === "recover-units"));
  assert.equal((await verifyWorkTree({ project: data.root })).units, 2);
  const tree = JSON.parse(await readFile(join(work, "queue", "fixture", "initiative.json"), "utf8"));
  assert.equal(tree.phases[0].id, "fixture-RECOVERY-PHASE");
  assert.deepEqual(JSON.parse(await readFile(join(work, "work-plan.json"), "utf8")).initiatives, ["fixture"]);
  assert.deepEqual((await reconcileWorkTree({ project: data.root })).actions, []);
});

test("reconciliation preserves broken JSON instead of guessing", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const broken = join(data.root, ".Nilo", "work", "queue", "fixture", "initiative.json");
  await writeFile(broken, "{ no-json");
  const result = await reconcileWorkTree({ project: data.root, apply: true });
  assert.equal(result.applied, false);
  assert.match(result.diagnostics.join("\n"), /WORK-TREE-AMBIGUOUS/);
  assert.equal(await readFile(broken, "utf8"), "{ no-json");
});

test("history events migrate with legacy read fallback", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const legacy = join(data.root, ".Nilo", "runtime", "history", "UNIT-ONE.json");
  await mkdir(join(legacy, ".."), { recursive: true });
  await writeFile(legacy, `${JSON.stringify({ work_item_id: "UNIT-ONE", events: [] })}\n`);
  assert.equal((await readHistory(data.root, "UNIT-ONE")).work_item_id, "UNIT-ONE");
  assert.deepEqual((await migrateHistoryEvents(data.root)).moved, ["UNIT-ONE.json"]);
  assert.equal((await readHistory(data.root, "UNIT-ONE")).work_item_id, "UNIT-ONE");
  assert.equal(await readFile(join(data.root, ".Nilo", "work", "history", "events", "UNIT-ONE.json"), "utf8"), `${JSON.stringify({ work_item_id: "UNIT-ONE", events: [] })}\n`);
});

test("active work may depend on a verified DONE unit in history", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await setHierarchicalStatus({ project: data.root, id: "UNIT-ONE", status: "DONE" });
  const activePath = join(data.root, ".Nilo", "work", "queue", "fixture", "units", "unit-two.json");
  const active = JSON.parse(await readFile(activePath, "utf8"));
  active.depends_on = ["UNIT-ONE"];
  await writeFile(activePath, `${JSON.stringify(active, null, 2)}\n`);
  const index = await generateWorkIndex(data.root);
  assert.deepEqual(Object.keys(index.units), ["UNIT-TWO"]);
  assert.deepEqual(index.edges, [{ from: "UNIT-TWO", to: "UNIT-ONE", type: "DEPENDS_ON" }]);
  assert.equal((await verifyWorkTree({ project: data.root })).units, 1);
});

test("history only satisfies dependencies for readable terminal units", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const activePath = join(data.root, ".Nilo", "work", "queue", "fixture", "units", "unit-two.json");
  const active = JSON.parse(await readFile(activePath, "utf8"));
  active.depends_on = ["UNIT-GHOST"];
  await writeFile(activePath, `${JSON.stringify(active, null, 2)}\n`);
  const historyUnits = join(data.root, ".Nilo", "work", "history", "fixture", "units");
  await mkdir(historyUnits, { recursive: true });
  await writeFile(join(historyUnits, "ghost.json"), "{ broken");
  await assert.rejects(generateWorkIndex(data.root), /depends_on huérfano: UNIT-TWO -> UNIT-GHOST/);
});

// Fase, sesión y bloque son únicos dentro de su initiative: dos initiatives con
// los mismos ids de nodo conviven en el índice, y el brief de una unit ve sólo
// a los hermanos del bloque que la contiene.
test("dos initiatives con los mismos ids de fase, sesión y bloque conviven en el índice y en los briefs", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const { roleBrief } = await import("#agents/briefs");
  const base = { project: data.root, risk: "low", readSet: ["docs/**"], writeSet: ["docs/notas.md"], acceptance: ["Funciona"], tests: ["node --test"] };
  const node = (session, block) => ({ phase: "P-X", phaseTitle: "Fase compartida", session, sessionTitle: `Sesión ${session}`, block, blockTitle: `Bloque ${block}` });
  await addAuthorizedWorkItem({ ...base, id: "UNIT-UNO-A", goal: "Primera unit del bloque de la initiative uno", initiativeId: "init-uno", ...node("S-X", "B-X") });
  await addAuthorizedWorkItem({ ...base, id: "UNIT-UNO-B", goal: "Segunda unit del bloque de la initiative uno", initiativeId: "init-uno", ...node("S-X", "B-X") });
  await addAuthorizedWorkItem({ ...base, id: "UNIT-UNO-C", goal: "Unit de otro bloque homónimo en la initiative uno", initiativeId: "init-uno", ...node("S-Y", "B-X") });
  await addAuthorizedWorkItem({ ...base, id: "UNIT-DOS-A", goal: "Unit del bloque homónimo de la initiative dos", initiativeId: "init-dos", ...node("S-X", "B-X") });

  const brief = await roleBrief({ project: data.root, role: "planner", id: "UNIT-UNO-A" });
  assert.deepEqual(brief.related_units.map((unit) => unit.id), ["UNIT-UNO-B"]);
  assert.deepEqual(brief.position.session, { id: "S-X", title: "Sesión S-X" });

  // Un bloque homónimo bajo otra sesión de la misma initiative no es un nodo
  // aparte en el estándar (los ids son únicos por initiative); se retira antes
  // de indexar para medir sólo lo que distingue a las initiatives.
  const { removeUnitFromTree, readInitiativeTree, writeInitiativeTree } = await import("#work/unit-placement");
  const uno = await readInitiativeTree(data.root, "init-uno");
  removeUnitFromTree(uno.tree, "UNIT-UNO-C");
  await writeInitiativeTree(uno.path, uno.tree);
  await rm((await getWorkItem(data.root, "UNIT-UNO-C")).path);

  const index = await generateWorkIndex(data.root);
  assert.equal(index.sessions["init-uno/S-X"].phase_id, "P-X");
  assert.equal(index.sessions["init-dos/S-X"].initiative_id, "init-dos");
  assert.deepEqual(index.blocks["init-uno/B-X"].unit_ids, ["UNIT-UNO-A", "UNIT-UNO-B"]);
  assert.deepEqual(index.blocks["init-dos/B-X"].unit_ids, ["UNIT-DOS-A"]);
  assert.equal((await verifyWorkTree({ project: data.root })).ok, true);
});

// Sólo la initiative lleva nombre, y el nombre dice qué es: un slug. Uno legado
// en MAYÚSCULAS sigue valiendo para lo que ya existe.
test("una initiative nueva se nombra con un slug único sin distinguir mayúsculas", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const base = { project: data.root, risk: "low", readSet: ["docs/**"], writeSet: ["docs/notas.md"], acceptance: ["Funciona"], tests: ["node --test"] };
  const created = await addAuthorizedWorkItem({ ...base, id: "UNIT-SLUG", goal: "Crear la initiative con un slug descriptivo", initiativeId: "creacion-componente-btnSubmint" });
  assert.equal((await getWorkItem(data.root, created.id)).initiative_id, "creacion-componente-btnSubmint");
  for (const invalid of ["Creacion", "a--b", "ab", "abc-", "UNA-NUEVA", "con_guion_bajo", "a".repeat(81)]) {
    await assert.rejects(addAuthorizedWorkItem({ ...base, id: "UNIT-INVALIDA", goal: "Rechazar un nombre de initiative sin forma de slug", initiativeId: invalid }),
      /INITIATIVE-SLUG-REQUIRED/, invalid);
  }
  await assert.rejects(addAuthorizedWorkItem({ ...base, id: "UNIT-CHOQUE", goal: "Rechazar un slug que sólo difiere en mayúsculas", initiativeId: "creacion-componente-btnsubmint" }),
    /INITIATIVE-SLUG-TAKEN: .*creacion-componente-btnSubmint/);
  // Un nombre archivado también está tomado: su directorio sigue en history/.
  await mkdir(join(data.root, ".Nilo", "work", "history", "entrega-cerrada"), { recursive: true });
  await assert.rejects(addAuthorizedWorkItem({ ...base, id: "UNIT-ARCHIVO", goal: "Rechazar el slug de una initiative ya archivada", initiativeId: "Entrega-Cerrada" }),
    /INITIATIVE-SLUG-REQUIRED/);
  await assert.rejects(addAuthorizedWorkItem({ ...base, id: "UNIT-ARCHIVO", goal: "Rechazar el slug de una initiative ya archivada", initiativeId: "entrega-CERRADA" }),
    /INITIATIVE-SLUG-TAKEN: .*entrega-cerrada/);
});

test("una initiative legada en MAYÚSCULAS se sigue leyendo y admite trabajo", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const work = join(data.root, ".Nilo", "work");
  // Así queda un proyecto anterior a 7.0.0: la initiative existe con su id legado.
  const legacy = JSON.parse(await readFile(join(work, "queue", "fixture", "initiative.json"), "utf8"));
  await mkdir(join(work, "queue", "LEGADA", "units"), { recursive: true });
  await writeFile(join(work, "queue", "LEGADA", "initiative.json"), JSON.stringify({ ...legacy, id: "LEGADA", phases: [] }));
  const manifest = JSON.parse(await readFile(join(work, "work-plan.json"), "utf8"));
  await writeFile(join(work, "work-plan.json"), JSON.stringify({ ...manifest, initiatives: [...manifest.initiatives, "LEGADA"].sort() }));
  const added = await addAuthorizedWorkItem({ project: data.root, id: "UNIT-EN-LEGADA", goal: "Seguir trabajando dentro de una initiative legada", risk: "low",
    readSet: ["docs/**"], writeSet: ["docs/legada.md"], acceptance: ["Funciona"], tests: ["node --test"], initiativeId: "LEGADA" });
  assert.equal((await getWorkItem(data.root, added.id)).initiative_id, "LEGADA");
  assert.ok((await readWorkPlan(data.root)).initiatives.some((entry) => entry.id === "LEGADA"));
});
