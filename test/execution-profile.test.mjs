import test from "node:test";
import { adoptWorkStore } from "#work/store-journal";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { createDelegation, startAgentSession, declareSubagentCapability } from "#agents/agents";
import { completeDelegation, confirmDelegationLaunch } from "#agents/delegation-store";
import { providerRoleProfile } from "#agents/roles";
import { getWorkItem, listWorkItems } from "#work/work-items";
import { speakTo } from "#core/texts";
import { assertExecutionProfile, deriveExecutionProfile, describeReasons, isTestPath, moduleOf, resolveExecutionRoute } from "#work/execution-profile";
import { writeDecision } from "#work/reservations";
import { buildRunTrace, routingAggregates } from "#execution/routing-trace";
import { addAuthorizedWorkItem, FIXTURE_EXECUTION_PROFILE, updateAuthorizedUnit, updateAuthorizedWorkItem } from "./support/planning.mjs";
import { initRepository } from "./support/git-repo.mjs";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "nilo-execution-profile-"));
  initRepository(root);
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Execution profile" }));
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

const codeUnit = (id, scope = {}) => ({
  id, title: "Anadir el helper de rutas",
  objective: { outcome: "El helper normaliza las rutas del proyecto", non_goals: ["Tocar el CLI"] },
  scope: { read_paths: ["src/**"], write_paths: ["src/helpers/paths.mjs"], forbidden_paths: [], max_files_changed: 2, ...scope },
  contract: { inputs: ["Una ruta"], outputs: ["Una funcion normalizar"], invariants: ["No cambia la firma publica"], edge_cases: ["Ruta vacia"] },
  implementation_guidance: { required: ["Reutilizar scopedRelativePath"], forbidden: ["Anadir dependencias"], references: ["src/paths.mjs"] },
  acceptance: { checks: ["La suite del helper termina en verde"], test_command: "node --test test/helper.test.mjs" },
});

const unitInput = (root, id, { scope, executionProfile, risk = "medium" } = {}) => ({
  project: root, id, goal: "Desarrollar una unit de codigo acotada para el perfil", kind: "code", risk,
  codeUnit: codeUnit(id, scope), readSet: ["src/**"], writeSet: scope?.write_paths ?? ["src/helpers/paths.mjs"],
  acceptance: ["La suite del helper termina en verde"], tests: ["node --test test/helper.test.mjs"], assignedRole: "developer",
  ...(executionProfile === undefined ? {} : { executionProfile }),
});

async function delegateDeveloper(root, id, provider = "claude") {
  const session = await startAgentSession({ project: root, provider, sessionId: `s-${provider}-${id.toLowerCase()}`, workItemId: id });
  await declareSubagentCapability({ project: root, sessionId: session.session_id, state: "reported_available", runtime: provider === "claude" ? "claude-code" : "collaboration", evidence: ["Superficie simulada en la prueba"] });
  return createDelegation({ project: root, sessionId: session.session_id, id, role: "developer", agentId: `dev-${id}`, mode: "sequential",
    objective: "Implementar la unit segun su perfil de ejecucion." });
}

const derive = (scope = {}, semantic = {}) => deriveExecutionProfile(codeUnit("PROFILE-UNIT", scope), { ...FIXTURE_EXECUTION_PROFILE, ...semantic });

test("una unit rutinaria deriva execution y nombra las senales que lo justifican", () => {
  const profile = derive();
  assert.equal(profile.route, "execution");
  assert.equal(profile.reasons.length, 4);
  assert.match(profile.reasons.join("\n"), /bounded-scope/);
  assert.match(profile.reasons.join("\n"), /deterministic-acceptance/);
  // Lo observable sale del code_unit, no de quien planifica.
  assert.deepEqual(profile.scope, { max_files_changed: 2, modules: ["src/helpers"], test_modules: [], heavy_files: [] });
  assert.deepEqual(profile.acceptance, { deterministic: true, commands: ["node --test test/helper.test.mjs"] });
});

test("cada senal ausente o de mayor complejidad sube a control y queda nombrada", () => {
  const casos = [
    [{ max_files_changed: 4 }, {}, /scope-wide/],
    [{ write_paths: ["src/helpers/**", "src/agents/**"] }, {}, /multi-module/],
    [{}, { deterministic: false }, /acceptance-not-deterministic/],
    [{}, { ambiguity: "medium" }, /ambiguity-medium/],
    [{}, { ambiguity: "high" }, /ambiguity-high/],
    [{}, { architecture_dependency: true }, /architecture-dependency/],
  ];
  for (const [scope, semantic, expected] of casos) {
    const profile = derive(scope, semantic);
    assert.equal(profile.route, "control", String(expected));
    assert.match(profile.reasons.join("\n"), expected);
  }
  // Varias senales se acumulan: la salida no se queda con la primera.
  const varias = derive({ max_files_changed: 9 }, { ambiguity: "high", architecture_dependency: true });
  assert.equal(varias.reasons.length, 3);
});

test("el perfil rechaza una declaracion incompleta o contradictoria en vez de completarla", () => {
  const unit = codeUnit("PROFILE-UNIT");
  assert.throws(() => deriveExecutionProfile(unit, undefined), /EXECUTION-PROFILE-REQUIRED/);
  for (const key of ["deterministic", "ambiguity", "architecture_dependency", "justification"]) {
    const incompleto = { ...FIXTURE_EXECUTION_PROFILE };
    delete incompleto[key];
    assert.throws(() => deriveExecutionProfile(unit, incompleto), new RegExp(`EXECUTION-PROFILE-INCOMPLETE: falta ${key}`));
  }
  assert.throws(() => deriveExecutionProfile(unit, { ...FIXTURE_EXECUTION_PROFILE, ambiguity: "baja" }), /ambiguity debe ser/);
  assert.throws(() => deriveExecutionProfile(unit, { ...FIXTURE_EXECUTION_PROFILE, deterministic: "quizas" }), /deterministic debe ser true o false/);
  assert.throws(() => deriveExecutionProfile(unit, { ...FIXTURE_EXECUTION_PROFILE, justification: "corta" }), /justification/);
  assert.throws(() => deriveExecutionProfile(unit, { ...FIXTURE_EXECUTION_PROFILE, route: "execution" }), /claves desconocidas: route/);
  // Los valores llegan como texto desde el CLI.
  assert.equal(derive({}, { deterministic: "true", architecture_dependency: "false" }).route, "execution");
});

test("el modulo es el prefijo estatico sin el fichero final", () => {
  assert.equal(moduleOf("src/work/a.mjs"), "src/work");
  assert.equal(moduleOf("src/work/**"), "src/work");
  assert.equal(moduleOf("src/agents/deep/nested.mjs"), "src/agents");
  assert.equal(moduleOf("package.json"), ".");
  assert.equal(moduleOf("**"), ".");
});

test("un perfil editado a mano deja de coincidir con lo que el arnes deriva", () => {
  const unit = codeUnit("PROFILE-UNIT");
  const profile = derive();
  assert.doesNotThrow(() => assertExecutionProfile(profile, unit));
  assert.throws(() => assertExecutionProfile({ ...profile, route: "execution", ambiguity: "high" }, unit), /EXECUTION-PROFILE-STALE/);
  assert.throws(() => assertExecutionProfile({ ...profile, scope: { ...profile.scope, max_files_changed: 1 } }, unit), /EXECUTION-PROFILE-STALE/);
  assert.throws(() => assertExecutionProfile({ ...profile, reasons: ["todo bien"] }, unit), /EXECUTION-PROFILE-STALE/);
});

// LG1 (1.8.1): el motivo es un dato y su frase sólo se enseña.
const speaking = (language, run) => {
  const before = process.env.NILO_AGENT_LANG;
  process.env.NILO_AGENT_LANG = language; speakTo("agent");
  try { return run(); } finally {
    if (before === undefined) delete process.env.NILO_AGENT_LANG; else process.env.NILO_AGENT_LANG = before;
    speakTo(null);
  }
};
const LANGUAGES = ["es", "en"];

test("un perfil se lee en cualquier idioma, lo haya guardado quien lo haya guardado, con cada motivo posible", () => {
  const seen = new Set();
  for (const [scope, semantic, heavyFiles] of [
    [{}, {}], [{ max_files_changed: 9 }, {}], [{ write_paths: ["src/helpers/**", "src/agents/**"] }, {}], [{}, { deterministic: false }],
    [{}, { ambiguity: "medium" }], [{}, { ambiguity: "high", architecture_dependency: true }],
    [{}, {}, [{ path: "src/a.mjs", lines: 900 }, { path: "src/b.mjs", lines: 1300 }]],
  ]) {
    const unit = codeUnit("PROFILE-UNIT", scope);
    const written = (language) => speaking(language, () => deriveExecutionProfile(unit, { ...FIXTURE_EXECUTION_PROFILE, ...semantic }, { heavyFiles }));
    assert.deepEqual(written("es"), written("en"), "lo guardado no depende del idioma");
    const profile = written("en");
    for (const code of profile.reasons) { assert.match(code, /^[a-z-]+$/); seen.add(code); }
    for (const reader of LANGUAGES) {
      speaking(reader, () => assertExecutionProfile(profile, unit));
      // Hasta 1.8.0 se guardaba la frase, en el idioma de quien planificó.
      for (const writer of LANGUAGES) speaking(reader, () => assertExecutionProfile({ ...profile, reasons: speaking(writer, () => describeReasons(profile)) }, unit));
    }
    assert.notDeepEqual(speaking("es", () => describeReasons(profile)), speaking("en", () => describeReasons(profile)));
  }
  assert.equal(seen.size, 11, [...seen].join(", "));
});

test("lo que guardaron 1.7.5 en español y 1.8.0 en inglés se lee tal cual, y un cambio a mano se rechaza y nombra su unit", () => {
  const unit = codeUnit("PROFILE-UNIT");
  const routine = derive();
  const stored = [
    ["bounded-scope: escritura acotada a un módulo y pocos archivos", "deterministic-acceptance: la aceptación se decide ejecutando un comando", "explicit-spec: ambigüedad baja", "no-architecture-dependency: no depende de una decisión de arquitectura"],
    ["bounded-scope: writing limited to one module and few files", "deterministic-acceptance: acceptance is decided by running a command", "explicit-spec: low ambiguity", "no-architecture-dependency: does not depend on an architecture decision"],
  ];
  for (const reader of LANGUAGES) for (const reasons of stored) {
    speaking(reader, () => assertExecutionProfile({ ...routine, reasons }, unit));
    for (const change of [{ route: "control" }, { reasons: reasons.slice(1) }, { reasons: ["ambiguity-high: x", ...reasons] }, { reasons: reasons.join() }]) {
      assert.throws(() => speaking(reader, () => assertExecutionProfile({ ...routine, reasons, ...change }, unit, "UNIT-7")), /EXECUTION-PROFILE-STALE.* UNIT-7 /);
    }
  }
});

test("una cola con units planificadas en los dos idiomas se lee entera", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  for (const id of ["UNIT-ES", "UNIT-EN"]) await addAuthorizedWorkItem(unitInput(data.root, id));
  for (const [id, language] of [["UNIT-ES", "es"], ["UNIT-EN", "en"]]) {
    const { path, item } = await getWorkItem(data.root, id);
    await writeFile(path, JSON.stringify({ ...item, execution_profile: { ...item.execution_profile, reasons: speaking(language, () => describeReasons(item.execution_profile)) } }), "utf8");
  }
  await adoptWorkStore(data.root);
  assert.deepEqual((await listWorkItems(data.root)).map((item) => item.id).sort(), ["UNIT-EN", "UNIT-ES"]);
});

// M1 (20.0.0): la ruta dice cuánto control pide la unit, no el modelo; el developer trabaja siempre en Sonnet medium.
test("la ruta no cambia el modelo: el developer está en Sonnet medium con cualquier ruta, riesgo o entregable", () => {
  for (const provider of ["claude", "codex"]) {
    const perfil = providerRoleProfile(provider, "developer");
    // En Codex el perfil es el modelo de toda la sesión (22.5.0).
    assert.deepEqual([perfil.model, perfil.thinking, perfil.reasoning_tier], provider === "claude" ? ["sonnet", "medium", "basic"] : ["gpt-6.2-sol", "high", "standard"]);
    assert.equal(perfil.tier_reason, undefined);
  }
  assert.deepEqual(pickModel(providerRoleProfile("claude", "debugger")), ["opus", "high"]);
});

const pickModel = (profile) => [profile.model, profile.thinking];

test("work:add exige el perfil de una unit de codigo, lo deriva y lo persiste", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await assert.rejects(() => addAuthorizedWorkItem(unitInput(data.root, "PROFILE-MISSING", { executionProfile: null })), /EXECUTION-PROFILE-REQUIRED/);
  await assert.rejects(() => addAuthorizedWorkItem(unitInput(data.root, "PROFILE-PARTIAL", { executionProfile: { ambiguity: "low" } })), /EXECUTION-PROFILE-INCOMPLETE/);
  await assert.rejects(() => getWorkItem(data.root, "PROFILE-MISSING"), /inexistente/, "un rechazo no deja la unit a medias");

  const created = await addAuthorizedWorkItem(unitInput(data.root, "PROFILE-OK"));
  assert.equal(created.execution_profile.route, "execution");
  assert.deepEqual(created.execution_profile.scope, { max_files_changed: 2, modules: ["src/helpers"], test_modules: [], heavy_files: [] });
  assert.equal((await getWorkItem(data.root, "PROFILE-OK")).item.execution_profile.route, "execution");

  // Una unit que no es de codigo no tiene perfil que declarar.
  await assert.rejects(() => addAuthorizedWorkItem({ project: data.root, id: "PROFILE-GENERAL", goal: "Documentar el flujo sin tocar producto", kind: "general",
    risk: "docs", writeSet: ["docs/flujo.md"], executionProfile: FIXTURE_EXECUTION_PROFILE }), /EXECUTION-PROFILE-KIND-MISMATCH/);
});

test("un perfil alterado en disco no se lee: la ruta no se escribe a mano", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await addAuthorizedWorkItem(unitInput(data.root, "PROFILE-TAMPER", { executionProfile: { ...FIXTURE_EXECUTION_PROFILE, ambiguity: "high" } }));
  const { path, item } = await getWorkItem(data.root, "PROFILE-TAMPER");
  assert.equal(item.execution_profile.route, "control");
  await writeFile(path, JSON.stringify({ ...item, execution_profile: { ...item.execution_profile, route: "execution" } }), "utf8");
  await assert.rejects(() => getWorkItem(data.root, "PROFILE-TAMPER"), /EXECUTION-PROFILE-STALE/);
});

test("la delegacion de una unit rutinaria va en Sonnet medium y deja su ruta con sus motivos", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await addAuthorizedWorkItem(unitInput(data.root, "ROUTINE-UNIT"));
  const delegation = await delegateDeveloper(data.root, "ROUTINE-UNIT");
  assert.deepEqual([delegation.model, delegation.effort], ["sonnet", "medium"]);
  assert.equal(delegation.routing.route, "execution");
  assert.equal(delegation.routing.source, "declared");
  assert.equal(delegation.routing.reasoning_tier, "basic");
  assert.match(delegation.routing.reasons.join("\n"), /deterministic-acceptance/);
  assert.equal(delegation.routing.tier_reason, undefined, "el tier es del rol: no hay motivo por unit");
});

test("una unit con aceptacion no determinista, ambiguedad, arquitectura o alcance excesivo va por control, en el mismo modelo del developer", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const casos = {
    "CTRL-NODET": { executionProfile: { ...FIXTURE_EXECUTION_PROFILE, deterministic: false }, expected: /acceptance-not-deterministic/ },
    "CTRL-AMBIG": { executionProfile: { ...FIXTURE_EXECUTION_PROFILE, ambiguity: "medium" }, expected: /ambiguity-medium/ },
    "CTRL-ARCH": { executionProfile: { ...FIXTURE_EXECUTION_PROFILE, architecture_dependency: true }, expected: /architecture-dependency/ },
    "CTRL-WIDE": { scope: { write_paths: ["src/helpers/**"], max_files_changed: 8 }, expected: /scope-wide/ },
  };
  for (const [id, { expected, ...input }] of Object.entries(casos)) {
    await addAuthorizedWorkItem(unitInput(data.root, id, input));
    const delegation = await delegateDeveloper(data.root, id);
    assert.deepEqual([delegation.model, delegation.effort], ["sonnet", "medium"], id);
    assert.equal(delegation.routing.route, "control", id);
    assert.equal(delegation.routing.tier_reason, undefined, id);
    assert.match(delegation.routing.reasons.join("\n"), expected, id);
  }
});

test("una unit de codigo anterior al perfil se enruta a control hasta que un planner lo declare", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await addAuthorizedWorkItem(unitInput(data.root, "LEGACY-UNIT"));
  const { path, item } = await getWorkItem(data.root, "LEGACY-UNIT");
  const legacy = { ...item };
  delete legacy.execution_profile;
  await writeFile(path, JSON.stringify(legacy), "utf8");
  // La unit la escribió una versión anterior: el diario lo adopta, como `upgrade` con el almacén que encuentra (I1, 10.0.0).
  await adoptWorkStore(data.root);

  // Sigue siendo legible, no se migra en silencio y su ruta es la mas conservadora.
  const read = (await getWorkItem(data.root, "LEGACY-UNIT")).item;
  assert.equal(read.execution_profile, undefined);
  assert.deepEqual(resolveExecutionRoute(read), { route: "control", source: "legacy-conservative",
    reasons: ["legacy-unit-without-profile: ningún planner declaró su perfil"] });
  const before = await delegateDeveloper(data.root, "LEGACY-UNIT");
  assert.equal(before.model, "sonnet", "el modelo es del rol (M1, 20.0.0): la ruta conservadora no lo sube");
  assert.equal(before.routing.source, "legacy-conservative");
  await completeDelegation({ project: data.root, delegationId: before.delegation_id, outcome: "BLOCKED", evidence: ["El host simulado no lanzó la delegación"] });

  await updateAuthorizedUnit({ project: data.root, id: "LEGACY-UNIT", spec: { execution_profile: FIXTURE_EXECUTION_PROFILE }, reason: "El planner declara el perfil de una unit anterior" });
  const after = await delegateDeveloper(data.root, "LEGACY-UNIT", "codex");
  assert.equal(after.model, null);
  assert.equal(after.routing.source, "declared");
});

test("una unit que no es de codigo conserva el tier de su rol y no lleva routing", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await addAuthorizedWorkItem({ project: data.root, id: "DOCS-UNIT", goal: "Documentar el flujo sin tocar producto", kind: "general", risk: "docs",
    writeSet: ["docs/flujo.md"], acceptance: ["El texto existe"], tests: ["node --version"] });
  const delegation = await delegateDeveloper(data.root, "DOCS-UNIT");
  assert.equal(delegation.model, "sonnet");
  assert.equal(delegation.routing, undefined);
});

test("cambiar el contrato de una unit con perfil re-deriva lo observable", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await addAuthorizedWorkItem(unitInput(data.root, "REDERIVE-UNIT"));
  await updateAuthorizedWorkItem(data.root, "REDERIVE-UNIT", { code_unit: codeUnit("REDERIVE-UNIT", { max_files_changed: 9 }) });
  const { item } = await getWorkItem(data.root, "REDERIVE-UNIT");
  assert.equal(item.execution_profile.scope.max_files_changed, 9);
  assert.equal(item.execution_profile.route, "control");
});

test("el arnes rechaza una unit sin ubicacion, con dependencia ausente o sin perfil, y no escribe vistas derivadas", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  // (a) sin los cuatro niveles.
  await assert.rejects(() => addAuthorizedWorkItem({ ...unitInput(data.root, "REJECT-PLACE"), placed: false }), /UNIT-PLACEMENT-REQUIRED/);
  await assert.rejects(() => addAuthorizedWorkItem({ ...unitInput(data.root, "REJECT-PLACE"), initiativeId: "fixture", phase: "P-000" }), /UNIT-PLACEMENT-INCOMPLETE/);
  // (b) dependencia inexistente.
  await assert.rejects(() => addAuthorizedWorkItem({ ...unitInput(data.root, "REJECT-DEP"), dependsOn: ["NO-EXISTE"] }), /inexistente/);
  // (c) perfil sin senal requerida.
  await assert.rejects(() => addAuthorizedWorkItem(unitInput(data.root, "REJECT-PROFILE", { executionProfile: { deterministic: true, ambiguity: "low" } })), /EXECUTION-PROFILE-INCOMPLETE/);
  for (const id of ["REJECT-PLACE", "REJECT-DEP", "REJECT-PROFILE"]) await assert.rejects(() => getWorkItem(data.root, id), /inexistente/);
  // (d) una escritura directa de una vista derivada no se autoriza: se deniega con la vía que cambia el plan.
  for (const path of [".Nilo/work/index.json", ".Nilo/work/snapshot.json"]) {
    const verdict = await writeDecision(data.root, path);
    assert.equal(verdict.decision, "deny", path);
    assert.match(verdict.reason, /vista derivada.*nilo work:add/);
  }
  // El árbol tampoco se edita a mano (I2, 10.0.0): cambia con sus comandos y el gate lo dice.
  const tree = await writeDecision(data.root, ".Nilo/work/queue/fixture/initiative.json");
  assert.equal(tree.decision, "deny");
  assert.match(tree.reason, /almacén de trabajo.*nilo work:add, nilo work:update, nilo work:remove o nilo work:plan:write.*\.Nilo\/runtime\/planning\//);
});

test("los schemas instalados describen el perfil y el routing", async () => {
  const work = JSON.parse(await readFile(new URL("../templates/nilo/work-item.schema.json", import.meta.url), "utf8"));
  assert.deepEqual(work.properties.execution_profile.properties.route.enum, ["execution", "control"]);
  assert.ok(work.properties.execution_profile.required.includes("justification"));
  const delegation = JSON.parse(await readFile(new URL("../templates/nilo/delegation.schema.json", import.meta.url), "utf8"));
  assert.deepEqual(delegation.properties.routing.properties.source.enum, ["declared", "legacy-conservative"]);
});

// 5.5.1 — las pruebas que acompañan al cambio no cuentan como otro módulo.
test("una unit de producto con su prueba sigue siendo un solo modulo y deriva execution", () => {
  const profile = derive({ write_paths: ["src/helpers/paths.mjs", "test/helpers/paths.test.mjs"] });
  assert.equal(profile.schema_version, "1.2.0");
  assert.deepEqual(profile.scope, { max_files_changed: 2, modules: ["src/helpers"], test_modules: ["test/helpers"], heavy_files: [] });
  assert.equal(profile.route, "execution");
  assert.equal(profile.reasons.some((reason) => /multi-module/.test(reason)), false);
  // Tambien cuando la prueba vive junto al codigo.
  const junto = derive({ write_paths: ["src/helpers/paths.mjs", "src/helpers/paths.test.mjs"] });
  assert.deepEqual(junto.scope.modules, ["src/helpers"]);
  assert.deepEqual(junto.scope.test_modules, ["src/helpers"]);
  assert.equal(junto.route, "execution");
});

test("dos modulos de producto siguen siendo control aunque traigan su prueba", () => {
  const profile = derive({ write_paths: ["src/helpers/paths.mjs", "src/agents/roles.mjs", "test/helpers/paths.test.mjs"], max_files_changed: 3 });
  assert.equal(profile.route, "control");
  assert.deepEqual(profile.scope.modules, ["src/agents", "src/helpers"]);
  assert.deepEqual(profile.scope.test_modules, ["test/helpers"]);
  assert.match(describeReasons(profile).join("\n"), /multi-module: toca 2 módulos \(src\/agents, src\/helpers\)/);
});

test("una unit solo de pruebas cuenta su modulo en vez de quedarse sin ninguno", () => {
  const profile = derive({ write_paths: ["test/helpers/paths.test.mjs"], max_files_changed: 1 });
  assert.deepEqual(profile.scope, { max_files_changed: 1, modules: ["test/helpers"], test_modules: [], heavy_files: [] });
  assert.equal(profile.route, "execution");
  const dos = derive({ write_paths: ["test/helpers/a.test.mjs", "test/agents/b.test.mjs"] });
  assert.equal(dos.route, "control", "dos areas de prueba distintas siguen siendo dos modulos");
});

test("que es una ruta de prueba", () => {
  for (const ruta of ["test/a.mjs", "tests/**", "src/__tests__/a.mjs", "src/a.test.mjs", "src/x/**/*.spec.ts", "src/test"]) {
    assert.equal(isTestPath(ruta), true, ruta);
  }
  for (const ruta of ["src/a.mjs", "src/testing.mjs", "src/latest.mjs", "src/contest/a.mjs", "docs/tests.md.bak", "package.json"]) {
    assert.equal(isTestPath(ruta), false, ruta);
  }
});

test("un perfil 1.0.0 ya persistido se sigue leyendo con la regla original y conserva su ruta", () => {
  const unit = codeUnit("PROFILE-UNIT", { write_paths: ["src/helpers/paths.mjs", "test/helpers/paths.test.mjs"] });
  const legacy = deriveExecutionProfile(unit, FIXTURE_EXECUTION_PROFILE, { version: "1.0.0" });
  assert.equal(legacy.schema_version, "1.0.0");
  assert.deepEqual(legacy.scope, { max_files_changed: 2, modules: ["src/helpers", "test/helpers"] });
  assert.equal("test_modules" in legacy.scope, false);
  assert.equal(legacy.route, "control");
  assert.doesNotThrow(() => assertExecutionProfile(legacy, unit), "no debe dar EXECUTION-PROFILE-STALE");
  // La misma unit declarada hoy es rutina.
  assert.equal(deriveExecutionProfile(unit, FIXTURE_EXECUTION_PROFILE).route, "execution");
  // Una version que el arnes no conoce no se acepta ni se adivina.
  assert.throws(() => deriveExecutionProfile(unit, FIXTURE_EXECUTION_PROFILE, { version: "9.9.9" }), /schema_version desconocida/);
  assert.throws(() => assertExecutionProfile({ ...legacy, schema_version: "9.9.9" }, unit), /schema_version desconocida/);
  // Y el perfil 1.0.0 tampoco se puede editar a mano.
  assert.throws(() => assertExecutionProfile({ ...legacy, route: "execution" }, unit), /EXECUTION-PROFILE-STALE/);
});

test("una unit con perfil 1.0.0 en disco sigue en control hasta que un planner la re-declara con la versión vigente", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const scope = { write_paths: ["src/helpers/paths.mjs", "test/helpers/paths.test.mjs"] };
  await addAuthorizedWorkItem(unitInput(data.root, "V10-UNIT", { scope }));
  const { path, item } = await getWorkItem(data.root, "V10-UNIT");
  assert.equal(item.execution_profile.schema_version, "1.2.0");
  assert.equal(item.execution_profile.route, "execution");

  // Como la dejo 5.5.0: la misma unit con su perfil 1.0.0.
  const legacy = deriveExecutionProfile(item.code_unit, FIXTURE_EXECUTION_PROFILE, { version: "1.0.0" });
  await writeFile(path, JSON.stringify({ ...item, execution_profile: legacy }), "utf8");
  // La unit la escribió una versión anterior: el diario lo adopta, como `upgrade` con el almacén que encuentra (I1, 10.0.0).
  await adoptWorkStore(data.root);
  const read = (await getWorkItem(data.root, "V10-UNIT")).item;
  assert.equal(read.execution_profile.schema_version, "1.0.0", "no se migra en silencio");
  assert.equal(resolveExecutionRoute(read).route, "control");
  const before = await delegateDeveloper(data.root, "V10-UNIT");
  assert.equal(before.model, "sonnet");
  assert.equal(before.routing.source, "declared");
  await completeDelegation({ project: data.root, delegationId: before.delegation_id, outcome: "BLOCKED", evidence: ["El host simulado no lanzó la delegación"] });

  await updateAuthorizedUnit({ project: data.root, id: "V10-UNIT", spec: { execution_profile: FIXTURE_EXECUTION_PROFILE }, reason: "El planner declara el perfil de una unit anterior" });
  const declared = (await getWorkItem(data.root, "V10-UNIT")).item;
  assert.equal(declared.execution_profile.schema_version, "1.2.0");
  assert.equal(declared.execution_profile.route, "execution");
  assert.equal((await delegateDeveloper(data.root, "V10-UNIT", "codex")).model, null);
});

test("un perfil 1.1.0 editado a mano sigue rechazado", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await addAuthorizedWorkItem(unitInput(data.root, "V11-TAMPER", { scope: { write_paths: ["src/helpers/paths.mjs", "src/agents/roles.mjs"] } }));
  const { path, item } = await getWorkItem(data.root, "V11-TAMPER");
  assert.equal(item.execution_profile.route, "control");
  const scope = { ...item.execution_profile.scope, modules: ["src/helpers"] };
  await writeFile(path, JSON.stringify({ ...item, execution_profile: { ...item.execution_profile, scope, route: "execution" } }), "utf8");
  await assert.rejects(() => getWorkItem(data.root, "V11-TAMPER"), /EXECUTION-PROFILE-STALE/);
});

test("la traza, los agregados y la proyeccion leen perfiles de ambas versiones", () => {
  const unit = codeUnit("TRACE-UNIT", { write_paths: ["src/helpers/paths.mjs", "test/helpers/paths.test.mjs"] });
  const item = (version) => ({ id: "TRACE-UNIT", kind: "code", risk: "medium", deliverable: null, code_unit: unit,
    execution_profile: deriveExecutionProfile(unit, FIXTURE_EXECUTION_PROFILE, { version }) });
  const documento = { unit_id: "TRACE-UNIT", run_id: "r-1", state: "AUDITING", round: 1, max_rounds: 2, rounds: [], debug_rounds: [], transitions: [] };
  const nuevo = buildRunTrace(documento, { item: item("1.1.0") });
  const viejo = buildRunTrace(documento, { item: item("1.0.0") });
  assert.deepEqual([nuevo.profile.route, nuevo.tier_decision.reasoning_tier], ["execution", "basic"]);
  assert.deepEqual(nuevo.profile.scope.test_modules, ["test/helpers"]);
  assert.deepEqual([viejo.profile.route, viejo.tier_decision.reasoning_tier], ["control", "basic"], "la ruta ya no cambia el tier (M1, 20.0.0)");
  assert.equal("test_modules" in viejo.profile.scope, false);
  const agregados = routingAggregates({ documents: [documento], items: [item("1.1.0"), { ...item("1.0.0"), id: "TRACE-OLD" }] });
  assert.deepEqual(agregados.route_distribution, { execution: 1, control: 1, legacy_control: 0 });
});

// M3 (14.0.0): el lanzamiento usa siempre el tipo nativo del rol, cuyo frontmatter
// fija modelo y esfuerzo; desde 20.0.0 (M1) la unit no los cambia, así que no viajan.
test("el lanzamiento nombra siempre el perfil nativo y no pasa model ni effort: los fija el rol", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await addAuthorizedWorkItem(unitInput(data.root, "NATIVE-BASIC"));
  await addAuthorizedWorkItem(unitInput(data.root, "NATIVE-CTRL", { executionProfile: { ...FIXTURE_EXECUTION_PROFILE, ambiguity: "high" } }));
  const basica = (await delegateDeveloper(data.root, "NATIVE-BASIC")).launch;
  assert.equal(basica.tool, "Agent");
  assert.equal(basica.arguments.subagent_type, "nilo-developer");
  assert.ok(basica.arguments.prompt && basica.arguments.description);
  assert.equal(basica.arguments.model, undefined);
  const control = (await delegateDeveloper(data.root, "NATIVE-CTRL")).launch;
  assert.equal(control.arguments.subagent_type, "nilo-developer");
  assert.equal(control.arguments.model, undefined, "el frontmatter fija Sonnet medium para las dos rutas");
  // La superficie observada de colaboración hereda el modelo, salvo autorización explícita para cambiarlo.
  await addAuthorizedWorkItem(unitInput(data.root, "NATIVE-CODEX"));
  const codex = (await delegateDeveloper(data.root, "NATIVE-CODEX", "codex")).launch.arguments;
  assert.ok(codex.task_name && codex.message);
  assert.equal(codex.model, undefined);
  assert.equal(codex.reasoning_effort, undefined);
  // Sin el perfil nativo no hay a quién lanzar: se repone, no se cae a general-purpose.
  await rm(join(data.root, ".claude", "agents", "nilo-developer.md"));
  await addAuthorizedWorkItem(unitInput(data.root, "NATIVE-MISS"));
  await assert.rejects(() => delegateDeveloper(data.root, "NATIVE-MISS"), /DELEGATION-NATIVE-PROFILE-MISSING: .*nilo agents:integration --apply/);
});

// R1 (14.0.0): el agente UI/UX trabaja una unit de código con el mismo ciclo que
// el developer; desde 20.0.0 (M1) en Opus high.
test("una unit de código del agente UI/UX se delega, se reclama y abre su ciclo como suya", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await addAuthorizedWorkItem({ ...unitInput(data.root, "UI-UNIT"), assignedRole: "ui-ux" });
  const { item } = await getWorkItem(data.root, "UI-UNIT");
  assert.deepEqual([item.kind, item.assigned_role, item.execution_profile.route], ["code", "ui-ux", "execution"]);
  const session = await startAgentSession({ project: data.root, provider: "claude", sessionId: "s-ui", workItemId: "UI-UNIT" });
  await declareSubagentCapability({ project: data.root, sessionId: session.session_id, state: "reported_available", runtime: "claude-code", evidence: ["Superficie simulada en la prueba"] });
  const delegation = await createDelegation({ project: data.root, sessionId: session.session_id, id: "UI-UNIT", role: "ui-ux", agentId: "ui-1",
    mode: "sequential", objective: "Diseñar e implementar la pantalla de la unit." });
  assert.deepEqual([delegation.model, delegation.effort], ["opus", "high"], "el agente UI/UX trabaja en Opus high");
  assert.equal(delegation.launch.tool, "Agent");
  assert.equal(delegation.launch.arguments.subagent_type, "nilo-ui-ux");
  assert.equal(delegation.launch.arguments.prompt, delegation.launch_prompt);
  await confirmDelegationLaunch({ project: data.root, delegationId: delegation.delegation_id, sessionId: session.session_id, runtimeAgentId: "simulated-ui-agent" });
  assert.match(delegation.launch_prompt, /^Eres el ui-ux de la unit UI-UNIT\. Prompt: `\.Nilo\/prompts\/ui-ux\.md`\..*--role ui-ux/);
  const { readCodeRun } = await import("#execution/code-run");
  const { claimWorkItem } = await import("#work/claims");
  assert.equal((await readCodeRun(data.root, "UI-UNIT")).state, "DEVELOPING");
  const { nextAction } = await import("#work/next");
  assert.match((await nextAction({ project: data.root, observer: true })).next.command, /^nilo claim --id UI-UNIT --owner ui-1 --role ui-ux/);
  await assert.rejects(() => claimWorkItem({ project: data.root, id: "UI-UNIT", owner: "dev-1", role: "developer", ttlSeconds: 60 }), /requiere rol ui-ux/);
  // El developer no puede tomar una unit de código que no es suya, ni un rol ajeno al código asignarse una.
  await assert.rejects(() => addAuthorizedWorkItem({ ...unitInput(data.root, "UI-BAD"), assignedRole: "auditor" }), /no admite el rol auditor|kind=code se asigna/);
});

// T1 (22.8.0): la talla de una unit cuenta lo que pesa lo que toca. Partir un
// archivo en otros nuevos dentro de su reserva no la agranda; hacer crecer uno
// grande es una señal del perfil, medida al planificar.
const heavy = (count) => Array.from({ length: count }, (_, index) => `export const v${index} = ${index};`).join("\n") + "\n";

test("un archivo pesado del write-set es la señal heavy-file y lleva la unit a control; uno bajo el umbral no", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const { mkdir } = await import("node:fs/promises");
  await mkdir(join(data.root, "src", "pages"), { recursive: true });
  await writeFile(join(data.root, "src", "pages", "UsoFotos.jsx"), heavy(1300));
  await writeFile(join(data.root, "src", "pages", "Corto.jsx"), heavy(345));
  await addAuthorizedWorkItem(unitInput(data.root, "HEAVY-GROW", { scope: { write_paths: ["src/pages/UsoFotos.jsx"], max_files_changed: 1 } }));
  const grows = (await getWorkItem(data.root, "HEAVY-GROW")).item;
  assert.deepEqual(grows.execution_profile.scope.heavy_files, [{ path: "src/pages/UsoFotos.jsx", lines: 1300 }]);
  assert.equal(grows.execution_profile.route, "control");
  assert.match(describeReasons(grows.execution_profile).join("\n"), /heavy-file: src\/pages\/UsoFotos\.jsx 1300 líneas/);
  await addAuthorizedWorkItem(unitInput(data.root, "LIGHT-GROW", { scope: { write_paths: ["src/pages/Corto.jsx"], max_files_changed: 1 } }));
  assert.equal((await getWorkItem(data.root, "LIGHT-GROW")).item.execution_profile.route, "execution");
  // Lo medido al planificar se queda: que el archivo crezca después no deja el perfil obsoleto.
  await writeFile(join(data.root, "src", "pages", "UsoFotos.jsx"), heavy(1700));
  assert.doesNotThrow(() => assertExecutionProfile(grows.execution_profile, grows.code_unit));
  // Y lo excluido por el proyecto no pesa.
  const configPath = join(data.root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  await writeFile(configPath, JSON.stringify({ ...config, quality: { ...config.quality, structure: { exclude: ["src/pages/**"] } } }));
  await addAuthorizedWorkItem(unitInput(data.root, "EXCLUDED-GROW", { scope: { write_paths: ["src/pages/UsoFotos.jsx"], max_files_changed: 1 } }));
  assert.deepEqual((await getWorkItem(data.root, "EXCLUDED-GROW")).item.execution_profile.scope.heavy_files, []);
});

test("partir un archivo en varios nuevos dentro del write-set no saca la unit de rutina ni enciende la sobredimensión", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const { mkdir } = await import("node:fs/promises");
  await mkdir(join(data.root, "src", "pages"), { recursive: true });
  await writeFile(join(data.root, "src", "pages", "Lista.jsx"), heavy(120));
  const nuevos = ["Cabecera", "Filtros", "Tabla", "Pie", "Estado"].map((name) => `src/pages/${name}.jsx`);
  const added = await addAuthorizedWorkItem(unitInput(data.root, "SPLIT-UNIT", { risk: "low",
    scope: { write_paths: ["src/pages/Lista.jsx", ...nuevos], max_files_changed: 1 } }));
  const { item } = await getWorkItem(data.root, "SPLIT-UNIT");
  assert.equal(item.execution_profile.route, "execution", item.execution_profile.reasons.join("; "));
  assert.equal((added.definition_review?.advisory ?? []).some((entry) => /write-set de/.test(entry)), false,
    "los archivos nuevos no cuentan como write-set desproporcionado");
  // Seis archivos existentes sí siguen siendo sobredimensión para riesgo bajo.
  for (const name of ["A", "B", "C"]) await writeFile(join(data.root, "src", "pages", `${name}.jsx`), heavy(10));
  const existentes = await addAuthorizedWorkItem(unitInput(data.root, "WIDE-UNIT", { risk: "low",
    scope: { write_paths: ["src/pages/Lista.jsx", "src/pages/A.jsx", "src/pages/B.jsx", "src/pages/C.jsx"], max_files_changed: 4 } }));
  assert.equal((existentes.definition_review?.advisory ?? []).some((entry) => /write-set de 4 archivos/.test(entry)), true);
});

test("un perfil 1.1.0 ya persistido se sigue leyendo sin heavy_files", () => {
  const unit = codeUnit("PROFILE-UNIT");
  const anterior = deriveExecutionProfile(unit, FIXTURE_EXECUTION_PROFILE, { version: "1.1.0" });
  assert.equal("heavy_files" in anterior.scope, false);
  assert.doesNotThrow(() => assertExecutionProfile(anterior, unit));
  const vigente = deriveExecutionProfile(unit, FIXTURE_EXECUTION_PROFILE, { heavyFiles: [{ path: "src/helpers/paths.mjs", lines: 900 }] });
  assert.throws(() => assertExecutionProfile({ ...vigente, scope: { ...vigente.scope, heavy_files: [] } }, unit), /EXECUTION-PROFILE-STALE/,
    "quitar a mano la señal de peso deja de coincidir con la ruta derivada");
});
