import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { buildQualityPlan } from "#quality/quality";
import { getWorkItem, updateWorkItem } from "#work/work-items";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import { CODE_UNIT } from "./support/code-cycle.mjs";

// 7.1.0: la suite `unit` del proyecto corría en el plan de calidad de cada unit
// de código, cambiara lo que cambiara. Ahora la corre el bloque: la exige el plan
// de la unit cuando ninguna otra de su bloque sigue en desarrollo.

const git = (root, args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
// La suite registrada no es la aceptación de las units (`node --version`): si lo fuera, ya se reutilizaba.
const SUITE = { id: "suite", category: "unit", scope: "src", command: "npm test" };

async function fixture(t, units) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-block-regression-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, "project");
  await mkdir(join(root, "src"), { recursive: true });
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Regresión por bloque" }));
  const configPath = join(root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.quality.validations = [SUITE];
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
  for (const [id, extra] of Object.entries(units)) {
    await addAuthorizedWorkItem({ project: root, id, goal: `Cambiar el helper ${id} de forma verificable`, risk: "medium",
      readSet: ["src/**"], writeSet: ["src/**"], acceptance: [CODE_UNIT.acceptance.checks[0]], tests: [CODE_UNIT.acceptance.test_command],
      kind: "code", codeUnit: { ...CODE_UNIT, title: `Cambiar el helper ${id}` }, assignedRole: "developer", ...extra });
  }
  await writeFile(join(root, "src", "base.mjs"), "export const base = 1;\n");
  git(root, ["init", "--initial-branch=main"]); git(root, ["config", "user.email", "h@e.invalid"]); git(root, ["config", "user.name", "H"]);
  git(root, ["add", "-A"]); git(root, ["commit", "-m", "base"]);
  const base = git(root, ["rev-parse", "HEAD"]);
  await writeFile(join(root, "src", "base.mjs"), "export const base = 2;\n");
  git(root, ["commit", "-am", "candidato"]);
  return { root, base };
}

const statuses = async (root, values) => { for (const [id, status] of Object.entries(values)) await updateWorkItem(root, id, { status }); };
const planOf = async (data, id) => (await buildQualityPlan({ project: data.root, id, base: data.base })).plan;
const ids = (entries) => entries.map((entry) => entry.id);

test("la suite unit se difiere mientras otra unit del bloque sigue en desarrollo, y la exige la que llega la última", async (t) => {
  const data = await fixture(t, { "U-A": {}, "U-B": {}, "U-C": {} });
  const at = async (id) => (await getWorkItem(data.root, id)).path;
  assert.equal(new Set(await Promise.all(["U-A", "U-B", "U-C"].map(async (id) => join(await at(id), "..")))).size, 1, "las tres viven en la misma initiative");

  const casos = [
    // [estados de las otras, unit del plan, en desarrollo que difieren la suite]
    [{ "U-B": "READY", "U-C": "READY" }, "U-A", ["U-B", "U-C"]],
    [{ "U-B": "IN_PROGRESS", "U-C": "AWAITING_SECURITY_RETEST" }, "U-A", ["U-B"]],
    [{ "U-B": "BLOCKED", "U-C": "DONE" }, "U-A", ["U-B"]],
    // La tercera llega antes que las otras: difiere; la última en llegar la exige.
    [{ "U-A": "IN_PROGRESS", "U-B": "IN_PROGRESS" }, "U-C", ["U-A", "U-B"]],
    [{ "U-B": "AWAITING_SECURITY_RETEST", "U-C": "DONE" }, "U-A", []],
    // Dos entregadas a la vez se ven entregadas y la exigen las dos: se puede repetir, nunca saltar.
    [{ "U-A": "AWAITING_AUDIT", "U-B": "AWAITING_AUDIT", "U-C": "DONE" }, "U-A", []],
    [{ "U-A": "AWAITING_AUDIT", "U-B": "AWAITING_AUDIT", "U-C": "DONE" }, "U-B", []],
  ];
  for (const [otras, unit, enDesarrollo] of casos) {
    await statuses(data.root, otras);
    const plan = await planOf(data, unit);
    const caso = `${unit} con ${JSON.stringify(otras)}`;
    assert.deepEqual(plan.missing_required_categories, [], caso);
    assert.equal(plan.block_regression.closes_block, enDesarrollo.length === 0, caso);
    if (enDesarrollo.length) {
      assert.deepEqual(plan.deferred_categories, [{ category: "unit", until: "block-close", block: plan.block_regression.block,
        developing_units: enDesarrollo, covered_by: "acceptance" }], caso);
      assert.deepEqual(ids(plan.required), [], `${caso}: la suite no es obligatoria`);
      assert.equal(plan.recommended.find((entry) => entry.id === SUITE.id).trigger, "block-regression-deferred", caso);
      assert.ok(!plan.required_categories.includes("unit"), caso);
    } else {
      assert.equal(plan.deferred_categories, undefined, caso);
      assert.deepEqual(ids(plan.required), [SUITE.id], `${caso}: la exige`);
    }
  }
});

test("sin un bloque que compartir, o sin aceptación ejecutada, la suite unit se exige como siempre", async (t) => {
  const sola = await fixture(t, { "U-SOLA": {} });
  const plan = await planOf(sola, "U-SOLA");
  assert.deepEqual(ids(plan.required), [SUITE.id]);
  assert.equal(plan.block_regression, undefined, "el plan de una unit sola conserva su forma");
  assert.equal(plan.deferred_categories, undefined);

  // Una unit general no tiene aceptación que el auditor haya corrido: no difiere nada.
  const comoGeneral = { kind: "general", codeUnit: undefined, assignedRole: "planner", readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["El cambio queda verificado"], tests: ["node --version"] };
  const general = await fixture(t, { "U-GENERAL-1": comoGeneral, "U-GENERAL-2": comoGeneral });
  await statuses(general.root, { "U-GENERAL-2": "READY" });
  const planGeneral = await planOf(general, "U-GENERAL-1");
  assert.deepEqual(ids(planGeneral.required), [SUITE.id]);
  assert.equal(planGeneral.deferred_categories, undefined);
});
