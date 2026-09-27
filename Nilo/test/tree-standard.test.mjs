import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { TREE_LIMITS, declarationErrors } from "#work/phase-kinds";
import { initiativeTreeErrors } from "#work/unit-placement";
import { readWorkPlan } from "#work/work-plan";
import { addAuthorizedWorkItem, addWorkItemAsPlanner, writeAuthorizedWorkPlan } from "./support/planning.mjs";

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

const PHASE = { phaseTitle: "Análisis", phaseKind: "analisis", phaseDeliverable: "El análisis del sistema", phaseExitCriteria: "El análisis está revisado" };
const SESSION = { sessionTitle: "Sesión", sessionGoal: "Analizar una parte del sistema" };
const BLOCK = { blockTitle: "Bloque", blockScope: ["docs/**"] };

async function tree(root) {
  return JSON.parse(await readFile(join(root, ".Nilo", "work", "queue", INITIATIVE, "initiative.json"), "utf8"));
}

/** Un árbol en memoria con `counts` hijos por nivel y todo declarado. */
function built({ sessions = 1, blocks = 1, units = 1 } = {}) {
  let n = 0;
  const items = new Map();
  const phase = { id: "P-000", title: "Fase", status: "READY", kind: "analisis", deliverable: "El análisis", exit_criteria: "Revisado", sessions: [] };
  for (let s = 0; s < sessions; s += 1) {
    const session = { id: `S-${String(s).padStart(3, "0")}`, title: "Sesión", status: "READY", goal: "Analizar", blocks: [] };
    for (let b = 0; b < blocks; b += 1) {
      const block = { id: `B-${String(s * blocks + b).padStart(3, "0")}`, title: "Bloque", status: "READY", scope: ["docs/**"], units: [] };
      for (let u = 0; u < units; u += 1) {
        const ref = `${INITIATIVE}/U-${String(n).padStart(3, "0")}`;
        block.units.push({ id: ref.slice(-5), title: "Unit", status: "READY", work_item_id: ref });
        items.set(ref, { id: ref, kind: "general", assigned_role: "planner", deliverable: null, write_set: ["docs/notas.md"] });
        n += 1;
      }
      session.blocks.push(block);
    }
    phase.sessions.push(session);
  }
  return { tree: { id: INITIATIVE, title: "Estándar", status: "READY", phases: [phase] }, items };
}

test("el árbol mínimo 1·1·1·1 cumple y cada tope admite su límite y rechaza uno más", () => {
  assert.deepEqual(initiativeTreeErrors(built().tree, built().items), []);
  const cases = [
    ["units", { units: TREE_LIMITS.units_per_block }, { units: TREE_LIMITS.units_per_block + 1 }, /el bloque B-000 «Bloque» tiene 5 units y el máximo es 4; abre otro bloque con --block-title TEXT --block-scope PATH/],
    ["bloques", { blocks: TREE_LIMITS.blocks_per_session }, { blocks: TREE_LIMITS.blocks_per_session + 1 }, /la sesión S-000 «Sesión» tiene 4 bloques y el máximo es 3; abre otra sesión con --session-title TEXT --session-goal TEXT/],
    ["sesiones", { sessions: TREE_LIMITS.sessions_per_phase }, { sessions: TREE_LIMITS.sessions_per_phase + 1 }, /la fase P-000 «Fase» tiene 5 sesiones y el máximo es 4; abre otra fase analisis con --phase-title TEXT --phase-kind/],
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
  const broken = { ...base, phases: [{ ...phase, exit_criteria: undefined, deliverable: "ab", sessions: [{ ...phase.sessions[0], goal: undefined,
    blocks: [{ ...phase.sessions[0].blocks[0], scope: ["src/**"] }] }] }] };
  const errors = initiativeTreeErrors(broken, items);
  assert.ok(errors.some((entry) => /la fase P-000 «Fase» no declara deliverable \(--phase-deliverable TEXT, al menos 3 caracteres\)/.test(entry)), errors.join("\n"));
  assert.ok(errors.some((entry) => /la fase P-000 «Fase» no declara exit_criteria/.test(entry)));
  assert.ok(errors.some((entry) => /la sesión S-000 «Sesión» no declara goal \(--session-goal TEXT/.test(entry)));
  assert.ok(errors.some((entry) => /WORK-TREE-LIMIT: el bloque B-000/.test(entry)));
  assert.equal(errors.filter((entry) => /^WORK-TREE-SCOPE: estandar-arbol\/U-00\d escribe docs\/notas.md fuera del ámbito del bloque B-000 «Bloque» \(src\/\*\*\)/.test(entry)).length, 5);
  // El ámbito del bloque acota: ni vacío ni el proyecto entero.
  for (const scope of [[], "**", ["*"], ["docs/**", "**"], [""]]) {
    assert.equal(declarationErrors("block", { scope }).length, 1, JSON.stringify(scope));
  }
  assert.deepEqual(declarationErrors("block", { scope: "docs/**" }), []);
});

test("un árbol marcado para reestructurar está exento de declaraciones, topes y ámbitos", () => {
  const { tree: base, items } = built({ sessions: 5, blocks: 4, units: 5 });
  const legacy = { ...base, restructure_required: { reason: "anterior al estándar", marked_at: "2026-09-27T00:00:00.000Z" },
    phases: base.phases.map(({ deliverable, exit_criteria, ...phase }) => ({ ...phase, kind: null,
      sessions: phase.sessions.map(({ goal, ...session }) => ({ ...session, blocks: session.blocks.map(({ scope, ...block }) => block) })) })) };
  assert.deepEqual(initiativeTreeErrors(legacy, items), []);
});

test("el quinto work:add en un bloque falla con el tope y el comando para abrir otro bloque", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  const first = await addAuthorizedWorkItem({ ...unit("primera"), project: root, ...PHASE, ...SESSION, ...BLOCK });
  assert.deepEqual(first.placement_review.placement.phase, { id: "P-000", title: "Análisis", kind: "analisis" });
  const stored = (await tree(root)).phases[0];
  assert.deepEqual([stored.deliverable, stored.exit_criteria, stored.sessions[0].goal, stored.sessions[0].blocks[0].scope],
    ["El análisis del sistema", "El análisis está revisado", "Analizar una parte del sistema", ["docs/**"]]);
  for (const goal of ["segunda", "tercera", "cuarta"]) {
    await addAuthorizedWorkItem({ ...unit(goal), project: root, phase: "P-000", session: "S-000", block: "B-000" });
  }
  await assert.rejects(addAuthorizedWorkItem({ ...unit("quinta"), project: root, phase: "P-000", session: "S-000", block: "B-000" }),
    /WORK-TREE-LIMIT: el bloque B-000 «Bloque» tiene 5 units y el máximo es 4; abre otro bloque con --block-title TEXT --block-scope PATH/);
  const next = await addAuthorizedWorkItem({ ...unit("quinta"), project: root, phase: "P-000", session: "S-000", ...BLOCK });
  assert.equal(next.placement_review.placement.block.id, "B-001");
  assert.equal((await readWorkPlan(root)).initiatives[0].phases[0].sessions[0].blocks.length, 2);
});

test("una fase sin exit_criteria y una unit fuera del ámbito de su bloque se rechazan sin escribir nada", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  const { phaseExitCriteria, ...sinCriterio } = PHASE;
  await assert.rejects(addWorkItemAsPlanner({ ...unit("sin criterio"), project: root, ...sinCriterio, ...SESSION, ...BLOCK }),
    /UNIT-PLACEMENT-DECLARATION: la fase nueva «Análisis» no declara exit_criteria \(--phase-exit-criteria TEXT, al menos 3 caracteres\)/);
  await assert.rejects(addWorkItemAsPlanner({ ...unit("sin objetivo"), project: root, ...PHASE, sessionTitle: "Sesión", ...BLOCK }),
    /UNIT-PLACEMENT-DECLARATION: la sesión nueva «Sesión» no declara goal/);
  await assert.rejects(addWorkItemAsPlanner({ ...unit("todo el proyecto"), project: root, ...PHASE, ...SESSION, blockTitle: "Bloque", blockScope: ["**"] }),
    /UNIT-PLACEMENT-DECLARATION: el bloque nuevo «Bloque» scope \*\* nombra el proyecto entero/);
  await assert.rejects(addWorkItemAsPlanner({ ...unit("fuera", [".Nilo/docs/notas.md"]), project: root, ...PHASE, ...SESSION, ...BLOCK }),
    /WORK-TREE-SCOPE: estandar-arbol\/U-000 escribe .Nilo\/docs\/notas.md fuera del ámbito del bloque B-000 «Bloque» \(docs\/\*\*\); va en un bloque cuyo ámbito lo cubra o abre uno con --block-title TEXT --block-scope PATH/);
  await assert.rejects(readFile(join(root, ".Nilo", "work", "queue", INITIATIVE, "initiative.json")), /ENOENT/);
});

test("work:plan:write rechaza un árbol que amontona units en un bloque", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  const refs = [];
  await addAuthorizedWorkItem({ ...unit("base"), project: root, ...PHASE, ...SESSION, ...BLOCK }).then((item) => refs.push(item.id));
  for (const goal of ["b", "c", "d"]) refs.push((await addAuthorizedWorkItem({ ...unit(goal), project: root, phase: "P-000", session: "S-000", block: "B-000" })).id);
  refs.push((await addAuthorizedWorkItem({ ...unit("e"), project: root, phase: "P-000", session: "S-000", ...BLOCK })).id);
  const current = await tree(root);
  const [phase] = current.phases;
  const flat = { ...current, phases: [{ ...phase, sessions: [{ ...phase.sessions[0],
    blocks: [{ ...phase.sessions[0].blocks[0], units: phase.sessions[0].blocks.flatMap((block) => block.units) }] }] }] };
  await assert.rejects(writeAuthorizedWorkPlan({ project: root, plan: { $schema: "../schema/work-plan.schema.json", schema_version: "2.0.0", initiatives: [flat] } }),
    /WORK-TREE-LIMIT: el bloque B-000 «Bloque» tiene 5 units y el máximo es 4/);
  assert.equal(refs.length, 5);
});
