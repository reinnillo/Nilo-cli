import test from "node:test";
import { adoptWorkStore } from "#work/store-journal";
import assert from "node:assert/strict";
import { access, mkdtemp, mkdir, rename, rm, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildInstallPlan, applyInstallPlan } from "#install/install";
import { addWorkItem, getWorkItem, reviewWorkItems, updateWorkItem } from "#work/work-items";
import { archiveDoneWork, generateWorkIndex, liveWorkView, readWorkPlan, reconcileWorkTree, searchWork, verifyWorkTree, writeWorkPlan } from "#work/work-plan";
import { validateProject } from "#validation/validate";
import { migrateHistoryEvents } from "#work/history";
import { readHistory } from "#work/history-store";
import { addAuthorizedWorkItem, placeAuthorizedUnit, updateAuthorizedUnit, writeAuthorizedWorkPlan } from "./support/planning.mjs";

async function fixture() {
  const parent = await mkdtemp(join(tmpdir(), "nilo-work-plan-"));
  const root = join(parent, "project");
  await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Work plan" }));
  await addAuthorizedWorkItem({ project: root, id: "UNIT-ONE", goal: "Implementar una unit jerárquica verificable", kind: "general", assignedRole: "orchestrator", risk: "low", readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["Funciona"], tests: ["node --test"] });
  await addAuthorizedWorkItem({ project: root, id: "UNIT-TWO", goal: "Implementar una segunda unit verificable", kind: "general", assignedRole: "orchestrator", risk: "low", readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["Funciona"], tests: ["node --test"] });
  return { root, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

test("el workspace se genera del arbol y no crea copias de la unit", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const view = await liveWorkView(data.root);
  // Desde 5.0.0 toda unit nace dentro de una initiative con arbol, asi que el
  // plan curado existe desde el principio y no hay nada que migrar a LEGACY-*.
  assert.equal((await readWorkPlan(data.root)).initiatives[0].id, "fixture");
  assert.equal(Object.keys(view.units).length, 2);
  // La vista apunta al fichero que ES la unit; no hay markdown espejo.
  const unit = view.units["UNIT-ONE"];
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
  await writeAuthorizedWorkPlan({ project: data.root, plan: { $schema: "../schema/work-plan.schema.json", schema_version: "2.0.0", initiatives: [{ id: "fixture", title: "Entrega de autenticación", status: "READY", phases: [{ title: "Entrega de autenticación", kind: "entrega", status: "READY", blocks: [{ title: "Tokens", status: "READY", units: [
    { title: "Primera unit", status: "READY", work_item_id: "UNIT-ONE" },
    { title: "Segunda unit", status: "READY", work_item_id: "UNIT-TWO" },
  ] }] }] }] } });
  // El estado de la unit lo mueven su run, sus claims y su historia (I3, 10.0.0); aquí se fija directo.
  await updateWorkItem(data.root, "UNIT-ONE", { status: "IN_PROGRESS" });
  assert.equal((await readWorkPlan(data.root)).initiatives[0].status, "ACTIVE");
  await updateWorkItem(data.root, "UNIT-TWO", { status: "BLOCKED" });
  assert.equal((await readWorkPlan(data.root)).initiatives[0].status, "BLOCKED");
  for (const id of ["UNIT-ONE", "UNIT-TWO"]) await updateWorkItem(data.root, id, { status: "DONE" });
  await archiveDoneWork({ project: data.root });
  assert.equal((await readWorkPlan(data.root)).initiatives.length, 0);
  assert.equal(JSON.parse(await readFile(join(data.root, ".Nilo", "work", "history", "fixture", "units", "unit-one.json"), "utf8")).status, "DONE");
  assert.equal((await getWorkItem(data.root, "UNIT-ONE")).item.status, "DONE");
});

// Una unit fuera de todo árbol no se cuelga de una rama de recuperación: bloquea
// la reconciliación con el comando exacto que la ubica.
test("una unit huérfana bloquea work:reconcile con el comando que la ubica, sin inventar ubicación", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const work = join(data.root, ".Nilo", "work");
  await unlink(join(work, "queue", "fixture", "initiative.json"));
  await writeFile(join(work, "work-plan.json"), `${JSON.stringify({ $schema: "../schema/work-plan.schema.json", schema_version: "3.0.0", initiatives: ["GHOST"] }, null, 2)}
`);
  // Units sin árbol, como las dejó una versión anterior: el diario lo adopta, como `upgrade` con el almacén que encuentra (I1, 10.0.0).
  await adoptWorkStore(data.root);
  for (const apply of [false, true]) {
    const blocked = await reconcileWorkTree({ project: data.root, apply });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.applied, false);
    for (const id of ["UNIT-ONE", "UNIT-TWO"]) {
      assert.ok(blocked.diagnostics.includes(`WORK-UNIT-ORPHAN: ${id} vive en queue/fixture y no está en ningún bloque de un árbol; ubícala con `
        + `nilo work:update --id ${id} --from FILE --reason TEXT, con FILE {"placement":{"initiative":"SLUG","phase":"P-000","block":"B-000"}}`),
        blocked.diagnostics.join("\n"));
    }
  }
  // Nada se escribió: ni árbol de recuperación ni manifiesto.
  await assert.rejects(readFile(join(work, "queue", "fixture", "initiative.json")));
  assert.deepEqual(JSON.parse(await readFile(join(work, "work-plan.json"), "utf8")).initiatives, ["GHOST"]);

  // El planner las ubica y la reconciliación sincroniza el manifiesto y retira un directorio vacío.
  await placeAuthorizedUnit({ project: data.root, id: "UNIT-ONE", initiativeId: "entrega-auth", stream: { id: "entrega-auth", title: "Entrega de autenticación" }, phaseTitle: "Entrega", phaseKind: "entrega", blockTitle: "Emisión" });
  await placeAuthorizedUnit({ project: data.root, id: "UNIT-TWO", initiativeId: "entrega-auth", phase: "P-000", block: "B-000" });
  await mkdir(join(work, "queue", "vacia"));
  const preview = await reconcileWorkTree({ project: data.root });
  assert.equal(preview.ok, true);
  assert.deepEqual(preview.actions.map((action) => action.action).sort(), ["remove-empty-directory", "remove-empty-directory", "synchronize-manifest"]);
  await reconcileWorkTree({ project: data.root, apply: true });
  assert.deepEqual(JSON.parse(await readFile(join(work, "work-plan.json"), "utf8")).initiatives, ["entrega-auth"]);
  assert.equal((await verifyWorkTree({ project: data.root })).units, 2);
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
  await updateWorkItem(data.root, "UNIT-ONE", { status: "DONE" });
  await archiveDoneWork({ project: data.root });
  await updateAuthorizedUnit({ project: data.root, id: "UNIT-TWO", spec: { depends_on: ["UNIT-ONE"] }, reason: "UNIT-TWO necesita lo que entregó UNIT-ONE" });
  const view = await liveWorkView(data.root);
  assert.deepEqual(Object.keys(view.units), ["UNIT-TWO"]);
  assert.deepEqual(Object.keys((await generateWorkIndex(data.root)).units), ["UNIT-ONE"], "el índice guarda sólo lo archivado");
  assert.deepEqual(view.edges, [{ from: "UNIT-TWO", to: "UNIT-ONE", type: "DEPENDS_ON" }]);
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

// Fase y bloque se numeran por initiative: dos initiatives tienen su
// P-000/B-000 y conviven en el índice, y el brief de una unit ve sólo a
// los hermanos del bloque que la contiene.
test("dos initiatives con los mismos números de fase y bloque conviven en el índice y en los briefs", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const base = { project: data.root, kind: "general", assignedRole: "orchestrator", risk: "low", readSet: ["docs/**"], writeSet: ["docs/notas.md"], acceptance: ["Funciona"], tests: ["node --test"] };
  const nuevo = { phaseTitle: "Fase compartida", phaseKind: "planeacion", blockTitle: "Bloque inicial" };
  await addAuthorizedWorkItem({ ...base, id: "UNIT-UNO-A", goal: "Primera unit del bloque de la initiative uno", initiativeId: "init-uno", ...nuevo });
  await addAuthorizedWorkItem({ ...base, id: "UNIT-UNO-B", goal: "Segunda unit del bloque de la initiative uno", initiativeId: "init-uno", phase: "P-000", block: "B-000" });
  await addAuthorizedWorkItem({ ...base, id: "UNIT-UNO-C", goal: "Unit de otro bloque en la initiative uno", initiativeId: "init-uno", phase: "P-000", blockTitle: "Otro bloque" });
  await addAuthorizedWorkItem({ ...base, id: "UNIT-DOS-A", goal: "Unit del primer bloque de la initiative dos", initiativeId: "init-dos", ...nuevo });


  const index = await liveWorkView(data.root);
  assert.equal(index.blocks["init-uno/B-000"].phase_id, "P-000");
  assert.deepEqual(index.phases["init-uno/P-000"].block_ids, ["B-000", "B-001"]);
  assert.equal(index.phases["init-dos/P-000"].initiative_id, "init-dos");
  assert.deepEqual(index.blocks["init-uno/B-000"].unit_ids, ["UNIT-UNO-A", "UNIT-UNO-B"]);
  assert.deepEqual(index.blocks["init-uno/B-001"].unit_ids, ["UNIT-UNO-C"]);
  assert.deepEqual(index.blocks["init-dos/B-000"].unit_ids, ["UNIT-DOS-A"]);
  assert.equal((await verifyWorkTree({ project: data.root })).ok, true);
});

// Sólo la initiative lleva nombre, y el nombre dice qué es: un slug. Uno legado
// en MAYÚSCULAS sigue valiendo para lo que ya existe.
test("una initiative nueva se nombra con un slug único sin distinguir mayúsculas", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const base = { project: data.root, kind: "general", assignedRole: "orchestrator", risk: "low", readSet: ["docs/**"], writeSet: ["docs/notas.md"], acceptance: ["Funciona"], tests: ["node --test"] };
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
  // Una initiative que creó una versión anterior: el diario lo adopta, como `upgrade` con el almacén que encuentra (I1, 10.0.0).
  await adoptWorkStore(data.root);
  const added = await addAuthorizedWorkItem({ project: data.root, id: "UNIT-EN-LEGADA", goal: "Seguir trabajando dentro de una initiative legada", kind: "general", assignedRole: "orchestrator", risk: "low",
    readSet: ["docs/**"], writeSet: ["docs/legada.md"], acceptance: ["Funciona"], tests: ["node --test"], initiativeId: "LEGADA" });
  assert.equal((await getWorkItem(data.root, added.id)).initiative_id, "LEGADA");
  assert.ok((await readWorkPlan(data.root)).initiatives.some((entry) => entry.id === "LEGADA"));
});

// I3 (10.0.0): `work:plan:status` escribía el estado de una unit, DONE incluido,
// sin autoridad y sin los bloqueos de `history`. Ningún comando de planificación
// escribe `status`: el de la unit lo mueven su run, sus claims y su historia, y
// el de los nodos del árbol se deriva.
test("work:plan:status se retiró en 10.0.0 y dice quién mueve el estado; work:update tampoco lo escribe", async (t) => {
  const cli = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
  const help = spawnSync(process.execPath, [cli, "help", "--all"], { encoding: "utf8" }).stdout;
  assert.doesNotMatch(help, /work:plan:status/);
  const retired = spawnSync(process.execPath, [cli, "work:plan:status", "--id", "UNIT-ONE", "--status", "DONE"], { encoding: "utf8" });
  assert.notEqual(retired.status, 0);
  assert.match(retired.stderr, /work:plan:status se retiró en 10\.0\.0: .*nilo code:run:\*.*nilo claim, nilo release.*nilo history:record.*se deriva del de sus units/);
  const data = await fixture(); t.after(data.cleanup);
  const before = await readFile((await getWorkItem(data.root, "UNIT-ONE")).path, "utf8");
  await assert.rejects(updateAuthorizedUnit({ project: data.root, id: "UNIT-ONE", spec: { status: "DONE" }, reason: "Cerrar la unit desde la planificación" }),
    /WORK-UPDATE-FIELD: .*status/s);
  assert.equal(await readFile((await getWorkItem(data.root, "UNIT-ONE")).path, "utf8"), before);
});

test("buscar da el estado real en cada paso, vivo o archivado, y nada pide reparar el índice (AL4, 1.8.0)", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const found = async (id) => (await searchWork({ project: data.root, query: id })).matches.map((unit) => [unit.id, unit.status]);
  const healthy = async (step) => {
    assert.deepEqual((await reconcileWorkTree({ project: data.root })).actions, [], step);
    assert.equal((await verifyWorkTree({ project: data.root })).ok, true, step);
  };
  assert.deepEqual(await found("UNIT-ONE"), [["UNIT-ONE", "READY"]], "recién creada");
  await healthy("work:add");
  for (const status of ["IN_PROGRESS", "READY", "BLOCKED", "DONE"]) {
    await updateWorkItem(data.root, "UNIT-ONE", { status });
    assert.deepEqual(await found("UNIT-ONE"), [["UNIT-ONE", status]]);
    await healthy(status);
  }
  await archiveDoneWork({ project: data.root });
  const { matches: [unit] } = await searchWork({ project: data.root, query: "UNIT-ONE" });
  assert.equal(unit.status, "DONE");
  assert.match(unit.path, /^history\/fixture\/units\//);
  assert.equal(unit.initiative_id, "fixture");
  await healthy("archivada");
  // Sin índice, o con uno de antes, la búsqueda lee el historial y no escribe.
  const index = join(data.root, ".Nilo", "work", "index.json");
  await writeFile(index, JSON.stringify({ schema_version: "3.0.0", units: {} }));
  assert.deepEqual(await found("UNIT-ONE"), [["UNIT-ONE", "DONE"]]);
  assert.equal(JSON.parse(await readFile(index, "utf8")).schema_version, "3.0.0");
});
