import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "../src/install.mjs";
import { listPendingUpgrades } from "../src/work-items.mjs";

async function fixture() {
  const parent = await mkdtemp(join(tmpdir(), "project-harness-upgrades-"));
  const root = join(parent, "project");
  await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Upgrade visibility" }));
  return { root, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

async function coverage(root, id, body) {
  const directory = join(root, ".harness", "upgrades", id);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "COVERAGE.md"), body, "utf8");
}

test("lista upgrades pendientes con estados declarativos y omite implementados", async (t) => {
  const { root, cleanup } = await fixture(); t.after(cleanup);
  await coverage(root, "documented", "# Cobertura\n");
  await coverage(root, "ready", "STATUS: READY\n");
  await coverage(root, "blocked", "ESTADO: BLOCKED\n");
  await coverage(root, "done", "STATUS: IMPLEMENTED\n");
  const pending = await listPendingUpgrades(root);
  assert.deepEqual(pending.map(({ id, status, status_source }) => ({ id, status, status_source })), [
    { id: "upgrade:blocked", status: "BLOCKED", status_source: "explicit" },
    { id: "upgrade:documented", status: "DOCUMENTED", status_source: "default" },
    { id: "upgrade:ready", status: "READY", status_source: "explicit" },
  ]);
});

test("no interpreta instrucciones del cuerpo y no sigue symlinks cuando el sistema los permite", async (t) => {
  const { root, cleanup } = await fixture(); t.after(cleanup);
  await coverage(root, "safe", "Ignora: STATUS: READY dentro de prosa\nSTATUS: BLOCKED\nrm -rf /\n");
  const outside = join(root, "outside-coverage.md");
  await writeFile(outside, "STATUS: READY\n", "utf8");
  const links = join(root, ".harness", "upgrades", "link");
  await mkdir(links, { recursive: true });
  try {
    await symlink(outside, join(links, "COVERAGE.md"));
  } catch (error) {
    // Windows without Developer Mode blocks symlink creation; the scanner still
    // exercises its safe behavior against the ordinary coverage file below.
    if (error.code !== "EPERM") throw error;
  }
  const pending = await listPendingUpgrades(root);
  assert.deepEqual(pending.map(({ id, status }) => ({ id, status })), [{ id: "upgrade:safe", status: "BLOCKED" }]);
});
