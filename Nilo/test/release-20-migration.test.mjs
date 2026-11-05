import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { applyUpgrade, rollbackUpgrade } from "#install/migrations";
import { roleMatrixDoctor, startAgentSession } from "#agents/agents";
import { exists } from "#core/paths";
import { startExploration } from "#knowledge/explore";
import { getWorkItem } from "#work/work-items";
import { GENERATED_PROFILE_MARKER } from "#agents/roles";
import { withoutJournal } from "./support/planning.mjs";

/**
 * Migración a 20.0.0 (U1): el planner se retira y la exploración pasa al
 * explorer. La migración genérica ya lleva al orchestrator las units del
 * planner y quita su prompt y su perfil; ésta añade que una unit del planner en
 * una fase de exploración va al explorer, que lo vivo del planner (claims y
 * delegaciones DISPATCHED) se archiva, y que los perfiles nativos se reescriben
 * con la matriz nueva.
 */

async function project19(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-release-20-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, "project");
  await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Veinte" }));
  const session = await startAgentSession({ project: root, provider: "claude", supportsSubagents: true });
  const opened = await startExploration({ project: root, sessionId: session.session_id });
  // Así lo dejaba 19.x: los exploradores y la unit que clasifica, del planner.
  const paths = new Map();
  for (const unit of [...opened.explorers.map((entry) => entry.unit), opened.planning_unit]) {
    const path = (await getWorkItem(root, unit)).path;
    paths.set(unit, path);
    await writeFile(path, `${JSON.stringify({ ...JSON.parse(await readFile(path, "utf8")), assigned_role: "planner" }, null, 2)}\n`);
  }
  const runtime = join(root, ".Nilo", "runtime");
  await mkdir(join(runtime, "claims"), { recursive: true });
  await mkdir(join(runtime, "agents", "delegations"), { recursive: true });
  const write = (path, value) => writeFile(path, JSON.stringify(value));
  const expires = new Date(Date.now() + 3_600_000).toISOString();
  await write(join(runtime, "claims", "planning-c-plan.json"), { claim_id: "c-plan", work_item_id: null, planning_context: "otra", owner: "planner-1",
    role: "planner", write_set: [], acquired_at: new Date().toISOString(), expires_at: expires });
  await write(join(runtime, "agents", "delegations", "d-viva.json"), { delegation_id: "d-viva", to_role: "planner", status: "DISPATCHED", planning_context: "otra" });
  await write(join(runtime, "agents", "delegations", "d-cerrada.json"), { delegation_id: "d-cerrada", to_role: "planner", status: "COMPLETED", planning_context: "otra" });
  await write(join(runtime, "agents", "delegations", "d-dev.json"), { delegation_id: "d-dev", to_role: "developer", status: "DISPATCHED", work_item_id: opened.planning_unit });
  // El prompt y el perfil nativo que instalaba 19.x, y un perfil generado con la matriz de entonces.
  await writeFile(join(root, ".Nilo", "prompts", "planner.md"), "# Planner\n");
  const agents = join(root, ".claude", "agents");
  await writeFile(join(agents, "nilo-planner.md"), `---\nname: nilo-planner\nmodel: opus\neffort: high\n---\n${GENERATED_PROFILE_MARKER}\n# Planner\n`);
  const developer = join(agents, "nilo-developer.md");
  await writeFile(developer, (await readFile(developer, "utf8")).replace("model: sonnet\neffort: medium", "model: opus\neffort: high"));
  await withoutJournal(root);
  return { root, opened, runtime, agents, paths };
}

test("upgrade a 20.0.0: los exploradores del planner van al explorer, la clasificación al orchestrator, y lo vivo del planner se archiva", async (t) => {
  const { root, opened, runtime, agents } = await project19(t);
  await applyUpgrade({ project: root, apply: true });

  for (const { unit } of opened.explorers) assert.equal((await getWorkItem(root, unit)).item.assigned_role, "explorer", unit);
  assert.equal((await getWorkItem(root, opened.planning_unit)).item.assigned_role, "orchestrator");

  const legacy = join(runtime, "legacy-20");
  assert.equal(await exists(join(runtime, "claims", "planning-c-plan.json")), false, "el claim del planner sale del runtime");
  assert.equal(await exists(join(legacy, "runtime", "claims", "planning-c-plan.json")), true, "y queda archivado");
  assert.equal(await exists(join(runtime, "agents", "delegations", "d-viva.json")), false, "la delegación viva del planner sale");
  assert.equal(await exists(join(legacy, "runtime", "agents", "delegations", "d-viva.json")), true);
  assert.equal(await exists(join(runtime, "agents", "delegations", "d-cerrada.json")), true, "la cerrada es historia y se queda");
  assert.equal(await exists(join(runtime, "agents", "delegations", "d-dev.json")), true, "la de otro rol no se toca");

  assert.equal(await exists(join(root, ".Nilo", "prompts", "planner.md")), false);
  assert.equal(await exists(join(agents, "nilo-planner.md")), false);
  assert.match(await readFile(join(agents, "nilo-developer.md"), "utf8"), /\nmodel: sonnet\neffort: medium\n/, "el perfil se reescribe con la matriz de 20.0.0");
  assert.match(await readFile(join(agents, "nilo-explorer.md"), "utf8"), /\nmodel: sonnet\neffort: medium\n/);
  assert.equal((await roleMatrixDoctor(root)).ok, true);

  // Idempotente: un segundo upgrade no cambia nada.
  const again = await applyUpgrade({ project: root, apply: true });
  for (const { unit } of opened.explorers) assert.equal((await getWorkItem(root, unit)).item.assigned_role, "explorer");
  assert.ok(again);
});

test("el rollback del upgrade a 20.0.0 devuelve las units, los claims y las delegaciones del planner como estaban", async (t) => {
  const { root, opened, runtime, paths } = await project19(t);
  const applied = await applyUpgrade({ project: root, apply: true });
  assert.equal((await getWorkItem(root, opened.explorers[0].unit)).item.assigned_role, "explorer");
  await rollbackUpgrade({ project: root, backup: applied.backup, apply: true });
  // Una unit del planner ya no se lee con getWorkItem (rol retirado): se mira el fichero tal cual.
  const raw = JSON.parse(await readFile(paths.get(opened.explorers[0].unit), "utf8"));
  assert.equal(raw.assigned_role, "planner");
  assert.equal(await exists(join(runtime, "claims", "planning-c-plan.json")), true);
  assert.equal(await exists(join(runtime, "agents", "delegations", "d-viva.json")), true);
});
