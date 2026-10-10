import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";
import { applyUpgrade, rollbackUpgrade } from "#install/migrations";
import { convertUnitTo10 } from "#install/release-10-migration";
import { sha256 } from "#core/json";
import { getWorkItem, listWorkItems, validateWorkItem } from "#work/work-items";
import { verifyWorkTree } from "#work/work-plan";
import { archivedUnitLocations, unitLocations } from "#work/unit-storage";
import { storeDrift } from "#work/store-journal";
import { UNIT_SCHEMA_VERSION, fieldClass } from "#work/unit-fields";
import { validateProject } from "#validation/validate";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";
import { addAuthorizedWorkItem, withClosedSibling, withoutJournal } from "./support/planning.mjs";
import { UNIT, proyecto } from "./support/code-cycle.mjs";

/**
 * G1 (10.0.0): un proyecto 9.0.0 pasa al schema 1.4.0 de la unit. 9.0.0 dejaba
 * la constancia de `work:amend` en `contract_amendments` y la de `work:risk` en
 * `risk_corrections`, no guardaba quién creó la unit y no tenía diario. La
 * fixture se arma con los comandos de hoy y deja cada unit, viva o archivada,
 * como la escribía 9.0.0.
 */

const schema = JSON.parse(await readFile(new URL("../templates/nilo/work-item.schema.json", import.meta.url), "utf8"));
const CHANGE = schema.properties.changes.items;
const PLAN = "planeacion-90";

async function files(root, base) {
  const out = {};
  const walk = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else out[relative(root, path).replaceAll("\\", "/")] = await readFile(path, "utf8");
    }
  };
  await walk(join(root, base));
  return out;
}

/** El contrato entero, como lo guardaba `work:amend` en `previous`. */
const contractOf = (item) => Object.fromEntries(["goal", "read_set", "write_set", "acceptance", "tests", "code_unit"].map((name) => [name, item[name] ?? null]));

const amendment = (item, at, run = null) => ({ from_sha256: sha256(contractOf(item)), to_sha256: "a".repeat(64),
  changed: ["code_unit.scope", "code_unit.acceptance.checks", "goal"], previous: contractOf(item),
  reason: "El propietario sacó la exportación del alcance", amended_by: "plan-90", delegation_id: "deleg-90", amended_at: at,
  status_when_amended: "READY", run });
const correction = (from, to, at) => ({ from, to, corrected_by: "owner-90", corrector: { id: "owner-90", source: "owner-profile" },
  reason: "El alcance toca la autenticación del portal", corrected_at: at, status_when_corrected: "READY", derived_risk: to });

/** La unit como la escribía 9.0.0: schema 1.3.0, sin `created_by` ni `changes`, con las constancias de entonces. */
function as900(item, records = {}) {
  const { created_by: _creator, changes: _changes, ...rest } = item;
  return { ...rest, schema_version: "1.3.0", risk_corrections: records.risk_corrections ?? [], ...(records.contract_amendments ? { contract_amendments: records.contract_amendments } : {}) };
}

async function rewrite(root, id, change) {
  const location = (await unitLocations(root)).get(id) ?? (await archivedUnitLocations(root)).get(id);
  const next = change(location.item);
  await writeFile(location.path, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  return next;
}

async function proyecto900(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-g1-10-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  process.env.NILO_HOME = join(parent, "home");
  const root = await proyecto(parent, "proyecto");
  const archivada = (await withClosedSibling(root, UNIT)).id;
  const general = async (goal, extra = {}) => (await addAuthorizedWorkItem({ project: root, initiativeId: PLAN,
    ...(extra.first ? { phaseTitle: "Planeación", phaseKind: "planeacion", blockTitle: "Decisiones" } : { phase: "P-000", block: "B-000" }),
    goal, kind: "general", assignedRole: "planner", risk: "low", readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["Queda decidido"],
    tests: ["node --version"] })).id;
  const lista = await general("Decidir el formato de los informes mensuales", { first: true });
  const bloqueada = await general("Decidir el proveedor de colas de mensajes");
  const enCurso = await general("Decidir la política de retención de los registros");

  const legacy = {};
  legacy[UNIT] = await rewrite(root, UNIT, (item) => as900(item, {
    // La corrección es posterior a la enmienda aunque la lista vieja la guarde antes: changes[] es cronológica.
    risk_corrections: [correction("medium", "high", "2026-09-30T10:00:00.000Z")],
    contract_amendments: [amendment(item, "2026-09-29T10:00:00.000Z", { run_id: "code-run-90", state: "ESCALATED", round: 2 })] }));
  legacy[lista] = await rewrite(root, lista, (item) => as900(item, {
    risk_corrections: [correction("medium", "low", "2026-09-28T10:00:00.000Z"), correction("low", "medium", "2026-09-27T10:00:00.000Z")] }));
  legacy[bloqueada] = await rewrite(root, bloqueada, (item) => ({ ...as900(item), status: "BLOCKED" }));
  legacy[enCurso] = await rewrite(root, enCurso, (item) => ({ ...as900(item), status: "IN_PROGRESS" }));
  legacy[archivada] = await rewrite(root, archivada, (item) => as900(item, { contract_amendments: [amendment(item, "2026-09-26T10:00:00.000Z")] }));
  await withoutJournal(root);
  return { root, legacy, ids: { lista, bloqueada, enCurso, archivada } };
}

const migratedAmendment = (entry) => ({ fields: ["code_unit", "goal"], previous: entry.previous, from_sha256: entry.from_sha256, to_sha256: entry.to_sha256,
  reason: entry.reason, agent_id: "plan-90", delegation_id: "deleg-90", changed_at: entry.amended_at, status_when_changed: "READY", run: entry.run,
  migrated_from: { record: "contract_amendments", entry } });
const migratedCorrection = (entry) => ({ fields: ["risk"], previous: { risk: entry.from }, from_sha256: sha256({ risk: entry.from }),
  to_sha256: sha256({ risk: entry.to }), reason: entry.reason, agent_id: "owner-90", delegation_id: null, changed_at: entry.corrected_at,
  status_when_changed: "READY", run: null, migrated_from: { record: "risk_corrections", entry } });

test("upgrade de 9.0.0: cada unit, viva o archivada, pasa al schema vigente con sus constancias en changes[] sin perder nada, y el almacén queda adoptado", async (t) => {
  const { root, legacy, ids } = await proyecto900(t);
  await assert.rejects(listWorkItems(root), /WORK-ITEM-SCHEMA-OUTDATED: .* 1\.3\.0, anterior al vigente; nilo upgrade --apply/,
    "antes del upgrade, una unit de 9.0.0 no se lee y el error dice cómo migrarla");
  const before = await files(root, ".Nilo/work");

  const applied = await applyUpgrade({ project: root, apply: true });
  assert.equal(applied.applied, true);

  const read = async (id) => (await getWorkItem(root, id)).item;
  for (const [id, old] of Object.entries(legacy)) {
    const item = await read(id);
    assert.equal(item.schema_version, UNIT_SCHEMA_VERSION, id);
    assert.equal(item.created_by, null, `${id}: 9.0.0 no guardaba quién la creó`);
    for (const gone of ["contract_amendments", "risk_corrections"]) assert.equal(Object.hasOwn(item, gone), false, `${id}: ${gone} sale`);
    // Lo demás de la unit no cambia: ni el estado, ni el contrato, ni las fechas.
    const { contract_amendments: _a, risk_corrections: _r, schema_version: _v, ...kept } = old;
    for (const [name, value] of Object.entries(kept)) assert.deepEqual(item[name], value, `${id}: ${name}`);
    for (const change of item.changes) {
      assert.deepEqual(Object.keys(change).filter((name) => !Object.hasOwn(CHANGE.properties, name)), [], `${id}: sólo campos del schema`);
      assert.deepEqual(CHANGE.required.filter((name) => !Object.hasOwn(change, name)), [], `${id}: con todos los obligatorios`);
      // next reconoce un contrato ya cambiado por los campos `contract` de la entrada.
      assert.ok(change.fields.length && change.fields.every((name) => fieldClass(name)), `${id}: ${change.fields} son campos de la unit`);
    }
  }
  const [enmienda] = legacy[UNIT].contract_amendments;
  assert.deepEqual((await read(UNIT)).changes, [migratedAmendment(enmienda), migratedCorrection(legacy[UNIT].risk_corrections[0])]);
  assert.ok((await read(UNIT)).changes[0].fields.every((name) => fieldClass(name) === "contract"));
  const [tarde, pronto] = legacy[ids.lista].risk_corrections;
  assert.deepEqual((await read(ids.lista)).changes, [migratedCorrection(pronto), migratedCorrection(tarde)]);
  assert.deepEqual((await read(ids.archivada)).changes, [migratedAmendment(legacy[ids.archivada].contract_amendments[0])]);
  assert.equal((await getWorkItem(root, ids.archivada)).archived, true);
  for (const id of [ids.bloqueada, ids.enCurso]) assert.deepEqual((await read(id)).changes, [], id);

  // El almacén queda adoptado tal como lo deja la migración: nada fuera de banda.
  assert.deepEqual(await storeDrift(root), []);
  await verifyWorkTree({ project: root });
  const health = await validateProject(root);
  assert.deepEqual(health.errors.filter((error) => /WORK-STORE|WORK-ITEM|schema/.test(error)), []);
  const next = await nextAction({ project: root });
  assert.notEqual(next.next?.command, "nilo work:verify");
  assert.doesNotMatch(JSON.stringify(next), /WORK-STORE-OUT-OF-BAND|WORK-ITEM-SCHEMA-OUTDATED/);

  assert.equal((await applyUpgrade({ project: root, apply: true })).idempotent, true);
  // El rollback devuelve cada unit a sus bytes de 9.0.0, y el diario que creó la migración sale.
  await rollbackUpgrade({ project: root, backup: applied.backup, apply: true });
  const restored = await files(root, ".Nilo/work");
  for (const [path, content] of Object.entries(before)) {
    if (!/^\.Nilo\/work\/(index|snapshot)\.json$/.test(path)) assert.equal(restored[path], content, `rollback: ${path}`);
  }
  assert.deepEqual(Object.keys(restored).filter((path) => path.startsWith(".Nilo/work/journal/")), []);
});

test("la conversión al schema vigente vale para todo schema anterior, conserva cada campo y es idempotente", () => {
  const base = { $schema: "../schema/work-item.schema.json", id: "UNIT-LEGADA", goal: "Una unit de un schema anterior", status: "DONE", risk: "low",
    read_set: ["docs/**"], write_set: ["docs/**"], acceptance: ["Queda escrito"], tests: ["node --version"], assigned_role: null,
    human_gate: null, created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-02T00:00:00.000Z" };
  // 1.4.0 (10.0.0) también es anterior desde 1.5.0 (10.1.0, E1).
  for (const version of ["1.0.0", "1.1.0", "1.2.0", "1.3.0", "1.4.0"]) {
    const old = { ...base, schema_version: version };
    assert.throws(() => validateWorkItem(old), new RegExp(`WORK-ITEM-SCHEMA-OUTDATED: UNIT-LEGADA está en el schema ${version.replaceAll(".", "\\.")}`));
    const converted = convertUnitTo10(old);
    assert.deepEqual(converted, { ...old, schema_version: UNIT_SCHEMA_VERSION, relations: [], depends_on: [], security: null, created_by: null, changes: [] }, version);
    assert.equal(validateWorkItem(converted).schema_version, UNIT_SCHEMA_VERSION);
    assert.equal(convertUnitTo10(converted), converted, `${version}: una unit en el schema vigente sale tal cual`);
  }
  assert.throws(() => validateWorkItem({ ...base, schema_version: "2.0.0" }), /work-item.schema_version desconocido: 2\.0\.0/);
  const current = convertUnitTo10({ ...base, schema_version: "1.3.0" });
  for (const field of ["created_by", "changes"]) {
    const { [field]: _missing, ...without } = current;
    assert.throws(() => validateWorkItem(without), new RegExp(`work-item\\.${field}`), `el schema vigente exige ${field}`);
  }
});
