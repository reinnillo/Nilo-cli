import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { applyUpgrade, rollbackUpgrade } from "#install/migrations";
import { resolveProject } from "#core/paths";
import { createFinding, verifyFindings } from "#governance/findings";
import { archiveDoneWork, readWorkPlan } from "#work/work-plan";
import { updateWorkItem, getWorkItem } from "#work/work-items";
import { nextAction } from "#work/next";
import { addAuthorizedWorkItem, withoutJournal } from "./support/planning.mjs";
import { gitIn } from "./support/code-cycle.mjs";

const INITIATIVE = "entrega-auth";
const UNITS = ["UNIT-A", "UNIT-B", "UNIT-C", "UNIT-D", "UNIT-E"];

async function files(root, base) {
  const out = {};
  const walk = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else out[relative(root, path).replaceAll("\\", "/")] = await readFile(path, "utf8");
    }
  };
  await walk(join(root, base));
  return out;
}

/** Así se veía un árbol de 6.0.2: ids elegidos a mano, sin tipo de fase, sin secuencias y con todo en un bloque. */
function legacyTree(tree, units) {
  const { restructure_required: mark, sequences, ...rest } = tree;
  return { ...rest, phases: [{ id: "IMPLEMENTACION", title: "Implementación", status: "READY", sessions: [{ id: "SESION-TOKENS", title: "Tokens", status: "READY",
    blocks: [{ id: "BLOQUE-EMISION", title: "Emisión", status: "READY", units: units.map((id) => ({ title: `Unit ${id}`, status: "READY", work_item_id: id })) }] }] }] };
}

async function project602(parent) {
  const created = join(parent, "project");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Seis cero dos" }));
  const root = await resolveProject(created);
  await mkdir(join(root, "docs"), { recursive: true });
  await writeFile(join(root, "docs", "tokens.md"), "# Tokens\n");
  for (const id of UNITS) {
    await addAuthorizedWorkItem({ project: root, id, initiativeId: INITIATIVE, goal: `Entregar la parte ${id} de la emisión de tokens`, risk: "low",
      readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["Queda entregada"], tests: ['node -e "process.exit(0)"'] });
  }
  gitIn(root, ["init"]); gitIn(root, ["config", "user.email", "h@e.invalid"]); gitIn(root, ["config", "user.name", "H"]);
  gitIn(root, ["add", "."]); gitIn(root, ["commit", "-m", "baseline"]);
  // Evidencia firmada por su id de unit: un finding con su body_sha256 y la relación que crea.
  await createFinding({ project: root, id: "UNIT-A", findingId: "DEUDA-TOKENS", classification: "RELATED-FOLLOW-UP", targetId: "UNIT-B",
    summary: "La emisión deja la rotación de tokens para la unit B", causality: "La rotación depende de la emisión y no es alcance de A",
    paths: ["docs/tokens.md"], evidence: ["docs/tokens.md"] });
  // Una unit terminada y archivada: su árbol vive también en history/.
  await updateWorkItem(root, "UNIT-E", { status: "DONE" });
  await archiveDoneWork({ project: root });
  const work = join(root, ".Nilo", "work");
  const active = join(work, "queue", INITIATIVE, "initiative.json");
  const archived = join(work, "history", INITIATIVE, "initiative.json");
  await writeFile(active, `${JSON.stringify(legacyTree(JSON.parse(await readFile(active, "utf8")), UNITS.slice(0, 4)), null, 2)}\n`);
  await writeFile(archived, `${JSON.stringify(legacyTree(JSON.parse(await readFile(archived, "utf8")), ["UNIT-E"]), null, 2)}\n`);
  await withoutJournal(root);
  return root;
}

test("el upgrade aplana las sesiones, renumera fases y bloques, conserva las units y su evidencia, marca el árbol y el rollback lo deja como estaba", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-tree-migration-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await project602(parent);
  assert.equal((await verifyFindings(root, "UNIT-A")).ok, true);
  const before = { work: await files(root, ".Nilo/work"), runtime: await files(root, ".Nilo/runtime") };
  const evidence = Object.fromEntries(Object.entries(before.work).filter(([path]) => /\/units\//.test(path)));

  const preview = await applyUpgrade({ project: root });
  assert.equal(preview.applied, false);
  assert.deepEqual(await files(root, ".Nilo/work"), before.work, "el preview no escribe");
  assert.deepEqual(preview.tree_renumbering.filter((entry) => entry.level !== "unit").map(({ level, from, to }) => [level, from, to]),
    [["phase", "IMPLEMENTACION", "P-000"], ["block", "BLOQUE-EMISION", "B-000"]]);
  assert.deepEqual(preview.tree_renumbering.filter((entry) => entry.level === "unit").map(({ work_item_id, to }) => [work_item_id, to]),
    [["UNIT-A", "U-000"], ["UNIT-B", "U-001"], ["UNIT-C", "U-002"], ["UNIT-D", "U-003"], ["UNIT-E", "U-004"]]);

  const applied = await applyUpgrade({ project: root, apply: true });
  assert.equal(applied.applied, true);
  const tree = JSON.parse(await readFile(join(root, ".Nilo", "work", "queue", INITIATIVE, "initiative.json"), "utf8"));
  const [phase] = tree.phases;
  assert.deepEqual([phase.id, phase.blocks[0].id], ["P-000", "B-000"]);
  assert.equal(Object.hasOwn(phase, "sessions"), false);
  assert.deepEqual(phase.blocks[0].units.map((unit) => [unit.id, unit.work_item_id]),
    [["U-000", "UNIT-A"], ["U-001", "UNIT-B"], ["U-002", "UNIT-C"], ["U-003", "UNIT-D"]]);
  assert.deepEqual(tree.sequences, { phase: 1, block: 1, unit: 5 });
  // El tipo de fase no se adivina, ni el propósito de la initiative (19.0.0): queda sin tipo y el árbol marcado por las dos.
  assert.equal(phase.kind, null);
  assert.equal(tree.restructure_required.reason, "árbol anterior al estándar de fases de 7.0.0; declarar propósito y publicación (19.0.0)");
  // El archivo comparte la numeración: la misma fase, el mismo número.
  const history = JSON.parse(await readFile(join(root, ".Nilo", "work", "history", INITIATIVE, "initiative.json"), "utf8"));
  assert.equal(history.phases[0].id, "P-000");
  assert.deepEqual(history.phases[0].blocks[0].units.map((unit) => [unit.id, unit.work_item_id]), [["U-004", "UNIT-E"]]);

  // Evidencia intacta: ni una unit, ni el runtime, ni el finding cambian un byte, y siguen verificando.
  const after = { work: await files(root, ".Nilo/work"), runtime: await files(root, ".Nilo/runtime") };
  for (const [path, content] of Object.entries(evidence)) assert.equal(after.work[path], content, path);
  // Lo único que el upgrade escribe en runtime es suyo: su backup con el recibo, el registro de la integración y la
  // fuente del relevo, que regenera con los estados migrados (G1), y las vistas derivadas de la memoria (MEM2, 1.4.0).
  const upgradeOwn = (path) => path.startsWith(".Nilo/runtime/upgrades/") || path.startsWith(".Nilo/runtime/memory/")
    || [".Nilo/runtime/agents/integration.json", ".Nilo/runtime/handoff-source.json"].includes(path);
  const evidenceOf = (snapshot) => Object.fromEntries(Object.entries(snapshot).filter(([path]) => !upgradeOwn(path)));
  assert.deepEqual(evidenceOf(after.runtime), evidenceOf(before.runtime));
  assert.equal((await verifyFindings(root, "UNIT-A")).ok, true);
  assert.equal((await getWorkItem(root, "UNIT-E")).item.status, "DONE");
  // El plan se lee, sus units se siguen trabajando y next pide reestructurarlo.
  assert.equal((await readWorkPlan(root)).initiatives[0].phases[0].id, "P-000");
  const next = await nextAction({ project: root });
  assert.equal(next.active.unit_id, "UNIT-A");
  assert.equal(next.restructure[0].initiative_id, INITIATIVE);

  assert.equal((await applyUpgrade({ project: root, apply: true })).idempotent, true);
  await rollbackUpgrade({ project: root, backup: applied.backup, apply: true });
  const restored = await files(root, ".Nilo/work");
  for (const [path, content] of Object.entries(before.work)) assert.equal(restored[path], content, `rollback: ${path}`);
});

/**
 * Un árbol de 8.x: numerado y tipado con el catálogo de 8.x (la fase de
 * planeación era `analisis`), con sus bloques repartidos en dos sesiones y la
 * secuencia de sesiones.
 */
function as8x(tree) {
  const { sequences, ...rest } = tree;
  return { ...rest, sequences: { ...sequences, session: 2 }, phases: tree.phases.map(({ blocks, ...phase }) => ({ ...phase,
    kind: phase.kind === "planeacion" ? "analisis" : phase.kind,
    sessions: [{ id: "S-000", title: "Primer tramo", status: "READY", goal: "Construir lo primero", blocks: blocks.slice(0, 1) },
      { id: "S-001", title: "Segundo tramo", status: "READY", goal: "Construir lo segundo", blocks: blocks.slice(1) }] })) };
}

// A1 y A2 (9.0.0): la sesión sale del árbol y `analisis` pasa a `planeacion`.
// El upgrade pone al día el árbol activo y el archivado sin renumerar nada:
// fase, bloque y unit conservan su número y su orden, y el árbol se sigue trabajando.
test("el upgrade aplana las sesiones de un árbol 8.x y mapea sus fases, conservando números y orden; es idempotente y el rollback lo deshace", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-tree-sessions-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "project");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Ocho uno" }));
  const root = await resolveProject(created);
  const phase = { phaseTitle: "Análisis", phaseKind: "planeacion" };
  const goal = (n) => ({ initiativeId: INITIATIVE, goal: `Analizar la parte ${n} de la emisión de tokens`, kind: "general", assignedRole: "orchestrator", risk: "low",
    readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["Queda entregada"], tests: ['node -e "process.exit(0)"'] });
  const refs = [(await addAuthorizedWorkItem({ project: root, ...goal(0), ...phase, blockTitle: "Primero" })).id];
  refs.push((await addAuthorizedWorkItem({ project: root, ...goal(1), phase: "P-000", blockTitle: "Segundo" })).id);
  refs.push((await addAuthorizedWorkItem({ project: root, ...goal(2), phase: "P-000", block: "B-001" })).id);
  refs.push((await addAuthorizedWorkItem({ project: root, ...goal(3), phase: "P-000", block: "B-000" })).id);
  await updateWorkItem(root, refs[3], { status: "DONE" });
  await archiveDoneWork({ project: root });
  const work = join(root, ".Nilo", "work");
  const active = join(work, "queue", INITIATIVE, "initiative.json");
  const archived = join(work, "history", INITIATIVE, "initiative.json");
  const flat = { active: JSON.parse(await readFile(active, "utf8")), archived: JSON.parse(await readFile(archived, "utf8")) };
  await writeFile(active, `${JSON.stringify(as8x(flat.active), null, 2)}\n`);
  await writeFile(archived, `${JSON.stringify(as8x(flat.archived), null, 2)}\n`);
  await withoutJournal(root);
  const before = await files(root, ".Nilo/work");
  await assert.rejects(readWorkPlan(root), /WORK-TREE-SESSION-RETIRED/, "antes del upgrade, el árbol con sesiones no se lee");
  // Sólo con el catálogo viejo, tampoco: analisis ya no es un tipo de fase.
  await writeFile(active, `${JSON.stringify({ ...flat.active, phases: flat.active.phases.map((entry) => ({ ...entry, kind: "analisis" })) }, null, 2)}\n`);
  await assert.rejects(readWorkPlan(root), /PHASE-KIND-UNKNOWN: "analisis"/);
  await writeFile(active, before[relative(root, active).replaceAll("\\", "/")]);

  const applied = await applyUpgrade({ project: root, apply: true });
  assert.equal(applied.applied, true);
  assert.equal(applied.tree_renumbering, undefined, "aplanar no renumera");
  const tree = JSON.parse(await readFile(active, "utf8"));
  assert.deepEqual(tree.phases.map((entry) => [entry.id, entry.kind, Object.hasOwn(entry, "sessions")]), [["P-000", "planeacion", false]]);
  assert.deepEqual(tree.phases[0].blocks.map((block) => [block.id, block.units.map((unit) => unit.id)]), [["B-000", ["U-000"]], ["B-001", ["U-001", "U-002"]]]);
  assert.deepEqual(tree.sequences, { phase: 1, block: 2, unit: 4 });
  assert.equal(tree.restructure_required, undefined, "un árbol tipado no se marca");
  const history = JSON.parse(await readFile(archived, "utf8"));
  assert.deepEqual(history.phases[0].blocks.map((block) => [block.id, block.units.map((unit) => unit.id)]), [["B-000", ["U-003"]]]);
  assert.equal(Object.hasOwn(history.sequences, "session"), false);
  assert.equal(history.phases[0].kind, "planeacion");
  // Se lee y se trabaja.
  assert.equal((await readWorkPlan(root)).initiatives[0].phases[0].blocks.length, 2);
  assert.equal((await nextAction({ project: root })).active.placement.block, "B-000");

  assert.equal((await applyUpgrade({ project: root, apply: true })).idempotent, true);
  await rollbackUpgrade({ project: root, backup: applied.backup, apply: true });
  const restored = await files(root, ".Nilo/work");
  for (const path of [active, archived].map((entry) => relative(root, entry).replaceAll("\\", "/"))) assert.equal(restored[path], before[path], `rollback: ${path}`);
});
