import test from "node:test";
import assert from "node:assert/strict";
import "./support/codex-home.mjs";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan, isHarnessProductRepo } from "#install/install";
import { agentRuntimeDoctor, createDelegation, roleMatrixDoctor, startAgentSession, declareSubagentCapability, sessionHook } from "#agents/agents";
import { ASSIGNABLE_ROLE_IDS, DELEGATE_ROLE_IDS, PROVIDER_IDS, RETIRED_ROLE_IDS, ROLE_IDS, REASONING_TIERS, ownerDecisionBlock, providerRoleProfile, roleContractBlock, roleModelMatrix } from "#agents/roles";
import { addWorkItem } from "#work/work-items";
import { claimWorkItem } from "#work/claims";
import { applyUpgrade } from "#install/migrations";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import { exists } from "#core/paths";
import { memoryContext, memoryPaths, removeMemory, syncMemoryIndex, writeMemory } from "#knowledge/memory";
import { writeJsonAtomic } from "#core/json";
import { providerStatePath } from "#agents/external-providers";
import { confirmDelegationLaunch, resetMemoryContext } from "#agents/delegation-store";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "harness-role-matrix-"));
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Role Matrix" }));
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

async function idsIn(directory) {
  return (await readdir(directory)).filter((name) => name.endsWith(".md")).map((name) => name.slice(0, -3)).sort();
}

test("el lanzamiento de un rol contiene el índice de memoria, incluidas entradas generales", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await addAuthorizedWorkItem({ project: data.root, id: "MEMORY-001", goal: "Comprobar memoria común de los agentes",
    risk: "medium", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["Memoria entregada"], tests: ["node --version"] });
  await writeMemory({ project: data.root, name: "regla-general", description: "Una regla general sin fuentes", body: "Conocimiento general." });
  const session = await startAgentSession({ project: data.root, provider: "codex", sessionId: "memory-session", workItemId: "MEMORY-001" });
  await declareSubagentCapability({ project: data.root, sessionId: session.session_id, state: "reported_available", runtime: "collaboration", evidence: ["Superficie simulada"] });
  const delegation = await createDelegation({ project: data.root, sessionId: session.session_id, id: "MEMORY-001",
    role: "developer", agentId: "memory-developer", objective: "Comprobar la memoria general del proyecto." });
  assert.match(delegation.launch_prompt, /Una regla general sin fuentes/);
});

test("la memoria llega a los cuatro mensajes de rol, con y sin brief", async (t) => {
  for (const [host, external] of [["claude", false], ["claude", true], ["codex", false], ["codex", true]]) {
    const data = await fixture(); t.after(data.cleanup);
    await addAuthorizedWorkItem({ project: data.root, id: "MEMORY-002", goal: "Comprobar memoria entre anfitriones",
      risk: "medium", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["Memoria entregada"], tests: ["node --version"] });
    await writeMemory({ project: data.root, name: "regla-general", description: "Marca común de memoria", body: "Detalle." });
    const other = host === "claude" ? "codex" : "claude";
    if (external) await writeJsonAtomic(providerStatePath(data.root, other), { provider: other, account: "default", installed: true,
      logged_in: true, hooks: "trusted", confinement: { write: "instructed" }, observed_at: new Date().toISOString() });
    const session = await startAgentSession({ project: data.root, provider: host, sessionId: `matrix-${host}-${external}` });
    await declareSubagentCapability({ project: data.root, sessionId: session.session_id, state: "reported_available",
      runtime: host === "claude" ? "claude-code" : "collaboration", evidence: ["Superficie simulada"] });
    let dispatched;
    const delegation = await createDelegation({ project: data.root, sessionId: session.session_id, id: "MEMORY-002",
      role: external ? "explorer" : "developer", agentId: `agent-${host}-${external}`, objective: "Comprobar la memoria común del proyecto.",
      startRun: async (_root, item) => { dispatched = item.launch_prompt; return { run_id: "simulado", status_command: "estado" }; } });
    assert.equal(delegation.executor.provider, external ? other : host);
    assert.match(delegation.memory_delivery.index_hash, /^[a-f0-9]{64}$/);
    const { doctor } = await import("#validation/doctor");
    const check = (await doctor(data.root)).checks.find((item) => item.id === "memory-delivery");
    const combination = check.combinations.find((item) => item.host === host && item.executor === (external ? other : host));
    assert.equal(combination.prepared, 1);
    assert.equal(combination.dispatch_reported, external ? 1 : 0);
    assert.equal(combination.received, "unknown");
    let message;
    if (external) message = dispatched;
    else if (host === "claude") message = delegation.launch.arguments.prompt;
    else message = (await confirmDelegationLaunch({ project: data.root, sessionId: session.session_id,
      delegationId: delegation.delegation_id, runtimeAgentId: "simulado" })).followup.arguments.message;
    assert.equal((message.match(/Marca común de memoria/g) ?? []).length, 1, `${host} externo=${external}`);
  }
});

/** Claude recibe el índice por el hook sólo con su memoria automática apagada: encendida, lo lee él (ME1, 1.8.2, test/native-memory). */
const HOOKED = { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" };

test("SessionStart entrega la memoria general a ambos anfitriones", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await writeMemory({ project: data.root, name: "regla-general", description: "Una regla común sin fuentes", body: "Conocimiento general.", core: true });
  for (const host of ["claude", "codex"]) {
    const output = await sessionHook({ project: data.root, host, input: { hook_event_name: "SessionStart", session_id: `memory-${host}` }, env: HOOKED });
    assert.match(output.hookSpecificOutput.additionalContext, /Una regla común sin fuentes/, host);
  }
});

test("una reanudación no repite el índice idéntico y una limpieza sí vuelve a entregarlo", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await writeMemory({ project: data.root, name: "regla-general", description: "Marca común sin duplicar", body: "Detalle.", core: true });
  for (const host of ["claude", "codex"]) {
    const run = (source) => sessionHook({ project: data.root, host, input: { hook_event_name: "SessionStart", session_id: `resume-${host}`, source }, env: HOOKED });
    assert.match((await run("startup")).hookSpecificOutput.additionalContext, /Marca común sin duplicar/);
    const session = JSON.parse(await readFile(join(data.root, ".Nilo", "runtime", "agents", "sessions", `resume-${host}.json`), "utf8"));
    assert.equal(session.memory_context_entries, undefined, "las huellas no inflan el registro público de la sesión");
    assert.doesNotMatch((await run("resume")).hookSpecificOutput.additionalContext, /Marca común sin duplicar/);
    assert.match((await run("clear")).hookSpecificOutput.additionalContext, /Marca común sin duplicar/);
    await writeMemory({ project: data.root, name: `nueva-${host}`, description: `Nueva entrada ${host}`, body: "Detalle." });
    const changed = (await run("resume")).hookSpecificOutput.additionalContext;
    // Lo que no es del núcleo llega por su nombre al abrir (RD5, 1.6.0).
    assert.match(changed, new RegExp(`^- nueva-${host}$`, "m"));
    assert.doesNotMatch(changed, /Marca común sin duplicar/, "una entrada sin cambios no se repite");
    await writeMemory({ project: data.root, name: "regla-general", description: "Regla actualizada", body: "Detalle.", core: true });
    const updated = (await run("resume")).hookSpecificOutput.additionalContext;
    assert.match(updated, /Regla actualizada/);
    assert.doesNotMatch(updated, new RegExp(`nueva-${host}`));
    await removeMemory({ project: data.root, name: `nueva-${host}` });
    const removed = (await run("resume")).hookSpecificOutput.additionalContext;
    assert.match(removed, new RegExp(`Entradas retiradas: nueva-${host}\\.md`));
    assert.doesNotMatch(removed, /Regla actualizada/);
    await writeMemory({ project: data.root, name: "regla-general", description: "Marca común sin duplicar", body: "Detalle.", core: true });
  }
});

test("una huella de sesión ilegible detiene el arranque en vez de ocultar el fallo", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await writeMemory({ project: data.root, name: "regla-general", description: "Marca de prueba", body: "Detalle.", core: true });
  const input = { hook_event_name: "SessionStart", session_id: "corrupt-context", source: "startup" };
  await sessionHook({ project: data.root, host: "codex", input, env: {} });
  const path = join(data.root, ".Nilo", "runtime", "agents", "memory-context", "corrupt-context.json");
  await writeFile(path, JSON.stringify({ index_hash: null, entries: [] }));
  const invalidShape = await sessionHook({ project: data.root, host: "codex", input: { ...input, source: "resume" }, env: {} });
  assert.equal(invalidShape.continue, false);
  assert.match(invalidShape.stopReason, /MEMORY-CONTEXT-INVALID/);
  await writeFile(path, "no es JSON");
  const output = await sessionHook({ project: data.root, host: "codex", input: { ...input, source: "resume" }, env: {} });
  assert.equal(output.continue, false);
  assert.match(output.stopReason, /MEMORY-CONTEXT-INVALID/);
  const { doctor } = await import("#validation/doctor");
  const check = (await doctor(data.root)).checks.find((item) => item.id === "memory-delivery");
  assert.equal(check.status, "WARN");
  assert.match(check.command, /memory:reset-context --session-id corrupt-context/);
  assert.match(check.detail, /memory:reset-context --session-id corrupt-context/, "el CLI muestra detail al propietario");
  await assert.rejects(resetMemoryContext({ project: data.root, sessionId: "../fuera" }), /session-id inválido/);
  const cli = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
  const reset = JSON.parse(execFileSync(process.execPath, [cli, "memory:reset-context", "--session-id", "corrupt-context", "--project", data.root], { encoding: "utf8" }));
  assert.equal(reset.status, "reset");
  const recovered = await sessionHook({ project: data.root, host: "codex", input: { ...input, source: "resume" }, env: {} });
  assert.match(recovered.hookSpecificOutput.additionalContext, /Marca de prueba/);
});

test("un arranque que falla antes de responder no hace creer que ya preparó la memoria", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await writeMemory({ project: data.root, name: "regla-general", description: "Memoria tras fallo de arranque", body: "Detalle.", core: true });
  const input = { hook_event_name: "SessionStart", session_id: "failed-start", source: "startup" };
  await assert.rejects(sessionHook({ project: data.root, host: "claude", input,
    env: { CLAUDE_ENV_FILE: join(data.root, "directorio-ausente", "env") } }), /ENOENT/);
  const resumed = await sessionHook({ project: data.root, host: "claude", input: { ...input, source: "resume" }, env: HOOKED });
  assert.match(resumed.hookSpecificOutput.additionalContext, /Memoria tras fallo de arranque/);
});

// MEM2 (1.4.0): MEMORY.md es una vista derivada que sólo escribe Nilo. Hasta 1.3.0 una vista ausente o que no
// cuadraba detenía la sesión; ahora se rehace desde las entradas al entregarla.
test("una vista de memoria ausente o desactualizada se rehace al entregarla, sin detener la sesión", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await writeMemory({ project: data.root, name: "regla-general", description: "Una regla general", body: "Conocimiento general.", core: true });
  const path = memoryPaths(data.root).index;
  await writeFile(path, "# Índice incompleto\n");
  assert.match(await memoryContext(data.root), /Una regla general/);
  assert.match(await readFile(path, "utf8"), /Una regla general/);
  for (const host of ["claude", "codex"]) {
    await writeFile(path, "# Índice incompleto\n");
    const output = await sessionHook({ project: data.root, host, input: { hook_event_name: "SessionStart", session_id: `stale-${host}` }, env: HOOKED });
    assert.notEqual(output.continue, false, host);
    assert.match(output.hookSpecificOutput.additionalContext, /Una regla general/, host);
  }
  await rm(path);
  assert.match(await memoryContext(data.root), /Una regla general/);
  const cli = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
  const result = JSON.parse(execFileSync(process.execPath, [cli, "memory:sync", "--project", data.root], { encoding: "utf8" }));
  assert.equal(result.status, "synced");
});

// MEM2 (1.4.0): hasta 1.3.0 una memoria más grande que el presupuesto detenía la sesión y el lanzamiento de roles
// (MEMORY-INDEX-FULL). Ahora se entrega la vista, que cabe por construcción, y lo que no cabe se cuenta y se busca.
test("una memoria más grande que el presupuesto se entrega como vista dentro de él, sin cortar líneas ni detener nada", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const directory = join(data.root, ".Nilo", "memory");
  await mkdir(directory, { recursive: true });
  await Promise.all(Array.from({ length: 130 }, (_, i) => writeFile(join(directory, `entrada-${i}.md`),
    `---\nname: entrada-${i}\ndescription: ${"x".repeat(195)}\nmetadata:\n  type: ${i % 2 ? "feedback" : "project"}\n---\nDetalle.\n`)));
  const context = await memoryContext(data.root);
  const view = await readFile(memoryPaths(data.root).index, "utf8");
  assert.ok(view.split("\n").length - 1 <= 200 && Buffer.byteLength(view, "utf8") <= 25_000);
  assert.ok(view.split("\n").filter((line) => line.startsWith("- [")).every((line) => line.endsWith("x".repeat(195))), "ninguna línea se corta");
  assert.match(view, /^## Núcleo$/m);
  assert.match(view, /^- general: 130 entradas$/m);
  assert.match(context, /Fuera de esta vista: /);
  assert.equal((await syncMemoryIndex({ project: data.root })).status, "synced");
  const output = await sessionHook({ project: data.root, host: "claude", input: { hook_event_name: "SessionStart", session_id: "grande" }, env: HOOKED });
  assert.notEqual(output.continue, false);
  assert.match(output.hookSpecificOutput.additionalContext, /130 entradas en 1 tema/);
});

test("doctor informa del tamaño de la memoria y distingue la entrega no observable", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const { doctor } = await import("#validation/doctor");
  await writeMemory({ project: data.root, name: "regla-general", description: "Una regla general", body: "Conocimiento general.", core: true });
  let check = (await doctor(data.root)).checks.find((item) => item.id === "memory-delivery");
  assert.equal(check.status, "INFO");
  assert.match(check.detail, /no se puede verificar/);
  await sessionHook({ project: data.root, host: "codex", input: { hook_event_name: "SessionStart", session_id: "doctor-memory", source: "startup" }, env: {} });
  check = (await doctor(data.root)).checks.find((item) => item.id === "memory-delivery");
  assert.equal(check.primary.find((item) => item.provider === "codex").prepared_sessions, 1);
  const delegations = join(data.root, ".Nilo", "runtime", "agents", "delegations");
  await mkdir(delegations, { recursive: true });
  const brokenEvidence = join(delegations, "rota.json");
  await writeFile(brokenEvidence, "no es JSON");
  check = (await doctor(data.root)).checks.find((item) => item.id === "memory-delivery");
  assert.equal(check.status, "WARN");
  assert.match(check.detail, /evidencia/);
  await rm(brokenEvidence);
  // MEM2 (1.4.0): una vista desactualizada ya no es un fallo (se rehace al entregarla); doctor dice el tamaño.
  await writeFile(memoryPaths(data.root).index, "# Desactualizado\n");
  check = (await doctor(data.root)).checks.find((item) => item.id === "memory-delivery");
  assert.equal(check.status, "INFO");
  assert.match(check.detail, /la memoria tiene 1 entradas en 1 temas; la vista que recibe cada sesión lleva la memoria entera/);
  assert.equal(check.combinations.length, 4);
});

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
// 20.0.0 (M1): developer y explorer en Sonnet medium; orchestrator, auditor,
// debugger y UI/UX en Opus high; hack en Opus max. No cambia con la unit.
// El perfil equilibrado (22.5.0): la matriz de 20.0.0 con el auditor en medium; en Codex, el modelo de toda la sesión.
const APPROVED_MODEL_MATRIX = {
  developer: { claude: ["sonnet", "medium"], codex: ["gpt-6.2-sol", "high"] },
  orchestrator: { claude: ["opus", "high"], codex: ["gpt-6.2-sol", "high"] },
  auditor: { claude: ["opus", "medium"], codex: ["gpt-6.2-sol", "medium"] },
  debugger: { claude: ["opus", "high"], codex: ["gpt-6.2-sol", "high"] },
  "ui-ux": { claude: ["opus", "high"], codex: ["gpt-6.2-sol", "high"] },
  "hack": { claude: ["opus", "max"], codex: ["gpt-6.2-sol", "high"] },
  explorer: { claude: ["sonnet", "medium"], codex: ["gpt-6.2-sol", "high"] },
};

/** A1 (20.1.0, decisión del propietario): ui-ux con riesgo low o menos baja a Sonnet medio. */
const LOWERED_UI_UX = { claude: ["sonnet", "medium"], codex: ["gpt-6.2-sol", "high"] };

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
  // Seis delegaciones de Codex con el modelo heredado, que cuenta como pesado (C1, 22.5.0): esta prueba es del perfil, sin límite.
  const configPath = join(data.root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  await writeFile(configPath, `${JSON.stringify({ ...config, agent_runtime: { ...config.agent_runtime, limits: { codex: { heavy: 0, subagents: 0 } } } }, null, 2)}\n`);
  const session = await startAgentSession({ project: data.root, provider: "codex", sessionId: "codex-profile", workItemId: "PROFILE-001" });
  await declareSubagentCapability({ project: data.root, sessionId: session.session_id, state: "reported_available", runtime: "collaboration", evidence: ["Superficie simulada en la prueba"] });
  assert.equal(session.role_profile.model, "gpt-6.2-sol");
  assert.equal(session.role_profile.thinking, "high");
  assert.equal(session.role_profile.model_policy, "profile-binding");
  for (const role of DELEGATE_ROLE_IDS) {
    const [model, thinking] = APPROVED_MODEL_MATRIX[role].codex;
    const delegation = await createDelegation({ project: data.root, sessionId: session.session_id, id: "PROFILE-001",
      role, agentId: `profile-${role}`, mode: "sequential", objective: "Verificar el perfil declarado del rol." });
    assert.equal(delegation.role_profile.model, model, role);
    assert.equal(delegation.role_profile.thinking, thinking, role);
    assert.equal(delegation.model, null, `${role}: el modelo efectivo lo hereda del host`);
    assert.equal(delegation.effort, null, `${role}: el esfuerzo efectivo lo hereda del host`);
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
  const retained = new Set(["product-designer", "frontend-developer", "hack"]);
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
  const path = join(data.root, ".Nilo", "prompts", "orchestrator.md");
  const original = await readFile(path, "utf8");
  await writeFile(path, original.replace(ownerDecisionBlock("orchestrator"), ""));
  const doctor = await roleMatrixDoctor(data.root);
  assert.equal(doctor.ok, false);
  assert.ok(doctor.errors.includes("prompt orchestrator: no declara el protocolo de decisiones del propietario"));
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

test("la matriz tiene 7 roles y no conserva los retirados: el planner y los que se fundieron en él los sucede el orchestrator", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  assert.equal(ROLE_IDS.length, 7);
  assert.equal(ROLE_IDS.includes("planner"), false);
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
  const session = await startAgentSession({ project: data.root, provider: "claude" });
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

// M1 (20.0.0): el modelo es del rol. Hasta 19.x una tarea básica (ruta execution)
// lo bajaba y el auditor tenía un piso; ahora ninguna señal de la unit lo cambia,
// salvo la bajada por riesgo que declara la tabla (A1, 20.1.0): ui-ux en low o menos.
test("el perfil de cada rol es fijo salvo la bajada por riesgo de la tabla: ui-ux de riesgo low en Sonnet medio", async (t) => {
  assert.deepEqual(REASONING_TIERS, ["basic", "standard", "max"]);
  for (const role of ROLE_IDS) {
    for (const provider of PROVIDER_IDS) {
      const profile = providerRoleProfile(provider, role);
      assert.deepEqual([profile.model, profile.thinking], APPROVED_MODEL_MATRIX[role][provider], `${provider}/${role}`);
      assert.equal(profile.tier_reason, undefined, `${provider}/${role}`);
      for (const risk of ["docs", "low", "medium", "high", "critical", "l5"]) {
        const lowered = role === "ui-ux" && ["docs", "low"].includes(risk);
        assert.deepEqual([providerRoleProfile(provider, role, { risk }).model, providerRoleProfile(provider, role, { risk }).thinking],
          lowered ? LOWERED_UI_UX[provider] : APPROVED_MODEL_MATRIX[role][provider], `${provider}/${role} con riesgo ${risk}`);
      }
    }
  }
  assert.deepEqual(roleModelMatrix().lowered_by_risk, { "ui-ux": { up_to: "low", reasoning_tier: "basic",
    claude: { model: "sonnet", thinking: "medium" } } }, "en Codex el perfil es el de toda la sesión: no baja");
  const data = await fixture(); t.after(data.cleanup);
  // Prepara seis delegaciones sin confirmarlas, y las preparadas cuentan para el tope (N2, 22.4.1): esta prueba es del perfil, sin tope.
  const configPath = join(data.root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  await writeFile(configPath, `${JSON.stringify({ ...config, agent_runtime: { ...config.agent_runtime, limits: { claude: { heavy: 0, subagents: 0 } } } }, null, 2)}\n`);
  const session = await startAgentSession({ project: data.root, provider: "claude" });
  await declareSubagentCapability({ project: data.root, sessionId: session.session_id, state: "reported_available", runtime: "claude-code", evidence: ["Superficie simulada en la prueba"] });
  for (const [risk, deliverable] of [["low", null], ["medium", null], ["critical", "report"]]) {
    const id = `FIJO-${risk.toUpperCase()}`;
    await addAuthorizedWorkItem({ project: data.root, id, goal: `Unit de riesgo ${risk} que juzga el auditor`, risk, deliverable,
      readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["ok"], tests: ["npm test"], assignedRole: "ui-ux" });
    for (const role of ["auditor", "ui-ux"]) {
      const delegation = await createDelegation({ project: data.root, sessionId: session.session_id, id, role,
        agentId: `${role}-${risk}`, mode: "sequential", objective: "Trabajar la unit con el perfil de su rol." });
      const lowered = role === "ui-ux" && risk === "low";
      assert.deepEqual([delegation.model, delegation.effort], lowered ? LOWERED_UI_UX.claude : APPROVED_MODEL_MATRIX[role].claude, `${role} con riesgo ${risk}`);
      // El perfil nativo sigue en el tier del rol: el lanzamiento que baja nombra su modelo, el resto no.
      assert.equal(delegation.launch.arguments.subagent_type, `nilo-${role}`);
      assert.ok(delegation.launch.arguments.prompt);
      assert.ok(delegation.launch.arguments.description);
      assert.equal(delegation.launch.arguments.model, lowered ? "sonnet" : undefined);
      assert.equal(delegation.role_profile.lowered_by_risk, lowered ? "low" : undefined);
    }
  }
});

// E3 (9.0.0): una validación que falta no abre un circuito de propuesta y
// registro a mitad del trabajo. La registra quien planifica (desde 20.0.0, el
// orchestrator), con el comando que el proyecto ya usa, y una categoría sin
// validación no detiene nada.
test("el orchestrator registra las validaciones al planificar y ningún rol conduce un hueco de calidad", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const nucleo = await readFile(join(data.root, ".Nilo", "prompts", "orchestrator.md"), "utf8");
  assert.equal(await exists(join(data.root, ".Nilo", "guides", "quality-gap.md")), false, "la guía del circuito no se instala");
  assert.doesNotMatch(nucleo, /quality-gap|CONFIGURATION_REQUIRED|quality:waive/);
  assert.match(nucleo, /Register a missing validation when planning \(`quality:validation:add`\)/);
  assert.match(nucleo, /nilo decision:record/);
  assert.ok(nucleo.includes(roleContractBlock("orchestrator")), "orchestrator conserva su bloque de contrato");
  assert.equal((await roleMatrixDoctor(data.root)).ok, true);
});

// I1 (21.1.0): el contrato del rol, que el prompt lee como autoridad, sólo le da en
// `.Nilo/` áreas que redacta un agente. Hasta 21.0.0 nombraba `.Nilo/work/queue/**`,
// que el gate deniega, y `runtime/findings/**`, que sólo escribe la CLI.
test("el alcance primario de cada rol en .Nilo/ son áreas que redacta un agente en la tabla de propiedad", async () => {
  const { harnessArea } = await import("#work/harness-areas");
  const { ROLE_CATALOG } = await import("#agents/roles");
  for (const [role, value] of Object.entries(ROLE_CATALOG)) {
    for (const entry of value.primary.filter((path) => path.startsWith(".Nilo/"))) {
      const sample = entry.replace(/\*\*$/, "muestra.json");
      assert.equal(harnessArea(sample)?.writer, "agent", `${role}: ${entry}`);
    }
  }
});

/**
 * L1 (22.4.1): qué modelo es pesado es una clase declarada de cada modelo, no
 * «el del tier standard». Todo modelo que la matriz lanza o que ya está en una
 * delegación guardada tiene clase; lo de fuera es `unknown` y no cuenta.
 */
test("L1: todo modelo de la matriz y de las delegaciones guardadas tiene clase, y pesado es lo que era", async () => {
  const { MODEL_PROFILE_TABLE } = await import("#agents/roles");
  const { modelClass } = await import("#agents/model-catalog");
  const { heavyModel } = await import("#agents/admission");
  const { RISK_LEVELS } = await import("#work/unit-definition");
  const launched = new Set();
  for (const provider of PROVIDER_IDS) {
    for (const role of ROLE_IDS) for (const risk of [null, ...RISK_LEVELS]) launched.add(`${provider} ${providerRoleProfile(provider, role, { risk }).model}`);
    for (const providers of Object.values(MODEL_PROFILE_TABLE)) {
      for (const { model } of Object.values(providers[provider]).flatMap((entry) => [entry, ...Object.values(entry.risk ?? {})])) launched.add(`${provider} ${model}`);
    }
  }
  // Los ids que ya están en delegaciones guardadas, de esta matriz y de las anteriores.
  for (const stored of ["claude opus", "claude sonnet", "claude haiku", "codex gpt-5.6-sol", "codex gpt-5.6-terra", "codex gpt-5.6-luna"]) launched.add(stored);
  for (const entry of launched) {
    const [provider, model] = entry.split(" ");
    assert.notEqual(modelClass(provider, model), "unknown", `${entry} necesita clase`);
    assert.equal(heavyModel(provider, model), ["claude opus", "codex sol", "codex astra", "codex gpt-5.6-sol", "codex gpt-6.2-sol", "codex gpt-6.2-astra", "codex gpt-6.3-astra"].includes(entry), `${entry}: pesado es lo que era`);
  }
  for (const [provider, model] of [["claude", null], ["claude", "claude-mythos-1"], ["otro", "opus"], ["claude", "constructor"]]) {
    assert.equal(modelClass(provider, model), "unknown");
    assert.equal(heavyModel(provider, model), false);
  }
});

/**
 * L2 (22.4.1): el lanzamiento aplica el modelo y el esfuerzo que registra la
 * delegación, contrastados con el perfil nativo instalado. Hasta 22.4.0 el
 * modelo se comparaba con la matriz y el esfuerzo nunca se pasaba: la UI/UX de
 * riesgo `low` corría Sonnet con el esfuerzo `high` del frontmatter, y un
 * `nilo-<rol>.md` del propietario corría su modelo mientras la delegación
 * registraba otro.
 */
test("L2: rol × riesgo × perfil instalado × host: lo registrado es lo que se lanza, o la delegación dice qué no se aplicó", async () => {
  const { delegationLaunch } = await import("#agents/agents");
  const { HOST_LAUNCH, launchSettings } = await import("#agents/launch-settings");
  const { RISK_LEVELS } = await import("#work/unit-definition");
  const withoutEffort = { ...HOST_LAUNCH["claude-code"], arguments: HOST_LAUNCH["claude-code"].arguments.filter((name) => name !== "effort") };
  for (const role of DELEGATE_ROLE_IDS) {
    const matrix = providerRoleProfile("claude", role);
    const installedCases = {
      "generado al día": { owner: "generated", model: matrix.model, effort: matrix.thinking },
      "generado desfasado": { owner: "generated", model: matrix.model === "opus" ? "sonnet" : "opus", effort: matrix.thinking === "max" ? "low" : "max" },
      "del propietario": { owner: "owner", model: "haiku", effort: "low" },
      "del propietario sin frontmatter": { owner: "owner", model: null, effort: null },
    };
    for (const risk of [null, ...RISK_LEVELS]) {
      const profile = { ...providerRoleProfile("claude", role, { risk }), surface: "claude-code", message: "m", description: "d" };
      for (const [label, installed] of Object.entries(installedCases)) {
        for (const host of [HOST_LAUNCH["claude-code"], withoutEffort]) {
          const name = `${role} riesgo ${risk} ${label}${host === withoutEffort ? " sin effort en el host" : ""}`;
          const settings = launchSettings(profile, { installed, host });
          const launch = delegationLaunch(profile, { installed, host });
          // Lo que corre: lo que pasa el lanzamiento o, si no lo pasa, lo que dice el perfil instalado.
          assert.equal(settings.model, launch.arguments.model ?? installed.model, `${name}: modelo`);
          assert.equal(settings.effort, launch.arguments.effort ?? installed.effort, `${name}: esfuerzo`);
          if (installed.owner === "owner") {
            assert.equal(launch.arguments.model, undefined, `${name}: el perfil del propietario no se sobrescribe`);
            assert.equal(launch.arguments.effort, undefined, `${name}: ni su esfuerzo`);
            assert.equal(settings.model_source, installed.model ? "owner-profile" : "inherited", name);
            assert.equal(settings.effort_source, installed.effort ? "owner-profile" : "inherited", name);
            continue;
          }
          assert.equal(settings.model, profile.model, `${name}: corre el modelo de la delegación`);
          assert.equal(settings.model_source, profile.model === installed.model ? "native-profile" : "launch-override", name);
          if (host === withoutEffort && profile.thinking !== installed.effort) {
            assert.deepEqual([settings.effort_applied, settings.effort, settings.effort_source], [false, installed.effort, "native-profile"],
              `${name}: no registra un esfuerzo que no se aplicó`);
          } else {
            assert.deepEqual([settings.effort_applied, settings.effort], [true, profile.thinking], `${name}: corre el esfuerzo de la delegación`);
            assert.equal(settings.effort_source, profile.thinking === installed.effort ? "native-profile" : "launch-override", name);
          }
        }
      }
    }
  }
  // La colaboración de Codex hereda los dos.
  assert.deepEqual(launchSettings({ provider: "codex", surface: "collaboration", role: "developer", model: null, thinking: "medium" }),
    { model: null, effort: null, model_source: "inherited", effort_source: "inherited", effort_applied: true, overrides: {} });
  assert.match(HOST_LAUNCH["claude-code"].verified, /^\d+\.\d+\.\d+$/, "el contrato se contrastó con una versión del host");
});

test("L2: la UI/UX de riesgo low se lanza en Sonnet medio, un perfil desfasado recibe lo que falta y uno del propietario manda", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const session = await startAgentSession({ project: data.root, provider: "claude" });
  await declareSubagentCapability({ project: data.root, sessionId: session.session_id, state: "reported_available", runtime: "claude-code", evidence: ["Superficie simulada en la prueba"] });
  for (const [name, risk] of [["LOW", "low"], ["MEDIUM", "medium"], ["STALE", "medium"], ["OWN", "medium"], ["ABSENT", "medium"]]) {
    await addAuthorizedWorkItem({ project: data.root, id: `L2-${name}`, goal: `Pantalla ${name.toLowerCase()} de riesgo ${risk} de la UI`, risk,
      readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["ok"], tests: ["npm test"], assignedRole: "ui-ux" });
  }
  let agent = 0;
  const delegar = (id, role) => createDelegation({ project: data.root, sessionId: session.session_id, id, role,
    agentId: `${role}-${(agent += 1)}`, mode: "sequential", objective: "Trabajar la unit con el perfil de su rol." });
  const profilePath = (role) => join(data.root, ".claude", "agents", `nilo-${role}.md`);

  // Perfil generado al día: la bajada pasa modelo y esfuerzo.
  const low = await delegar("L2-LOW", "ui-ux");
  assert.deepEqual([low.launch.arguments.model, low.launch.arguments.effort], ["sonnet", "medium"]);
  assert.deepEqual([low.model, low.effort, low.model_source, low.effort_source, low.effort_applied], ["sonnet", "medium", "launch-override", "launch-override", true]);
  const medium = await delegar("L2-MEDIUM", "ui-ux");
  assert.deepEqual([medium.launch.arguments.model, medium.launch.arguments.effort], [undefined, undefined]);
  assert.deepEqual([medium.model, medium.effort, medium.model_source, medium.effort_source], ["opus", "high", "native-profile", "native-profile"]);

  // Perfil generado desfasado: el lanzamiento pasa lo que el frontmatter no dice.
  const generated = await readFile(profilePath("ui-ux"), "utf8");
  await writeFile(profilePath("ui-ux"), generated.replace("effort: high", "effort: max"), "utf8");
  const stale = await delegar("L2-STALE", "ui-ux");
  assert.deepEqual([stale.launch.arguments.model, stale.launch.arguments.effort, stale.effort, stale.effort_source], [undefined, "high", "high", "launch-override"]);

  // Perfil del propietario: manda, no se sobrescribe, y roles:doctor informa la divergencia.
  await writeFile(profilePath("ui-ux"), "---\nname: nilo-ui-ux\ndescription: El mío.\nmodel: sonnet\neffort: low\n---\n\nMi prompt.\n", "utf8");
  const own = await delegar("L2-OWN", "ui-ux");
  assert.deepEqual([own.launch.arguments.model, own.launch.arguments.effort], [undefined, undefined]);
  assert.deepEqual([own.model, own.effort, own.model_source, own.effort_source], ["sonnet", "low", "owner-profile", "owner-profile"]);
  const doctor = await roleMatrixDoctor(data.root);
  assert.deepEqual(doctor.owner_profiles, [{ role: "ui-ux", path: ".claude/agents/nilo-ui-ux.md", model: "sonnet", effort: "low",
    matrix: { model: "opus", effort: "high" }, diverges: true }]);
  assert.equal(doctor.ok, true, "un perfil del propietario no es un error");

  // Sin perfil no hay a quién lanzar.
  await rm(profilePath("ui-ux"));
  await assert.rejects(delegar("L2-ABSENT", "ui-ux"), /DELEGATION-NATIVE-PROFILE-MISSING/);
});
