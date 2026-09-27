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
import { addAuthorizedWorkItem } from "./support/planning.mjs";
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
  return root;
}

test("el upgrade renumera fases, sesiones y bloques, conserva las units y su evidencia, marca el árbol y el rollback lo deja como estaba", async (t) => {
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
    [["phase", "IMPLEMENTACION", "P-000"], ["session", "SESION-TOKENS", "S-000"], ["block", "BLOQUE-EMISION", "B-000"]]);
  assert.deepEqual(preview.tree_renumbering.filter((entry) => entry.level === "unit").map(({ work_item_id, to }) => [work_item_id, to]),
    [["UNIT-A", "U-000"], ["UNIT-B", "U-001"], ["UNIT-C", "U-002"], ["UNIT-D", "U-003"], ["UNIT-E", "U-004"]]);

  const applied = await applyUpgrade({ project: root, apply: true });
  assert.equal(applied.applied, true);
  const tree = JSON.parse(await readFile(join(root, ".Nilo", "work", "queue", INITIATIVE, "initiative.json"), "utf8"));
  const [phase] = tree.phases;
  assert.deepEqual([phase.id, phase.sessions[0].id, phase.sessions[0].blocks[0].id], ["P-000", "S-000", "B-000"]);
  assert.deepEqual(phase.sessions[0].blocks[0].units.map((unit) => [unit.id, unit.work_item_id]),
    [["U-000", "UNIT-A"], ["U-001", "UNIT-B"], ["U-002", "UNIT-C"], ["U-003", "UNIT-D"]]);
  assert.deepEqual(tree.sequences, { phase: 1, session: 1, block: 1, unit: 5 });
  // El tipo de fase no se adivina: queda sin tipo y el árbol marcado.
  assert.equal(phase.kind, null);
  assert.equal(tree.restructure_required.reason, "árbol anterior al estándar de fases de 7.0.0");
  // El archivo comparte la numeración: la misma fase, el mismo número.
  const history = JSON.parse(await readFile(join(root, ".Nilo", "work", "history", INITIATIVE, "initiative.json"), "utf8"));
  assert.equal(history.phases[0].id, "P-000");
  assert.deepEqual(history.phases[0].sessions[0].blocks[0].units.map((unit) => [unit.id, unit.work_item_id]), [["U-004", "UNIT-E"]]);

  // Evidencia intacta: ni una unit, ni el runtime, ni el finding cambian un byte, y siguen verificando.
  const after = { work: await files(root, ".Nilo/work"), runtime: await files(root, ".Nilo/runtime") };
  for (const [path, content] of Object.entries(evidence)) assert.equal(after.work[path], content, path);
  // Lo único que el upgrade escribe en runtime es suyo: su backup con el recibo y el registro de la integración.
  const upgradeOwn = (path) => path.startsWith(".Nilo/runtime/upgrades/") || path === ".Nilo/runtime/agents/integration.json";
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
