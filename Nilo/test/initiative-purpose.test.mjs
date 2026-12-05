import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { reviewWorkAddSpec } from "#work/work-items";
import { initiativeTreeErrors } from "#work/unit-placement";
import { NODE_DECLARATIONS, RESTRUCTURE_MARK } from "#work/phase-kinds";
import { addAuthorizedWorkItem, addWorkItemAsPlanner, writeWorkPlanAsPlanner } from "./support/planning.mjs";

/**
 * La initiative declara qué resuelve y qué publica (N1, 19.0.0). Era el único
 * nivel del árbol sin declaración y es el que el propietario ve llegar a
 * producción: sin `purpose` ni `release`, nada podía pedir que resolviera un solo
 * problema ni mostrar qué publica sola.
 */

const INITIATIVE = "avisos-de-pago";
const DECLARED = { initiativePurpose: "Avisar al cliente de un pago fallido", initiativeRelease: "El cliente recibe un correo cuando su pago falla" };
const NEW_NODES = { phaseTitle: "Análisis", phaseKind: "planeacion", phaseDeliverable: "El análisis del aviso", phaseExitCriteria: "El análisis está revisado",
  blockTitle: "Analizar el aviso", blockScope: ["docs/**"] };

async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-initiative-purpose-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, "project");
  await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Propósito" }));
  return root;
}

const unit = (extra = {}) => ({ goal: "Analizar cómo avisar de un pago fallido", kind: "general", risk: "low", assignedRole: "orchestrator",
  readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["El análisis queda escrito"], tests: ['node -e "process.exit(0)"'], ...extra });
const treePath = (root, id) => join(root, ".Nilo", "work", "queue", id, "initiative.json");
const readTree = async (root, id) => JSON.parse(await readFile(treePath(root, id), "utf8"));
const missing = (path) => access(path).then(() => false, () => true);

test("la initiative declara purpose y release, con sus flags", () => {
  assert.deepEqual(NODE_DECLARATIONS.initiative, { purpose: "--initiative-purpose", release: "--initiative-release" });
});

for (const [omitted, flag] of [["initiativePurpose", "--initiative-purpose"], ["initiativeRelease", "--initiative-release"]]) {
  test(`work:add rechaza una initiative nueva sin ${flag} y no escribe nada`, async (t) => {
    const root = await fixture(t);
    const { [omitted]: _, ...declared } = DECLARED;
    await assert.rejects(addWorkItemAsPlanner({ project: root, initiativeId: INITIATIVE, ...unit(), ...NEW_NODES, ...declared }),
      new RegExp(`WORK-TREE-DECLARATION: la initiative ${INITIATIVE} «[^»]+» no declara ${omitted === "initiativePurpose" ? "purpose" : "release"} \\(${flag} TEXT`));
    assert.equal(await missing(treePath(root, INITIATIVE)), true, "el rechazo no deja árbol");
  });
}

test("work:add con purpose y release crea la initiative con ellas, y una unit más no las repite", async (t) => {
  const root = await fixture(t);
  await addWorkItemAsPlanner({ project: root, initiativeId: INITIATIVE, ...unit(), ...NEW_NODES,
    stream: { id: "avisos-de-pago", title: "Avisos de pago" }, initiativePurpose: `  ${DECLARED.initiativePurpose} `, initiativeRelease: DECLARED.initiativeRelease });
  const tree = await readTree(root, INITIATIVE);
  assert.equal(tree.purpose, DECLARED.initiativePurpose);
  assert.equal(tree.release, DECLARED.initiativeRelease);

  // Una initiative que existe ya tiene lo que declara: no se redefine al colgarle una unit.
  await assert.rejects(addWorkItemAsPlanner({ project: root, initiativeId: INITIATIVE, ...unit({ goal: "Analizar el texto del aviso de pago" }),
    phase: "P-000", block: "B-000", initiativePurpose: "Otro propósito distinto" }),
  /UNIT-PLACEMENT-AMBIGUOUS: la initiative avisos-de-pago ya existe y declara su propósito y su publicación; --initiative-purpose sólo declara una nueva.*work:plan:write/);
  await addWorkItemAsPlanner({ project: root, initiativeId: INITIATIVE, ...unit({ goal: "Analizar el texto del aviso de pago" }), phase: "P-000", block: "B-000" });
  assert.equal((await readTree(root, INITIATIVE)).purpose, DECLARED.initiativePurpose);
});

test("work:add --from declara la initiative con initiative_purpose e initiative_release, planas o en placement", async (t) => {
  const root = await fixture(t);
  const placement = { initiative: INITIATIVE, phase: { title: "Análisis", kind: "planeacion", deliverable: "El análisis del aviso", exit_criteria: "El análisis está revisado" },
    block: { title: "Analizar el aviso", scope: ["docs/**"] } };
  const spec = { goal: "Analizar cómo avisar de un pago fallido", kind: "general", assigned_role: "orchestrator", write_set: ["docs/**"],
    acceptance: ["El análisis queda escrito"], placement };
  const flat = await reviewWorkAddSpec({ project: root, spec: { ...spec, initiative_purpose: DECLARED.initiativePurpose, initiative_release: DECLARED.initiativeRelease } });
  assert.deepEqual(flat.errors, []);
  assert.equal(flat.options.initiativePurpose, DECLARED.initiativePurpose);
  assert.equal(flat.options.initiativeRelease, DECLARED.initiativeRelease);
  const nested = await reviewWorkAddSpec({ project: root, spec: { ...spec, placement: { ...placement, initiative_purpose: DECLARED.initiativePurpose,
    initiative_release: DECLARED.initiativeRelease } } });
  assert.deepEqual(nested.errors, []);
  assert.equal(nested.options.initiativeRelease, DECLARED.initiativeRelease);

  const { options } = await reviewWorkAddSpec({ project: root, spec: { ...spec, initiative_purpose: DECLARED.initiativePurpose } });
  await assert.rejects(addWorkItemAsPlanner({ project: root, ...options }), /WORK-TREE-DECLARATION: la initiative avisos-de-pago .* no declara release/);
  await addWorkItemAsPlanner({ project: root, ...flat.options, stream: { id: "avisos-de-pago", title: "Avisos de pago" } });
  assert.equal((await readTree(root, INITIATIVE)).release, DECLARED.initiativeRelease);
});

test("work:plan:write exige purpose y release a cada initiative que escribe", async (t) => {
  const root = await fixture(t);
  const created = await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...unit(), ...NEW_NODES, ...DECLARED });
  const tree = await readTree(root, INITIATIVE);
  const { purpose, release, ...undeclared } = tree;
  await assert.rejects(writeWorkPlanAsPlanner({ project: root, plan: { $schema: "../schema/work-plan.schema.json", schema_version: "2.0.0", initiatives: [undeclared] } }),
    /WORK-TREE-DECLARATION: la initiative avisos-de-pago «[^»]+» no declara purpose[\s\S]*WORK-TREE-DECLARATION: la initiative avisos-de-pago «[^»]+» no declara release/);
  await assert.rejects(writeWorkPlanAsPlanner({ project: root, plan: { $schema: "../schema/work-plan.schema.json", schema_version: "2.0.0", initiatives: [{ ...tree, purpose: "  " }] } }), /no declara purpose/);
  const written = await writeWorkPlanAsPlanner({ project: root, plan: { $schema: "../schema/work-plan.schema.json", schema_version: "2.0.0", initiatives: [{ ...tree, release: "El cliente recibe el correo del pago fallido" }] } });
  assert.equal(written.initiatives[0].release, "El cliente recibe el correo del pago fallido");
  assert.equal(written.initiatives[0].phases[0].blocks[0].units[0].work_item_id, created.id);
});

test("un árbol marcado para reestructurar sigue legible sin purpose ni release; sin la marca, le faltan", () => {
  const tree = { id: INITIATIVE, title: "Avisos de pago", status: "READY", phases: [{ id: "P-000", title: "Análisis", status: "READY", kind: "planeacion",
    deliverable: "El análisis del aviso", exit_criteria: "El análisis está revisado",
    blocks: [{ id: "B-000", title: "Analizar", status: "READY", scope: ["docs/**"], units: [{ id: "U-000", title: "Analizar", status: "READY", work_item_id: `${INITIATIVE}/U-000` }] }] }] };
  const items = new Map([[`${INITIATIVE}/U-000`, { id: `${INITIATIVE}/U-000`, kind: "general", assigned_role: "orchestrator", write_set: ["docs/**"] }]]);
  assert.deepEqual(initiativeTreeErrors(tree, items).filter((entry) => entry.includes("initiative")).map((entry) => entry.replace(/ \(.*$/, "")), [
    `WORK-TREE-DECLARATION: la initiative ${INITIATIVE} «Avisos de pago» no declara purpose`,
    `WORK-TREE-DECLARATION: la initiative ${INITIATIVE} «Avisos de pago» no declara release`,
  ]);
  assert.deepEqual(initiativeTreeErrors({ ...tree, [RESTRUCTURE_MARK]: { reason: "declarar propósito y publicación", marked_at: "2026-11-01T00:00:00.000Z" } }, items), []);
  assert.deepEqual(initiativeTreeErrors({ ...tree, purpose: DECLARED.initiativePurpose, release: DECLARED.initiativeRelease }, items), []);
});
