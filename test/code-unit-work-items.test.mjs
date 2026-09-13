import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildInstallPlan, applyInstallPlan } from "../src/install.mjs";
import { addWorkItem, validateWorkItem } from "../src/work-items.mjs";

async function fixture() {
  const parent = await mkdtemp(join(tmpdir(), "project-harness-code-work-item-"));
  const root = join(parent, "project");
  await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Code unit contract" }));
  return { root, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

function codeUnit(id) {
  return {
    id, title: "Persistir contrato de una unit de código",
    objective: { outcome: "La unit persiste un contrato completo y verificable", non_goals: ["Cambiar el release"] },
    scope: { read_paths: ["src/**"], write_paths: ["src/work-items.mjs"], forbidden_paths: [], max_files_changed: 2 },
    contract: { inputs: ["Opciones de work:add"], outputs: ["Unit normalizada"], invariants: ["No persiste contratos inválidos"], edge_cases: ["Contrato ausente"] },
    implementation_guidance: { required: ["Validar antes de escribir"], forbidden: ["Inferir el contrato"], references: ["src/code-unit.mjs"] },
    acceptance: { checks: ["El contrato se conserva"], test_command: "node --test test/code-unit-work-items.test.mjs" },
  };
}

const base = (id) => ({
  id, goal: "Persistir una unit de código con contrato completo", status: "READY", risk: "medium",
  read_set: ["src/**"], write_set: ["src/work-items.mjs"], acceptance: ["El contrato queda validado"],
  tests: ["node --test"], relations: [], assigned_role: "developer", depends_on: [], security: null,
  human_gate: null, created_at: "2026-09-13T00:00:00.000Z", updated_at: "2026-09-13T00:00:00.000Z",
  $schema: "../schema/work-item.schema.json", schema_version: "1.3.0",
});

test("kind=code exige, valida y normaliza code_unit antes de persistir", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await assert.rejects(() => addWorkItem({ project: data.root, id: "CODE-REQUIRED", goal: "Persistir unit sin contrato para comprobar rechazo", kind: "code" }), /CODE-UNIT-REQUIRED/);
  const raw = codeUnit("CODE-NORMALIZED"); raw.title = `  ${raw.title}  `;
  const item = await addWorkItem({ project: data.root, id: "CODE-NORMALIZED", goal: "Persistir unit de código normalizada correctamente", risk: "medium", kind: "code", codeUnit: raw,
    readSet: ["src/**"], writeSet: ["src/work-items.mjs"], acceptance: ["Contrato persistido"], tests: ["node --test"] });
  assert.equal(item.kind, "code");
  assert.equal(item.code_unit.title, "Persistir contrato de una unit de código");
  assert.deepEqual(Object.keys(item.code_unit).sort(), ["acceptance", "contract", "id", "implementation_guidance", "objective", "scope", "title"]);
});

test("una unit general no puede camuflar un cambio de producto", () => {
  assert.throws(() => validateWorkItem({ ...base("GENERAL-MISMATCH"), kind: "general" }), /CODE-UNIT-KIND-MISMATCH/);
});

test("las units legacy sin kind siguen siendo legibles", () => {
  const legacy = validateWorkItem(base("LEGACY-GENERAL"));
  assert.equal(legacy.kind, undefined);
  assert.equal(legacy.code_unit, undefined);
});
