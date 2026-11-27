import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { applyUpgrade } from "#install/migrations";
import { resolveProject } from "#core/paths";
import { scmFor } from "#core/scm";
import { claimWorkItem } from "#work/claims";
import { reservedChanges, unitReservation } from "#work/reservations";
import { CODE_UNIT } from "./support/code-cycle.mjs";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

/**
 * G1 (12.1.0): un proyecto 12.0.0 sin repositorio tiene `scm.provider: git`, que
 * no puede medir (#87). `upgrade` lo pasa a `none` con su base, dejando fuera lo
 * que reservan las units en marcha, que así cuenta como cambio suyo. Con
 * repositorio, o dentro de uno que no empieza en él, el proveedor no cambia.
 */

const config = async (root) => JSON.parse(await readFile(join(root, ".Nilo", "config.json"), "utf8"));

async function proyecto12(t, { parentRepository = false, ownRepository = false } = {}) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-g1-12-1-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "raiz");
  await mkdir(join(created, "src", "a"), { recursive: true });
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Raiz", scm: "git" }));
  // El repositorio padre aparece después: instalar dentro de uno ya falla cerrado (#74).
  if (parentRepository) execFileSync("git", ["init", "-q"], { cwd: parent });
  if (ownRepository) execFileSync("git", ["init", "-q"], { cwd: created });
  const root = await resolveProject(created);
  await writeFile(join(root, "README.md"), "raiz del ecosistema\n");
  return root;
}

/** Una unit de código en marcha: su developer la reclamó y escribió en su write-set sin que nada lo midiera. */
async function unitEnMarcha(root) {
  const unit = { ...CODE_UNIT, title: "Construir el helper a", scope: { ...CODE_UNIT.scope, read_paths: ["src/a/**"], write_paths: ["src/a/**"] } };
  const item = await addAuthorizedWorkItem({ project: root, initiativeId: "raiz", goal: "Construir el helper a de forma verificable",
    kind: "code", risk: "medium", readSet: ["src/a/**"], writeSet: ["src/a/**"], acceptance: unit.acceptance.checks,
    tests: [unit.acceptance.test_command], codeUnit: unit, assignedRole: "developer", phaseTitle: "Construcción", phaseKind: "desarrollo",
    phaseDeliverable: "El helper construido", phaseExitCriteria: "Su unit está en DONE", blockTitle: "Helpers", blockScope: ["src/**"] });
  await claimWorkItem({ project: root, id: item.id, owner: "dev-a", role: "developer", ttlSeconds: 900 });
  await writeFile(join(root, "src", "a", "helper.mjs"), "export const helper = 1;\n");
  return item.id;
}

test("upgrade de un proyecto sin repositorio lo pasa a none, con una base sin lo que reservan las units en marcha", async (t) => {
  const root = await proyecto12(t);
  const unit = await unitEnMarcha(root);
  const preview = await applyUpgrade({ project: root });
  assert.equal(preview.applied, false);
  assert.equal(preview.scm.to, "none");
  assert.deepEqual(preview.scm.pending, ["src/a/helper.mjs"]);
  const applied = await applyUpgrade({ project: root, apply: true });
  assert.equal(applied.applied, true, JSON.stringify(applied.errors ?? applied));
  assert.equal((await config(root)).scm.provider, "none");
  const scm = scmFor(root);
  assert.equal(scm.name, "none");
  assert.equal(await scm.headId(), applied.scm.head);
  // Lo escrito sin medir es de la unit: su entrega lo lleva y se audita.
  assert.deepEqual(await scm.workingTreePaths(), ["src/a/helper.mjs"]);
  assert.deepEqual((await reservedChanges(root, await unitReservation(root, unit, ["src/a/**"]))).paths, ["src/a/helper.mjs"]);
  // Repetir el upgrade no vuelve a cambiar nada.
  assert.equal((await applyUpgrade({ project: root })).scm, undefined);
});

test("upgrade de un proyecto con su repositorio no cambia el proveedor", async (t) => {
  const root = await proyecto12(t, { ownRepository: true });
  assert.equal((await applyUpgrade({ project: root })).scm, undefined);
  await applyUpgrade({ project: root, apply: true });
  assert.equal((await config(root)).scm.provider, "git");
});

// Ese repositorio sí lo versiona: medirlo sin git lo decide el propietario con scm:use none.
test("upgrade de un proyecto dentro de un repositorio que no empieza en él no lo pasa a none", async (t) => {
  const root = await proyecto12(t, { parentRepository: true });
  assert.equal((await applyUpgrade({ project: root })).scm, undefined);
  await applyUpgrade({ project: root, apply: true });
  assert.equal((await config(root)).scm.provider, "git");
});
