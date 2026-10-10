import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyUpgrade } from "#install/migrations";
import { harnessPaths } from "#core/paths";
import { getWorkItem, listWorkItems } from "#work/work-items";
import { archivedUnitLocations, unitLocations } from "#work/unit-storage";
import { adoptWorkStore, storeDrift } from "#work/store-journal";
import { REQUEST_STORE } from "#work/request-store";
import { UNIT_SCHEMA_VERSION } from "#work/unit-fields";
import { sendRequest, verifyRequestStore } from "#work/requests";
import { validateProject } from "#validation/validate";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";
import { withClosedSibling } from "./support/planning.mjs";
import { UNIT, proyecto } from "./support/code-cycle.mjs";
import { ecosystemFixture } from "./support/ecosystem.mjs";

/**
 * G1 (10.1.0): un proyecto 10.0.0 sube a 10.1.0. Sus units están en el schema
 * 1.4.0, su diario del almacén es el de 10.0.0, no tiene buzón y su integración
 * de agente no tiene el hook de peticiones. La fixture se arma con los comandos
 * de hoy y deja cada unit como la escribía 10.0.0, con su diario coherente.
 */

async function rewrite(root, id, change) {
  const location = (await unitLocations(root)).get(id) ?? (await archivedUnitLocations(root)).get(id);
  await writeFile(location.path, `${JSON.stringify(change(location.item), null, 2)}\n`, "utf8");
}

async function proyecto1000(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-g1-101-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  process.env.NILO_HOME = join(parent, "home");
  const root = await proyecto(parent, "proyecto");
  const archivada = (await withClosedSibling(root, UNIT)).id;
  for (const id of [UNIT, archivada]) await rewrite(root, id, (item) => ({ ...item, schema_version: "1.4.0" }));
  // 10.0.0 tenía diario: lo que escribió está registrado.
  await adoptWorkStore(root, { event: "work:update" });
  // Y su integración no conocía el hook de peticiones.
  const settingsPath = join(root, ".claude", "settings.local.json");
  const settings = JSON.parse(await readFile(settingsPath, "utf8"));
  settings.hooks.PostToolUse = settings.hooks.PostToolUse.filter((entry) => !JSON.stringify(entry).includes("claude-request-hook"));
  await writeFile(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
  await rm(join(root, ".Nilo", "hooks", "claude-request-hook.mjs"), { force: true });
  // La escribió la versión anterior: es lo que dice que está desfasada.
  const recordPath = join(harnessPaths(root).agents, "integration.json");
  await writeFile(recordPath, `${JSON.stringify({ ...JSON.parse(await readFile(recordPath, "utf8")), version: "10.0.0-anterior" }, null, 2)}\n`);
  return { root, ids: [UNIT, archivada] };
}

test("upgrade de 10.0.0: las units pasan a 1.5.0 por su diario, la integración gana el hook de peticiones y todo queda en verde", async (t) => {
  const { root, ids } = await proyecto1000(t);
  await assert.rejects(listWorkItems(root), /WORK-ITEM-SCHEMA-OUTDATED: .* 1\.4\.0, anterior al vigente; nilo upgrade --apply/);
  const preview = await applyUpgrade({ project: root });
  assert.equal(preview.agent_integration.action, "sync");
  const applied = await applyUpgrade({ project: root, apply: true });
  assert.equal(applied.applied, true);
  for (const id of ids) assert.equal((await getWorkItem(root, id)).item.schema_version, UNIT_SCHEMA_VERSION, id);
  // Sólo cambió el schema, y quedó en el diario como escritura del upgrade.
  const journal = (await readFile(join(root, ".Nilo", "work", "journal", "fixture.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(journal.filter((entry) => entry.event === "upgrade").length >= ids.length, "cada unit migrada queda en el diario");
  assert.deepEqual(await storeDrift(root), []);
  assert.deepEqual(await storeDrift(root, { store: REQUEST_STORE }), []);
  const settings = await readFile(join(root, ".claude", "settings.local.json"), "utf8");
  assert.match(settings, /claude-request-hook\.mjs/);
  const health = await validateProject(root);
  assert.deepEqual(health.errors.filter((error) => /WORK-STORE|REQUEST-STORE|WORK-ITEM|schema/.test(error)), []);
  const next = await nextAction({ project: root });
  assert.ok(!next.blockers.some((blocker) => blocker.code === "AGENT-INTEGRATION-STALE"), "la integración queda al día");
  // Idempotente: un segundo upgrade no cambia nada.
  assert.equal((await applyUpgrade({ project: root })).idempotent, true);
});

test("upgrade adopta un buzón sin diario tal como está, y después sólo lo cambian sus comandos", async (t) => {
  const fixture = await ecosystemFixture([{ dir: "billing", name: "billing" }, { dir: "core", name: "core-data" }]);
  t.after(fixture.cleanup);
  const { paths } = fixture;
  const sent = await sendRequest({ project: paths.billing, to: "core-data", spec: { kind: "fix", summary: "Corregir el redondeo", acceptance: ["Redondea a céntimos"] } });
  // Un buzón copiado de otra máquina, sin su diario.
  await rm(join(paths.core, ".Nilo", "requests", "journal"), { recursive: true, force: true });
  await assert.rejects(verifyRequestStore({ project: paths.core }), /REQUEST-STORE-OUT-OF-BAND/);
  await applyUpgrade({ project: paths.core, apply: true });
  assert.deepEqual(await verifyRequestStore({ project: paths.core }), { ok: true, files: 1 });
  const journal = await readFile(join(paths.core, ".Nilo", "requests", "journal", "inbox.jsonl"), "utf8");
  assert.match(journal, new RegExp(`"path":"inbox/${sent.id}.json".*"event":"adopt"`));
  // Ya con diario, una edición a mano no se adopta en el siguiente upgrade.
  await mkdir(join(paths.core, ".Nilo", "requests", "inbox"), { recursive: true });
  await writeFile(join(paths.core, ".Nilo", "requests", "inbox", "REQ-20261010-ffffffff.json"), "{}\n");
  await assert.rejects(applyUpgrade({ project: paths.core, apply: true }), /REQUEST-STORE-OUT-OF-BAND/);
});
