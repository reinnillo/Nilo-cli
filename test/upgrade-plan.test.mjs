import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { applyUpgradePlan, planUpgrade, verifyBackup } from "#install/migrations";
import { addAuthorizedWorkItem, planningSession } from "./support/planning.mjs";
import { applyNextEffects, nextDecision } from "#work/next";

test("la ejecución interna recibe el plan calculado y conserva el backup de la migración", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nilo-plan-upgrade-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { ...process.env, NILO_HOME: join(root, "home-test") };
  await applyInstallPlan(await buildInstallPlan({ project: root, scm: "none" }));
  const configPath = join(root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.schema_version = "1.7.0";
  await writeFile(configPath, JSON.stringify(config));
  const plan = await planUpgrade({ project: root, env });
  const result = await applyUpgradePlan(plan, { env });
  assert.equal(result.plan_sha256, plan.plan_sha256);
  assert.equal(result.applied, true);
  assert.equal((await verifyBackup(result.backup)).ok, true);
  assert.equal(JSON.parse(await readFile(configPath, "utf8")).schema_version, "3.0.0");
});

test("upgrade ofrece una vez agrupar el trabajo anterior sin agruparlo", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "nilo-upgrade-frentes-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { ...process.env, NILO_HOME: join(root, "home-test") };
  await applyInstallPlan(await buildInstallPlan({ project: root, scm: "none" }));
  await addAuthorizedWorkItem({ project: root, initiativeId: "antigua", goal: "Documentar el comportamiento anterior", kind: "general", assignedRole: null, risk: "low", readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["Queda documentado"], tests: ["node -e 0"] });
  const sessionId = await planningSession(root);
  const plan = await planUpgrade({ project: root, env });
  await applyUpgradePlan(plan, { env });
  const first = await nextDecision({ project: root, sessionId });
  assert.match(first.payload.stream_grouping.message, /confirmación/);
  await applyNextEffects(root, first.effects);
  assert.equal((await nextDecision({ project: root, sessionId })).payload.stream_grouping, undefined);
  const tree = JSON.parse(await readFile(join(root, ".Nilo/work/queue/antigua/initiative.json"), "utf8"));
  assert.equal(tree.stream, undefined);
  const schema = JSON.parse(await readFile(join(root, ".Nilo/schema/initiative-plan.schema.json"), "utf8"));
  assert.ok(schema.properties.stream);
});
