import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { writeJsonAtomic } from "#core/json";
import { removeAgentIntegration, syncAgentIntegration } from "#agents/hooks";
import { providerStatePath, recordProviderEnding, recordProviderPresence } from "#agents/external-providers";
import { OBSERVATION_TTL_MS, refreshObservations, roleExecutor } from "#agents/role-executor";
import { DELEGATE_ROLE_IDS, ROLE_EXECUTOR_ROLES } from "#agents/roles";
import { DENY, addQuestions, answerQuestions, externalConsentKey } from "#work/human-gate";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import { createDelegation, declareSubagentCapability, startAgentSession } from "#agents/agents";
import { agentProjection } from "#cli/agent-output";
import { codexHookTrust } from "#agents/hook-trust";

/**
 * E1, 22.5.0: con dos o más CLIs verificadas, developer y explorer los ejecuta
 * la que no es la principal; si ninguna puede, el subagente de la principal con
 * el motivo. La decisión sólo lee lo observado.
 */

async function project(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo ejecutor "));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "proyecto");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Ejecutor" }));
  const root = await resolveProject(created);
  await syncAgentIntegration({ project: root, apply: true });
  return root;
}

/** Lo que dejaría una observación de la CLI en este proyecto. */
const observe = (root, provider, state = {}) => writeJsonAtomic(providerStatePath(root, provider), { provider, account: "default", pause: null,
  installed: true, version: "9.9.9", logged_in: true, confinement: { read: "enforced", write: "instructed" }, observed_at: new Date().toISOString(), ...state });

test("con Codex de principal, developer y explorer van a Claude, la otra CLI; el resto corre en la sesión principal (E1)", async (t) => {
  const root = await project(t);
  await observe(root, "claude");
  assert.deepEqual(ROLE_EXECUTOR_ROLES, ["developer", "explorer"]);
  for (const role of DELEGATE_ROLE_IDS) {
    const executor = await roleExecutor(root, { role, principal: "codex" });
    if (ROLE_EXECUTOR_ROLES.includes(role)) {
      assert.deepEqual([executor.provider, executor.surface], ["claude", "external-cli"], role);
      assert.match(executor.why, /decisión del propietario/);
    } else assert.deepEqual([executor.provider, executor.surface], ["codex", "subagent"], role);
  }
});

test("con Claude de principal, Codex ejecuta el rol sólo si el propietario confió el proyecto y aprobó los hooks de Nilo; Gemini no, sin su invocación (E1; K1, 22.8.0)", async (t) => {
  const root = await project(t);
  await observe(root, "gemini");
  const remedy = "confía el proyecto en Codex y aprueba los hooks de Nilo en su /hooks, una vez y por el propietario: Nilo no escribe esa confianza";
  // Sin confianza observada (una observación anterior a 22.8.0), sin confianza, sin aprobar o sin configuración: subagente con el remedio.
  for (const hooks of [undefined, "untrusted", "unknown"]) {
    await observe(root, "codex", hooks ? { hooks, hooks_trust: { hooks, why: `estado ${hooks}`, remedy } } : {});
    const executor = await roleExecutor(root, { role: "developer", principal: "claude" });
    assert.deepEqual([executor.provider, executor.surface], ["claude", "subagent"], String(hooks));
    assert.deepEqual(executor.candidates.map((entry) => [entry.provider, entry.code]), [["codex", "hooks-untrusted"], ["gemini", "not-verified"]]);
    assert.match(executor.why, /Codex no correrá los hooks de Nilo en este proyecto: .*una vez y por el propietario/);
  }
  await observe(root, "codex", { hooks: "trusted", hooks_trust: { hooks: "trusted", why: "de confianza" } });
  const executor = await roleExecutor(root, { role: "developer", principal: "claude" });
  assert.deepEqual([executor.provider, executor.surface], ["codex", "external-cli"]);
});

test("si ya había confianza y su estado actual es desconocido, se mantiene la delegación y se avisa", async (t) => {
  const root = await project(t);
  const previous = process.env.CODEX_HOME;
  const codexHome = await mkdtemp(join(tmpdir(), "nilo-confianza-revocada-"));
  process.env.CODEX_HOME = codexHome;
  t.after(async () => {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
    await rm(codexHome, { recursive: true, force: true });
  });
  await observe(root, "codex", { hooks: "trusted", hooks_trust: { hooks: "trusted", why: "aprobación anterior", config: join(codexHome, "config.toml") } });
  const executor = await roleExecutor(root, { role: "developer", principal: "claude" });
  assert.equal(executor.surface, "external-cli");
  assert.match(executor.why, /no se puede comprobar/i);
});

test("una revocación de confianza confirmada invalida la observación anterior", async (t) => {
  const root = await project(t);
  const previous = process.env.CODEX_HOME;
  const codexHome = await mkdtemp(join(tmpdir(), "nilo-confianza-revocada-"));
  process.env.CODEX_HOME = codexHome;
  t.after(async () => {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
    await rm(codexHome, { recursive: true, force: true });
  });
  await writeFile(join(codexHome, "config.toml"), `[projects.'${root}']\ntrust_level = "untrusted"\n`);
  await observe(root, "codex", { hooks: "trusted", hooks_trust: { hooks: "trusted", why: "aprobación anterior", config: join(codexHome, "config.toml") } });
  const executor = await roleExecutor(root, { role: "developer", principal: "claude" });
  assert.equal(executor.surface, "subagent");
  assert.equal(executor.candidates.find((candidate) => candidate.provider === "codex").code, "hooks-untrusted");
});

test("una observación desconocida conserva la confianza anterior sólo hasta una revocación confirmada", async (t) => {
  const root = await project(t);
  const previous = process.env.CODEX_HOME;
  const codexHome = await mkdtemp(join(tmpdir(), "nilo-confianza-historia-"));
  process.env.CODEX_HOME = codexHome;
  t.after(async () => {
    if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous;
    await rm(codexHome, { recursive: true, force: true });
  });
  await observe(root, "codex", { hooks: "trusted", hooks_trust: { hooks: "trusted", config: join(codexHome, "config.toml") } });
  const presence = (hooks) => recordProviderPresence(root, "codex", { installed: true, logged_in: true, version: "test", hooks });
  await presence({ hooks: "unknown", why: "sin configuración", config: join(codexHome, "config.toml") });
  let executor = await roleExecutor(root, { role: "developer", principal: "claude" });
  assert.equal(executor.surface, "external-cli");
  assert.match(executor.why, /no se puede comprobar/i);
  await presence({ hooks: "untrusted", why: "revocación confirmada", config: join(codexHome, "config.toml") });
  await presence({ hooks: "unknown", why: "sin configuración", config: join(codexHome, "config.toml") });
  executor = await roleExecutor(root, { role: "developer", principal: "claude" });
  assert.equal(executor.surface, "subagent");
});

test("una aprobación restaurada no espera a que caduque la observación anterior", async (t) => {
  const root = await project(t);
  const previous = process.env.CODEX_HOME;
  const codexHome = await mkdtemp(join(tmpdir(), "nilo-confianza-restaurada-"));
  process.env.CODEX_HOME = codexHome;
  t.after(async () => {
    if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous;
    await rm(codexHome, { recursive: true, force: true });
  });
  const configPath = join(codexHome, "config.toml");
  const hooks = join(root, ".codex", "hooks.json");
  await writeFile(configPath, `[projects.'${root}']\ntrust_level = "trusted"\n\n[hooks.state.'${hooks}:pre_tool_use:0:0']\ntrusted_hash = "registrada"\nenabled = true\n`);
  await observe(root, "codex", { hooks: "untrusted", hooks_last_confirmed: "untrusted", hooks_trust: { hooks: "untrusted", config: configPath } });
  let executor = await roleExecutor(root, { role: "developer", principal: "claude" });
  assert.equal(executor.surface, "external-cli");
  assert.match(executor.why, /no se puede comprobar.*firma/i);
  let observations = 0;
  await refreshObservations(root, { principal: "claude", observe: async (projectRoot, provider, { env }) => {
    observations += 1;
    await recordProviderPresence(projectRoot, provider, { installed: true, logged_in: true, version: "test",
      confinement: { write: "instructed" }, hooks: await codexHookTrust(projectRoot, { env }) });
  } });
  assert.equal(observations, 1, "un cambio confirmado se registra mediante la observación normal");
  await rm(configPath);
  executor = await roleExecutor(root, { role: "developer", principal: "claude" });
  assert.equal(executor.surface, "external-cli", "la aprobación observada se conserva si luego deja de ser comprobable");
  assert.match(executor.why, /no se puede comprobar/i);
});

test("la advertencia de confianza desconocida llega a la delegación y a su salida compacta", async (t) => {
  const root = await project(t);
  const previous = process.env.CODEX_HOME;
  const codexHome = await mkdtemp(join(tmpdir(), "nilo-confianza-desconocida-"));
  process.env.CODEX_HOME = codexHome;
  t.after(async () => {
    if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous;
    await rm(codexHome, { recursive: true, force: true });
  });
  await observe(root, "codex", { hooks: "trusted", hooks_trust: { hooks: "trusted", config: join(codexHome, "config.toml") } });
  await addAuthorizedWorkItem({ project: root, id: "TRUST-001", goal: "Verificar aviso de confianza desconocida", risk: "low",
    readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["Aviso visible"], tests: ["node --version"] });
  const session = await startAgentSession({ project: root, provider: "claude", sessionId: "trust-warning" });
  await declareSubagentCapability({ project: root, sessionId: session.session_id, state: "reported_available", runtime: "claude-code", evidence: ["Host simulado"] });
  const delegation = await createDelegation({ project: root, sessionId: session.session_id, id: "TRUST-001", role: "developer",
    agentId: "trust-agent", objective: "Verificar que el aviso llega a la sesión.", startRun: async () => ({ run_id: "simulado", status_command: "estado" }) });
  assert.equal(delegation.warnings[0].code, "hooks-unverified");
  assert.equal((await agentProjection("delegation:add"))(delegation).warnings[0].code, "hooks-unverified");
});

test("la otra CLI no instalada, sin sesión, con el aislamiento caído, en pausa, sin la protección al día, con un «no» en la initiative o con la observación caducada: subagente con el motivo (E1)", async (t) => {
  const root = await project(t);
  const reason = async () => (await roleExecutor(root, { role: "explorer", principal: "codex", initiative: "INIT-A" })).candidates?.find((entry) => entry.provider === "claude");
  await observe(root, "claude", { installed: false, missing: { reason: "claude no arrancó" } });
  assert.equal((await reason()).code, "not-installed");
  await observe(root, "claude", { logged_in: false });
  assert.equal((await reason()).code, "logged-out");
  await observe(root, "claude", { confinement: { read: "enforced", write: "unavailable" } });
  assert.equal((await reason()).code, "confinement-down");
  await observe(root, "claude", { observed_at: new Date(Date.now() - OBSERVATION_TTL_MS - 60_000).toISOString() });
  assert.equal((await reason()).code, "observation-stale");
  await observe(root, "claude");
  await recordProviderEnding(root, { run_id: "ext-a-abc123", provider: "claude", status: "EXHAUSTED", resets_at: new Date(Date.now() + 3_600_000).toISOString() });
  const paused = await reason();
  assert.equal(paused.code, "paused");
  assert.ok(paused.until);
  await recordProviderEnding(root, { run_id: "ext-b-abc123", provider: "claude", status: "COMPLETED" });
  assert.equal(await reason(), undefined, "sin pausa vuelve a la otra CLI en la delegación siguiente");

  // Un «no» del propietario a Claude en una initiative se respeta en ella.
  await addAuthorizedWorkItem({ project: root, id: "UNIT-E1", goal: "Unit de la initiative con un no previo", risk: "low",
    readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["ok"], tests: ["node --version"] });
  const gate = await addQuestions(root, "fixture", [{ kind: "authorization", key: externalConsentKey("claude"), retains: false, header: "Claude", question: "¿Usar Claude en esta initiative?" }],
    { source: "nilo", openedBy: { role: "nilo", agent_id: "nilo" } });
  await answerQuestions(root, "fixture", [{ question_id: gate.questions.at(-1).id, choice: DENY }]);
  const inFixture = await roleExecutor(root, { role: "developer", principal: "codex", initiative: "fixture" });
  assert.equal(inFixture.candidates.find((entry) => entry.provider === "claude").code, "denied");
  assert.equal((await roleExecutor(root, { role: "developer", principal: "codex", initiative: "INIT-OTRA" })).surface, "external-cli", "en otra initiative sí");

  // Sin la protección de Nilo instalada en el proyecto, no.
  await removeAgentIntegration({ project: root, apply: true });
  assert.equal((await reason()).code, "protection-missing");
});

test("refrescar observa sólo las CLIs que pueden ejecutar roles y cuya observación caducó; decidir nunca arranca una (E1)", async (t) => {
  const root = await project(t);
  const observed = [];
  const fake = async (where, provider) => { observed.push(provider); await observe(where, provider); };
  assert.deepEqual(await refreshObservations(root, { principal: "codex", observe: fake }), ["claude"]);
  assert.deepEqual(await refreshObservations(root, { principal: "codex", observe: fake }), [], "vigente: no se vuelve a observar");
  // Codex ejecuta roles desde 22.8.0 (K2): se observa para eso, con su confianza (K1). Gemini no.
  assert.deepEqual(await refreshObservations(root, { principal: "claude", observe: fake }), ["codex"]);
  assert.deepEqual(observed, ["claude", "codex"]);
});

test("next propone el ejecutor de lo que delega: Claude para el developer desde una sesión de Codex, con su motivo (E1)", async (t) => {
  const { startAgentSession, declareSubagentCapability } = await import("#agents/agents");
  const { nextAction } = await import("#work/next");
  const root = await project(t);
  await observe(root, "claude");
  await addAuthorizedWorkItem({ project: root, id: "UNIT-NEXT", goal: "Unit lista para delegar al developer", risk: "low", assignedRole: "developer",
    readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["ok"], tests: ["node --version"] });
  const session = await startAgentSession({ project: root, provider: "codex", sessionId: "codex-principal" });
  await declareSubagentCapability({ project: root, sessionId: session.session_id, state: "reported_available", runtime: "collaboration", evidence: ["Superficie simulada en la prueba"] });
  const payload = await nextAction({ project: root, sessionId: session.session_id });
  const delegation = payload.next?.delegation ?? payload.launch?.units?.[0]?.delegation;
  assert.ok(delegation, JSON.stringify(payload.next));
  assert.deepEqual([delegation.role, delegation.executor.provider, delegation.executor.surface], ["developer", "claude", "external-cli"]);
});

// EJ1 (1.6.0): quién ejecuta cada rol lo decide el propietario por rol (agent_runtime.roles.<rol>.executor), con el
// reparto de E1 como valor por defecto. Hasta 1.5.0 era una constante: developer y explorer a la otra CLI, el resto a la
// sesión principal, sin ajuste posible.
test("EJ1: el ejecutor de cada rol sale del ajuste del propietario: principal, other o un proveedor, desde Claude y desde Codex", async (t) => {
  const { setModelProfile, showModelProfile } = await import("#agents/model-profile");
  const { renderRolesDocument } = await import("#agents/roles-document");
  const root = await project(t);
  await observe(root, "claude");
  await observe(root, "codex", { hooks: "trusted", hooks_trust: { hooks: "trusted", why: "de confianza" } });
  const run = async (role, principal) => { const executor = await roleExecutor(root, { role, principal }); return [executor.provider, executor.surface]; };
  // Sin ajuste, el reparto de E1.
  assert.deepEqual(await run("auditor", "claude"), ["claude", "subagent"]);
  assert.deepEqual(await run("developer", "claude"), ["codex", "external-cli"]);
  // El auditor a Codex: desde Claude, run de Codex; desde Codex, su propio subagente.
  await setModelProfile({ project: root, role: "auditor", executor: "codex" });
  assert.deepEqual(await run("auditor", "claude"), ["codex", "external-cli"]);
  assert.deepEqual(await run("auditor", "codex"), ["codex", "subagent"]);
  assert.match((await roleExecutor(root, { role: "auditor", principal: "claude" })).why, /profile:set --role auditor --executor codex/);
  // El developer en la sesión principal, desde las dos.
  await setModelProfile({ project: root, role: "developer", executor: "principal" });
  assert.deepEqual(await run("developer", "claude"), ["claude", "subagent"]);
  assert.deepEqual(await run("developer", "codex"), ["codex", "subagent"]);
  // other: la CLI que no es la principal, también para un rol que por defecto no la usa.
  await setModelProfile({ project: root, role: "ui-ux", executor: "other" });
  assert.deepEqual(await run("ui-ux", "claude"), ["codex", "external-cli"]);
  assert.deepEqual(await run("ui-ux", "codex"), ["claude", "external-cli"]);
  // Un proveedor que no puede correr deja el rol en el subagente con su motivo.
  await setModelProfile({ project: root, role: "hack", executor: "codex" });
  await observe(root, "codex", { logged_in: false });
  const blocked = await roleExecutor(root, { role: "hack", principal: "claude" });
  assert.deepEqual([blocked.provider, blocked.surface], ["claude", "subagent"]);
  assert.match(blocked.why, /sesión de la cuenta de Codex no está iniciada/);
  // Lo enseñan profile:show y ROLES.md, con su origen; el ajuste convive con modelo y esfuerzo.
  await setModelProfile({ project: root, role: "auditor", effort: "high" });
  const shown = await showModelProfile({ project: root });
  assert.deepEqual(shown.executors.auditor, { executor: "codex", source: "owner" });
  assert.deepEqual(shown.executors.explorer, { executor: "other", source: "default" });
  assert.equal(shown.executors.orchestrator, undefined, "el orchestrator es la sesión: no tiene ejecutor");
  assert.deepEqual(shown.overrides.auditor, { executor: "codex", effort: "high" });
  const rolesDocument = await renderRolesDocument({ roles: shown.overrides });
  assert.match(rolesDocument, /^\| auditor \| codex \| ajuste del propietario \|$/m);
  assert.match(rolesDocument, /^\| developer \| la sesión principal \| ajuste del propietario \|$/m);
  assert.match(rolesDocument, /^\| explorer \| la CLI que no es la principal \| por defecto \|$/m);
  // --clear lo quita con el resto del ajuste; un valor desconocido y el orchestrator se rechazan.
  await setModelProfile({ project: root, role: "auditor", clear: true });
  assert.deepEqual(await run("auditor", "claude"), ["claude", "subagent"]);
  await assert.rejects(setModelProfile({ project: root, role: "auditor", executor: "gemini-pro" }), /PROFILE-INVALID: roles\.auditor\.executor/);
  await assert.rejects(setModelProfile({ project: root, role: "orchestrator", executor: "codex" }), /PROFILE-INVALID: roles\.orchestrator\.executor/);
});

test("EJ1: delegation:add observa sólo las CLIs que el rol puede usar", async (t) => {
  const { setModelProfile } = await import("#agents/model-profile");
  const { roleExecutorProviders } = await import("#agents/role-executor");
  const root = await project(t);
  assert.deepEqual(await roleExecutorProviders(root, { role: "auditor", principal: "claude" }), [], "en la sesión principal no se observa nada");
  assert.deepEqual(await roleExecutorProviders(root, { role: "developer", principal: "claude" }), ["codex", "gemini"]);
  await setModelProfile({ project: root, role: "auditor", executor: "codex" });
  assert.deepEqual(await roleExecutorProviders(root, { role: "auditor", principal: "claude" }), ["codex"]);
  assert.deepEqual(await roleExecutorProviders(root, { role: "auditor", principal: "codex" }), [], "el proveedor de la sesión corre como su subagente");
});
