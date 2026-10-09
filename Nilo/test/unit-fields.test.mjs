import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { CONTRACT_FIELDS, DERIVED_IN_CODE, FIELD_CLASSES, TREE_FIELDS, UNIT_FIELDS, admitsField, fieldClass, needsPlanningAuthority,
  writableContract } from "#work/unit-fields";

const schema = JSON.parse(await readFile(new URL("../templates/nilo/work-item.schema.json", import.meta.url), "utf8"));
const properties = Object.keys(schema.properties);

test("cada propiedad de work-item.schema.json tiene una clase del catálogo, y el catálogo no inventa campos", () => {
  const unclassified = properties.filter((name) => !fieldClass(name));
  assert.deepEqual(unclassified, [], "un campo del schema sin clase no tiene dueño ni vía para cambiarse");
  assert.deepEqual(Object.keys(UNIT_FIELDS).filter((name) => !properties.includes(name)), []);
  for (const name of properties) assert.ok(Object.hasOwn(FIELD_CLASSES, fieldClass(name)), `${name}: clase ${fieldClass(name)}`);
  // La ubicación es del planner pero vive en el árbol: ningún campo de la unit la guarda.
  assert.deepEqual(properties.filter((name) => fieldClass(name) === "placement"), []);
  assert.equal(fieldClass("toString"), null);
  assert.equal(fieldClass("placement"), null);
});

test("las reglas que leían work:amend, work:risk, work:profile y el árbol salen del catálogo", () => {
  assert.deepEqual(CONTRACT_FIELDS, ["goal", "read_set", "write_set", "acceptance", "tests", "code_unit"]);
  assert.deepEqual([...TREE_FIELDS].sort(), ["assigned_role", "deliverable", "kind", "write_set"]);
  assert.deepEqual(DERIVED_IN_CODE, ["read_set", "write_set", "acceptance", "tests"]);
  assert.deepEqual(writableContract("code"), ["goal", "code_unit"]);
  assert.deepEqual(writableContract("general"), ["goal", "read_set", "write_set", "acceptance", "tests"]);
  for (const kind of ["code", "general"]) {
    assert.equal(admitsField("execution_profile", kind), kind === "code");
    assert.equal(admitsField("code_unit", kind), kind === "code");
    assert.equal(admitsField("goal", kind), true);
  }
});

test("sólo los campos runtime se escriben sin autoridad de planificación; un campo desconocido la exige", () => {
  for (const name of properties) assert.equal(needsPlanningAuthority(name), fieldClass(name) !== "runtime", name);
  assert.deepEqual(properties.filter((name) => !needsPlanningAuthority(name)).sort(),
    ["contract_amendments", "decisions", "relations", "risk_corrections", "status", "updated_at"]);
  assert.equal(needsPlanningAuthority("not_a_field"), true);
});
