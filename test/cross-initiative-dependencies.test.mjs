import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { getWorkItem, updateWorkItem } from "#work/work-items";
import { archiveDoneWork } from "#work/work-plan";
import { crossInitiativeDependencies } from "#work/initiative-dependencies";
import { addAuthorizedWorkItem, placeAuthorizedUnit, updateAuthorizedUnit, writeAuthorizedWorkPlan } from "./support/planning.mjs";

/**
 * Una initiative no espera a otra (N2, 19.0.0). El grafo no conocía la frontera
 * de la initiative: una unit podía depender de una unit sin terminar de otra, y
 * entonces su initiative no llegaba a producción hasta que la otra terminara.
 * Toda escritura que deja un `depends_on` cruzado hacia una unit sin terminar se
 * rechaza con su remedio; hacia una unit ya terminada se admite, porque esa
 * parte ya está publicada y no hace esperar a nadie.
 */

const PAGOS = "pagos";
const AVISOS = "avisos";
const REASON = "El plan cambió tras revisar las initiatives";

async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-cross-initiative-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, "project");
  await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Cruzadas" }));
  return root;
}

const unit = (goal, extra = {}) => ({ goal: `Objetivo verificable: ${goal}`, kind: "general", risk: "low", assignedRole: "orchestrator",
  readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["Queda verificado"], tests: ['node -e "process.exit(0)"'], ...extra });
const add = (root, initiativeId, goal, extra = {}) => addAuthorizedWorkItem({ project: root, initiativeId, ...unit(goal, extra) });
const unitFiles = async (root, initiative) => JSON.parse(await readFile(join(root, ".Nilo", "work", "queue", initiative, "initiative.json"), "utf8"));
const CROSS = /WORK-DEPENDENCY-CROSS-INITIATIVE: [\s\S]*una initiative no espera a otra[\s\S]*misma initiative[\s\S]*degradación elegante/;

test("crossInitiativeDependencies: sólo las referencias que cruzan de initiative, con si ya están cumplidas", () => {
  const live = [
    { id: "pagos/U-000", initiative: PAGOS, item: { status: "READY", depends_on: [] } },
    { id: "pagos/U-001", initiative: PAGOS, item: { status: "READY", depends_on: ["pagos/U-000"] } },
    { id: "avisos/U-000", initiative: AVISOS, item: { status: "READY", depends_on: ["pagos/U-000", "pagos/U-009", "pagos/U-008"] } },
    { id: "avisos/U-001", initiative: AVISOS, item: { status: "BLOCKED", depends_on: ["pagos/U-001"] } },
  ];
  const archived = new Map([["pagos/U-009", { initiative: PAGOS, status: "DONE" }], ["pagos/U-008", { initiative: PAGOS, status: "REMOVED" }]]);
  assert.deepEqual(crossInitiativeDependencies(live, archived), [
    { from: "avisos/U-000", from_initiative: AVISOS, to: "pagos/U-000", to_initiative: PAGOS, status: "READY", satisfied: false },
    { from: "avisos/U-000", from_initiative: AVISOS, to: "pagos/U-009", to_initiative: PAGOS, status: "DONE", satisfied: true },
    { from: "avisos/U-000", from_initiative: AVISOS, to: "pagos/U-008", to_initiative: PAGOS, status: "REMOVED", satisfied: false },
    { from: "avisos/U-001", from_initiative: AVISOS, to: "pagos/U-001", to_initiative: PAGOS, status: "READY", satisfied: false },
  ]);
});

test("work:add rechaza depender de una unit sin terminar de otra initiative, sin escribir; dentro de la misma se admite", async (t) => {
  const root = await fixture(t);
  const pago = await add(root, PAGOS, "registrar el pago fallido");
  await add(root, PAGOS, "reintentar el pago fallido", { dependsOn: [pago.id] });
  await add(root, AVISOS, "redactar el aviso");
  const before = await unitFiles(root, AVISOS);
  await assert.rejects(add(root, AVISOS, "enviar el aviso del pago", { dependsOn: [pago.id] }), (error) => {
    assert.match(error.message, CROSS);
    assert.match(error.message, new RegExp(`avisos/U-001 \\(avisos\\) depende de ${pago.id} \\(pagos\\), que está READY`));
    return true;
  });
  assert.deepEqual(await unitFiles(root, AVISOS), before, "el rechazo no toca el árbol");
});

test("work:add admite depender de una unit de otra initiative ya terminada, viva o archivada", async (t) => {
  const root = await fixture(t);
  const pago = await add(root, PAGOS, "registrar el pago fallido");
  await add(root, PAGOS, "reintentar el pago fallido");
  await updateWorkItem(root, pago.id, { status: "DONE" });
  const live = await add(root, AVISOS, "enviar el aviso del pago", { dependsOn: [pago.id] });
  assert.deepEqual(live.depends_on, [pago.id]);
  await archiveDoneWork({ project: root });
  assert.equal((await getWorkItem(root, pago.id)).archived, true);
  const archived = await add(root, AVISOS, "reenviar el aviso del pago", { dependsOn: [pago.id] });
  assert.deepEqual(archived.depends_on, [pago.id]);
});

test("work:update que añade una dependencia cruzada sin terminar se rechaza; quitarla o una de la misma initiative se admite", async (t) => {
  const root = await fixture(t);
  const pago = await add(root, PAGOS, "registrar el pago fallido");
  const hermana = await add(root, AVISOS, "redactar el aviso");
  const aviso = await add(root, AVISOS, "enviar el aviso del pago");
  const raw = await readFile((await getWorkItem(root, aviso.id)).path, "utf8");
  await assert.rejects(updateAuthorizedUnit({ project: root, id: aviso.id, spec: { depends_on: [pago.id] }, reason: REASON }), CROSS);
  assert.equal(await readFile((await getWorkItem(root, aviso.id)).path, "utf8"), raw);
  const { item } = await updateAuthorizedUnit({ project: root, id: aviso.id, spec: { depends_on: [hermana.id] }, reason: REASON });
  assert.deepEqual(item.depends_on, [hermana.id]);
});

const AVISOS_STREAM = { id: "avisos", title: "Avisos de pago" };

test("work:update con placement no deja cruzada ni una dependencia propia ni una ajena", async (t) => {
  const root = await fixture(t);
  const pago = await add(root, PAGOS, "registrar el pago fallido");
  // Un id legado no lleva su initiative en la referencia: es el único que puede cambiar de initiative.
  const propia = await add(root, PAGOS, "conciliar el pago", { id: "CONCILIAR-PAGO", dependsOn: [pago.id] });
  await assert.rejects(placeAuthorizedUnit({ project: root, id: propia.id, initiativeId: AVISOS, stream: AVISOS_STREAM, phaseTitle: "Análisis", phaseKind: "planeacion", blockTitle: "Mover" }),
    new RegExp(`CONCILIAR-PAGO \\(avisos\\) depende de ${pago.id} \\(pagos\\)`));
  const ajena = await add(root, PAGOS, "cobrar el pago", { id: "COBRAR-PAGO" });
  await add(root, PAGOS, "confirmar el cobro", { dependsOn: [ajena.id] });
  await assert.rejects(placeAuthorizedUnit({ project: root, id: ajena.id, initiativeId: AVISOS, stream: AVISOS_STREAM, phaseTitle: "Análisis", phaseKind: "planeacion", blockTitle: "Mover" }),
    /pagos\/U-\d{3} \(pagos\) depende de COBRAR-PAGO \(avisos\)/);
  assert.equal((await getWorkItem(root, ajena.id)).initiative_id, PAGOS, "el rechazo no mueve la unit");
});

test("work:plan:write no mueve una unit de initiative: cada árbol sólo lleva las suyas", async (t) => {
  const root = await fixture(t);
  const pago = await add(root, PAGOS, "registrar el pago fallido");
  await add(root, AVISOS, "redactar el aviso");
  const pagos = await unitFiles(root, PAGOS);
  const avisos = await unitFiles(root, AVISOS);
  const { id: _number, ...foreign } = pagos.phases[0].blocks[0].units[0];
  avisos.phases[0].blocks[0].units.push(foreign);
  const bare = ({ $schema, schema_version: version, ...tree }) => tree;
  const plan = (initiatives) => ({ project: root, plan: { $schema: "../schema/work-plan.schema.json", schema_version: "2.0.0", initiatives: initiatives.map(bare) } });
  // Llevarla al árbol de avisos, con o sin pagos en el plan, la saca de su initiative: el árbol lo rechaza.
  await assert.rejects(writeAuthorizedWorkPlan(plan([avisos])), new RegExp(`fuera de su iniciativa: ${pago.id}`));
  // Y dejar pagos como está la pone en dos árboles.
  await assert.rejects(writeAuthorizedWorkPlan(plan([pagos, avisos])), new RegExp(`fuera de su iniciativa: ${pago.id}|una unit en más de un block`));
  assert.equal((await getWorkItem(root, pago.id)).initiative_id, PAGOS);
  assert.deepEqual(await unitFiles(root, PAGOS), pagos);
});
