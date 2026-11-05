import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { getWorkItem, reportWorkDefinition, reviewWorkItems, updateWorkItem } from "#work/work-items";
import { RESTRUCTURE_MARK } from "#work/phase-kinds";
import { adoptWorkStore } from "#work/store-journal";
import { projectView } from "#view/project-view";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

/**
 * Qué resuelve y publica cada initiative, cuáles no lo declaran y qué
 * dependencias hacen esperar a una por otra (N4, 19.0.0): lo muestran
 * `work:review`, `work:definition-report` y la vista, del mismo lector.
 */

const PURPOSE = "El problema que resuelve la initiative de prueba";
const RELEASE = "Lo que publica sola cuando termina";

async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-initiative-scope-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, "project");
  await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Alcance" }));
  const unit = (initiativeId, goal, extra = {}) => addAuthorizedWorkItem({ project: root, initiativeId, goal: `Objetivo verificable: ${goal}`, kind: "general",
    risk: "low", assignedRole: "orchestrator", readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["Queda verificado"], tests: ['node -e "process.exit(0)"'], ...extra });
  const pago = await unit("pagos", "registrar el pago");
  const hecho = await unit("pagos", "conciliar el pago");
  await updateWorkItem(root, hecho.id, { status: "DONE" });
  // Hacia una unit terminada de otra initiative se admite: la arista cruza, pero no hace esperar.
  const aviso = await unit("avisos", "enviar el aviso", { dependsOn: [hecho.id] });
  // Una de antes de 19.0.0: marcada sin declarar, con una dependencia hacia otra initiative sin terminar.
  const legada = await unit("legada", "migrar el aviso viejo");
  const treePath = join(root, ".Nilo", "work", "queue", "legada", "initiative.json");
  const { purpose: _purpose, release: _release, ...tree } = JSON.parse(await readFile(treePath, "utf8"));
  await writeFile(treePath, `${JSON.stringify({ ...tree, [RESTRUCTURE_MARK]: { reason: "declarar propósito y publicación (19.0.0)", marked_at: "2026-11-01T00:00:00.000Z" } }, null, 2)}\n`);
  const unitPath = (await getWorkItem(root, legada.id)).path;
  await writeFile(unitPath, `${JSON.stringify({ ...JSON.parse(await readFile(unitPath, "utf8")), depends_on: [pago.id] }, null, 2)}\n`);
  await adoptWorkStore(root);
  return { root, pago, hecho, aviso, legada };
}

test("work:review y work:definition-report dicen qué publica cada initiative, cuáles no lo declaran y qué las hace esperar", async (t) => {
  const { root, pago, legada } = await fixture(t);
  for (const report of [await reviewWorkItems(root), await reportWorkDefinition(root)]) {
    assert.equal(report.undeclared_initiatives, 1);
    assert.equal(report.cross_initiative_dependencies, 1);
    const byId = Object.fromEntries(report.initiatives.initiatives.map((entry) => [entry.id, entry]));
    assert.deepEqual(Object.keys(byId).sort(), ["avisos", "legada", "pagos"]);
    assert.deepEqual({ purpose: byId.pagos.purpose, release: byId.pagos.release, declared: byId.pagos.declared }, { purpose: PURPOSE, release: RELEASE, declared: true });
    assert.deepEqual({ purpose: byId.legada.purpose, declared: byId.legada.declared, marked: byId.legada.restructure_required },
      { purpose: null, declared: false, marked: true });
    assert.deepEqual(report.initiatives.undeclared, ["legada"]);
    assert.deepEqual(report.initiatives.cross_initiative.map((entry) => entry.problem),
      [`${legada.id} (legada) depende de ${pago.id} (pagos), que está READY`]);
    assert.match(report.initiatives.remedy, /una initiative no espera a otra/);
  }
});

test("la vista pone el propósito y la publicación en cada initiative y marca las aristas que hacen esperar a otra initiative", async (t) => {
  const { root, pago, hecho, aviso, legada } = await fixture(t);
  const view = await projectView(root);
  const byId = Object.fromEntries(view.work.initiatives.map((entry) => [entry.id, entry]));
  assert.deepEqual({ purpose: byId.avisos.purpose, release: byId.avisos.release, declared: byId.avisos.declared }, { purpose: PURPOSE, release: RELEASE, declared: true });
  assert.deepEqual({ purpose: byId.legada.purpose, release: byId.legada.release, declared: byId.legada.declared }, { purpose: null, release: null, declared: false });
  const edges = Object.fromEntries(view.work.edges.map((edge) => [`${edge.from}>${edge.to}`, edge.cross]));
  // Hacia una unit terminada de otra initiative no espera nadie: la arista no se marca.
  assert.deepEqual(edges, { [`${aviso.id}>${hecho.id}`]: false, [`${legada.id}>${pago.id}`]: true });
});
