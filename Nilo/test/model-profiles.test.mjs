import test from "node:test";
import assert from "node:assert/strict";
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
    "ui-ux": ["opus", "high"], auditor: ["opus", "medium"], hack: ["opus", "max"] }, codex: ["gpt-6.2-astra", "xhigh"] },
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
  assert.deepEqual(MODEL_PROFILES, ["economico", "equilibrado", "maxima-calidad"]);
  for (const profile of MODEL_PROFILES) {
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
  assert.match(modelProfileProblems({ roles: { developer: { model: "gpt-4" } } }).join(), /no es un modelo admitido \(opus, sonnet, haiku, gpt-6.2-astra/);
  assert.match(modelProfileProblems({ roles: { developer: { effort: "extremo" } } }).join(), /no es un esfuerzo admitido \(low, medium, high, max, xhigh\)/);
  assert.match(modelProfileProblems({ roles: { fantasma: {} } }).join(), /roles.fantasma: no es un rol/);
  assert.match(modelProfileProblems({ roles: { developer: { model: "opus", temperatura: 1 } } }).join(), /sólo model y effort/);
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
  assert.equal(first.config.agent_runtime.max_parallel_opus, 2, "lo que el propietario eligió no se pierde en upgrade");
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
