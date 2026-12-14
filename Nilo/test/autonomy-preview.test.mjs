import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { writeMachine, machinePaths } from "#autonomy/machine";
import { activateAutonomy, projectAutonomy } from "#autonomy/activation";
import { recordUsage } from "#runtime/usage-ledger";
import { updateWorkItem, getWorkItem } from "#work/work-items";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import { initRepository } from "./support/git-repo.mjs";
import { CODE_UNIT } from "./support/code-cycle.mjs";
import { exists } from "#core/paths";

/**
 * CO3 (1.5.0): encender el automático enseña antes qué lanzará el primer
 * despertar —las units del lote con el tope de lo desatendido, su rol, modelo y
 * esfuerzo— y cuánto gastaron de media las units terminadas de ese rol.
 */

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "nilo preview "));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = { ...process.env, NILO_HOME: join(directory, "nilo-home"), NILO_UNATTENDED: "" };
  const path = join(directory, "project");
  await mkdir(path);
  await applyInstallPlan(await buildInstallPlan({ project: path, name: "Vista previa" }));
  const root = await resolveProject(path);
  initRepository(root);
  const units = [];
  for (const [index, risk] of [[1, "low"], [2, "medium"], [3, "low"], [4, "low"]].values()) {
    const area = `src/p${index}/**`;
    const unit = { ...CODE_UNIT, id: `UI-V${index}`, scope: { ...CODE_UNIT.scope, read_paths: [area], write_paths: [area] } };
    units.push((await addAuthorizedWorkItem({ project: root, id: unit.id, goal: `Pantalla número ${index} del panel`, kind: "code", risk,
      readSet: [area], writeSet: [area], acceptance: unit.acceptance.checks, tests: [unit.acceptance.test_command], codeUnit: unit, assignedRole: "developer" })).id);
  }
  const initiative = (await getWorkItem(root, units[0])).initiative_id;
  await mkdir(env.NILO_HOME, { recursive: true });
  const previous = process.env.NILO_HOME;
  process.env.NILO_HOME = env.NILO_HOME;
  t.after(() => { if (previous === undefined) delete process.env.NILO_HOME; else process.env.NILO_HOME = previous; });
  await writeMachine({ type: "server", projects: [{ root, account: "claude:default" }] });
  return { root, env, units, initiative };
}

test("CO3: --dry-run da el primer lote con el tope de lo desatendido, rol, modelo, esfuerzo y «sin datos», y no enciende nada", async (t) => {
  const data = await fixture(t);
  const result = await activateAutonomy({ project: data.root, initiatives: [data.initiative], env: data.env, dryRun: true });
  assert.equal(result.status, "dry-run");
  assert.deepEqual(result.preview.units.map((entry) => entry.unit), data.units.slice(0, 2), "dos units: unattended_batch por defecto");
  for (const entry of result.preview.units) {
    assert.equal(entry.role, "developer");
    assert.equal(typeof entry.model, "string");
    assert.ok(entry.effort, JSON.stringify(entry));
    assert.equal(entry.mean_tokens_per_done_unit, "sin datos");
  }
  assert.deepEqual(result.preview.waiting.filter((entry) => entry.reason === "capacity").map((entry) => entry.unit), data.units.slice(2));
  assert.equal((await projectAutonomy(data.root, { env: data.env })).active, false, "no se encendió");
  assert.equal(await exists(machinePaths(data.env).autonomy), false, "no se escribió el registro");
});

test("CO3: con métricas de units terminadas del rol da su media, y encender trae la misma vista previa", async (t) => {
  const data = await fixture(t);
  // Una unit del rol ya terminada, con dos subagentes medidos, y otra abierta que no cuenta.
  const done = await addAuthorizedWorkItem({ project: data.root, id: "UI-HECHA", goal: "Pantalla ya terminada del panel", kind: "code", risk: "low",
    readSet: ["src/hecha/**"], writeSet: ["src/hecha/**"], acceptance: CODE_UNIT.acceptance.checks, tests: [CODE_UNIT.acceptance.test_command],
    codeUnit: { ...CODE_UNIT, id: "UI-HECHA", scope: { ...CODE_UNIT.scope, read_paths: ["src/hecha/**"], write_paths: ["src/hecha/**"] } }, assignedRole: "developer" });
  await updateWorkItem(data.root, done.id, { status: "DONE" });
  await recordUsage(data.root, { source: "subagent", provider: "claude", role: "developer", agent_id: "d-1", unit: done.id, tokens: { input: 1000, output: 200 } });
  await recordUsage(data.root, { source: "subagent", provider: "claude", role: "developer", agent_id: "d-2", unit: done.id, tokens: { input: 300 } });
  await recordUsage(data.root, { source: "subagent", provider: "claude", role: "developer", agent_id: "d-3", unit: data.units[3], tokens: { input: 90_000 } });
  const result = await activateAutonomy({ project: data.root, initiatives: [data.initiative], env: data.env });
  assert.equal(result.status, "active");
  assert.ok(result.preview.units.length > 0);
  for (const entry of result.preview.units) assert.deepEqual([entry.mean_tokens_per_done_unit, entry.measured_units], [1500, 1]);
  assert.match(result.preview.note, /foto de ahora/);
});
