import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { TREE_LIMITS, declarationErrors } from "#work/phase-kinds";
import { initiativeTreeErrors } from "#work/unit-placement";
import { readWorkPlan, reconcileWorkTree } from "#work/work-plan";
import { getWorkItem, listWorkItems, reviewWorkAddSpec } from "#work/work-items";
import { CODE_UNIT } from "./support/code-cycle.mjs";
import { addAuthorizedWorkItem, addWorkItemAsPlanner, amendAuthorizedContract, placeAuthorizedWorkItem, writeAuthorizedWorkPlan, writeWorkPlanAsPlanner } from "./support/planning.mjs";

const INITIATIVE = "estandar-arbol";

async function fixture() {
  const parent = await mkdtemp(join(tmpdir(), "nilo-tree-standard-"));
  const root = join(parent, "project");
  await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "TreeStandard" }));
  return { parent, root };
}

const unit = (goal, writeSet = ["docs/**"]) => ({
  project: undefined, initiativeId: INITIATIVE, goal: `Objetivo verificable: ${goal}`, kind: "general", assignedRole: "planner", risk: "low",
  readSet: ["docs/**"], writeSet, acceptance: ["Queda verificado"], tests: ['node -e "process.exit(0)"'],
});

const PHASE = { phaseTitle: "Análisis", phaseKind: "planeacion", phaseDeliverable: "El análisis del sistema", phaseExitCriteria: "El análisis está revisado" };
const BLOCK = { blockTitle: "Bloque", blockScope: ["docs/**"] };

async function tree(root) {
  return JSON.parse(await readFile(join(root, ".Nilo", "work", "queue", INITIATIVE, "initiative.json"), "utf8"));
}

/** Un árbol en memoria con `counts` hijos por nivel y todo declarado. */
function built({ blocks = 1, units = 1 } = {}) {
  let n = 0;
  const items = new Map();
  const phase = { id: "P-000", title: "Fase", status: "READY", kind: "planeacion", deliverable: "El análisis", exit_criteria: "Revisado", blocks: [] };
  for (let b = 0; b < blocks; b += 1) {
    const block = { id: `B-${String(b).padStart(3, "0")}`, title: "Bloque", status: "READY", scope: ["docs/**"], units: [] };
    for (let u = 0; u < units; u += 1) {
      const ref = `${INITIATIVE}/U-${String(n).padStart(3, "0")}`;
      block.units.push({ id: ref.slice(-5), title: "Unit", status: "READY", work_item_id: ref });
      items.set(ref, { id: ref, kind: "general", assigned_role: "planner", deliverable: null, write_set: ["docs/notas.md"] });
      n += 1;
    }
    phase.blocks.push(block);
  }
  return { tree: { id: INITIATIVE, title: "Estándar", status: "READY", phases: [phase] }, items };
}

/** El mismo árbol con sus bloques colgando de una sesión, como lo dejaba 8.x. */
function withSession(tree) {
  return { ...tree, phases: tree.phases.map(({ blocks, ...phase }) => ({ ...phase,
    sessions: [{ id: "S-000", title: "Sesión", status: "READY", goal: "Analizar", blocks }] })) };
}

test("el árbol mínimo 1·1·1 cumple y el tope de units admite su límite y rechaza uno más", () => {
  assert.deepEqual(initiativeTreeErrors(built().tree, built().items), []);
  assert.deepEqual(initiativeTreeErrors(built({ blocks: 9 }).tree, built({ blocks: 9 }).items), [], "una fase no tiene tope de bloques");
  const cases = [
    ["units", { units: TREE_LIMITS.units_per_block }, { units: TREE_LIMITS.units_per_block + 1 }, /el bloque B-000 «Bloque» tiene 5 units y el máximo es 4; abre otro bloque con --block-title TEXT --block-scope PATH/],
  ];
  for (const [label, atLimit, above, message] of cases) {
    const ok = built(atLimit); const over = built(above);
    assert.deepEqual(initiativeTreeErrors(ok.tree, ok.items), [], `${label} en su límite`);
    const errors = initiativeTreeErrors(over.tree, over.items);
    assert.equal(errors.length, 1, `${label} uno por encima: ${errors.join("\n")}`);
    assert.match(errors[0], /^WORK-TREE-LIMIT: /);
    assert.match(errors[0], message);
  }
});

test("cada nivel declara lo suyo y el validador devuelve todos los incumplimientos a la vez", () => {
  const { tree: base, items } = built({ units: 5 });
  const phase = base.phases[0];
  const broken = { ...base, phases: [{ ...phase, exit_criteria: undefined, deliverable: "ab", blocks: [{ ...phase.blocks[0], scope: ["src/**"] }] }] };
  const errors = initiativeTreeErrors(broken, items);
  assert.ok(errors.some((entry) => /la fase P-000 «Fase» no declara deliverable \(--phase-deliverable TEXT, al menos 3 caracteres\)/.test(entry)), errors.join("\n"));
  assert.ok(errors.some((entry) => /la fase P-000 «Fase» no declara exit_criteria/.test(entry)));
  assert.ok(errors.some((entry) => /WORK-TREE-LIMIT: el bloque B-000/.test(entry)));
  assert.equal(errors.filter((entry) => /^WORK-TREE-SCOPE: estandar-arbol\/U-00\d escribe docs\/notas.md fuera del ámbito del bloque B-000 «Bloque» \(src\/\*\*\)/.test(entry)).length, 5);
  // El ámbito del bloque acota: ni vacío ni el proyecto entero.
  for (const scope of [[], "**", ["*"], ["docs/**", "**"], [""]]) {
    assert.equal(declarationErrors("block", { scope }).length, 1, JSON.stringify(scope));
  }
  assert.deepEqual(declarationErrors("block", { scope: "docs/**" }), []);
});

// U1 (9.0.0): todo bloque se audita entero y no hay modo que declarar. Units de
// código y generales comparten bloque, y el `audit` que dejó un árbol 8.1.0 no decide nada.
test("un bloque no declara cómo se audita: mezcla units de código y generales, y el audit de 8.1.0 no cuenta", () => {
  const mixto = built({ units: 2 });
  const [codigo] = mixto.items.values();
  Object.assign(codigo, { kind: "code", assigned_role: "developer", deliverable: "code" });
  mixto.tree.phases[0].kind = "desarrollo";
  for (const audit of [undefined, "block", "unit", "entero"]) {
    mixto.tree.phases[0].blocks[0].audit = audit;
    assert.deepEqual(initiativeTreeErrors(mixto.tree, mixto.items).filter((entry) => /audit|AUDIT/.test(entry)), [], String(audit));
  }
});

test("work:add y work:add --from rechazan declarar cómo se audita un bloque", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  const spec = (block) => ({ goal: "Analizar una parte del sistema entera", kind: "general", assigned_role: "planner",
    risk: "low", write_set: ["docs/**"], read_set: ["docs/**"], acceptance: ["Queda verificado"], tests: ["node --version"],
    placement: { initiative: INITIATIVE, phase: { title: "Análisis", kind: "planeacion", deliverable: "El análisis", exit_criteria: "Revisado" }, ...block } });
  const anidado = await reviewWorkAddSpec({ project: root, spec: spec({ block: { title: "Bloque", scope: ["docs/**"], audit: "block" } }) });
  assert.deepEqual(anidado.errors.map((entry) => entry.field), ["placement.block.audit"]);
  assert.match(anidado.errors[0].problem, /no es un campo de una block nueva/);
  const plano = await reviewWorkAddSpec({ project: root, spec: spec({ block_title: "Bloque", block_scope: ["docs/**"], block_audit: "block" }) });
  assert.ok(plano.errors.some((entry) => /block_audit/.test(`${entry.field} ${entry.problem}`)), JSON.stringify(plano.errors));
  // Por la API, un campo que el bloque no declara tampoco se guarda en el árbol.
  await assert.rejects(addWorkItemAsPlanner({ ...unit("general con modo"), project: root, ...PHASE,
    blockTitle: "Bloque", block: { title: "Bloque", scope: ["docs/**"], audit: "block" } }), /audit no es un campo que el bloque declare \(declara scope\)/);
});

test("un árbol marcado para reestructurar está exento de declaraciones, topes y ámbitos", () => {
  const { tree: base, items } = built({ blocks: 4, units: 5 });
  const legacy = { ...base, restructure_required: { reason: "anterior al estándar", marked_at: "2026-09-27T00:00:00.000Z" },
    phases: base.phases.map(({ deliverable, exit_criteria, ...phase }) => ({ ...phase, kind: null,
      blocks: phase.blocks.map(({ scope, ...block }) => block) })) };
  assert.deepEqual(initiativeTreeErrors(legacy, items), []);
});

test("el quinto work:add en un bloque falla con el tope y el comando para abrir otro bloque", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  const first = await addAuthorizedWorkItem({ ...unit("primera"), project: root, ...PHASE, ...BLOCK });
  assert.deepEqual(first.placement_review.placement.phase, { id: "P-000", title: "Análisis", kind: "planeacion" });
  const stored = (await tree(root)).phases[0];
  assert.deepEqual([stored.deliverable, stored.exit_criteria, stored.blocks[0].scope],
    ["El análisis del sistema", "El análisis está revisado", ["docs/**"]]);
  for (const goal of ["segunda", "tercera", "cuarta"]) {
    await addAuthorizedWorkItem({ ...unit(goal), project: root, phase: "P-000", block: "B-000" });
  }
  await assert.rejects(addAuthorizedWorkItem({ ...unit("quinta"), project: root, phase: "P-000", block: "B-000" }),
    /WORK-TREE-LIMIT: el bloque B-000 «Bloque» tiene 5 units y el máximo es 4; abre otro bloque con --block-title TEXT --block-scope PATH/);
  const next = await addAuthorizedWorkItem({ ...unit("quinta"), project: root, phase: "P-000", ...BLOCK });
  assert.equal(next.placement_review.placement.block.id, "B-001");
  assert.equal((await readWorkPlan(root)).initiatives[0].phases[0].blocks.length, 2);
});

test("una fase sin exit_criteria y una unit fuera del ámbito de su bloque se rechazan sin escribir nada", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  const { phaseExitCriteria, ...sinCriterio } = PHASE;
  await assert.rejects(addWorkItemAsPlanner({ ...unit("sin criterio"), project: root, ...sinCriterio, ...BLOCK }),
    /UNIT-PLACEMENT-DECLARATION: la fase nueva «Análisis» no declara exit_criteria \(--phase-exit-criteria TEXT, al menos 3 caracteres\)/);
  await assert.rejects(addWorkItemAsPlanner({ ...unit("todo el proyecto"), project: root, ...PHASE, blockTitle: "Bloque", blockScope: ["**"] }),
    /UNIT-PLACEMENT-DECLARATION: el bloque nuevo «Bloque» scope \*\* nombra el proyecto entero/);
  await assert.rejects(addWorkItemAsPlanner({ ...unit("fuera", [".Nilo/docs/notas.md"]), project: root, ...PHASE, ...BLOCK }),
    /WORK-TREE-SCOPE: estandar-arbol\/U-000 escribe .Nilo\/docs\/notas.md fuera del ámbito del bloque B-000 «Bloque» \(docs\/\*\*\); va en un bloque cuyo ámbito lo cubra o abre uno con --block-title TEXT --block-scope PATH/);
  await assert.rejects(readFile(join(root, ".Nilo", "work", "queue", INITIATIVE, "initiative.json")), /ENOENT/);
});

test("work:plan:write rechaza un árbol que amontona units en un bloque", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  const refs = [];
  await addAuthorizedWorkItem({ ...unit("base"), project: root, ...PHASE, ...BLOCK }).then((item) => refs.push(item.id));
  for (const goal of ["b", "c", "d"]) refs.push((await addAuthorizedWorkItem({ ...unit(goal), project: root, phase: "P-000", block: "B-000" })).id);
  refs.push((await addAuthorizedWorkItem({ ...unit("e"), project: root, phase: "P-000", ...BLOCK })).id);
  const current = await tree(root);
  const [phase] = current.phases;
  const flat = { ...current, phases: [{ ...phase, blocks: [{ ...phase.blocks[0], units: phase.blocks.flatMap((block) => block.units) }] }] };
  await assert.rejects(writeAuthorizedWorkPlan({ project: root, plan: { $schema: "../schema/work-plan.schema.json", schema_version: "2.0.0", initiatives: [flat] } }),
    /WORK-TREE-LIMIT: el bloque B-000 «Bloque» tiene 5 units y el máximo es 4/);
  assert.equal(refs.length, 5);
});

// F3: el árbol tiene un solo validador. Un árbol que incumple el estándar lo
// rechaza cada camino que lo muta, con la misma lista de errores que da el
// validador, y ninguno escribe nada.
test("el mismo árbol inválido lo rechazan work:add, work:place, work:amend, work:plan:write y work:reconcile con la misma lista", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  const a = await addAuthorizedWorkItem({ ...unit("a"), project: root, ...PHASE, ...BLOCK });
  const b = await addAuthorizedWorkItem({ ...unit("b"), project: root, phase: "P-000", ...BLOCK });
  // Editado a mano: la fase pierde su criterio de salida y un bloque su ámbito.
  const path = join(root, ".Nilo", "work", "queue", INITIATIVE, "initiative.json");
  const valid = await tree(root);
  const { exit_criteria: dropped, ...phase } = valid.phases[0];
  const { scope, ...block } = phase.blocks[1];
  const invalid = { ...valid, phases: [{ ...phase, blocks: [phase.blocks[0], block] }] };
  await writeFile(path, JSON.stringify(invalid, null, 2));
  const expected = initiativeTreeErrors(invalid, new Map([[a.id, a], [b.id, b]]));
  assert.deepEqual(expected, [
    "WORK-TREE-DECLARATION: la fase P-000 «Análisis» no declara exit_criteria (--phase-exit-criteria TEXT, al menos 3 caracteres)",
    "WORK-TREE-DECLARATION: el bloque B-001 «Bloque» scope es una lista de rutas del proyecto, al menos una (--block-scope PATH, repetible)",
  ]);
  const before = await readFile(path, "utf8");
  const same = (error) => { assert.equal(error.code, "WORK-TREE-INVALID", error.message); assert.deepEqual(error.errors, expected); return true; };

  await assert.rejects(addAuthorizedWorkItem({ ...unit("c"), project: root, phase: "P-000", block: "B-000" }), same);
  await assert.rejects(placeAuthorizedWorkItem({ project: root, id: a.id, initiativeId: INITIATIVE, phase: "P-000", block: "B-001", apply: true }), same);
  await assert.rejects(amendAuthorizedContract({ project: root, id: a.id, contract: { write_set: ["docs/a.md"] }, reason: "Acotar lo que escribe la unit a" }), same);
  await assert.rejects(writeWorkPlanAsPlanner({ project: root, plan: { $schema: "../schema/work-plan.schema.json", schema_version: "2.0.0", initiatives: [invalid] } }), same);
  const reconciled = await reconcileWorkTree({ project: root, apply: true });
  assert.equal(reconciled.applied, false);
  assert.deepEqual(reconciled.diagnostics, [...expected].sort());

  // Nada se escribió: ni el árbol, ni la unit enmendada, ni una unit nueva.
  assert.equal(await readFile(path, "utf8"), before);
  assert.deepEqual((await getWorkItem(root, a.id)).item.write_set, ["docs/**"]);
  assert.equal((await listWorkItems(root)).length, 2);
  assert.equal(dropped, PHASE.phaseExitCriteria);
  assert.deepEqual(scope, BLOCK.blockScope);
});

// A1 (9.0.0): el árbol es Initiative → Fase → Bloque → Unit. La sesión no se
// declara por ningún camino, y un árbol que todavía la tiene lo rechaza el
// validador único con la salida (upgrade), en cada camino que lo lee o lo muta.
test("la sesión salió del árbol: ningún camino la declara y un árbol con sesiones se rechaza con el upgrade como salida", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  const retired = /UNIT-PLACEMENT-SESSION-RETIRED: la sesión ya no es un nivel del árbol \(9\.0\.0\).*--phase P-000 --block B-000/;
  for (const session of [{ session: "S-000" }, { sessionTitle: "Sesión" }, { sessionGoal: "Analizar una parte" }]) {
    await assert.rejects(addWorkItemAsPlanner({ ...unit("con sesión"), project: root, ...PHASE, ...BLOCK, ...session }), retired, JSON.stringify(session));
  }
  assert.deepEqual(await listWorkItems(root), [], "un rechazo no deja units");
  const a = await addAuthorizedWorkItem({ ...unit("a"), project: root, ...PHASE, ...BLOCK });
  await assert.rejects(placeAuthorizedWorkItem({ project: root, id: a.id, initiativeId: INITIATIVE, phase: "P-000", session: "S-000", block: "B-000", apply: true }), retired);

  // El validador: una fase con sesiones da un solo error que dice la forma nueva y la salida.
  const { tree: flat, items } = built({ blocks: 2, units: 2 });
  assert.deepEqual(initiativeTreeErrors(withSession(flat), items), [
    "WORK-TREE-SESSION-RETIRED: la fase P-000 «Fase» tiene sesiones; desde 9.0.0 los bloques cuelgan de su fase. "
      + "Un árbol anterior se aplana con nilo upgrade --apply; uno que escribes declara phases[].blocks[]"]);

  // work:plan:write con sesiones, y un árbol en disco con sesiones: lo rechazan escritura, lectura y reconciliación.
  const path = join(root, ".Nilo", "work", "queue", INITIATIVE, "initiative.json");
  const nested = withSession(await tree(root));
  const plan = { $schema: "../schema/work-plan.schema.json", schema_version: "2.0.0", initiatives: [nested] };
  const sessionRetired = (error) => { assert.equal(error.code, "WORK-TREE-INVALID", error.message); assert.match(error.errors.join("\n"), /^WORK-TREE-SESSION-RETIRED: /); return true; };
  await assert.rejects(writeWorkPlanAsPlanner({ project: root, plan }), sessionRetired);
  await writeFile(path, JSON.stringify(nested, null, 2));
  await assert.rejects(readWorkPlan(root), sessionRetired);
  await assert.rejects(addAuthorizedWorkItem({ ...unit("b"), project: root, phase: "P-000", block: "B-000" }), sessionRetired);
  const reconciled = await reconcileWorkTree({ project: root, apply: true });
  assert.equal(reconciled.applied, false);
  assert.match(reconciled.diagnostics.join("\n"), /WORK-TREE-SESSION-RETIRED: .*nilo upgrade --apply/);
});

test("work:amend no puede sacar lo que escribe una unit del ámbito de su bloque", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  const a = await addAuthorizedWorkItem({ ...unit("a"), project: root, ...PHASE, ...BLOCK });
  await assert.rejects(amendAuthorizedContract({ project: root, id: a.id, contract: { write_set: [".Nilo/docs/a.md"] }, reason: "Mover lo que escribe fuera del bloque" }),
    (error) => { assert.deepEqual(error.errors, [`WORK-TREE-SCOPE: ${a.id} escribe .Nilo/docs/a.md fuera del ámbito del bloque B-000 «Bloque» (docs/**); `
      + "va en un bloque cuyo ámbito lo cubra o abre uno con --block-title TEXT --block-scope PATH"]); return true; });
  assert.deepEqual((await getWorkItem(root, a.id)).item.write_set, ["docs/**"]);
  await amendAuthorizedContract({ project: root, id: a.id, contract: { write_set: ["docs/a.md"] }, reason: "Acotar lo que escribe dentro del bloque" });
  assert.deepEqual((await getWorkItem(root, a.id)).item.write_set, ["docs/a.md"]);
});
