import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "../src/install.mjs";
import { agentRuntimeDoctor, roleMatrixDoctor, startAgentSession } from "../src/agents.mjs";
import { ASSIGNABLE_ROLE_IDS, DELEGATE_ROLE_IDS, PROVIDER_IDS, ROLE_IDS, roleContractBlock } from "../src/roles.mjs";
import { addWorkItem } from "../src/work-items.mjs";
import { claimWorkItem } from "../src/claims.mjs";
import { applyUpgrade } from "../src/migrations.mjs";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "harness-role-matrix-"));
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Role Matrix", docsProfile: "minimal" }));
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

async function idsIn(directory) {
  return (await readdir(directory)).filter((name) => name.endsWith(".md")).map((name) => name.slice(0, -3)).sort();
}

test("catálogo, prompts, ownership y profiles cubren exactamente los 11 roles", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const expected = [...ROLE_IDS].sort();
  const catalog = JSON.parse(await readFile(join(data.root, ".harness", "roles", "catalog.json"), "utf8"));
  const ownership = JSON.parse(await readFile(join(data.root, ".harness", "ownership.json"), "utf8"));
  assert.deepEqual(Object.keys(catalog.roles).sort(), expected);
  assert.deepEqual(Object.keys(ownership.roles).sort(), expected);
  assert.deepEqual(await idsIn(join(data.root, ".harness", "prompts")), expected);
  for (const provider of PROVIDER_IDS) {
    assert.deepEqual(await idsIn(join(data.root, ".harness", "profiles", provider)), expected);
    for (const role of ROLE_IDS) {
      assert.match(await readFile(join(data.root, ".harness", "profiles", provider, `${role}.md`), "utf8"),
        new RegExp(`\\.harness/prompts/${role}\\.md`));
    }
  }
  const report = await roleMatrixDoctor(data.root);
  assert.equal(report.ok, true); assert.equal(report.roles, 11); assert.equal(report.profiles, 22);
  assert.equal((await agentRuntimeDoctor(data.root)).ok, true);
});

test("schemas y runtime comparten los mismos roles asignables y delegables", async () => {
  const workSchema = JSON.parse(await readFile(new URL("../templates/harness/work-item.schema.json", import.meta.url), "utf8"));
  const delegationSchema = JSON.parse(await readFile(new URL("../templates/harness/delegation.schema.json", import.meta.url), "utf8"));
  assert.deepEqual(workSchema.properties.assigned_role.enum.filter(Boolean).sort(), [...ASSIGNABLE_ROLE_IDS].sort());
  assert.deepEqual(delegationSchema.properties.to_role.enum.sort(), [...DELEGATE_ROLE_IDS].sort());
});

test("profile faltante bloquea la sesión en READ_ONLY y nunca usa fallback silencioso", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await rm(join(data.root, ".harness", "profiles", "claude", "debugger.md"));
  const doctor = await roleMatrixDoctor(data.root);
  assert.equal(doctor.ok, false);
  assert.match(doctor.errors.join("\n"), /claude profile ids|claude\/debugger/);
  const session = await startAgentSession({ project: data.root, provider: "claude", sessionId: "missing-debugger" });
  assert.equal(session.status, "READ_ONLY");
  assert.equal(session.role_matrix, "INVALID");
});

test("roles desconocidos, incluso con sufijo maintainer, no pueden reclamar trabajo", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await addWorkItem({ project: data.root, id: "ROLE-001", goal: "Validar rechazo de rol no registrado", risk: "medium",
    readSet: [], writeSet: ["src/**"], acceptance: ["Rol rechazado"], tests: [] });
  await assert.rejects(claimWorkItem({ project: data.root, id: "ROLE-001", owner: "unknown", role: "shadow-maintainer", ttlSeconds: 60 }), /Rol desconocido/);
});

test("migración completa una matriz legacy incompleta y luego es idempotente", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const retained = new Set(["product-designer", "frontend-developer", "security-adversary", "skill-curator"]);
  for (const role of ROLE_IDS) {
    if (!retained.has(role)) {
      await rm(join(data.root, ".harness", "prompts", `${role}.md`), { force: true });
      for (const provider of PROVIDER_IDS) await rm(join(data.root, ".harness", "profiles", provider, `${role}.md`), { force: true });
    }
  }
  await rm(join(data.root, ".harness", "roles"), { recursive: true, force: true });
  const preview = await applyUpgrade({ project: data.root });
  assert.equal(preview.applied, false);
  assert.ok(preview.actions.some((entry) => entry.path === ".harness/prompts/debugger.md" && entry.action === "create"));
  const applied = await applyUpgrade({ project: data.root, apply: true });
  assert.ok(applied.backup);
  assert.equal((await roleMatrixDoctor(data.root)).ok, true);
  assert.equal((await applyUpgrade({ project: data.root, apply: true })).idempotent, true);
});

test("cada prompt canónico declara el contrato y las prohibiciones de su rol", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const catalog = JSON.parse(await readFile(join(data.root, ".harness", "roles", "catalog.json"), "utf8"));
  for (const role of ROLE_IDS) {
    const prompt = await readFile(join(data.root, ".harness", "prompts", `${role}.md`), "utf8");
    assert.ok(prompt.includes(roleContractBlock(role)), `${role} no incluye su bloque de contrato`);
    // No basta con que el bloque esté: debe llevar literalmente lo que el
    // catálogo prohíbe, que es lo que antes vivía sólo en el JSON.
    assert.ok(prompt.includes(catalog.roles[role].contract), `${role} no declara su contrato`);
    for (const forbidden of catalog.roles[role].forbidden) {
      assert.ok(prompt.includes(forbidden), `${role} no declara la prohibición ${forbidden}`);
    }
  }
});

test("roles:doctor detecta un prompt al que le quitaron o aflojaron el contrato", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const path = join(data.root, ".harness", "prompts", "developer.md");
  const original = await readFile(path, "utf8");
  assert.equal((await roleMatrixDoctor(data.root)).ok, true);

  // Borrado del bloque completo.
  await writeFile(path, original.split("## Contrato del rol")[0]);
  const removed = await roleMatrixDoctor(data.root);
  assert.equal(removed.ok, false);
  assert.deepEqual(removed.errors, ["prompt developer: no declara el contrato del catálogo"]);

  // Suavizado de una sola prohibición, dejando el resto intacto: el caso que
  // una comprobación por existencia de archivo nunca vería.
  await writeFile(path, original.replace("`silent test omission`", "`omisión de pruebas si urge`"));
  const softened = await roleMatrixDoctor(data.root);
  assert.equal(softened.ok, false);
  assert.deepEqual(softened.errors, ["prompt developer: no declara el contrato del catálogo"]);

  await writeFile(path, original);
  assert.equal((await roleMatrixDoctor(data.root)).ok, true);
});

test("la migración inyecta el contrato en prompts legacy sin bloque", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const path = join(data.root, ".harness", "prompts", "auditor.md");
  const legacy = (await readFile(path, "utf8")).split("## Contrato del rol")[0];
  await writeFile(path, legacy);
  assert.equal((await roleMatrixDoctor(data.root)).ok, false);
  await applyUpgrade({ project: data.root, apply: true });
  assert.equal((await roleMatrixDoctor(data.root)).ok, true);
  assert.ok((await readFile(path, "utf8")).includes(roleContractBlock("auditor")));
});
