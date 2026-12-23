import test from "node:test";
import assert from "node:assert/strict";
import "./support/codex-home.mjs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan, CANONICAL_CONFIG } from "#install/install";
import { config13 } from "#install/release-13-migration";
import { applyUpgrade } from "#install/migrations";
import { MODEL_PROFILES, ROLE_IDS, providerRoleProfile } from "#agents/roles";
import { modelProfileProblems, projectRoleProfile, setModelProfile, showModelProfile } from "#agents/model-profile";
import { roleMatrixDoctor } from "#agents/agents";
import { validateProject } from "#validation/validate";
import { RISK_LEVELS } from "#work/unit-definition";

/**
 * P1, 22.5.0: los tres perfiles aprobados, su selección por proyecto, los
 * ajustes del propietario por rol, su validación y su migración.
 */

// La matriz aprobada por el propietario, tal cual (Claude por rol; Codex, el modelo de toda la sesión con el auditor en medium).
const APPROVED = {
  economico: { claude: { developer: ["sonnet", "medium"], explorer: ["sonnet", "medium"], orchestrator: ["sonnet", "high"], debugger: ["sonnet", "high"],
    "ui-ux": ["sonnet", "high"], auditor: ["sonnet", "medium"], hack: ["opus", "high"] }, codex: ["gpt-6-luna", "high"] },
  equilibrado: { claude: { developer: ["sonnet", "medium"], explorer: ["sonnet", "medium"], orchestrator: ["opus", "high"], debugger: ["opus", "high"],
    "ui-ux": ["opus", "high"], auditor: ["opus", "medium"], hack: ["opus", "max"] }, codex: ["gpt-6.2-sol", "high"] },
  "maxima-calidad": { claude: { developer: ["opus", "high"], explorer: ["opus", "high"], orchestrator: ["opus", "high"], debugger: ["opus", "high"],
    "ui-ux": ["opus", "high"], auditor: ["opus", "medium"], hack: ["opus", "max"] }, codex: ["gpt-6.3-astra", "xhigh"] },
};
// La bajada de la UI/UX con riesgo low o menos, decidida al planificar: en maxima-calidad no baja.
const LOWERED = { economico: ["sonnet", "medium"], equilibrado: ["sonnet", "medium"], "maxima-calidad": null };

async function project(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo perfiles "));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, "proyecto");
  await mkdir(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Perfiles" }));
  return root;
}

test("los tres perfiles × proveedor × rol × riesgo dan la matriz aprobada, con el auditor en medium en todos (P1)", () => {
  assert.deepEqual(MODEL_PROFILES, ["economico", "equilibrado", "maxima-calidad", "adaptativo"]);
  for (const profile of Object.keys(APPROVED)) {
    for (const role of ROLE_IDS) {
      for (const risk of [null, ...RISK_LEVELS]) {
        const lowered = role === "ui-ux" && LOWERED[profile] && ["docs", "low"].includes(risk);
        const claude = providerRoleProfile("claude", role, { profile, risk });
        assert.deepEqual([claude.model, claude.thinking], lowered ? LOWERED[profile] : APPROVED[profile].claude[role], `${profile}/claude/${role}/${risk}`);
        assert.equal(claude.profile, profile);
        assert.equal(claude.lowered_by_risk, lowered ? risk : undefined);
        const codex = providerRoleProfile("codex", role, { profile, risk });
        const [model, effort] = APPROVED[profile].codex;
        assert.deepEqual([codex.model, codex.thinking], [model, role === "auditor" ? "medium" : effort], `${profile}/codex/${role}/${risk}`);
      }
    }
    assert.equal(providerRoleProfile("claude", "auditor", { profile }).thinking, "medium");
  }
});

test("los valores inválidos se rechazan con la lista de los admitidos, en profile:set y en validate (P1)", async (t) => {
  assert.deepEqual(modelProfileProblems({ profile: "equilibrado", roles: { developer: { model: "opus", effort: "high" } } }), []);
  assert.match(modelProfileProblems({ profile: "barato" }).join(), /profile es uno de economico, equilibrado, maxima-calidad/);
  assert.match(modelProfileProblems({ roles: { developer: { model: "gpt-4" } } }).join(), /no es un modelo admitido \(opus, sonnet, haiku, fable, astra, sol, terra, luna, o un modelo concreto de Codex/);
  assert.match(modelProfileProblems({ roles: { developer: { effort: "extremo" } } }).join(), /no es un esfuerzo admitido \(low, medium, high, max, xhigh\)/);
  assert.match(modelProfileProblems({ roles: { fantasma: {} } }).join(), /roles.fantasma: no es un rol/);
  assert.match(modelProfileProblems({ roles: { developer: { model: "opus", temperatura: 1 } } }).join(), /sólo model, effort y executor/);
  const root = await project(t);
  await assert.rejects(setModelProfile({ project: root, profile: "barato" }), /PROFILE-INVALID: profile es uno de/);
  await assert.rejects(setModelProfile({ project: root, role: "developer", effort: "extremo" }), /PROFILE-INVALID/);
  await assert.rejects(setModelProfile({ project: root }), /PROFILE-SET-EMPTY/);
  // Lo rechazado no se escribió.
  assert.equal((await showModelProfile({ project: root })).profile, "equilibrado");
  const configPath = join(root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  await writeFile(configPath, `${JSON.stringify({ ...config, agent_runtime: { ...config.agent_runtime, profile: "barato" } }, null, 2)}\n`);
  const report = await validateProject(root);
  assert.ok(report.errors.some((error) => /config-agent-profile: profile es uno de/.test(error)), report.errors.join("\n"));
});

test("un ajuste del propietario por rol gana al perfil y a su bajada, en el proveedor que lo admite, y sobrevive a un cambio de perfil (P1)", async (t) => {
  const root = await project(t);
  const initial = await showModelProfile({ project: root });
  assert.equal(initial.profile, "equilibrado");
  assert.deepEqual(initial.matrix.claude.auditor, { model: "opus", effort: "medium", source: { model: "profile", effort: "profile" } });
  await setModelProfile({ project: root, role: "ui-ux", model: "opus", effort: "max" });
  await setModelProfile({ project: root, profile: "economico" });
  const shown = await showModelProfile({ project: root });
  assert.equal(shown.profile, "economico");
  assert.deepEqual(shown.overrides, { "ui-ux": { model: "opus", effort: "max" } });
  assert.deepEqual(shown.matrix.claude["ui-ux"], { model: "opus", effort: "max", source: { model: "owner", effort: "owner" } });
  assert.deepEqual(shown.matrix.claude.orchestrator, { model: "sonnet", effort: "high", source: { model: "profile", effort: "profile" } });
  // El modelo de Claude no es de Codex: allí el rol sigue su perfil.
  assert.deepEqual([shown.matrix.codex["ui-ux"].model, shown.matrix.codex["ui-ux"].source.model], ["gpt-6-luna", "profile"]);
  const low = await projectRoleProfile(root, "claude", "ui-ux", { risk: "low" });
  assert.deepEqual([low.model, low.thinking, low.lowered_by_risk], ["opus", "max", undefined], "el ajuste del propietario no lo baja el riesgo");
  assert.equal((await roleMatrixDoctor(root)).model_profile, "economico");
  assert.deepEqual((await roleMatrixDoctor(root)).model_matrix["ui-ux"].claude.model, "opus");
  await setModelProfile({ project: root, role: "ui-ux", clear: true });
  assert.deepEqual((await showModelProfile({ project: root })).overrides, {});
});

test("la migración escribe equilibrado sólo si falta, lo dice, conserva lo elegido y es idempotente (P1)", async (t) => {
  const legacy = { schema_version: CANONICAL_CONFIG.version, project: { name: "x" }, adoption: { mode: "governed" }, paths: {}, scm: { provider: "git" },
    agent_runtime: { ...CANONICAL_CONFIG.agentRuntime, max_parallel_opus: 2 } };
  const first = config13(legacy, CANONICAL_CONFIG);
  assert.equal(first.config.agent_runtime.profile, "equilibrado");
  assert.match(first.report.model_profile.detail, /pasa a equilibrado.*auditor en esfuerzo medium/);
  assert.deepEqual([first.config.agent_runtime.limits, first.config.agent_runtime.max_parallel_opus], [{ claude: { heavy: 2 } }, undefined],
    "lo que el propietario eligió no se pierde en upgrade: max_parallel_opus pasa a limits (C1)");
  const second = config13(first.config, CANONICAL_CONFIG);
  assert.deepEqual(second.config.agent_runtime, first.config.agent_runtime);
  assert.equal(second.report.model_profile, undefined, "repetida, no cambia ni lo vuelve a decir");
  const chosen = config13({ ...legacy, agent_runtime: { ...legacy.agent_runtime, profile: "maxima-calidad", roles: { developer: { model: "opus" } } } }, CANONICAL_CONFIG);
  assert.deepEqual([chosen.config.agent_runtime.profile, chosen.config.agent_runtime.roles], ["maxima-calidad", { developer: { model: "opus" } }]);

  // Un proyecto instalado antes de 22.5.0: upgrade lo deja en equilibrado y lo dice; el segundo upgrade no hace nada.
  const root = await project(t);
  const configPath = join(root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  const { profile: dropped, ...runtime } = config.agent_runtime;
  assert.equal(dropped, "equilibrado", "una instalación nueva ya lo declara");
  await writeFile(configPath, `${JSON.stringify({ ...config, agent_runtime: runtime }, null, 2)}\n`);
  const preview = await applyUpgrade({ project: root });
  assert.equal(preview.model_profile.profile, "equilibrado");
  await applyUpgrade({ project: root, apply: true });
  assert.equal(JSON.parse(await readFile(configPath, "utf8")).agent_runtime.profile, "equilibrado");
  assert.equal((await applyUpgrade({ project: root })).model_profile, undefined);
});

test("cambiar de perfil regenera los perfiles nativos y la sesión; el perfil del propietario se conserva y se informa; la delegación registra el perfil (P2)", async (t) => {
  const { syncAgentIntegration } = await import("#agents/hooks");
  const { createDelegation, declareSubagentCapability, startAgentSession } = await import("#agents/agents");
  const { addAuthorizedWorkItem } = await import("./support/planning.mjs");
  const root = await project(t);
  await syncAgentIntegration({ project: root, apply: true });
  const nativeOf = async (role) => readFile(join(root, ".claude", "agents", `nilo-${role}.md`), "utf8");
  assert.match(await nativeOf("auditor"), /^model: opus\neffort: medium$/m, "equilibrado: el auditor en medium");
  // El perfil del propietario para el debugger se conserva.
  await writeFile(join(root, ".claude", "agents", "nilo-debugger.md"), "---\nname: nilo-debugger\nmodel: opus\neffort: max\n---\nMío.\n");
  await setModelProfile({ project: root, profile: "economico" });
  const synced = await syncAgentIntegration({ project: root, apply: true });
  assert.match(await nativeOf("auditor"), /^model: sonnet\neffort: medium$/m);
  assert.match(await nativeOf("ui-ux"), /^model: sonnet\neffort: high$/m);
  assert.equal(await nativeOf("debugger"), "---\nname: nilo-debugger\nmodel: opus\neffort: max\n---\nMío.\n");
  assert.ok(synced.native_profiles.preserved.includes(".claude/agents/nilo-debugger.md"));
  const local = JSON.parse(await readFile(join(root, ".claude", "settings.local.json"), "utf8"));
  assert.deepEqual([local.model, local.effortLevel], ["sonnet", "high"], "la sesión principal sigue al orchestrator del perfil");
  assert.equal(synced.session.profile, "economico");

  await addAuthorizedWorkItem({ project: root, id: "PERFIL-1", goal: "Trabajar con el perfil del proyecto", risk: "medium",
    readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["ok"], tests: ["node --version"] });
  const session = await startAgentSession({ project: root, provider: "claude" });
  assert.deepEqual([session.role_profile.model, session.role_profile.profile], ["sonnet", "economico"]);
  await declareSubagentCapability({ project: root, sessionId: session.session_id, state: "reported_available", runtime: "claude-code", evidence: ["Superficie simulada en la prueba"] });
  const delegation = await createDelegation({ project: root, sessionId: session.session_id, id: "PERFIL-1", role: "developer", agentId: "dev-perfil",
    mode: "sequential", objective: "Trabajar la unit con el perfil del proyecto." });
  assert.deepEqual([delegation.role_profile.profile, delegation.model, delegation.effort], ["economico", "sonnet", "medium"]);
  assert.equal(delegation.launch.arguments.model, undefined, "el perfil nativo regenerado ya dice lo mismo");
});

test("en Codex interactivo Nilo recomienda el modelo del perfil y dice el que observó si difiere; no escribe model en .codex/config.toml (P2)", async (t) => {
  const { recordUsage } = await import("#runtime/usage-ledger");
  const { syncAgentIntegration } = await import("#agents/hooks");
  const root = await project(t);
  assert.deepEqual((await showModelProfile({ project: root })).codex_session, { recommended: { model: "gpt-6.2-sol", effort: "high" }, observed: null });
  await recordUsage(root, { source: "session", provider: "codex", role: "orchestrator", session_id: "codex-1", model: "gpt-5.6-sol", input_tokens: 10, output_tokens: 1 });
  const advice = (await showModelProfile({ project: root })).codex_session;
  assert.equal(advice.diverges, true);
  assert.match(advice.why, /corrió gpt-5.6-sol y el perfil recomienda gpt-6.2-sol/);
  await syncAgentIntegration({ project: root, apply: true });
  const codexConfig = await readFile(join(root, ".codex", "config.toml"), "utf8").catch(() => "");
  assert.doesNotMatch(codexConfig, /^model\s*=/m);
});

test("ROLES.md refleja el perfil efectivo, los ajustes y la bajada en instalación, profile:set y upgrade (RL2)", async (t) => {
  const root = await project(t);
  const documentPath = join(root, ".Nilo", "ROLES.md");
  const check = async () => {
    const text = await readFile(documentPath, "utf8");
    const doctor = await roleMatrixDoctor(root);
    assert.ok(text.includes(`Perfil del proyecto: \`${doctor.model_profile}\``));
    for (const [role, providers] of Object.entries(doctor.model_matrix)) {
      for (const [provider, entry] of Object.entries(providers)) {
        assert.ok(text.includes(`| ${role} | ${provider} | ${entry.family ?? entry.model} | ${entry.thinking} |`), `${role}/${provider}`);
      }
    }
    const shown = await showModelProfile({ project: root });
    for (const [provider, roles] of Object.entries(shown.by_risk)) {
      for (const [role, tiers] of Object.entries(roles)) for (const [tier, { model, effort, family }] of Object.entries(tiers)) {
        assert.ok(text.includes(`| ${role} | ${provider} | ${tier} | ${family ?? model} | ${effort} |`), `${role}/${provider}/${tier}`);
        const matrix = doctor.by_risk[role][tier][provider];
        assert.deepEqual([matrix.model, matrix.thinking], [model, effort]);
        if (tier === "low") assert.deepEqual([doctor.lowered_by_risk[role][provider], shown.lowered_by_risk[provider][role].model], [matrix, model]);
      }
    }
    return text;
  };
  await check();
  for (const profile of MODEL_PROFILES) {
    await setModelProfile({ project: root, profile });
    await check();
    // Instalar sobre una configuración existente también usa su selección.
    const plan = await buildInstallPlan({ project: root });
    assert.equal(plan.actions.find((entry) => entry.relativePath === ".Nilo/ROLES.md").content, await check());
  }
  await setModelProfile({ project: root, profile: "economico", role: "ui-ux", effort: "max" });
  await check();
  assert.equal((await roleMatrixDoctor(root)).lowered_by_risk["ui-ux"], undefined, "sin bajada efectiva no se publica una ficticia");
  const expected = await check();
  await writeFile(documentPath, "Tabla antigua: ui-ux usa Opus high.\n");
  const preview = await applyUpgrade({ project: root });
  assert.ok(preview.actions.some((entry) => entry.path === ".Nilo/ROLES.md" && entry.action === "update"));
  await applyUpgrade({ project: root, apply: true });
  assert.equal(await check(), expected);
  assert.equal((await applyUpgrade({ project: root })).actions.find((entry) => entry.path === ".Nilo/ROLES.md").action, "noop");
});
