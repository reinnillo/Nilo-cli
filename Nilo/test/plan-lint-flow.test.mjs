import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { listWorkItems } from "#work/work-items";
import { lintPlan } from "#work/plan-lint";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";
import { CODE_UNIT } from "./support/code-cycle.mjs";
import { FIXTURE_EXECUTION_PROFILE, addAuthorizedWorkItem, updateAuthorizedUnit } from "./support/planning.mjs";
import { getWorkItem } from "#work/work-items";

/**
 * PL1: la revisión del plan en las escrituras y en el lote. Dos units con la
 * misma aceptación y write-sets disjuntos ya no salen juntas, y en riesgo alto
 * no se registran sin corregirlo o justificarlo.
 */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-plan-lint-${process.pid}`);

async function proyecto(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-plan-lint-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "plan");
  await mkdir(created, { recursive: true });
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Plan" }));
  const root = await resolveProject(created);
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  git("init"); git("config", "user.email", "p@e.invalid"); git("config", "user.name", "P"); git("add", "."); git("commit", "-m", "base");
  return root;
}

async function desarrollo(root) {
  const tree = await readFile(join(root, ".Nilo", "work", "queue", "fixture", "initiative.json"), "utf8").then(JSON.parse, () => null);
  const phase = tree?.phases.find((entry) => entry.kind === "desarrollo");
  return phase ? { initiativeId: "fixture", phase: phase.id, block: phase.blocks[0].id }
    : { initiativeId: "fixture", phaseTitle: "Construcción", phaseKind: "desarrollo", blockTitle: "Construcción", blockScope: ["src/**"] };
}

async function codigo(root, id, writeSet, { command = "npm test", risk = "medium", profile = {}, dryRun = false } = {}) {
  return addAuthorizedWorkItem({ project: root, id, ...(await desarrollo(root)), goal: `Unit ${id} que trabaja ${writeSet.join(", ")}`, kind: "code", risk,
    readSet: writeSet, writeSet, acceptance: ["La suite termina en verde"], tests: [command], assignedRole: "developer", dryRun,
    executionProfile: { ...FIXTURE_EXECUTION_PROFILE, ...profile },
    codeUnit: { ...CODE_UNIT, id, scope: { ...CODE_UNIT.scope, read_paths: writeSet, write_paths: writeSet, max_files_changed: 10 },
      acceptance: { ...CODE_UNIT.acceptance, test_command: command } } });
}

const ids = (entries) => (entries ?? []).map((entry) => entry.unit);

test("PL1: con la misma aceptación, la segunda unit espera acceptance-overlap; declarada aislada, salen juntas", async (t) => {
  const root = await proyecto(t);
  const a = await codigo(root, "UNIT-A", ["src/a/**"]);
  const b = await codigo(root, "UNIT-B", ["src/b/**"]);
  assert.ok(a.definition_review.advisory.some((entry) => entry.startsWith("acceptance-collision")) || b.definition_review.advisory.some((entry) => entry.startsWith("acceptance-collision")),
    "work:add avisa de la colisión en riesgo medio y la registra");
  const lote = (await nextAction({ project: root })).launch;
  assert.deepEqual(ids(lote.units), [a.id]);
  assert.deepEqual(lote.waiting, [{ unit: b.id, reason: "acceptance-overlap", with: a.id, cause: { code: "acceptance-overlap", evidence: { with: a.id } } }]);

  const otro = await proyecto(t);
  const c = await codigo(otro, "UNIT-C", ["src/c/**"]);
  const d = await codigo(otro, "UNIT-D", ["src/d/**"], { profile: { acceptance_isolated: "la suite de D sólo lee sus fixtures de src/d" } });
  assert.deepEqual(ids((await nextAction({ project: otro })).launch.units), [c.id, d.id]);
});

test("PL1: en riesgo alto la colisión rechaza el registro sin escribir, y con la justificación se registra", async (t) => {
  const root = await proyecto(t);
  await codigo(root, "UNIT-A", ["src/a/**"]);
  const antes = (await listWorkItems(root)).length;
  for (const dryRun of [true, false]) {
    await assert.rejects(codigo(root, "UNIT-B", ["src/b/**"], { risk: "high", dryRun }), /PLAN-LINT-ACCEPTANCE-COLLISION/);
  }
  assert.equal((await listWorkItems(root)).length, antes, "no se escribió nada");
  const justificada = await codigo(root, "UNIT-B", ["src/b/**"], { risk: "high",
    profile: { acceptance_isolated: "la suite de B sólo lee src/b y sus fixtures" } });
  assert.match(justificada.execution_profile.acceptance.isolated.reason, /sólo lee src\/b/);
  const revision = await lintPlan({ project: root });
  assert.equal(revision.ok, true);
  assert.ok(revision.initiatives[0].signals.some((entry) => entry.signal === "acceptance-collision" && entry.justified));
});

test("PL1: missing-dependency rechaza en riesgo alto y independent_of lo justifica", async (t) => {
  const root = await proyecto(t);
  const escritora = await codigo(root, "UNIT-E", ["src/e/**"], { command: "node --test test/e.test.mjs" });
  const where = await desarrollo(root);
  const lectora = (profile = {}) => addAuthorizedWorkItem({ project: root, id: "UNIT-L", ...where, goal: "Unit UNIT-L que lee lo que escribe la otra", kind: "code", risk: "high",
    readSet: ["src/l/**", "src/e/api.mjs"], writeSet: ["src/l/**"], acceptance: ["La suite termina en verde"], tests: ["node --test test/l.test.mjs"],
    assignedRole: "developer", executionProfile: { ...FIXTURE_EXECUTION_PROFILE, ...profile },
    codeUnit: { ...CODE_UNIT, id: "UNIT-L", scope: { ...CODE_UNIT.scope, read_paths: ["src/l/**", "src/e/api.mjs"], write_paths: ["src/l/**"], max_files_changed: 10 },
      acceptance: { ...CODE_UNIT.acceptance, test_command: "node --test test/l.test.mjs" } } });
  await assert.rejects(lectora(), /PLAN-LINT-MISSING-DEPENDENCY/);
  const creada = await lectora({ independent_of: [{ unit: escritora.id, reason: "sólo lee la firma pública de la API, que no cambia" }] });
  assert.deepEqual(creada.execution_profile.independent_of, [{ unit: escritora.id, reason: "sólo lee la firma pública de la API, que no cambia" }]);
});

test("PL1: work:update aplica la misma revisión: subir a high una unit que colisiona se rechaza sin escribir", async (t) => {
  const root = await proyecto(t);
  await codigo(root, "UNIT-A", ["src/a/**"]);
  const b = await codigo(root, "UNIT-B", ["src/b/**"]);
  await assert.rejects(updateAuthorizedUnit({ project: root, id: b.id, spec: { risk: "high" }, reason: "El cambio toca datos de los clientes" }),
    /PLAN-LINT-ACCEPTANCE-COLLISION/);
  assert.equal((await getWorkItem(root, b.id)).item.risk, "medium");
});
test("PL1: plan:lint --initiative revisa sólo esa initiative", async (t) => {
  const root = await proyecto(t);
  await codigo(root, "W-0001", ["src/a/**"]);
  await addAuthorizedWorkItem({ project: root, initiativeId: "otra", goal: "Objetivo verificable: una initiative aparte", kind: "general",
    assignedRole: "orchestrator", risk: "low", readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["Queda hecho"], tests: ['node -e "process.exit(0)"'] });
  const cli = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
  const lint = (args) => JSON.parse(execFileSync(process.execPath, [cli, "plan:lint", ...args, "--project", root], { encoding: "utf8" }));
  // El parser guarda --initiative en initiativeId: plan:lint lo leía de otro sitio y revisaba todas.
  assert.deepEqual(lint(["--initiative", "otra"]).initiatives.map((entry) => entry.initiative), ["otra"]);
  assert.ok(lint([]).initiatives.map((entry) => entry.initiative).includes("fixture"));
});
