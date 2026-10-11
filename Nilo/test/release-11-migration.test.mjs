import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyUpgrade } from "#install/migrations";
import { getWorkItem } from "#work/work-items";
import { archivedUnitLocations, unitLocations } from "#work/unit-storage";
import { adoptWorkStore } from "#work/store-journal";
import { claimWorkItem } from "#work/claims";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";
import { addAuthorizedWorkItem, removeAuthorizedUnit, withClosedSibling } from "./support/planning.mjs";
import { CODE_UNIT, UNIT, proyecto } from "./support/code-cycle.mjs";

/**
 * G1 (11.0.0): un proyecto 10.x con una unit abierta y otra cerrada que escriben
 * en un repo hermano, y un mount read-write de ese hermano. Tras `upgrade`, la
 * cerrada se lee, la abierta no se reclama y `next` la lleva al planner, y el
 * mount queda de sólo lectura.
 */

async function rewrite(root, id, change) {
  const location = (await unitLocations(root)).get(id) ?? (await archivedUnitLocations(root)).get(id);
  await writeFile(location.path, `${JSON.stringify(change(location.item), null, 2)}\n`, "utf8");
}

async function proyecto10(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-g1-11-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  process.env.NILO_HOME = join(parent, "home");
  const root = await proyecto(parent, "proyecto");
  await mkdir(join(parent, "otro"), { recursive: true });
  // Un ecosistema: en 10.x su alcance de escritura llegaba al hermano.
  const knowledgePath = join(root, ".Nilo", "knowledge", "config.json");
  const knowledge = JSON.parse(await readFile(knowledgePath, "utf8"));
  knowledge.mode = "ecosystem"; knowledge.ecosystem_root = ".."; knowledge.authority_root = ".";
  await writeFile(knowledgePath, `${JSON.stringify(knowledge, null, 2)}\n`);
  const cerrada = (await withClosedSibling(root, UNIT)).id;
  // Y una hermana abierta que escribe en su repo: el lote se arma con ella.
  await addAuthorizedWorkItem({ project: root, id: "UNIT-PROPIA", goal: "Unit que escribe sólo en su repo", risk: "medium", kind: "code",
    codeUnit: { ...CODE_UNIT, id: "UNIT-PROPIA", scope: { ...CODE_UNIT.scope, read_paths: ["src/extra/**"], write_paths: ["src/extra/**"] } },
    readSet: ["src/extra/**"], writeSet: ["src/extra/**"], acceptance: CODE_UNIT.acceptance.checks, tests: [CODE_UNIT.acceptance.test_command],
    assignedRole: "developer" });
  for (const id of [UNIT, cerrada]) await rewrite(root, id, (item) => ({ ...item, write_set: [...item.write_set, "../otro/db/**"] }));
  // Y su bloque, cuyo ámbito cubría lo que escribían.
  const treePath = join(root, ".Nilo", "work", "queue", "fixture", "initiative.json");
  const tree = JSON.parse(await readFile(treePath, "utf8"));
  for (const block of tree.phases.flatMap((phase) => phase.blocks)) block.scope = [...(block.scope ?? []), "../otro/**"];
  await writeFile(treePath, `${JSON.stringify(tree, null, 2)}\n`);
  await adoptWorkStore(root, { event: "work:update" });
  const configPath = join(root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.execution.runners.docker.extra_mounts = [{ host_path: "../otro", read_only: false }, { host_path: "src", read_only: false, mode: "ephemeral" }];
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
  return { root, cerrada, configPath };
}

test("upgrade a 11.0.0: la unit abierta que escribe fuera se lista y se retiene, la cerrada se lee y el mount escribible pasa a sólo lectura", async (t) => {
  const { root, cerrada, configPath } = await proyecto10(t);
  const preview = await applyUpgrade({ project: root });
  assert.deepEqual(preview.mounts_to_read_only, ["../otro"]);
  assert.deepEqual(preview.units_writing_outside.units.map((entry) => entry.id), [UNIT]);
  assert.match(preview.units_writing_outside.units[0].problem, /^WRITE-OUTSIDE-PROJECT: .*\.\.\/otro\/db\/\*\*/);
  assert.match(preview.units_writing_outside.next, /work:update.*request:send/);

  await applyUpgrade({ project: root, apply: true });
  const mounts = JSON.parse(await readFile(configPath, "utf8")).execution.runners.docker.extra_mounts;
  assert.deepEqual(mounts, [{ host_path: "../otro", read_only: true }, { host_path: "src", read_only: false, mode: "ephemeral" }]);
  // La cerrada es historia: se lee con lo que escribió.
  assert.ok((await getWorkItem(root, cerrada)).item.write_set.includes("../otro/db/**"));
  // La abierta no se abre.
  await assert.rejects(claimWorkItem({ project: root, id: UNIT, owner: "dev-a", role: "developer", ttlSeconds: 900 }),
    /^Error: UNIT-WRITES-OUTSIDE-PROJECT: .* no se abre hasta que el planner la replanifique\. WRITE-OUTSIDE-PROJECT: .*nilo work:update --id /);
  // next sigue con la que escribe en su repo, y la otra espera en el lote y como bloqueo.
  const next = await nextAction({ project: root });
  const blocker = next.blockers.find((entry) => entry.code === "UNIT-WRITES-OUTSIDE-PROJECT");
  assert.equal(blocker?.unit, UNIT);
  assert.equal(next.active?.unit_id, "UNIT-PROPIA");
  assert.deepEqual(next.launch.units.map((entry) => entry.unit), ["UNIT-PROPIA"]);
  assert.deepEqual(next.launch.waiting.map(({ unit, reason }) => [unit, reason]), [[UNIT, "write-outside-project"]]);
  // Sin otro trabajo, el paso es del planner.
  await removeAuthorizedUnit({ project: root, id: "UNIT-PROPIA", reason: "La prueba deja sólo la unit retenida" });
  const planner = await nextAction({ project: root });
  assert.match(planner.next.command, new RegExp(`^nilo work:update --id ${UNIT} --from PATH --reason TEXT`));
  assert.ok(planner.next.alternatives.some((command) => command.startsWith("nilo request:send")));
  assert.equal(planner.active, null);
  // Idempotente: un segundo upgrade ya no convierte nada.
  assert.equal((await applyUpgrade({ project: root })).mounts_to_read_only, undefined);
});
