import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan, isHarnessProductRepo } from "../src/install.mjs";
import { agentRuntimeDoctor, completeDelegation, createDelegation, roleMatrixDoctor, startAgentSession } from "../src/agents.mjs";
import { ASSIGNABLE_ROLE_IDS, CODEX_SOL_RESEARCH_ROLES, DELEGATE_ROLE_IDS, PROVIDER_IDS, RETIRED_ROLE_IDS, ROLE_IDS, providerRoleProfile, roleContractBlock } from "../src/roles.mjs";
import { addWorkItem, getWorkItem } from "../src/work-items.mjs";
import { claimWorkItem } from "../src/claims.mjs";
import { recordHistory } from "../src/history.mjs";
import { applyUpgrade } from "../src/migrations.mjs";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "harness-role-matrix-"));
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Role Matrix", docsProfile: "minimal" }));
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

async function idsIn(directory) {
  return (await readdir(directory)).filter((name) => name.endsWith(".md")).map((name) => name.slice(0, -3)).sort();
}

test("catálogo, prompts, ownership y profiles cubren exactamente los 9 roles", async (t) => {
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
  assert.equal(report.ok, true); assert.equal(report.roles, 9); assert.equal(report.profiles, 18);
  assert.equal((await agentRuntimeDoctor(data.root)).ok, true);
});

test("schemas y runtime comparten los mismos roles asignables y delegables", async () => {
  const workSchema = JSON.parse(await readFile(new URL("../templates/harness/work-item.schema.json", import.meta.url), "utf8"));
  const delegationSchema = JSON.parse(await readFile(new URL("../templates/harness/delegation.schema.json", import.meta.url), "utf8"));
  assert.deepEqual(workSchema.properties.assigned_role.enum.filter(Boolean).sort(), [...ASSIGNABLE_ROLE_IDS].sort());
  // El schema admite además los roles retirados: hay delegaciones ya escritas
  // con ellos y el historial no puede volverse inválido por una fusión.
  assert.deepEqual(delegationSchema.properties.to_role.enum.sort(), [...DELEGATE_ROLE_IDS, ...RETIRED_ROLE_IDS].sort());
  for (const retired of RETIRED_ROLE_IDS) assert.equal(workSchema.properties.assigned_role.enum.includes(retired), false, retired);
});

test("perfiles Codex recomiendan sol/high sólo para roles no-code", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await addWorkItem({ project: data.root, id: "PROFILE-001", goal: "Comprobar perfiles recomendados de Codex",
    risk: "medium", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["Perfiles auditables"], tests: ["node --test"] });
  const session = await startAgentSession({ project: data.root, provider: "codex", sessionId: "codex-profile", supportsSubagents: true, workItemId: "PROFILE-001" });
  assert.equal(session.role_profile.recommended_model, "gpt-5.6-sol");
  assert.equal(session.role_profile.recommended_thinking, "high");
  assert.equal(session.role_profile.model_policy, "recommendation-only");
  // providerRoleProfile es la fuente de verdad del perfil: probarla directo para
  // cada rol de investigación evita depender de que todos sean legalmente
  // delegables desde el mismo estado READY (auditor/debugger no lo son, y
  // createDelegation ahora sólo admite una delegación DISPATCHED a la vez por
  // unit, así que encadenar las 7 aquí ya no es representativo del ciclo real).
  for (const role of CODEX_SOL_RESEARCH_ROLES.filter((role) => role !== "orchestrator")) {
    const profile = providerRoleProfile("codex", role);
    assert.equal(profile.recommended_model, "gpt-5.6-sol", role);
    assert.equal(profile.recommended_thinking, "high", role);
    assert.equal(profile.model_policy, "recommendation-only", role);
  }
  // Y de punta a punta con una delegación real, para un rol que sí es legal
  // desde READY.
  const planner = await createDelegation({ project: data.root, sessionId: session.session_id, id: "PROFILE-001",
    role: "planner", agentId: "profile-planner", mode: "sequential", objective: "Verificar perfil recomendado de investigación.",
    skillDecision: { mode: "none", reason: "No requiere capability adicional." } });
  assert.equal(planner.role_profile.recommended_model, "gpt-5.6-sol");
  assert.equal(planner.role_profile.recommended_thinking, "high");
  assert.equal(planner.role_profile.model_policy, "recommendation-only");
  await assert.rejects(() => completeDelegation({ project: data.root, delegationId: planner.delegation_id, outcome: "FAILED" }),
    /no tiene claim vigente ni resultado ligado/);
  const developer = await createDelegation({ project: data.root, sessionId: session.session_id, id: "PROFILE-001",
    role: "developer", agentId: "profile-developer", mode: "sequential", objective: "Verificar que código no recibe override de modelo.",
    skillDecision: { mode: "none", reason: "No requiere capability adicional." } });
  assert.equal(Object.hasOwn(developer.role_profile, "recommended_model"), false);
  assert.equal(Object.hasOwn(developer.role_profile, "recommended_thinking"), false);
  assert.equal(Object.hasOwn(developer.role_profile, "model_policy"), false);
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

test("la matriz tiene 9 roles, incluye architect y no conserva los retirados", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  assert.equal(ROLE_IDS.length, 9);
  assert.ok(ROLE_IDS.includes("architect"));
  for (const retired of RETIRED_ROLE_IDS) assert.equal(ROLE_IDS.includes(retired), false, retired);
  // Ni prompts ni profiles quedan de un rol retirado.
  const prompts = await idsIn(join(data.root, ".harness", "prompts"));
  assert.deepEqual(prompts, [...ROLE_IDS].sort());
  for (const provider of PROVIDER_IDS) {
    assert.deepEqual(await idsIn(join(data.root, ".harness", "profiles", provider)), [...ROLE_IDS].sort());
  }
  assert.equal((await roleMatrixDoctor(data.root)).ok, true);
});

test("una delegación histórica a un rol retirado sigue siendo legible", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await addWorkItem({ project: data.root, id: "UNIT-HIST", goal: "Unit con historial previo a la fusión",
    risk: "medium", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["npm test"] });
  const session = await startAgentSession({ project: data.root, provider: "claude", supportsSubagents: true });
  const delegations = join(data.root, ".harness", "runtime", "agents", "delegations");
  await mkdir(delegations, { recursive: true });
  // Escrita por 2.1.6: el historial es inmutable y no puede volverse inválido.
  await writeFile(join(delegations, "legacy.json"), JSON.stringify({
    schema_version: "1.0.0", delegation_id: "legacy", session_id: session.session_id,
    work_item_id: "UNIT-HIST", from_role: "orchestrator", to_role: "frontend-developer",
    agent_id: "a1", mode: "background", objective: "implementar la vista previa",
  }, null, 2));
  const doctor = await agentRuntimeDoctor(data.root);
  assert.deepEqual(doctor.errors, []);
  // Pero ya no se puede crear una nueva.
  await assert.rejects(() => createDelegation({ project: data.root, sessionId: session.session_id, id: "UNIT-HIST",
    role: "frontend-developer", agentId: "a2", objective: "implementar la vista previa",
    skillDecision: { mode: "none", reason: "sin skill nueva para este cambio" } }), /Rol no delegable/);
});

test("harness-maintainer esta retirado en todas partes, no solo en consumidores", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  // Restringirlo al repositorio del producto no bastaba: mientras existiera,
  // seguia siendo un rol capaz de escribir `.harness/**` entero. Su uso medido
  // estaba 17 de 17 veces en proyectos consumidores.
  assert.equal(ROLE_IDS.includes("harness-maintainer"), false);
  assert.ok(RETIRED_ROLE_IDS.includes("harness-maintainer"));
  await addWorkItem({ project: data.root, id: "UNIT-HM", goal: "Cambiar el arnes desde este proyecto",
    risk: "critical", readSet: [".harness/**"], writeSet: [".harness/**"], acceptance: ["ok"], tests: ["npm test"] });
  await assert.rejects(() => claimWorkItem({ project: data.root, id: "UNIT-HM", owner: "dev",
    role: "harness-maintainer", ttlSeconds: 60 }), /Rol desconocido/);
  // Ni siquiera en el repositorio del propio producto.
  await mkdir(join(data.root, "src"), { recursive: true });
  await writeFile(join(data.root, "src", "version.mjs"), "export const VERSION = \"0.0.0\";");
  await mkdir(join(data.root, "test"), { recursive: true });
  await writeFile(join(data.root, "test", "install.test.mjs"), "// marcador");
  await writeFile(join(data.root, "package.json"), JSON.stringify({ name: "portable-project-harness" }, null, 2));
  assert.equal(await isHarnessProductRepo(data.root), true);
  await assert.rejects(() => claimWorkItem({ project: data.root, id: "UNIT-HM", owner: "dev",
    role: "harness-maintainer", ttlSeconds: 60 }), /Rol desconocido/);
  // El trabajo sobre el arnes en su propio repositorio lo cubre developer: alli
  // el codigo del Harness es el producto, y el alcance lo declara la unit.
  const claim = await claimWorkItem({ project: data.root, id: "UNIT-HM", owner: "dev", role: "developer", ttlSeconds: 60 });
  assert.ok(claim.claim_id);
});

test("architect entrega una propuesta al orchestrator, nunca a auditoría", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await addWorkItem({ project: data.root, id: "UNIT-ARCH", goal: "Proponer stack para el modulo nuevo",
    risk: "high", readSet: [".harness/docs/**"], writeSet: [".harness/docs/**"], acceptance: ["Propuesta con alternativas"], tests: ["npm test"] });
  const claim = await claimWorkItem({ project: data.root, id: "UNIT-ARCH", owner: "arch", role: "architect", ttlSeconds: 60 });
  await recordHistory({ project: data.root, id: "UNIT-ARCH", role: "architect", outcome: "COMPLETED",
    runId: "arch-1", agentId: "arch", claimId: claim.claim_id, claimGeneration: claim.generation,
    reason: "propuesta entregada", evidence: [] });
  const { item } = await getWorkItem(data.root, "UNIT-ARCH");
  // Riesgo high mandaría un candidato a AWAITING_AUDIT; una propuesta no es un
  // candidato, así que vuelve al propietario.
  assert.equal(item.status, "AWAITING_ORCHESTRATOR");
  assert.ok(claim.claim_id);
});
