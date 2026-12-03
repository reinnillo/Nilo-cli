import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { writeJsonAtomic } from "#core/json";
import { writeMachine, machinePaths } from "#autonomy/machine";
import { activateAutonomy, completeIfFinished, deactivateAutonomy, projectAutonomy } from "#autonomy/activation";
import { updateWorkItem } from "#work/work-items";
import { archiveDoneWork } from "#work/work-plan";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import { initRepository } from "./support/git-repo.mjs";

async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), "nilo activation "));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = { NILO_HOME: join(directory, "home") };
  const projects = [];
  for (const name of ["uno", "dos"]) {
    const path = join(directory, name);
    await mkdir(path);
    await applyInstallPlan(await buildInstallPlan({ project: path, name }));
    const root = await resolveProject(path);
    initRepository(root);
    await addAuthorizedWorkItem({ project: root, initiativeId: "fixture", id: `UNIT-${name.toUpperCase()}`, goal: "Documentar el servicio",
      risk: "low", readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["ok"], tests: ["node --version"] });
    projects.push(root);
  }
  await writeMachine({ type: "server", projects: projects.map((root) => ({ root, account: "claude:default" })) }, env);
  return { env, projects };
}

test("la activación y el apagado son por proyecto", async (t) => {
  const { env, projects: [uno, dos] } = await setup(t);
  assert.equal((await projectAutonomy(uno, { env })).active, false);
  await activateAutonomy({ project: uno, initiatives: ["fixture"], env });
  assert.deepEqual((await projectAutonomy(uno, { env })).initiatives, ["fixture"]);
  assert.deepEqual((await projectAutonomy(uno, { env })).progress, [{ initiative: "fixture", open_units: 1 }]);
  assert.equal((await projectAutonomy(dos, { env })).active, false);
  await activateAutonomy({ project: dos, initiatives: ["fixture"], env });
  await deactivateAutonomy({ project: uno, env });
  assert.equal((await projectAutonomy(uno, { env })).active, false);
  assert.equal((await projectAutonomy(dos, { env })).active, true);
  await assert.rejects(deactivateAutonomy({ project: dos, env: { ...env, NILO_UNATTENDED: "una-1" } }), /AUTONOMY-UNATTENDED-FORBIDDEN/);
});

test("rechaza initiatives inexistentes, sin trabajo abierto y archivadas", async (t) => {
  const { env, projects: [root] } = await setup(t);
  await assert.rejects(activateAutonomy({ project: root, initiatives: ["ausente"], env }), /AUTONOMY-INITIATIVE-NOT-OPEN/);
  await updateWorkItem(root, "UNIT-UNO", { status: "DONE" });
  await assert.rejects(activateAutonomy({ project: root, initiatives: ["fixture"], env }), /AUTONOMY-INITIATIVE-NOT-OPEN/);
  await archiveDoneWork({ project: root });
  await assert.rejects(activateAutonomy({ project: root, initiatives: ["fixture"], env }), /AUTONOMY-INITIATIVE-NOT-OPEN/);
});

test("al terminar la lista se apaga y conserva el motivo", async (t) => {
  const { env, projects: [root] } = await setup(t);
  await activateAutonomy({ project: root, initiatives: ["fixture"], env });
  assert.equal((await completeIfFinished(root, { env })).completed, false);
  await updateWorkItem(root, "UNIT-UNO", { status: "DONE" });
  assert.equal((await completeIfFinished(root, { env })).completed, true);
  assert.equal((await projectAutonomy(root, { env })).state, "completed");
});

test("un registro anterior se lee apagado e indica que se retiró", async (t) => {
  const { env, projects: [root] } = await setup(t);
  await writeJsonAtomic(join(machinePaths(env).home, "autonomy-window.json"), { kind: "daily", start: "01:00", end: "09:00" });
  const state = await projectAutonomy(root, { env });
  assert.equal(state.active, false);
  assert.equal(state.legacy_schedule, true);
  assert.match(state.why, /--initiatives/);
});

test("la CLI rechaza las tres formas retiradas con el reemplazo", async (t) => {
  const { env, projects: [root] } = await setup(t);
  const bin = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
  for (const command of ["autonomy:on", "autonomy:setup"]) {
    for (const args of [["--daily", "01:00", "09:00"], ["--zone", "UTC"], ["2099-01-01", "01:00", "2099-01-02", "09:00"]]) {
      const result = spawnSync(process.execPath, [bin, command, ...args, "--project", root], { cwd: root, env: { ...process.env, ...env }, encoding: "utf8" });
      assert.notEqual(result.status, 0);
      assert.match(result.stderr + result.stdout, /AUTONOMY-SCHEDULE-RETIRED:.*--initiatives/);
    }
  }
});
