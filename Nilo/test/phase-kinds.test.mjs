import test from "node:test";
import { adoptWorkStore } from "#work/store-journal";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { NODE_SEQ_ID } from "#core/json";
import { ASSIGNABLE_ROLE_IDS } from "#agents/roles";
import { PHASE_KINDS, PHASE_KIND_IDS, phaseKindMismatches, phaseKindsFor } from "#work/phase-kinds";
import { reviewWorkAddSpec } from "#work/work-items";
import { addAuthorizedWorkItem, addWorkItemAsPlanner, placeAuthorizedUnit, writeAuthorizedWorkPlan } from "./support/planning.mjs";
import { generateWorkIndex, readWorkPlan } from "#work/work-plan";
import { CODE_UNIT } from "./support/code-cycle.mjs";

/**
 * La tabla del plan de 9.0.0 (A2), escrita aquí como dato: la prueba falla si el
 * catálogo se aparta de ella, no si se aparta de sí mismo.
 */
const TABLE = {
  exploracion: { roles: ["planner", "skill-curator"], kind: "general", deliverable: "report" },
  planeacion: { roles: ["planner", "skill-curator"], kind: "general", deliverable: "report" },
  diseno: { roles: ["product-designer", "planner"], kind: "general", deliverable: "report" },
  desarrollo: { roles: ["developer"], kind: "code", deliverable: "code" },
  verificacion: { roles: ["auditor", "security-adversary", "debugger"], kind: "general", deliverable: "report" },
  entrega: { roles: ["planner"], kind: "general", deliverable: "report" },
};

const INITIATIVE = "tipos-de-fase";

async function fixture() {
  const parent = await mkdtemp(join(tmpdir(), "nilo-phase-kinds-"));
  const root = join(parent, "project");
  await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "PhaseKinds" }));
  return { parent, root };
}

const general = (goal, role, extra = {}) => ({
  goal: `Objetivo verificable: ${goal}`, kind: "general", risk: "low", assignedRole: role,
  readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["Queda verificado"], tests: ['node -e "process.exit(0)"'], ...extra,
});

const code = (goal) => ({
  goal: `Objetivo verificable: ${goal}`, kind: "code", risk: "medium", codeUnit: CODE_UNIT,
  readSet: ["src/**"], writeSet: ["src/**"], acceptance: CODE_UNIT.acceptance.checks, tests: [CODE_UNIT.acceptance.test_command],
});

const newPhase = (kind, title = `Fase de ${kind}`, scope = kind === "desarrollo" ? ["src/**"] : ["docs/**"]) => ({ phaseTitle: title, phaseKind: kind,
  phaseDeliverable: `Lo que entrega la fase de ${kind}`, phaseExitCriteria: "Sus units terminan en DONE",
  blockTitle: "Bloque de trabajo", blockScope: scope });

async function tree(root) {
  return JSON.parse(await readFile(join(root, ".Nilo", "work", "queue", INITIATIVE, "initiative.json"), "utf8"));
}

test("el catálogo es la tabla del plan y todo rol asignable tiene un tipo de fase", () => {
  assert.deepEqual(PHASE_KIND_IDS, Object.keys(TABLE));
  for (const [kind, row] of Object.entries(TABLE)) {
    assert.deepEqual(PHASE_KINDS[kind].roles, row.roles, kind);
    assert.deepEqual(PHASE_KINDS[kind].kinds, [row.kind], kind);
    assert.deepEqual(PHASE_KINDS[kind].deliverables, [row.deliverable], kind);
  }
  for (const role of ASSIGNABLE_ROLE_IDS) assert.ok(PHASE_KIND_IDS.some((kind) => TABLE[kind].roles.includes(role)), `${role} sin tipo de fase`);
});

test("cada tipo de fase contra cada rol, kind y deliverable: admite sólo su fila", () => {
  for (const phase of PHASE_KIND_IDS) {
    for (const role of [...ASSIGNABLE_ROLE_IDS, null]) {
      for (const kind of ["general", "code"]) {
        for (const deliverable of [null, "code", "report"]) {
          const row = TABLE[phase];
          const admitted = row.roles.includes(role) && row.kind === kind && (deliverable === null || deliverable === row.deliverable);
          const unit = { kind, assigned_role: role, deliverable };
          const mismatches = phaseKindMismatches(phase, unit);
          assert.equal(mismatches.length === 0, admitted, `${phase} con ${role}/${kind}/${deliverable}: ${mismatches.join(", ")}`);
          // Dónde puede ir: sin rol, cualquier fase cuyo tipo admita su kind y su deliverable.
          const fits = row.kind === kind && (role === null || row.roles.includes(role)) && (deliverable === null || deliverable === row.deliverable);
          assert.equal(phaseKindsFor(unit).includes(phase), fits, `phaseKindsFor ${phase} con ${role}/${kind}/${deliverable}`);
        }
      }
    }
  }
});

test("una unit kind=code en una fase de diseño falla y el error nombra la fase de desarrollo que la admite", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));

  await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...general("diseñar el contrato", "product-designer"), ...newPhase("diseno") });
  // Sin fase de desarrollo todavía: el error dice cómo abrirla.
  await assert.rejects(addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...code("implementar en diseño"), phase: "P-000", block: "B-000" }),
    /PHASE-KIND-MISMATCH: diseno no admite kind=code, el rol developer, deliverable=code|PHASE-KIND-MISMATCH: diseno no admite kind=code, el rol developer.*--phase-kind desarrollo/);
  const developed = await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...code("implementar"), ...newPhase("desarrollo") });
  assert.equal((await tree(root)).phases[1].kind, "desarrollo");
  // Con ella, el rechazo la nombra.
  await assert.rejects(addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...code("otra en diseño"), phase: "P-000", block: "B-000" }),
    (error) => /PHASE-KIND-MISMATCH: diseno no admite kind=code/.test(error.message) && /P-001 \(desarrollo, --phase P-001\)/.test(error.message));
  // Y una unit de diseño no entra en la fase de desarrollo.
  await assert.rejects(addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...general("diseño en desarrollo", "product-designer"), phase: "P-001", block: "B-001" }),
    /PHASE-KIND-MISMATCH: desarrollo no admite kind=general, el rol product-designer.*P-000 \(diseno, --phase P-000\)/);
  assert.equal(developed.ref, `${INITIATIVE}/U-001`);
});

test("una unit general sin rol no entra en una fase tipada y una fase nueva sin tipo se rechaza", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));

  await assert.rejects(addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...general("sin rol", null), ...newPhase("planeacion") }),
    /PHASE-KIND-MISMATCH: planeacion no admite una unit sin rol asignado \(declara uno de planner, skill-curator\)/);
  await assert.rejects(addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...general("fase sin tipo", "planner"), ...newPhase(undefined) }),
    /UNIT-PLACEMENT-DECLARATION: la fase nueva «Fase de undefined» no declara su tipo \(--phase-kind exploracion\|planeacion\|diseno/);
  await assert.rejects(addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...general("tipo desconocido", "planner"), ...newPhase("investigacion") }),
    /PHASE-KIND-UNKNOWN/);
  const created = await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...general("con rol", "planner"), ...newPhase("planeacion") });
  assert.equal(created.placement_review.placement.phase.kind, "planeacion");
  // Una fase existente ya tiene su tipo: no se redefine al colgarle una unit.
  await assert.rejects(addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...general("redefinir", "planner"), phase: "P-000", phaseKind: "entrega", block: "B-000" }),
    /UNIT-PLACEMENT-AMBIGUOUS: --phase P-000 referencia una phase existente y --phase-kind declara una nueva/);
});

test("work:add --from exige el tipo de una fase nueva y que admita la unit, con los demás errores", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));

  const spec = (phase, extra = {}) => ({ goal: "Objetivo verificable: una unit desde fichero", kind: "general", risk: "low", assigned_role: "developer",
    read_set: ["docs/**"], write_set: ["docs/**"], acceptance: ["Queda verificado"], tests: ['node -e "process.exit(0)"'],
    placement: { initiative: INITIATIVE, phase, block: { title: "Bloque" } }, ...extra });
  const missing = await reviewWorkAddSpec({ project: root, spec: spec({ title: "Sin tipo" }) });
  assert.ok(missing.errors.some((entry) => entry.field === "placement.phase.kind" && /declara su tipo/.test(entry.problem)), JSON.stringify(missing.errors));
  const mismatch = await reviewWorkAddSpec({ project: root, spec: spec({ title: "Análisis", kind: "planeacion" }) });
  assert.ok(mismatch.errors.some((entry) => entry.field === "placement.phase.kind" && /PHASE-KIND-MISMATCH: planeacion no admite el rol developer/.test(entry.problem)), JSON.stringify(mismatch.errors));
  const flat = await reviewWorkAddSpec({ project: root, spec: { ...spec(undefined), assigned_role: "product-designer", placement: { initiative: INITIATIVE,
    phase_title: "Diseño", phase_kind: "diseno", phase_deliverable: "El contrato decidido", phase_exit_criteria: "El contrato está aprobado",
    block_title: "Bloque", block_scope: ["docs/**"] } } });
  assert.deepEqual(flat.errors, []);
  assert.equal(flat.options.phaseKind, "diseno");
});

test("work:update con placement y work:plan:write rechazan una unit en una fase que no la admite", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));

  const report = await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...general("informe", "auditor"), ...newPhase("verificacion") });
  await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...code("construir"), ...newPhase("desarrollo") });
  await assert.rejects(placeAuthorizedUnit({ project: root, id: report.id, initiativeId: INITIATIVE, phase: "P-001", block: "B-001" }),
    /PHASE-KIND-MISMATCH: desarrollo no admite kind=general, el rol auditor.*abre una fase verificacion/);

  const current = await tree(root);
  const swapped = { ...current, phases: current.phases.map((phase) => ({ ...phase, kind: phase.kind === "desarrollo" ? "verificacion" : "desarrollo" })) };
  await assert.rejects(writeAuthorizedWorkPlan({ project: root, plan: { $schema: "../schema/work-plan.schema.json", schema_version: "2.0.0", initiatives: [swapped] } }),
    /PHASE-KIND-MISMATCH: desarrollo no admite kind=general/);
  const untyped = { ...current, phases: current.phases.map(({ kind, ...phase }) => phase) };
  await assert.rejects(writeAuthorizedWorkPlan({ project: root, plan: { $schema: "../schema/work-plan.schema.json", schema_version: "2.0.0", initiatives: [untyped] } }),
    /WORK-TREE-DECLARATION: la fase P-000 «Fase de verificacion» no declara su tipo \(--phase-kind/);
});

test("los schemas del árbol validan los números de nodo con el patrón de #core/json", async () => {
  const schema = JSON.parse(await readFile(new URL("../templates/nilo/initiative-plan.schema.json", import.meta.url), "utf8"));
  assert.equal(schema.$defs.base.properties.id.pattern, NODE_SEQ_ID.source);
  assert.deepEqual(schema.$defs.phase.allOf[1].properties.kind.enum, [...PHASE_KIND_IDS, null]);
  assert.ok(schema.$defs.phase.allOf[1].required.includes("kind"));
  const consumer = JSON.parse(await readFile(new URL("../templates/nilo/consumer-status.schema.json", import.meta.url), "utf8"));
  const phaseId = new RegExp(JSON.stringify(consumer).match(/"phase_id":\{"type":"string","pattern":"((?:[^"\\]|\\.)*)"/)[1].replaceAll("\\\\", "\\"));
  assert.ok(phaseId.test("P-000") && !phaseId.test("P-ddd"));
});

test("un árbol marcado para reestructurar se lee y se trabaja, pero no admite trabajo nuevo hasta reescribirlo tipado", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));

  const created = await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...general("informe previo", "planner"), ...newPhase("planeacion") });
  // Un plan escrito entero no tiene bloques de una unit (A3, 9.0.0).
  await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...general("segundo informe previo", "planner"), phase: "P-000", block: "B-000" });
  const path = join(root, ".Nilo", "work", "queue", INITIATIVE, "initiative.json");
  const typed = await tree(root);
  // Así lo deja el upgrade: la fase legada sin tipo y el árbol marcado.
  const legacy = { ...typed, restructure_required: { reason: "fases anteriores al estándar", marked_at: "2026-09-27T00:00:00.000Z" },
    phases: typed.phases.map((phase) => ({ ...phase, kind: null })) };
  await writeFile(path, JSON.stringify(legacy, null, 2));
  // Así lo dejó el upgrade: el diario lo adopta, como `upgrade` con el almacén que encuentra (I1, 10.0.0).
  await adoptWorkStore(root);
  assert.equal((await readWorkPlan(root)).initiatives[0].phases[0].kind, null);
  assert.equal((await generateWorkIndex(root)).units[created.id].phase_id, "P-000");

  await assert.rejects(addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...general("nueva", "planner"), phase: "P-000", block: "B-000" }),
    /WORK-TREE-RESTRUCTURE-REQUIRED: tipos-de-fase es un árbol anterior al estándar de fases \(fases anteriores al estándar\).*nilo work:plan:write/);
  await assert.rejects(addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...general("nueva fase", "planner"), ...newPhase("planeacion") }),
    /WORK-TREE-RESTRUCTURE-REQUIRED/);
  await assert.rejects(placeAuthorizedUnit({ project: root, id: created.id, initiativeId: INITIATIVE, phase: "P-000", blockTitle: "Otro bloque" }),
    /WORK-TREE-RESTRUCTURE-REQUIRED/);

  // La marca no se reescribe: work:plan:write escribe el árbol ya reestructurado.
  const plan = (initiative) => ({ $schema: "../schema/work-plan.schema.json", schema_version: "2.0.0", initiatives: [initiative] });
  await assert.rejects(writeAuthorizedWorkPlan({ project: root, plan: plan(legacy) }), /WORK-PLAN-RESTRUCTURE-MARK/);
  const { restructure_required: mark, ...unmarked } = legacy;
  await assert.rejects(writeAuthorizedWorkPlan({ project: root, plan: plan(unmarked) }), /WORK-TREE-DECLARATION: la fase P-000 «Fase de planeacion» no declara su tipo/);
  await writeAuthorizedWorkPlan({ project: root, plan: plan({ ...unmarked, phases: unmarked.phases.map((phase) => ({ ...phase, kind: "planeacion" })) }) });
  const restructured = await tree(root);
  assert.equal(restructured.restructure_required, undefined);
  assert.equal(restructured.phases[0].kind, "planeacion");
  await addAuthorizedWorkItem({ project: root, initiativeId: INITIATIVE, ...general("ya admite", "planner"), phase: "P-000", block: "B-000" });

  // Sin la marca, una fase sin tipo no se lee.
  await writeFile(path, JSON.stringify({ ...restructured, phases: restructured.phases.map((phase) => ({ ...phase, kind: null })) }, null, 2));
  await assert.rejects(readWorkPlan(root), /WORK-TREE-DECLARATION: la fase P-000 «Fase de planeacion» no declara su tipo/);
});

test("work:add exige el kind: una unit sin él no cabe en ninguna fase", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  const { kind, ...sinKind } = general("sin kind", "planner");
  await assert.rejects(addWorkItemAsPlanner({ project: root, initiativeId: INITIATIVE, ...sinKind, ...newPhase("planeacion") }), /WORK-ITEM-KIND-REQUIRED/);
});
