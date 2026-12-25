import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { applyUpgrade, rollbackUpgrade } from "#install/migrations";
import { exists } from "#core/paths";
import { getWorkItem } from "#work/work-items";
import { unitLocations } from "#work/unit-storage";
import { adoptWorkStore } from "#work/store-journal";
import { UNIT, proyecto } from "./support/code-cycle.mjs";

/**
 * Migración a 16.0.0: un solo modo. Las peticiones entre servicios se retiran
 * (U4): upgrade archiva el buzón byte a byte en `.Nilo/runtime/legacy-16/`, dice
 * las abiertas para el planner, quita de cada unit la petición que esperaba y
 * retira su hook, su guía y su schema.
 */

const REQ = "REQ-20261010-0a1b2c3d";
const OTRA = "REQ-20261011-1a2b3c4d";
const request = (id, status) => `${JSON.stringify({ schema_version: "1.0.0", id, status, kind: "feature",
  from: { service: "billing" }, to: { service: "proyecto" }, summary: `Lo que pide ${id}`, units: [], history: [] })}\n`;
const BUZON = Object.freeze({
  [`.Nilo/requests/inbox/${REQ}.json`]: request(REQ, "SENT"),
  [`.Nilo/requests/inbox/${OTRA}.json`]: request(OTRA, "COMPLETED"),
  [`.Nilo/requests/outbox/REQ-20261012-2a3b4c5d.json`]: `${JSON.stringify({ schema_version: "1.0.0", id: "REQ-20261012-2a3b4c5d",
    to: { service: "rrhh" }, unit: UNIT })}\n`,
  ".Nilo/requests/journal/inbox.jsonl": "{}\n",
});
const RETIRADOS = Object.freeze([".Nilo/guides/ecosystem-requests.md", ".Nilo/hooks/claude-request-hook.mjs", ".Nilo/schema/request.schema.json"]);

async function proyecto15(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-release-16-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  process.env.NILO_HOME = join(parent, "home");
  const root = await proyecto(parent, "proyecto");
  for (const [path, content] of Object.entries(BUZON)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content, "utf8");
  }
  for (const path of RETIRADOS) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), "// de 15.x\n", "utf8");
  }
  // La unit esperaba la petición que envió a rrhh.
  const location = (await unitLocations(root)).get(UNIT);
  await writeFile(location.path, `${JSON.stringify({ ...location.item, depends_on: ["request:rrhh/REQ-20261012-2a3b4c5d"] }, null, 2)}\n`, "utf8");
  await adoptWorkStore(root, { event: "work:update" });
  return root;
}

test("upgrade archiva el buzón en legacy-16, dice las peticiones abiertas, quita la espera de la unit y retira hook, guía y schema; rollback lo devuelve", async (t) => {
  const root = await proyecto15(t);
  await assert.rejects(getWorkItem(root, UNIT), /REQUEST-DEPENDENCY-RETIRED: .*request:rrhh\/REQ-20261012-2a3b4c5d.*nilo upgrade --apply/);
  const preview = await applyUpgrade({ project: root });
  assert.deepEqual(preview.legacy_16.open_requests.map(({ id, side }) => [id, side]), [[REQ, "recibida"], ["REQ-20261012-2a3b4c5d", "enviada"]]);
  assert.match(preview.legacy_16.next, /work:add/);
  assert.deepEqual(preview.legacy_16.request_dependencies.map(({ unit, requests }) => [unit, requests]),
    [[UNIT, ["request:rrhh/REQ-20261012-2a3b4c5d"]]]);
  const applied = await applyUpgrade({ project: root, apply: true });
  for (const [path, content] of Object.entries(BUZON)) {
    assert.equal(await exists(join(root, path)), false, `${path} sale de su sitio`);
    assert.equal(await readFile(join(root, ".Nilo", "runtime", "legacy-16", path.replace(/^\.Nilo\//, "")), "utf8"), content, `${path} se archiva tal cual`);
  }
  assert.equal(await exists(join(root, ".Nilo", "requests")), false, "el buzón deja de existir");
  for (const path of RETIRADOS) assert.equal(await exists(join(root, path)), false, `${path} se retira`);
  assert.deepEqual((await getWorkItem(root, UNIT)).item.depends_on, []);
  assert.equal((await applyUpgrade({ project: root })).idempotent, true, "un segundo upgrade no archiva ni cambia nada");
  await rollbackUpgrade({ project: root, backup: applied.backup, apply: true });
  assert.equal(await readFile(join(root, `.Nilo/requests/inbox/${REQ}.json`), "utf8"), BUZON[`.Nilo/requests/inbox/${REQ}.json`]);
});
