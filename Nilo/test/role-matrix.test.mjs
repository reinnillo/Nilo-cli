import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan, isHarnessProductRepo } from "#install/install";
import { agentRuntimeDoctor, createDelegation, roleMatrixDoctor, startAgentSession } from "#agents/agents";
import { ASSIGNABLE_ROLE_IDS, DELEGATE_ROLE_IDS, PROVIDER_IDS, RETIRED_ROLE_IDS, ROLE_IDS, REASONING_TIERS, auditFloor, effectiveReasoningTier, isBasicTask, ownerDecisionBlock, providerRoleProfile, roleContractBlock, roleModelMatrix } from "#agents/roles";
import { addWorkItem } from "#work/work-items";
import { claimWorkItem } from "#work/claims";
import { applyUpgrade } from "#install/migrations";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import { exists } from "#core/paths";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "harness-role-matrix-"));
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Role Matrix", docsProfile: "minimal" }));
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

async function idsIn(directory) {
  return (await readdir(directory)).filter((name) => name.endsWith(".md")).map((name) => name.slice(0, -3)).sort();
}

test("catálogo, prompts y ownership cubren exactamente los 7 roles", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const expected = [...ROLE_IDS].sort();
  const catalog = JSON.parse(await readFile(join(data.root, ".Nilo", "roles", "catalog.json"), "utf8"));
  const ownership = JSON.parse(await readFile(join(data.root, ".Nilo", "ownership.json"), "utf8"));
  assert.deepEqual(Object.keys(catalog.roles).sort(), expected);
  assert.deepEqual(Object.keys(ownership.roles).sort(), expected);
  assert.deepEqual(await idsIn(join(data.root, ".Nilo", "prompts")), expected);
  const report = await roleMatrixDoctor(data.root);
  assert.equal(report.ok, true); assert.equal(report.roles, 7); assert.equal(report.profiles, 0);
  assert.equal((await agentRuntimeDoctor(data.root)).ok, true);
});

test("schemas y runtime comparten los mismos roles asignables y delegables", async () => {
  const workSchema = JSON.parse(await readFile(new URL("../templates/nilo/work-item.schema.json", import.meta.url), "utf8"));
  const delegationSchema = JSON.parse(await readFile(new URL("../templates/nilo/delegation.schema.json", import.meta.url), "utf8"));
  assert.deepEqual(workSchema.properties.assigned_role.enum.filter(Boolean).sort(), [...ASSIGNABLE_ROLE_IDS].sort());
  // El schema admite además los roles retirados: hay delegaciones ya escritas
  // con ellos y el historial no puede volverse inválido por una fusión.
  assert.deepEqual(delegationSchema.properties.to_role.enum.sort(), [...DELEGATE_ROLE_IDS, ...RETIRED_ROLE_IDS].sort());
  for (const retired of RETIRED_ROLE_IDS) assert.equal(workSchema.properties.assigned_role.enum.includes(retired), false, retired);
});

// Matriz aprobada por el propietario. Es la fuente de la prueba, no un resumen
// de `src/roles.mjs`: si la tabla del código cambia, esta prueba falla.
// 14.0.0: Opus 5.5 high por defecto; UI/UX y hack en Opus 5.5 max.
const APPROVED_MODEL_MATRIX = {
  developer: { claude: ["opus", "high"], codex: ["gpt-5.6-sol", "high"] },
  orchestrator: { claude: ["opus", "high"], codex: ["gpt-5.6-sol", "high"] },
  auditor: { claude: ["opus", "high"], codex: ["gpt-5.6-sol", "high"] },
  debugger: { claude: ["opus", "high"], codex: ["gpt-5.6-sol", "high"] },
  planner: { claude: ["opus", "high"], codex: ["gpt-5.6-sol", "high"] },
  "product-designer": { claude: ["opus", "max"], codex: ["gpt-5.6-sol", "max"] },
  "security-adversary": { claude: ["opus", "max"], codex: ["gpt-5.6-sol", "max"] },
};

// En una tarea básica: Sonnet medium el developer, Opus medium planner, auditor y
// debugger; el orchestrator y los dos roles de máximo esfuerzo no bajan.
const APPROVED_BASIC_MATRIX = {
  developer: { claude: ["sonnet", "medium"], codex: ["gpt-5.6-terra", "medium"] },
  orchestrator: { claude: ["opus", "high"], codex: ["gpt-5.6-sol", "high"] },
  auditor: { claude: ["opus", "medium"], codex: ["gpt-5.6-sol", "medium"] },
  debugger: { claude: ["opus", "medium"], codex: ["gpt-5.6-sol", "medium"] },
  planner: { claude: ["opus", "medium"], codex: ["gpt-5.6-sol", "medium"] },
  "product-designer": { claude: ["opus", "max"], codex: ["gpt-5.6-sol", "max"] },
  "security-adversary": { claude: ["opus", "max"], codex: ["gpt-5.6-sol", "max"] },
};

test("el perfil declara modelo y razonamiento para los 7 roles en claude y codex", async () => {
  assert.deepEqual(Object.keys(APPROVED_MODEL_MATRIX).sort(), [...ROLE_IDS].sort());
  for (const role of ROLE_IDS) {
    for (const provider of PROVIDER_IDS) {
      const [model, thinking] = APPROVED_MODEL_MATRIX[role][provider];
      const profile = providerRoleProfile(provider, role);
      assert.equal(profile.model, model, `${provider}/${role} model`);
      assert.equal(profile.thinking, thinking, `${provider}/${role} thinking`);
      assert.equal(profile.model_policy, "profile-binding", `${provider}/${role} policy`);
      assert.equal(profile.profile_mode, "bundled", `${provider}/${role} mode`);
      // Ningún rol puede quedarse sin declarar en ningún proveedor con mapeo.
      assert.ok(profile.reasoning_tier, `${provider}/${role} tier`);
    }
  }
  const matrix = roleModelMatrix();
  assert.deepEqual(matrix.errors, []);
  assert.deepEqual(Object.keys(matrix.roles).sort(), [...ROLE_IDS].sort());
});

test("un proveedor sin mapeo recibe el nivel declarado y ningún modelo inventado", async () => {
  for (const role of ROLE_IDS) {
    const profile = providerRoleProfile("generic", role);
    assert.equal(profile.profile_mode, "canonical-generic", role);
    assert.equal(profile.model, null, role);
    assert.equal(profile.thinking, null, role);
    assert.equal(profile.model_policy, "no-provider-mapping", role);
    // El nivel sí es agnóstico del proveedor y se sigue declarando.
    assert.equal(profile.reasoning_tier, providerRoleProfile("claude", role).reasoning_tier, role);
  }
  // El contrato previo se mantiene: un provider id inseguro sigue rechazándose.
  assert.throws(() => providerRoleProfile("Bad Provider", "developer"), /identificador seguro/);
  assert.throws(() => providerRoleProfile("claude", "ghost-role"), /Rol desconocido/);
});

test("la sesión y la delegación transportan el modelo y el nivel del perfil", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await addAuthorizedWorkItem({ project: data.root, id: "PROFILE-001", goal: "Comprobar perfiles declarados por rol",
    risk: "medium", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["Perfiles auditables"], tests: ["node --test"] });
  const session = await startAgentSession({ project: data.root, provider: "codex", sessionId: "codex-profile", supportsSubagents: true, workItemId: "PROFILE-001" });
  assert.equal(session.role_profile.model, "gpt-5.6-sol");
  assert.equal(session.role_profile.thinking, "high");
  assert.equal(session.role_profile.model_policy, "profile-binding");
  for (const role of DELEGATE_ROLE_IDS) {
    const [model, thinking] = APPROVED_MODEL_MATRIX[role].codex;
    const delegation = await createDelegation({ project: data.root, sessionId: session.session_id, id: "PROFILE-001",
      role, agentId: `profile-${role}`, mode: "sequential", objective: "Verificar el perfil declarado del rol." });
    assert.equal(delegation.role_profile.model, model, role);
    assert.equal(delegation.role_profile.thinking, thinking, role);
    assert.equal(delegation.model, model, role);
    assert.equal(delegation.thinking, thinking, role);
  }
});

test("roles:doctor informa la matriz y falla si un rol se queda sin modelo", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const healthy = await roleMatrixDoctor(data.root);
  assert.equal(healthy.ok, true, healthy.errors.join("\n"));
  for (const role of ROLE_IDS) {
    for (const provider of PROVIDER_IDS) {
      const [model, thinking] = APPROVED_MODEL_MATRIX[role][provider];
      assert.equal(healthy.model_matrix[role][provider].model, model, `${provider}/${role}`);
      assert.equal(healthy.model_matrix[role][provider].thinking, thinking, `${provider}/${role}`);
    }
  }
  // Un mapeo ausente para un proveedor declarado es un error del doctor, no un
  // hueco silencioso: el profile existiría y referenciaría su prompt igual.
  const broken = await roleMatrixDoctor(data.root, {
    profileFor: (provider, role) => {
      const profile = providerRoleProfile(provider, role);
      if (provider === "claude" && role === "debugger") return { ...profile, model: null, thinking: null, model_policy: "no-provider-mapping" };
      return profile;
    },
  });
  assert.equal(broken.ok, false);
  assert.deepEqual(broken.errors, ["model matrix claude/debugger: el perfil no declara modelo y nivel de razonamiento"]);
});

test("prompt faltante bloquea la sesión en READ_ONLY y nunca usa fallback silencioso", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await rm(join(data.root, ".Nilo", "prompts", "debugger.md"));
  const doctor = await roleMatrixDoctor(data.root);
  assert.equal(doctor.ok, false);
  assert.match(doctor.errors.join("\n"), /prompt ids|prompt debugger/);
  const session = await startAgentSession({ project: data.root, provider: "claude", sessionId: "missing-debugger" });
  assert.equal(session.status, "READ_ONLY");
  assert.equal(session.role_matrix, "INVALID");
});

test("roles desconocidos, incluso con sufijo maintainer, no pueden reclamar trabajo", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await addAuthorizedWorkItem({ project: data.root, id: "ROLE-001", goal: "Validar rechazo de rol no registrado", risk: "medium",
    readSet: [], writeSet: ["src/**"], acceptance: ["Rol rechazado"], tests: [] });
  await assert.rejects(claimWorkItem({ project: data.root, id: "ROLE-001", owner: "unknown", role: "shadow-maintainer", ttlSeconds: 60 }), /Rol desconocido/);
});

test("migración completa una matriz legacy incompleta y luego es idempotente", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const retained = new Set(["product-designer", "frontend-developer", "security-adversary"]);
  for (const role of ROLE_IDS) {
    if (!retained.has(role)) {
      await rm(join(data.root, ".Nilo", "prompts", `${role}.md`), { force: true });
      for (const provider of PROVIDER_IDS) await rm(join(data.root, ".Nilo", "profiles", provider, `${role}.md`), { force: true });
    }
  }
  await rm(join(data.root, ".Nilo", "roles"), { recursive: true, force: true });
  const preview = await applyUpgrade({ project: data.root });
  assert.equal(preview.applied, false);
  assert.ok(preview.actions.some((entry) => entry.path === ".Nilo/prompts/debugger.md" && entry.action === "create"));
  const applied = await applyUpgrade({ project: data.root, apply: true });
  assert.ok(applied.backup);
  assert.equal((await roleMatrixDoctor(data.root)).ok, true);
  assert.equal((await applyUpgrade({ project: data.root, apply: true })).idempotent, true);
});

test("cada prompt canónico declara el contrato y las prohibiciones de su rol", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const catalog = JSON.parse(await readFile(join(data.root, ".Nilo", "roles", "catalog.json"), "utf8"));
  for (const role of ROLE_IDS) {
    const prompt = await readFile(join(data.root, ".Nilo", "prompts", `${role}.md`), "utf8");
    assert.ok(prompt.includes(roleContractBlock(role)), `${role} no incluye su bloque de contrato`);
    assert.ok(prompt.includes(ownerDecisionBlock(role)), `${role} no incluye el protocolo de decisiones del propietario`);
    // No basta con que el bloque esté: debe llevar literalmente lo que el
    // catálogo prohíbe, que es lo que antes vivía sólo en el JSON.
    assert.ok(prompt.includes(catalog.roles[role].contract), `${role} no declara su contrato`);
    for (const forbidden of catalog.roles[role].forbidden) {
      assert.ok(prompt.includes(forbidden), `${role} no declara la prohibición ${forbidden}`);
    }
  }
});

test("roles:doctor bloquea prompts que omiten el protocolo de decisiones", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const path = join(data.root, ".Nilo", "prompts", "planner.md");
  const original = await readFile(path, "utf8");
  await writeFile(path, original.replace(ownerDecisionBlock("planner"), ""));
  const doctor = await roleMatrixDoctor(data.root);
  assert.equal(doctor.ok, false);
  assert.ok(doctor.errors.includes("prompt planner: no declara el protocolo de decisiones del propietario"));
});

test("roles:doctor detecta un prompt al que le quitaron o aflojaron el contrato", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const path = join(data.root, ".Nilo", "prompts", "developer.md");
  const original = await readFile(path, "utf8");
  assert.equal((await roleMatrixDoctor(data.root)).ok, true);

  // Borrado del bloque completo.
  await writeFile(path, original.split("## Contrato del rol")[0]);
  const removed = await roleMatrixDoctor(data.root);
  assert.equal(removed.ok, false);
  assert.deepEqual(removed.errors, [
    "prompt developer: no declara el contrato del catálogo",
    "prompt developer: no declara el protocolo de decisiones del propietario",
  ]);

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
  const path = join(data.root, ".Nilo", "prompts", "auditor.md");
  const legacy = (await readFile(path, "utf8")).split("## Contrato del rol")[0];
  await writeFile(path, legacy);
  assert.equal((await roleMatrixDoctor(data.root)).ok, false);
  await applyUpgrade({ project: data.root, apply: true });
  assert.equal((await roleMatrixDoctor(data.root)).ok, true);
  assert.ok((await readFile(path, "utf8")).includes(roleContractBlock("auditor")));
});

test("la matriz tiene 7 roles y no conserva los retirados: el architect y el skill-curator se fundieron en el planner", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  assert.equal(ROLE_IDS.length, 7);
  assert.equal(ROLE_IDS.includes("architect"), false);
  for (const retired of RETIRED_ROLE_IDS) assert.equal(ROLE_IDS.includes(retired), false, retired);
  // No queda ningún prompt de un rol retirado.
  const prompts = await idsIn(join(data.root, ".Nilo", "prompts"));
  assert.deepEqual(prompts, [...ROLE_IDS].sort());
  assert.equal((await roleMatrixDoctor(data.root)).ok, true);
});

test("una delegación histórica a un rol retirado sigue siendo legible", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await addAuthorizedWorkItem({ project: data.root, id: "UNIT-HIST", goal: "Unit con historial previo a la fusión",
    risk: "medium", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["npm test"] });
  const session = await startAgentSession({ project: data.root, provider: "claude", supportsSubagents: true });
  const delegations = join(data.root, ".Nilo", "runtime", "agents", "delegations");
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
    role: "frontend-developer", agentId: "a2", objective: "implementar la vista previa" }), /ROLE-RETIRED: frontend-developer .*developer/);
});

test("harness-maintainer esta retirado en todas partes, no solo en consumidores", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  // Restringirlo al repositorio del producto no bastaba: mientras existiera,
  // seguia siendo un rol capaz de escribir `.Nilo/**` entero. Su uso medido
  // estaba 17 de 17 veces en proyectos consumidores.
  assert.equal(ROLE_IDS.includes("harness-maintainer"), false);
  assert.ok(RETIRED_ROLE_IDS.includes("harness-maintainer"));
  await addAuthorizedWorkItem({ project: data.root, id: "UNIT-HM", goal: "Cambiar el arnes desde este proyecto",
    risk: "critical", readSet: [".Nilo/**"], writeSet: [".Nilo/**"], acceptance: ["ok"], tests: ["npm test"] });
  await assert.rejects(() => claimWorkItem({ project: data.root, id: "UNIT-HM", owner: "dev",
    role: "harness-maintainer", ttlSeconds: 60 }), /ROLE-RETIRED: harness-maintainer .*developer/);
  // Ni siquiera en el repositorio del propio producto.
  await mkdir(join(data.root, "src"), { recursive: true });
  await writeFile(join(data.root, "src", "version.mjs"), "export const VERSION = \"0.0.0\";");
  await mkdir(join(data.root, "test"), { recursive: true });
  await writeFile(join(data.root, "test", "install.test.mjs"), "// marcador");
  await writeFile(join(data.root, "package.json"), JSON.stringify({ name: "nilo-cli" }, null, 2));
  assert.equal(await isHarnessProductRepo(data.root), true);
  await assert.rejects(() => claimWorkItem({ project: data.root, id: "UNIT-HM", owner: "dev",
    role: "harness-maintainer", ttlSeconds: 60 }), /ROLE-RETIRED: harness-maintainer .*developer/);
  // El trabajo sobre el arnes en su propio repositorio lo cubre developer: alli
  // el codigo del Harness es el producto, y el alcance lo declara la unit.
  const claim = await claimWorkItem({ project: data.root, id: "UNIT-HM", owner: "dev", role: "developer", ttlSeconds: 60 });
  assert.ok(claim.claim_id);
});

// La familia entera de rol × ruta × riesgo × entregable (M1, 14.0.0): una tarea
// es básica sólo con ruta execution, sin informe y sin riesgo exigente, y sólo
// bajan los roles que pueden bajar.
const ROUTES = [null, "execution", "control"];
const RISKS = [null, "low", "medium", "high", "critical", "l5"];
const DELIVERABLES = [null, "code", "report"];

test("el tier de cada rol sale de la unit: sólo una tarea básica lo baja, y sólo en los roles que bajan", () => {
  for (const role of ROLE_IDS) {
    for (const route of ROUTES) for (const risk of RISKS) for (const deliverable of DELIVERABLES) {
      const basic = route === "execution" && deliverable !== "report" && !["high", "critical", "l5"].includes(risk);
      assert.equal(isBasicTask({ route, risk, deliverable }), basic, `${route}/${risk}/${deliverable}`);
      const table = basic ? APPROVED_BASIC_MATRIX : APPROVED_MODEL_MATRIX;
      for (const provider of PROVIDER_IDS) {
        const profile = providerRoleProfile(provider, role, { route, risk, deliverable });
        const label = `${provider}/${role}/${route}/${risk}/${deliverable}`;
        assert.deepEqual([profile.model, profile.thinking], table[role][provider], label);
        const dropped = profile.reasoning_tier !== providerRoleProfile(provider, role).reasoning_tier;
        assert.equal(profile.tier_reason, dropped ? "basic-task" : undefined, label);
      }
    }
  }
  assert.deepEqual(REASONING_TIERS, ["basic", "standard", "max"]);
});

test("el auditor nunca queda por debajo del trabajo que juzga", () => {
  const basic = { route: "execution", risk: "low", deliverable: "code" };
  const standard = { route: "control", risk: "low", deliverable: "code" };
  // Todo básico: el auditor también, en Opus medium, que ya supera al Sonnet del developer básico.
  assert.equal(auditFloor([basic, basic]), "basic");
  assert.deepEqual(pick(providerRoleProfile("claude", "auditor", { ...basic, floor: auditFloor([basic]) })), ["opus", "medium", "basic"]);
  // Basta una unit que no es básica para que el bloque se juzgue en standard.
  assert.equal(auditFloor([basic, standard]), "standard");
  assert.deepEqual(pick(providerRoleProfile("claude", "auditor", { ...basic, floor: auditFloor([basic, standard]) })), ["opus", "high", "standard"]);
  assert.equal(providerRoleProfile("claude", "auditor", { ...basic, floor: "standard" }).tier_reason, undefined);
  // El trabajo de un rol de máximo esfuerzo se juzga en max, aunque la unit sea básica.
  for (const role of ["product-designer", "security-adversary"]) {
    const floor = auditFloor([basic, { ...basic, assigned_role: role }]);
    assert.equal(floor, "max", role);
    const profile = providerRoleProfile("claude", "auditor", { ...basic, floor });
    assert.deepEqual(pick(profile), ["opus", "max", "max"], role);
    assert.equal(profile.tier_reason, "audited-work", role);
  }
  // Un rol que no es de este catálogo trabaja como developer.
  assert.equal(auditFloor([{ ...basic, assigned_role: "ghost" }]), "basic");
  assert.throws(() => providerRoleProfile("claude", "auditor", { floor: "deep-research" }), /Tier desconocido/);
  // Para cualquier combinación, el tier del auditor es al menos el de cada unit juzgada.
  const signals = ROUTES.flatMap((route) => RISKS.flatMap((risk) => DELIVERABLES.map((deliverable) => ({ route, risk, deliverable }))));
  for (const unit of signals) {
    for (const role of ROLE_IDS) {
      const worker = effectiveReasoningTier(role, unit);
      const judged = { ...unit, assigned_role: role };
      const auditor = effectiveReasoningTier("auditor", { ...unit, floor: auditFloor([judged]) });
      assert.ok(REASONING_TIERS.indexOf(auditor) >= REASONING_TIERS.indexOf(worker), `${role} ${JSON.stringify(unit)}`);
    }
  }
});

function pick(profile) {
  return [profile.model, profile.thinking, profile.reasoning_tier];
}

test("el auditor se delega con el tier del trabajo que juzga", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const session = await startAgentSession({ project: data.root, provider: "claude", supportsSubagents: true });
  await addAuthorizedWorkItem({ project: data.root, id: "FLOOR-GEN", goal: "Unit general que juzga el auditor", risk: "medium",
    readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["ok"], tests: ["npm test"], assignedRole: "product-designer" });
  const delegation = await createDelegation({ project: data.root, sessionId: session.session_id, id: "FLOOR-GEN", role: "auditor",
    agentId: "auditor-floor", mode: "sequential", objective: "Auditar el trabajo del rol de máximo esfuerzo." });
  assert.deepEqual([delegation.model, delegation.thinking, delegation.role_profile.tier_reason], ["opus", "max", "audited-work"]);
});

// E3 (9.0.0): una validación que falta no abre un circuito de propuesta y
// registro a mitad del trabajo. La registra el planner al planificar, con el
// comando que el proyecto ya usa, y una categoría sin validación no detiene nada.
test("el planner registra las validaciones al planificar y ningún rol conduce un hueco de calidad", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const prompt = (role) => readFile(join(data.root, ".Nilo", "prompts", `${role}.md`), "utf8");
  const [nucleo, planner] = await Promise.all(["orchestrator", "planner"].map(prompt));
  assert.equal(await exists(join(data.root, ".Nilo", "guides", "quality-gap.md")), false, "la guía del circuito no se instala");
  for (const [role, text] of [["orchestrator", nucleo], ["planner", planner]]) {
    assert.doesNotMatch(text, /quality-gap|CONFIGURATION_REQUIRED|quality:waive/, role);
  }
  assert.match(nucleo, /Una validación que falta no la escribes tú: la registra el planner al planificar/);
  assert.match(planner, /Registras al planificar la validación que falte \(`quality:validation:add`\), sin inventarla/);
  assert.match(planner, /nilo decision:record --role planner/);
  for (const role of ["orchestrator", "planner"]) {
    const prompt = role === "orchestrator" ? nucleo : planner;
    assert.ok(prompt.includes(roleContractBlock(role)), `${role} conserva su bloque de contrato`);
  }
  assert.equal((await roleMatrixDoctor(data.root)).ok, true);
});
