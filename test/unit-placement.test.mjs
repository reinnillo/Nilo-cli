import test from "node:test";
import { adoptWorkStore } from "#work/store-journal";
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { getWorkItem, listWorkItems, updateWorkItem } from "#work/work-items";
import { archiveDoneWork, assignStream, listStreams, liveStreams } from "#work/work-plan";
import { initiativeTreeErrors, normalizePlacement, reviewUnitPlacement } from "#work/unit-placement";
import { addAuthorizedWorkItem, addWorkItemAsPlanner, placeAuthorizedUnit, writeAuthorizedWorkPlan, writeWorkPlanAsPlanner } from "./support/planning.mjs";

const INITIATIVE = "aislamiento-tenants";
const NEW_NODES = { phaseTitle: "Implementación", phaseKind: "planeacion", blockTitle: "CLI y gates" };
const FIRST = { phase: "P-000", block: "B-000" };
const NEW_PHASE = { phaseTitle: "Nueva", phaseKind: "planeacion", phaseDeliverable: "El análisis entregado", phaseExitCriteria: "El análisis está revisado" };

async function fixture() {
  const parent = await mkdtemp(join(tmpdir(), "nilo-placement-"));
  const root = join(parent, "project");
  await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Placement" }));
  return { parent, root };
}

function unit(goal, extra = {}) {
  return {
    goal: `Objetivo verificable: ${goal}`, kind: "general", risk: "low",
    assignedRole: "orchestrator", readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["Queda verificado"],
    tests: ['node -e "process.exit(0)"'], ...extra,
  };
}

async function tree(root, initiative) {
  return JSON.parse(await readFile(join(root, ".Nilo", "work", "queue", initiative, "initiative.json"), "utf8"));
}

test("CT1: el árbol rechaza campos repetidos en una interfaz compartida", async (t) => {
  const { parent, root } = await fixture(); t.after(() => rm(parent, { recursive: true, force: true }));
  const first = await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...unit("proveedor"), ...NEW_NODES });
  const second = await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...unit("consumidor"), ...FIRST });
  const plan = await tree(root, INITIATIVE);
  plan.interfaces = [{ id: "factura", provides: first.id, consumes: [second.id], request: [
    { name: "fecha", type: "string", required: true }, { name: "fecha", type: "string", required: false },
  ], response: [] }];
  const items = new Map((await listWorkItems(root)).map((item) => [item.id, item]));
  assert.ok(initiativeTreeErrors(plan, items).some((error) => /interfaz|interface/i.test(error)), "el campo repetido debe rechazarse");
});

test("las initiatives anteriores conservan frentes individuales hasta que se asignan", async (t) => {
  const { parent, root } = await fixture(); t.after(() => rm(parent, { recursive: true, force: true }));
  for (const initiativeId of ["primera", "segunda"]) await addAuthorizedWorkItem({ project: root, initiativeId, ...unit(initiativeId), assignedRole: null });
  const before = await listStreams(root);
  assert.deepEqual(before.map((stream) => stream.id), ["primera", "segunda"]);
  const grouped = await assignStream({ project: root, stream: "pedido", title: "Pedido anterior", initiatives: ["primera", "segunda"] });
  assert.deepEqual(grouped.initiatives.map((entry) => entry.id).sort(), ["primera", "segunda"]);
  assert.deepEqual(grouped.progress, { closed: 0, total: 2 });
  assert.equal((await tree(root, "primera")).stream, "pedido");
  await assert.rejects(assignStream({ project: root, stream: "otro", title: "Otro pedido", initiatives: ["primera", "ausente"] }), /STREAM-INITIATIVE-UNKNOWN/);
  assert.equal((await tree(root, "primera")).stream, "pedido");
});

test("reubicar una unit legada en una initiative nueva declara su frente", async (t) => {
  const { parent, root } = await fixture(); t.after(() => rm(parent, { recursive: true, force: true }));
  await seedLegacyUnit(root, "WORK-001");
  await assert.rejects(placeAuthorizedUnit({ project: root, id: "WORK-001", initiativeId: "destino", ...NEW_NODES }), /placement\.stream/);
  await placeAuthorizedUnit({ project: root, id: "WORK-001", initiativeId: "destino", stream: { id: "pedido", title: "Pedido de prueba" }, ...NEW_NODES });
  assert.equal((await tree(root, "destino")).stream, "pedido");
});

test("work:add con flags no crea una initiative nueva sin frente", async (t) => {
  const { parent, root } = await fixture(); t.after(() => rm(parent, { recursive: true, force: true }));
  await assert.rejects(addWorkItemAsPlanner({ project: root, initiativeId: "nueva", initiativePurpose: "Resolver el problema", initiativeRelease: "La mejora publicada", ...unit("primera"), ...NEW_NODES,
    phaseDeliverable: "El análisis", phaseExitCriteria: "Análisis verificado", blockScope: ["docs/**"] }), /placement\.stream/);
});

test("un árbol nuevo escrito con work:plan:write declara su frente", async (t) => {
  const { parent, root } = await fixture(); t.after(() => rm(parent, { recursive: true, force: true }));
  await addAuthorizedWorkItem({ project: root, initiativeId: "huerfana", ...unit("primera"), ...NEW_NODES });
  const previous = await tree(root, "huerfana");
  await rm(join(root, ".Nilo/work/queue/huerfana/initiative.json"));
  await adoptWorkStore(root);
  const { $schema, schema_version, ...newTree } = previous;
  delete newTree.sequences;
  delete newTree.stream;
  for (const phase of newTree.phases) { delete phase.id; for (const block of phase.blocks) { delete block.id; for (const entry of block.units) delete entry.id; } }
  const plan = { $schema: "../schema/work-plan.schema.json", schema_version: "2.0.0", initiatives: [newTree] };
  await assert.rejects(writeWorkPlanAsPlanner({ project: root, plan }), /placement\.stream/);
  newTree.placement = { stream: { id: "pedido", title: "Pedido anterior" } };
  await writeWorkPlanAsPlanner({ project: root, plan });
  assert.equal((await tree(root, "huerfana")).stream, "pedido");
});

/**
 * Una unit nacida antes de 5.0.0: en `UNASSIGNED`, sin arbol y con su id legado.
 *
 * `work:add` ya no puede producirla, asi que el estado se siembra en disco. Es
 * exactamente lo que `work:update` con `placement` migra (antes, `work:place`).
 */
async function seedLegacyUnit(root, id) {
  const created = await addAuthorizedWorkItem({ project: root, id, ...unit(id), ...NEW_NODES, initiativeId: "transitoria" });
  const source = join(root, ".Nilo", "work", "queue", "transitoria", "units");
  const [file] = await readdir(source);
  const legacy = join(root, ".Nilo", "work", "queue", "UNASSIGNED", "units");
  await mkdir(legacy, { recursive: true });
  await writeFile(join(legacy, file), await readFile(join(source, file)));
  await rm(join(root, ".Nilo", "work", "queue", "transitoria"), { recursive: true, force: true });
  const manifestPath = join(root, ".Nilo", "work", "work-plan.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  await writeFile(manifestPath, JSON.stringify({ ...manifest, initiatives: manifest.initiatives.filter((entry) => entry !== "transitoria") }, null, 2));
  // La unit sin árbol la dejó una versión anterior: el diario la adopta, como `upgrade` con el almacén que encuentra (I1, 10.0.0).
  await adoptWorkStore(root);
  return created;
}

test("la primera unit de una initiative nueva queda en P-000/B-000/U-000 con su referencia", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));

  const created = await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...unit("primera"), ...NEW_NODES });
  assert.equal(created.id, `${INITIATIVE}/U-000`);
  assert.equal(created.ref, `${INITIATIVE}/U-000`);
  assert.match(created.path, /^\.Nilo\/work\/queue\/aislamiento-tenants\/units\/.+\.json$/);
  assert.deepEqual(created.placement_review.placement.phase, { id: "P-000", title: "Implementación", kind: "planeacion" });

  const initiative = await tree(root, INITIATIVE);
  const [phase] = initiative.phases;
  assert.deepEqual([phase.id, phase.blocks[0].id], ["P-000", "B-000"]);
  assert.equal(Object.hasOwn(phase, "sessions"), false, "el árbol no tiene nivel de sesión");
  assert.deepEqual(phase.blocks[0].units[0], { id: "U-000", title: created.goal, status: "READY", work_item_id: `${INITIATIVE}/U-000` });
  assert.deepEqual(initiative.sequences, { phase: 1, block: 1, unit: 1 });
  // Nada de "Units sin clasificar": el arbol de relleno ya no aparece.
  assert.equal(JSON.stringify(initiative).includes("Units sin clasificar"), false);

  // La segunda referencia los nodos por su número y recibe el siguiente de unit.
  const second = await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...unit("segunda"), ...FIRST });
  assert.equal(second.id, `${INITIATIVE}/U-001`);
  const after = await tree(root, INITIATIVE);
  assert.equal(after.phases.length, 1);
  assert.equal(after.phases[0].blocks[0].units.length, 2);
  // La unit se lee por su referencia completa.
  assert.equal((await getWorkItem(root, `${INITIATIVE}/U-001`)).initiative_id, INITIATIVE);
});

test("la numeración es secuencial en toda la initiative, no por padre", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...unit("base"), ...NEW_NODES });
  // Un bloque nuevo en P-000: B-001.
  await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...unit("otro bloque"), phase: "P-000", blockTitle: "Segundo bloque" });
  // Una fase nueva: P-001, con B-002.
  const other = await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...unit("otra fase"), phaseTitle: "Entrega", phaseKind: "entrega", blockTitle: "Integración" });
  assert.deepEqual(Object.values(other.placement_review.placement).map((node) => node.id), ["P-001", "B-002"]);
  // Un bloque nuevo de vuelta en P-000: es el cuarto de la initiative (B-003), no el tercero de su fase.
  const fourth = await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...unit("cuarto bloque"), phase: "P-000", blockTitle: "Otro bloque de P-000" });
  assert.equal(fourth.placement_review.placement.block.id, "B-003");
  assert.equal(fourth.id, `${INITIATIVE}/U-003`);
  // Otra initiative empieza en 000.
  const fresh = await addAuthorizedWorkItem({ project: root, initiativeId: "otra-iniciativa", ...unit("otra initiative"), ...NEW_NODES });
  assert.equal(fresh.id, "otra-iniciativa/U-000");
});

test("la ubicación es todo o nada y el planner no elige ids", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));

  // Media ubicacion persistida seria una unit a medio clasificar: falla antes de tocar disco.
  assert.throws(() => normalizePlacement({ phase: "P-000" }), /UNIT-PLACEMENT-INCOMPLETE/);
  for (const phase of ["IMPLEMENTACION", "B-000", "P-00", "p-000"]) {
    assert.throws(() => normalizePlacement({ ...FIRST, phase }), /UNIT-PLACEMENT-ID-ASSIGNED/, phase);
  }
  assert.throws(() => normalizePlacement({ ...FIRST, phaseTitle: "Otra" }), /UNIT-PLACEMENT-AMBIGUOUS/);
  assert.throws(() => normalizePlacement({ ...NEW_PHASE, block: "B-000" }), /UNIT-PLACEMENT-PARENT-NEW/);
  assert.throws(() => normalizePlacement({ ...NEW_PHASE, blockTitle: "ab" }), /UNIT-PLACEMENT-INVALID-TITLE/);
  assert.throws(() => normalizePlacement({ phase: { id: "P-009", title: "Con id" }, blockTitle: "Bloque" }), /UNIT-PLACEMENT-ID-ASSIGNED/);
  assert.equal(normalizePlacement({}), null);

  // Un número que no existe en la initiative no se inventa.
  await assert.rejects(addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...unit("sin nodos"), ...FIRST }), /UNIT-PLACEMENT-UNKNOWN-NUMBER: phase P-000 no existe/);
  await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...unit("primera"), ...NEW_NODES });
  await assert.rejects(addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...unit("fase ajena"), ...FIRST, phase: "P-004" }), /UNIT-PLACEMENT-UNKNOWN-NUMBER: phase P-004/);
  await assert.rejects(addAuthorizedWorkItem({ project: root, ...unit("sin initiative"), ...NEW_NODES }), /UNIT-PLACEMENT-INITIATIVE-REQUIRED/);
  // El id de la unit tampoco lo elige el planner.
  await assert.rejects(addWorkItemAsPlanner({ project: root, initiativeId: INITIATIVE, id: "UNIT-ELEGIDA", ...unit("con id"), ...FIRST }), /WORK-ADD-ID-ASSIGNED/);
  await assert.rejects(addWorkItemAsPlanner({ project: root, initiativeId: INITIATIVE, ...unit("code_unit con id"), ...FIRST, kind: "code",
    codeUnit: { id: "UNIT-ELEGIDA" } }), /WORK-ADD-ID-ASSIGNED: code_unit\.id/);
  assert.equal((await listWorkItems(root)).length, 1, "un rechazo no deja units a medias");
});

test("work:add rechaza una unit sin ubicación y dice cómo declararla", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  await assert.rejects(addAuthorizedWorkItem({ project: root, placed: false, initiativeId: INITIATIVE, ...unit("sin ubicación") }), (error) => {
    assert.match(error.message, /UNIT-PLACEMENT-REQUIRED/);
    assert.match(error.message, /--phase P-000 --block B-000/);
    assert.match(error.message, /--phase-title TEXT --phase-kind exploracion\|planeacion\|diseno\|desarrollo\|verificacion\|entrega --phase-deliverable TEXT --phase-exit-criteria TEXT --block-title TEXT --block-scope PATH/);
    assert.doesNotMatch(error.message, /session/);
    return true;
  });
  assert.equal((await listWorkItems(root)).length, 0, "un rechazo no deja units a medias");
});

test("un número archivado no se reutiliza, tampoco al reabrir una initiative archivada entera", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  const refs = [];
  refs.push((await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...unit("u0"), ...NEW_NODES })).id);
  for (const goal of ["u1", "u2", "u3"]) refs.push((await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...unit(goal), ...FIRST })).id);
  assert.equal(refs.at(-1), `${INITIATIVE}/U-003`);

  // Se archiva U-003 y la siguiente es U-004.
  await updateWorkItem(root, refs[3], { status: "DONE" });
  await archiveDoneWork({ project: root });
  assert.equal((await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...unit("u4"), ...FIRST })).id, `${INITIATIVE}/U-004`);

  // Todo DONE: la initiative sale de queue/ y queda en history/ con sus secuencias.
  for (const ref of [...refs.slice(0, 3), `${INITIATIVE}/U-004`]) await updateWorkItem(root, ref, { status: "DONE" });
  await archiveDoneWork({ project: root });
  await assert.rejects(access(join(root, ".Nilo", "work", "queue", INITIATIVE)));
  // Reabrirla sigue numerando donde se quedó: ni P-000 ni U-000 vuelven.
  const reopened = await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...unit("reabierta"), ...NEW_NODES });
  assert.equal(reopened.id, `${INITIATIVE}/U-005`);
  assert.deepEqual(Object.values(reopened.placement_review.placement).map((node) => node.id), ["P-001", "B-001"]);
});

test("work:plan:write numera los nodos nuevos y rechaza un id que Nilo no asignó", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  const first = await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...unit("primera"), ...NEW_NODES });
  const second = await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...unit("segunda"), ...FIRST });
  const third = await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...unit("tercera"), ...FIRST });
  const fourth = await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...unit("cuarta"), ...FIRST });
  const plan = (phases) => ({ project: root, plan: { $schema: "../schema/work-plan.schema.json", schema_version: "2.0.0",
    initiatives: [{ id: INITIATIVE, title: "Aislamiento", status: "READY", phases }] } });
  const units = [{ title: "Primera", work_item_id: first.id }, { title: "Segunda", work_item_id: second.id },
    { title: "Tercera", work_item_id: third.id }, { title: "Cuarta", work_item_id: fourth.id }];

  for (const phases of [
    [{ id: "FASE-INVENTADA", title: "Fase", blocks: [{ title: "Bloque", units }] }],
    [{ id: "P-007", title: "Fase", blocks: [{ title: "Bloque", units }] }],
    [{ id: "P-000", title: "Fase", blocks: [{ id: "B-003", title: "Bloque", units }] }],
    [{ title: "Fase", blocks: [{ title: "Bloque", units: [{ ...units[0], id: "U-009" }, units[1]] }] }],
  ]) await assert.rejects(writeAuthorizedWorkPlan(plan(phases)), /WORK-PLAN-ID-FOREIGN/);

  // P-000 y B-000 se conservan, el bloque nuevo se numera y las units conservan su número.
  const written = await writeAuthorizedWorkPlan(plan([{ id: "P-000", title: "Implementación", kind: "planeacion", blocks: [
    { id: "B-000", title: "CLI", units: units.slice(0, 2) }, { title: "Guías", units: units.slice(2) }] }]));
  const [phase] = written.initiatives[0].phases;
  assert.deepEqual(phase.blocks.map((block) => block.id), ["B-000", "B-001"]);
  assert.deepEqual(phase.blocks.map((block) => block.units.map((entry) => entry.id)), [["U-000", "U-001"], ["U-002", "U-003"]]);
});

test("work:update con placement ubica una unit legada y conserva su número al reubicarla", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  await seedLegacyUnit(root, "WORK-001");
  assert.equal((await getWorkItem(root, "WORK-001")).initiative_id, "UNASSIGNED");

  const moved = await placeAuthorizedUnit({ project: root, id: "WORK-001", initiativeId: INITIATIVE, stream: { id: "pedido", title: "Pedido de prueba" }, ...NEW_NODES });
  assert.deepEqual(moved.change.fields, ["placement"]);
  assert.deepEqual(moved.change.previous, { placement: null }, "una unit legada no estaba en ningún árbol");
  assert.deepEqual(moved.placement, { initiative: INITIATIVE, phase: "P-000", block: "B-000" });
  const located = await getWorkItem(root, "WORK-001");
  assert.equal(located.initiative_id, INITIATIVE);
  assert.equal((await reviewUnitPlacement(root, INITIATIVE, "WORK-001")).ok, true);
  assert.equal(located.path.replaceAll("\\", "/").includes(`/queue/${INITIATIVE}/units/`), true);
  assert.equal((await tree(root, INITIATIVE)).phases[0].blocks[0].units[0].id, "U-000");

  // Reubicarla dentro de la misma initiative no la deja en dos bloques y conserva U-000.
  await placeAuthorizedUnit({ project: root, id: "WORK-001", initiativeId: INITIATIVE, phase: "P-000", blockTitle: "Auditoría" });
  const blocks = (await tree(root, INITIATIVE)).phases[0].blocks;
  assert.deepEqual(blocks.map((entry) => entry.id), ["B-001"]);
  assert.deepEqual(blocks[0].units.map((entry) => entry.id), ["U-000"]);
  const { item } = await getWorkItem(root, "WORK-001");
  assert.deepEqual(item.changes.map((entry) => entry.previous.placement), [null, { initiative: INITIATIVE, phase: "P-000", block: "B-000" }]);
  await assert.rejects(placeAuthorizedUnit({ project: root, id: "WORK-001", initiativeId: INITIATIVE, phase: "P-000", block: "B-001" }),
    /WORK-UPDATE-UNCHANGED/, "donde ya está no hay nada que mover");
});

test("una referencia <initiative>/U-000 no se mueve a otra initiative", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...unit("propia"), ...NEW_NODES });
  await assert.rejects(placeAuthorizedUnit({ project: root, id: created.id, initiativeId: "otra-iniciativa", ...NEW_NODES }),
    /UNIT-PLACE-CROSS-INITIATIVE/);
});

test("el avance de un frente se sabe sin leer el historial y coincide con el listado completo al archivar y al reagrupar", async (t) => {
  const { parent, root } = await fixture(); t.after(() => rm(parent, { recursive: true, force: true }));
  const add = (initiativeId, goal, stream) => addAuthorizedWorkItem({ project: root, initiativeId, ...unit(goal), ...NEW_NODES, ...(stream ? { stream } : {}) });
  const ventas = [await add("ventas-a", "a1", { id: "ventas", title: "Ventas" }), await add("ventas-a", "a2", "ventas"), await add("ventas-b", "b1", "ventas")];
  const otro = await add("soporte", "s1", { id: "soporte", title: "Soporte" });
  await addAuthorizedWorkItem({ project: root, initiativeId: "anterior", ...unit("legado"), assignedRole: null });
  const progress = (streams) => Object.fromEntries(streams.map((stream) => [stream.id, stream.progress]));
  const same = async (label) => assert.deepEqual(progress(await liveStreams(root)), progress(await listStreams(root)), label);
  await same("sin nada archivado");
  // Una unit archivada de una initiative viva, una initiative archivada entera y la legada a medias.
  for (const item of [ventas[0], ventas[2], otro]) await updateWorkItem(root, item.id, { status: "DONE" });
  await archiveDoneWork({ project: root });
  await same("tras archivar");
  assert.deepEqual(progress(await liveStreams(root)).ventas, { closed: 2, total: 3 });
  // Lo archivado pasa con su initiative a otro frente.
  await assignStream({ project: root, stream: "soporte", initiatives: ["ventas-b"] });
  await same("tras reagrupar una initiative archivada");
  assert.deepEqual(progress(await liveStreams(root)).soporte, { closed: 2, total: 2 });
});

// BS1 (1.4.1): el ámbito de un bloque se declaraba al nacer y ningún comando lo cambiaba; si el plan crecía sólo
// quedaba abrir otro bloque y mover la unit. work:block:scope lo amplía por el validador del árbol y con constancia,
// salvo que cambie lo ya juzgado (auditoría en curso, units cerradas) o pise la reserva viva de otra unit.
test("BS1: work:block:scope amplía el ámbito de un bloque y deja constancia; WORK-TREE-SCOPE lo ofrece", async (t) => {
  const { parent, root } = await fixture(); t.after(() => rm(parent, { recursive: true, force: true }));
  const { expandBlockScope } = await import("#work/block-scope");
  const { planningSession } = await import("./support/planning.mjs");
  await addAuthorizedWorkItem({ project: root, initiativeId: "ambito", ...unit("primera", { writeSet: ["docs/a/**"] }), ...NEW_NODES });
  const block = "ambito/B-000";
  assert.deepEqual((await tree(root, "ambito")).phases[0].blocks[0].scope, ["docs/a/**"]);
  // Hoy: una unit que escribe fuera del ámbito sólo puede ir a otro bloque.
  await assert.rejects(addAuthorizedWorkItem({ project: root, initiativeId: "ambito", ...unit("segunda", { writeSet: ["docs/b/**"] }), ...FIRST }),
    new RegExp(`WORK-TREE-SCOPE: .*amplía este con nilo work:block:scope --block ${block} --add PATH`));
  const sessionId = await planningSession(root);
  await assert.rejects(expandBlockScope({ project: root, block, add: ["docs/a/**"], reason: "Nada nuevo que cubrir aquí", sessionId }), /BLOCK-SCOPE-UNCHANGED/);
  const result = await expandBlockScope({ project: root, block, add: ["docs/b/**"], reason: "La segunda parte toca otra carpeta de documentos", sessionId });
  assert.deepEqual([result.scope, result.added, result.previous], [["docs/a/**", "docs/b/**"], ["docs/b/**"], ["docs/a/**"]]);
  assert.match(result.next, /nilo work:update --id UNIT/, "ampliar el bloque no se lo da a ninguna unit (AM1)");
  const node = (await tree(root, "ambito")).phases[0].blocks[0];
  assert.deepEqual(node.scope, ["docs/a/**", "docs/b/**"]);
  assert.deepEqual(node.scope_changes.map(({ added, reason }) => [added, reason]), [[["docs/b/**"], "La segunda parte toca otra carpeta de documentos"]]);
  // La unit que antes no cabía entra en el mismo bloque.
  const second = await addAuthorizedWorkItem({ project: root, initiativeId: "ambito", ...unit("segunda", { writeSet: ["docs/b/**"] }), ...FIRST });
  assert.deepEqual((await tree(root, "ambito")).phases[0].blocks[0].units.map((entry) => entry.work_item_id).at(-1), second.id);
});

test("BS1: work:block:scope se niega con la auditoría en curso, con units cerradas y sobre la reserva viva de otra unit", async (t) => {
  const { parent, root } = await fixture(); t.after(() => rm(parent, { recursive: true, force: true }));
  const { expandBlockScope } = await import("#work/block-scope");
  const { planningSession } = await import("./support/planning.mjs");
  const { writeBlockRun, newBlockRunId } = await import("#work/block-runs");
  const { claimWorkItem } = await import("#work/claims");
  const first = await addAuthorizedWorkItem({ project: root, initiativeId: "ambito", ...unit("primera", { writeSet: ["docs/a/**"] }), ...NEW_NODES });
  const other = await addAuthorizedWorkItem({ project: root, initiativeId: "otra", ...unit("ajena", { writeSet: ["docs/b/**"] }), ...NEW_NODES });
  const sessionId = await planningSession(root);
  const before = await tree(root, "ambito");
  const expand = (add) => expandBlockScope({ project: root, block: "ambito/B-000", add, reason: "Ampliar el bloque para la prueba", sessionId });

  // Lo que pisa la reserva viva de una unit de otro bloque.
  await claimWorkItem({ project: root, id: other.id, owner: "orquestador", role: "orchestrator", ttlSeconds: 900 });
  await assert.rejects(expand(["docs/b/**"]), (error) => error.message.startsWith(`BLOCK-SCOPE-RESERVED: docs/b/** pisa la reserva viva de ${other.id}`));

  // Con su auditoría en curso: un run de bloque vivo.
  const now = new Date().toISOString();
  await writeBlockRun(root, { run_id: newBlockRunId(), block: "ambito/B-000", status: "RUNNING", started_at: now, heartbeat_at: now });
  await assert.rejects(expand(["docs/c/**"]), /BLOCK-SCOPE-AUDITING/);
  await rm(join(root, ".Nilo", "runtime", "block-runs"), { recursive: true, force: true });

  // Con units cerradas: lo aprobado se juzgó con el ámbito de entonces.
  await updateWorkItem(root, first.id, { status: "DONE" }, null, { event: "test" });
  await assert.rejects(expand(["docs/c/**"]), /BLOCK-SCOPE-CLOSED/);
  assert.deepEqual(await tree(root, "ambito"), before, "ninguna negativa escribe");
});
