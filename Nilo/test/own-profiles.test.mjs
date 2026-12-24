import test from "node:test";
import assert from "node:assert/strict";
import "./support/codex-home.mjs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { applyUpgrade } from "#install/migrations";
import { exists } from "#core/paths";
import { readJson } from "#core/json";
import { RISK_LEVELS } from "#work/unit-definition";
import { DELEGATE_ROLE_IDS, PROVIDER_IDS, chosenExecutor, providerRoleProfile } from "#agents/roles";
import { createModelProfile, deleteModelProfile, modelNotices, modelProfileProblems, projectRoleProfile, setModelProfile, showModelProfile } from "#agents/model-profile";
import { machineProfilePath } from "#agents/profile-store";
import { nativeProfilesPlan, syncNativeProfiles } from "#agents/native-profiles";
import { roleMatrixDoctor } from "#agents/agents";
import { roleExecutor } from "#agents/role-executor";
import { accountEnvironmentPath, machinePaths } from "#autonomy/machine";
import { validateProject } from "#validation/validate";

/** PF1 (1.7.3): perfiles propios, con un valor por riesgo, para todos los proyectos o para uno. */
async function setup(t, count = 1) {
  const parent = await mkdtemp(join(tmpdir(), "nilo mis perfiles "));
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 5 }));
  const previous = process.env.NILO_HOME;
  process.env.NILO_HOME = join(parent, "nilo-home");
  t.after(() => { if (previous === undefined) delete process.env.NILO_HOME; else process.env.NILO_HOME = previous; });
  const roots = [];
  for (let index = 0; index < count; index += 1) {
    const root = join(parent, `proyecto ${index}`);
    await mkdir(root);
    await applyInstallPlan(await buildInstallPlan({ project: root, name: "Perfiles" }));
    roots.push(root);
  }
  return roots;
}
const launched = async (root, role, risk, provider = "claude") => { const { model, thinking } = await projectRoleProfile(root, provider, role, { risk }); return [model, thinking]; };
const runtimeOf = async (root) => (await readJson(join(root, ".Nilo", "config.json"))).agent_runtime;

test("adaptativo es economico, equilibrado y maxima-calidad según el riesgo de la tarea, rol por rol", () => {
  const values = ({ model, thinking }) => [model, thinking];
  const like = { docs: "economico", low: "economico", medium: "equilibrado", high: "maxima-calidad", critical: "maxima-calidad", l5: "maxima-calidad" };
  assert.deepEqual(Object.keys(like), [...RISK_LEVELS], "todo riesgo tiene su tramo");
  for (const provider of PROVIDER_IDS) for (const role of DELEGATE_ROLE_IDS) {
    for (const risk of RISK_LEVELS) assert.deepEqual(values(providerRoleProfile(provider, role, { profile: "adaptativo", risk })), values(providerRoleProfile(provider, role, { profile: like[risk], risk })), `${provider}/${role}/${risk}`);
    assert.deepEqual(values(providerRoleProfile(provider, role, { profile: "adaptativo" })), values(providerRoleProfile(provider, role, { profile: "equilibrado" })), "sin riesgo, equilibrado");
  }
  assert.equal(providerRoleProfile("claude", "developer", { profile: "adaptativo", risk: "high" }).risk_tier, "high");
  assert.equal(providerRoleProfile("claude", "developer", { profile: "adaptativo", risk: "high" }).lowered_by_risk, undefined, "subir no es bajar");
  assert.deepEqual(values(providerRoleProfile("claude", "orchestrator", { profile: "adaptativo", risk: "high" })), values(providerRoleProfile("claude", "orchestrator", {})), "la sesión no tiene riesgo");
});

test("un perfil propio se crea, se usa en dos proyectos, se cambia una vez para los dos y se borra", async (t) => {
  const [one, two] = await setup(t, 2);
  assert.equal((await createModelProfile({ project: one, name: "mi-perfil", from: "economico" })).where, "machine");
  // Una cuenta elegida existe en la máquina (CU4, 1.7.4).
  await mkdir(machinePaths().accounts, { recursive: true });
  await writeFile(accountEnvironmentPath("claude:trabajo"), "CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-prueba\n");
  await setModelProfile({ project: one, name: "mi-perfil", role: "developer", risk: "high", model: "opus", effort: "high", executor: "claude:trabajo" });
  assert.deepEqual((await readJson(machineProfilePath("mi-perfil"))).roles, { developer: { risk: { high: { model: "opus", effort: "high", executor: "claude:trabajo" } } } }, "guarda sólo lo que cambia");
  assert.equal((await showModelProfile({ project: one })).profile, "equilibrado", "crearlo no lo elige");
  for (const root of [one, two]) {
    const shown = await setModelProfile({ project: root, profile: "mi-perfil" });
    assert.deepEqual([shown.profile, shown.profile_base, shown.by_risk.claude.developer.high.model, shown.executors.developer.by_risk], ["mi-perfil", "economico", "opus", { high: "claude:trabajo" }]);
    assert.deepEqual([await launched(root, "developer", "low"), await launched(root, "developer", "high"), await launched(root, "developer", "l5"), await launched(root, "developer", null)],
      [["sonnet", "medium"], ["opus", "high"], ["opus", "high"], ["sonnet", "medium"]]);
    assert.deepEqual((await validateProject(root)).errors, []);
    const doctor = await roleMatrixDoctor(root);
    assert.deepEqual([doctor.model_profile, doctor.by_risk.developer.high.claude.model, doctor.errors], ["mi-perfil", "opus", []]);
    assert.match(await readFile(join(root, ".Nilo", "ROLES.md"), "utf8"), /`mi-perfil` \(parte de `economico`\)[\s\S]*\| developer \| claude \| high \| opus \| high \|[\s\S]*developer \(riesgo high\) \| claude:trabajo/);
  }
  // El perfil nativo no conoce la tarea: lleva el valor de siempre, y cambiarlo lo desfasa en los dos.
  await syncNativeProfiles(two, { apply: true });
  await setModelProfile({ project: one, name: "mi-perfil", role: "auditor", model: "opus" });
  assert.deepEqual((await nativeProfilesPlan(two)).write.map((entry) => [entry.role, entry.model]), [["auditor", "opus"]]);
  // El ajuste del proyecto gana al perfil, y el de un riesgo sólo vale para él.
  await setModelProfile({ project: two, role: "auditor", risk: "low", model: "haiku" });
  assert.deepEqual([(await launched(two, "auditor", "docs"))[0], (await launched(two, "auditor", "high"))[0], (await launched(one, "auditor", "low"))[0]], ["haiku", "opus", "opus"]);
  await setModelProfile({ project: two, role: "auditor", risk: "low", clear: true });
  assert.equal((await runtimeOf(two)).roles, undefined);
  await assert.rejects(deleteModelProfile({ project: one, name: "mi-perfil" }), /PROFILE-IN-USE.*--profile economico/);
  await setModelProfile({ project: one, profile: "adaptativo" });
  assert.equal((await runtimeOf(one)).profile_base, undefined, "la base sólo acompaña a uno propio");
  assert.match((await deleteModelProfile({ project: one, name: "mi-perfil" })).note, /sigue con economico/);
  assert.equal(await exists(machineProfilePath("mi-perfil")), false);
  // Donde falte, rige su base y se dice: es lo mismo que le pasa a otra persona del repositorio.
  assert.deepEqual([await launched(two, "developer", "high"), (await validateProject(two)).errors], [["sonnet", "medium"], []]);
  const [notice] = await modelNotices(two);
  assert.deepEqual([notice.kind, notice.command], ["profile-missing", "nilo profile:create --name mi-perfil --from economico"]);
});

test("con --local vive en el proyecto, gana al de la máquina y upgrade lo conserva", async (t) => {
  const [root] = await setup(t);
  await createModelProfile({ project: root, name: "equipo" });
  await setModelProfile({ project: root, name: "equipo", role: "explorer", model: "haiku" });
  // Partir de uno propio copia sus cambios: la base sigue siendo de Nilo.
  const copy = await createModelProfile({ project: root, name: "equipo-2", from: "equipo", local: true });
  assert.deepEqual([copy.base, copy.roles, copy.where], ["equilibrado", { explorer: { model: "haiku" } }, "project"]);
  await setModelProfile({ project: root, profile: "equipo-2" });
  assert.deepEqual([(await launched(root, "explorer", "low"))[0], (await runtimeOf(root)).profile_base], ["haiku", undefined]);
  const before = await runtimeOf(root);
  await applyUpgrade({ project: root, apply: true });
  assert.deepEqual(await runtimeOf(root), before);
  assert.deepEqual((await validateProject(root)).errors, []);
  assert.deepEqual((await showModelProfile({ project: root })).own_profiles.map((entry) => [entry.name, entry.where]), [["equipo", "machine"], ["equipo-2", "project"]]);
});

test("quién ejecuta puede depender del riesgo, en el ajuste y en el perfil", async (t) => {
  const [root] = await setup(t);
  await setModelProfile({ project: root, role: "developer", executor: "principal" });
  await setModelProfile({ project: root, role: "developer", risk: "high", executor: "codex" });
  const run = async (risk) => { const { surface, candidates } = await roleExecutor(root, { role: "developer", principal: "claude", risk }); return [surface, (candidates ?? []).map((entry) => entry.provider)]; };
  assert.deepEqual([await run("low"), await run("critical")], [["subagent", []], ["subagent", ["codex"]]], "con riesgo alto lo intenta en codex, que aquí no está observado");
  const profile = { name: "x", base: "equilibrado", roles: { developer: { executor: "claude", risk: { low: { executor: "codex" } } } } };
  assert.deepEqual([null, "low", "high"].map((risk) => chosenExecutor("developer", { profile, risk }).executor), ["claude", "codex", "claude"]);
  assert.deepEqual(chosenExecutor("developer", { profile, risk: "low", overrides: { developer: { executor: "other" } } }), { executor: "other", source: "owner" }, "el ajuste del proyecto gana entero al perfil");
});

test("lo que no vale se rechaza diciendo por qué, sin escribir nada", async (t) => {
  const [root] = await setup(t);
  const before = await runtimeOf(root);
  for (const [input, expected] of [[{ profile: "no-existe" }, /no-existe no existe: créalo con nilo profile:create/], [{ risk: "low" }, /PROFILE-SET-RISK/], [{ role: "developer", risk: "extremo", model: "opus" }, /es uno de low, medium, high/],
    [{ role: "orchestrator", risk: "low", model: "sonnet" }, /la sesión principal no tiene un riesgo/], [{ name: "economico", role: "developer", model: "opus" }, /es de Nilo y no cambia/], [{ name: "x", profile: "economico" }, /PROFILE-SET-NAME/]]) {
    await assert.rejects(setModelProfile({ project: root, ...input }), expected, JSON.stringify(input));
  }
  await assert.rejects(createModelProfile({ project: root, name: "../fuera" }), /no sirve de nombre/);
  await assert.rejects(createModelProfile({ project: root, name: "adaptativo" }), /no sirve de nombre/);
  await assert.rejects(createModelProfile({ project: root, name: "bien", from: "nada" }), /PROFILE-UNKNOWN/);
  await createModelProfile({ project: root, name: "bien" });
  await assert.rejects(createModelProfile({ project: root, name: "bien" }), /PROFILE-EXISTS/);
  await assert.rejects(setModelProfile({ project: root, name: "bien", role: "developer", risk: "low", model: "gpt-4" }), /roles\.developer\.risk\.low\.model/);
  assert.deepEqual(await runtimeOf(root), before);
  assert.match(modelProfileProblems({ profile: "suyo" }).join(), /profile es uno de/);
  assert.deepEqual(modelProfileProblems({ profile: "suyo", profile_base: "economico" }), [], "el de otra máquina vale si se sabe su base");
  assert.match(modelProfileProblems({ profiles: { malo: { base: "nada", roles: { developer: { risk: { low: { sabor: 1 } } } } } } }).join(), /profiles\.malo: base es uno de.*risk\.low\.sabor/s);
});
