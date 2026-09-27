import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { getWorkItem, placeWorkItem, reviewUnitPlacements, reviewWorkItems } from "#work/work-items";
import { normalizePlacement, reviewUnitPlacement } from "#work/unit-placement";
import { addAuthorizedWorkItem, placeAuthorizedWorkItem } from "./support/planning.mjs";

const INITIATIVE = "aislamiento-tenants";
const PLACEMENT = {
  phase: "IMPLEMENTACION", phaseTitle: "Implementación",
  session: "CANDIDATO", sessionTitle: "Aislamiento de candidato",
  block: "CLI-Y-GATES", blockTitle: "CLI y gates",
};

async function fixture() {
  const parent = await mkdtemp(join(tmpdir(), "nilo-placement-"));
  const root = join(parent, "project");
  await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Placement" }));
  return { parent, root };
}

function unit(id, extra = {}) {
  return {
    id, goal: `Objetivo verificable de ${id}`, kind: "general", risk: "low",
    readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["Queda verificado"],
    tests: ['node -e "process.exit(0)"'], ...extra,
  };
}

/**
 * Una unit nacida antes de 5.0.0: en `UNASSIGNED`, sin arbol.
 *
 * `work:add` ya no puede producirla, asi que el estado se siembra en disco. Es
 * exactamente lo que `work:place` existe para migrar, y sin sembrarlo no
 * quedaria forma de probar la migracion contra el producto real.
 */
async function seedLegacyUnit(root, id) {
  const created = await addAuthorizedWorkItem({ project: root, ...unit(id), ...PLACEMENT, initiativeId: "transitoria" });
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

async function tree(root, initiative) {
  return JSON.parse(await readFile(join(root, ".Nilo", "work", "queue", initiative, "initiative.json"), "utf8"));
}

test("work:add ubica la unit en la fase, sesión y bloque declarados y crea los nodos que faltan", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));

  const created = await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...unit("WORK-001"), ...PLACEMENT });
  assert.equal(created.placement_review.ok, true);
  assert.deepEqual(created.placement_review.placement.phase, { id: "IMPLEMENTACION", title: "Implementación" });

  const initiative = await tree(root, INITIATIVE);
  const [phase] = initiative.phases;
  assert.equal(phase.id, "IMPLEMENTACION");
  assert.equal(phase.title, "Implementación");
  assert.equal(phase.sessions[0].id, "CANDIDATO");
  assert.equal(phase.sessions[0].blocks[0].id, "CLI-Y-GATES");
  assert.equal(phase.sessions[0].blocks[0].units[0].work_item_id, "WORK-001");

  // Nada de "Units sin clasificar": el arbol de relleno ya no aparece.
  const titles = JSON.stringify(initiative);
  assert.equal(titles.includes("Units sin clasificar"), false);
  assert.equal(titles.includes("Planificación inicial"), false);

  // Una segunda unit reutiliza los nodos por id en vez de duplicarlos.
  await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...unit("WORK-002"), ...PLACEMENT });
  const after = await tree(root, INITIATIVE);
  assert.equal(after.phases.length, 1);
  assert.equal(after.phases[0].sessions.length, 1);
  assert.equal(after.phases[0].sessions[0].blocks[0].units.length, 2);
});

test("una unit puede caer en varios blocks distintos de la misma session", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...unit("WORK-001"), ...PLACEMENT });
  await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...unit("WORK-002"), ...PLACEMENT,
    block: "DOCUMENTACION", blockTitle: "Documentación y release" });

  const initiative = await tree(root, INITIATIVE);
  const blocks = initiative.phases[0].sessions[0].blocks;
  assert.deepEqual(blocks.map((entry) => entry.id), ["CLI-Y-GATES", "DOCUMENTACION"]);
  assert.equal(blocks[1].units[0].work_item_id, "WORK-002");
});

test("la ubicación es todo o nada y rechaza ids de relleno y renombrados silenciosos", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));

  // Media ubicacion persistida seria una unit a medio clasificar: falla antes
  // de tocar disco.
  assert.throws(() => normalizePlacement({ phase: "IMPLEMENTACION", session: "CANDIDATO" }, INITIATIVE), /UNIT-PLACEMENT-INCOMPLETE/);
  assert.throws(() => normalizePlacement({ ...PLACEMENT, phase: "minusculas" }, INITIATIVE), /UNIT-PLACEMENT-INVALID-ID/);
  // Si un id de relleno pudiera declararse a mano, dejaria de ser marca de
  // "nadie eligio esto".
  assert.throws(() => normalizePlacement({ ...PLACEMENT, phase: "AISLAMIENTO-PHASE" }, "AISLAMIENTO"), /UNIT-PLACEMENT-RESERVED-ID/);
  assert.equal(normalizePlacement({}, INITIATIVE), null);

  await assert.rejects(
    addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...unit("WORK-001"), ...PLACEMENT, phaseTitle: undefined }),
    /UNIT-PLACEMENT-TITLE-REQUIRED/,
  );
  await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...unit("WORK-001"), ...PLACEMENT });
  await assert.rejects(
    addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...unit("WORK-002"), ...PLACEMENT, phaseTitle: "Otro nombre" }),
    /UNIT-PLACEMENT-TITLE-CONFLICT/,
  );
  await assert.rejects(
    addAuthorizedWorkItem({ project: root, ...unit("WORK-003"), ...PLACEMENT }),
    /UNIT-PLACEMENT-INITIATIVE-REQUIRED/,
  );
});

test("work:add rechaza una unit sin ubicación y no crea nada", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));

  // Sin ubicacion no hay unit. El mensaje lleva la forma exacta del comando:
  // una regla absoluta que no dice como cumplirse es una pared.
  await assert.rejects(addAuthorizedWorkItem({ project: root, placed: false, ...unit("WORK-001") }), (error) => {
    assert.match(error.message, /UNIT-PLACEMENT-REQUIRED/);
    assert.match(error.message, /--phase PHASE-ID --phase-title TEXT/);
    return true;
  });
  await assert.rejects(getWorkItem(root, "WORK-001"), /Work-item inexistente/);

  // Tampoco basta con la initiative: el arbol de relleno desaparecio.
  await assert.rejects(
    addAuthorizedWorkItem({ project: root, placed: false, initiativeId: INITIATIVE, ...unit("WORK-002") }),
    /UNIT-PLACEMENT-REQUIRED/,
  );
  assert.equal((await reviewUnitPlacements(root)).units, 0, "un rechazo no deja units a medias");
});

test("work:place reubica lo existente, incluso cambiando de initiative", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  await seedLegacyUnit(root, "WORK-001");
  assert.equal((await getWorkItem(root, "WORK-001")).initiative_id, "UNASSIGNED");

  const dryRun = await placeAuthorizedWorkItem({ project: root, id: "WORK-001", initiativeId: INITIATIVE, ...PLACEMENT });
  assert.equal(dryRun.applied, false, "sin --apply no se mueve nada");
  assert.equal((await getWorkItem(root, "WORK-001")).initiative_id, "UNASSIGNED");

  const moved = await placeAuthorizedWorkItem({ project: root, id: "WORK-001", initiativeId: INITIATIVE, ...PLACEMENT, apply: true });
  assert.equal(moved.applied, true);
  assert.equal(moved.from_initiative, "UNASSIGNED");
  assert.equal(moved.to_initiative, INITIATIVE);

  const located = await getWorkItem(root, "WORK-001");
  assert.equal(located.initiative_id, INITIATIVE);
  assert.equal((await reviewUnitPlacement(root, INITIATIVE, "WORK-001")).ok, true);
  assert.equal((await reviewUnitPlacements(root)).unplaced, 0);

  // El fichero se movio: no puede quedar una copia en la initiative anterior.
  assert.equal(located.path.replaceAll("\\", "/").includes(`/queue/${INITIATIVE}/units/`), true);
});

test("reubicar dentro de la misma initiative no deja la unit en dos blocks", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...unit("WORK-001"), ...PLACEMENT });
  await placeAuthorizedWorkItem({ project: root, id: "WORK-001", initiativeId: INITIATIVE, ...PLACEMENT,
    block: "AUDITORIA", blockTitle: "Auditoría del candidato", apply: true });

  const initiative = await tree(root, INITIATIVE);
  const blocks = initiative.phases[0].sessions[0].blocks;
  // El bloque anterior queda vacio y se poda: dos blocks declarando la misma
  // unit dejarian el plan sin una respuesta unica a donde vive.
  assert.deepEqual(blocks.map((entry) => entry.id), ["AUDITORIA"]);
  assert.equal(blocks[0].units.length, 1);
});
