import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { getWorkItem, reviewUnitPlacements, updateWorkItem } from "#work/work-items";
import { archiveDoneWork } from "#work/work-plan";
import { normalizePlacement, reviewUnitPlacement } from "#work/unit-placement";
import { addAuthorizedWorkItem, addWorkItemAsPlanner, placeAuthorizedWorkItem, writeAuthorizedWorkPlan } from "./support/planning.mjs";

const INITIATIVE = "aislamiento-tenants";
const NEW_NODES = { phaseTitle: "Implementación", phaseKind: "analisis", sessionTitle: "Aislamiento de candidato", blockTitle: "CLI y gates" };
const FIRST = { phase: "P-000", session: "S-000", block: "B-000" };
const NEW_PHASE = { phaseTitle: "Nueva", phaseKind: "analisis", phaseDeliverable: "El análisis entregado", phaseExitCriteria: "El análisis está revisado" };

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
    assignedRole: "planner", readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["Queda verificado"],
    tests: ['node -e "process.exit(0)"'], ...extra,
  };
}

async function tree(root, initiative) {
  return JSON.parse(await readFile(join(root, ".Nilo", "work", "queue", initiative, "initiative.json"), "utf8"));
}

/**
 * Una unit nacida antes de 5.0.0: en `UNASSIGNED`, sin arbol y con su id legado.
 *
 * `work:add` ya no puede producirla, asi que el estado se siembra en disco. Es
 * exactamente lo que `work:place` existe para migrar.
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
  return created;
}

test("la primera unit de una initiative nueva queda en P-000/S-000/B-000/U-000 con su referencia", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));

  const created = await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...unit("primera"), ...NEW_NODES });
  assert.equal(created.id, `${INITIATIVE}/U-000`);
  assert.equal(created.ref, `${INITIATIVE}/U-000`);
  assert.match(created.path, /^\.Nilo\/work\/queue\/aislamiento-tenants\/units\/.+\.json$/);
  assert.deepEqual(created.placement_review.placement.phase, { id: "P-000", title: "Implementación", kind: "analisis" });

  const initiative = await tree(root, INITIATIVE);
  const [phase] = initiative.phases;
  assert.deepEqual([phase.id, phase.sessions[0].id, phase.sessions[0].blocks[0].id], ["P-000", "S-000", "B-000"]);
  assert.deepEqual(phase.sessions[0].blocks[0].units[0], { id: "U-000", title: created.goal, status: "READY", work_item_id: `${INITIATIVE}/U-000` });
  assert.deepEqual(initiative.sequences, { phase: 1, session: 1, block: 1, unit: 1 });
  // Nada de "Units sin clasificar": el arbol de relleno ya no aparece.
  assert.equal(JSON.stringify(initiative).includes("Units sin clasificar"), false);

  // La segunda referencia los nodos por su número y recibe el siguiente de unit.
  const second = await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...unit("segunda"), ...FIRST });
  assert.equal(second.id, `${INITIATIVE}/U-001`);
  const after = await tree(root, INITIATIVE);
  assert.equal(after.phases.length, 1);
  assert.equal(after.phases[0].sessions[0].blocks[0].units.length, 2);
  // La unit se lee por su referencia completa.
  assert.equal((await getWorkItem(root, `${INITIATIVE}/U-001`)).initiative_id, INITIATIVE);
});

test("la numeración es secuencial en toda la initiative, no por padre", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...unit("base"), ...NEW_NODES });
  // Una sesión nueva en P-000 con su bloque: S-001 y B-001.
  await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...unit("otra sesión"), phase: "P-000", sessionTitle: "Segunda sesión", blockTitle: "Bloque de la segunda" });
  // Un bloque nuevo de vuelta en S-000: es el tercero de la initiative (B-002), no el segundo de su sesión.
  const third = await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...unit("tercer bloque"), phase: "P-000", session: "S-000", blockTitle: "Otro bloque de S-000" });
  assert.equal(third.placement_review.placement.block.id, "B-002");
  // Una fase nueva: P-001, con S-002 y B-003.
  const other = await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...unit("otra fase"), phaseTitle: "Entrega", phaseKind: "entrega", sessionTitle: "Pruebas", blockTitle: "Integración" });
  assert.deepEqual(Object.values(other.placement_review.placement).map((node) => node.id), ["P-001", "S-002", "B-003"]);
  assert.equal(other.id, `${INITIATIVE}/U-003`);
  // Otra initiative empieza en 000.
  const fresh = await addAuthorizedWorkItem({ project: root, initiativeId: "otra-iniciativa", ...unit("otra initiative"), ...NEW_NODES });
  assert.equal(fresh.id, "otra-iniciativa/U-000");
});

test("la ubicación es todo o nada y el planner no elige ids", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));

  // Media ubicacion persistida seria una unit a medio clasificar: falla antes de tocar disco.
  assert.throws(() => normalizePlacement({ phase: "P-000", session: "S-000" }), /UNIT-PLACEMENT-INCOMPLETE/);
  for (const phase of ["IMPLEMENTACION", "S-000", "P-00", "p-000"]) {
    assert.throws(() => normalizePlacement({ ...FIRST, phase }), /UNIT-PLACEMENT-ID-ASSIGNED/, phase);
  }
  assert.throws(() => normalizePlacement({ ...FIRST, phaseTitle: "Otra" }), /UNIT-PLACEMENT-AMBIGUOUS/);
  assert.throws(() => normalizePlacement({ ...NEW_PHASE, session: "S-000", block: "B-000" }), /UNIT-PLACEMENT-PARENT-NEW/);
  assert.throws(() => normalizePlacement({ ...NEW_PHASE, sessionTitle: "ab", blockTitle: "Bloque" }), /UNIT-PLACEMENT-INVALID-TITLE/);
  assert.throws(() => normalizePlacement({ phase: { id: "P-009", title: "Con id" }, sessionTitle: "Sesión", blockTitle: "Bloque" }), /UNIT-PLACEMENT-ID-ASSIGNED/);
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
  assert.equal((await reviewUnitPlacements(root)).units, 1, "un rechazo no deja units a medias");
});

test("work:add rechaza una unit sin ubicación y dice cómo declararla", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  await assert.rejects(addAuthorizedWorkItem({ project: root, placed: false, initiativeId: INITIATIVE, ...unit("sin ubicación") }), (error) => {
    assert.match(error.message, /UNIT-PLACEMENT-REQUIRED/);
    assert.match(error.message, /--phase P-000 --session S-000 --block B-000/);
    assert.match(error.message, /--phase-title TEXT --phase-kind analisis\|diseno\|desarrollo\|verificacion\|entrega --phase-deliverable TEXT --phase-exit-criteria TEXT --session-title TEXT --session-goal TEXT --block-title TEXT --block-scope PATH/);
    return true;
  });
  assert.equal((await reviewUnitPlacements(root)).units, 0, "un rechazo no deja units a medias");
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
  assert.deepEqual(Object.values(reopened.placement_review.placement).map((node) => node.id), ["P-001", "S-001", "B-001"]);
});

test("work:plan:write numera los nodos nuevos y rechaza un id que Nilo no asignó", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  const first = await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...unit("primera"), ...NEW_NODES });
  const second = await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...unit("segunda"), ...FIRST });
  const plan = (phases) => ({ project: root, plan: { $schema: "../schema/work-plan.schema.json", schema_version: "2.0.0",
    initiatives: [{ id: INITIATIVE, title: "Aislamiento", status: "READY", phases }] } });
  const units = [{ title: "Primera", work_item_id: first.id }, { title: "Segunda", work_item_id: second.id }];

  for (const phases of [
    [{ id: "FASE-INVENTADA", title: "Fase", sessions: [{ title: "Sesión", blocks: [{ title: "Bloque", units }] }] }],
    [{ id: "P-007", title: "Fase", sessions: [{ title: "Sesión", blocks: [{ title: "Bloque", units }] }] }],
    [{ id: "P-000", title: "Fase", sessions: [{ id: "S-003", title: "Sesión", blocks: [{ title: "Bloque", units }] }] }],
    [{ title: "Fase", sessions: [{ title: "Sesión", blocks: [{ title: "Bloque", units: [{ ...units[0], id: "U-009" }, units[1]] }] }] }],
  ]) await assert.rejects(writeAuthorizedWorkPlan(plan(phases)), /WORK-PLAN-ID-FOREIGN/);

  // P-000 se conserva, la sesión y el bloque nuevos se numeran y las units conservan su número.
  const written = await writeAuthorizedWorkPlan(plan([{ id: "P-000", title: "Implementación", kind: "analisis", sessions: [
    { id: "S-000", title: "Aislamiento", blocks: [{ id: "B-000", title: "CLI", units: [units[0]] }] },
    { title: "Documentación", blocks: [{ title: "Guías", units: [units[1]] }] }] }]));
  const [phase] = written.initiatives[0].phases;
  assert.deepEqual(phase.sessions.map((session) => session.id), ["S-000", "S-001"]);
  assert.deepEqual(phase.sessions.map((session) => session.blocks[0].id), ["B-000", "B-001"]);
  assert.deepEqual(phase.sessions.map((session) => session.blocks[0].units[0].id), ["U-000", "U-001"]);
});

test("work:place ubica una unit legada y conserva su número al reubicarla", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  await seedLegacyUnit(root, "WORK-001");
  assert.equal((await getWorkItem(root, "WORK-001")).initiative_id, "UNASSIGNED");

  const dryRun = await placeAuthorizedWorkItem({ project: root, id: "WORK-001", initiativeId: INITIATIVE, ...NEW_NODES });
  assert.equal(dryRun.applied, false, "sin --apply no se mueve nada");
  const moved = await placeAuthorizedWorkItem({ project: root, id: "WORK-001", initiativeId: INITIATIVE, ...NEW_NODES, apply: true });
  assert.equal(moved.to_initiative, INITIATIVE);
  const located = await getWorkItem(root, "WORK-001");
  assert.equal(located.initiative_id, INITIATIVE);
  assert.equal((await reviewUnitPlacement(root, INITIATIVE, "WORK-001")).ok, true);
  assert.equal(located.path.replaceAll("\\", "/").includes(`/queue/${INITIATIVE}/units/`), true);
  assert.equal((await tree(root, INITIATIVE)).phases[0].sessions[0].blocks[0].units[0].id, "U-000");

  // Reubicarla dentro de la misma initiative no la deja en dos bloques y conserva U-000.
  await placeAuthorizedWorkItem({ project: root, id: "WORK-001", initiativeId: INITIATIVE, phase: "P-000", session: "S-000", blockTitle: "Auditoría", apply: true });
  const blocks = (await tree(root, INITIATIVE)).phases[0].sessions[0].blocks;
  assert.deepEqual(blocks.map((entry) => entry.id), ["B-001"]);
  assert.deepEqual(blocks[0].units.map((entry) => entry.id), ["U-000"]);
});

test("una referencia <initiative>/U-000 no se mueve a otra initiative", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...unit("propia"), ...NEW_NODES });
  await assert.rejects(placeAuthorizedWorkItem({ project: root, id: created.id, initiativeId: "otra-iniciativa", ...NEW_NODES, apply: true }),
    /UNIT-PLACE-CROSS-INITIATIVE/);
});
