import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { applyUpgradePlan, planUpgrade } from "#install/migrations";

test("la ejecución conserva la identidad propuesta por el plan aunque otra revisión genere otra", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nilo-estabilidad-upgrade-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await applyInstallPlan(await buildInstallPlan({ project: root, scm: "none" }));
  const path = join(root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(path, "utf8")); config.schema_version = "1.7.0";
  await writeFile(path, JSON.stringify(config));
  const env = { ...process.env, NILO_HOME: join(root, "home-test") };
  const first = await planUpgrade({ project: root, env });
  const second = await planUpgrade({ project: root, env });
  const identity = (plan) => JSON.parse(plan._targets.find((entry) => entry.relative_path === ".Nilo/identity.json").content);
  assert.notEqual(identity(first).project_id, identity(second).project_id);
  await applyUpgradePlan(first, { env });
  assert.deepEqual(JSON.parse(await readFile(join(root, ".Nilo", "identity.json"), "utf8")), identity(first));
});
