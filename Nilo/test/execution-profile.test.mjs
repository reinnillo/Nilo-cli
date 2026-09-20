import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { createDelegation, startAgentSession } from "#agents/agents";
import { effectiveReasoningTier, providerRoleProfile } from "#agents/roles";
import { getWorkItem } from "#work/work-items";
import { assertExecutionProfile, deriveExecutionProfile, moduleOf, resolveExecutionRoute } from "#work/execution-profile";
import { writeVerdict } from "#work/next";
import { addAuthorizedWorkItem, declareAuthorizedExecutionProfile, FIXTURE_EXECUTION_PROFILE, updateAuthorizedWorkItem } from "./support/planning.mjs";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "nilo-execution-profile-"));
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Execution profile", docsProfile: "minimal" }));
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
  const session = await startAgentSession({ project: root, provider, sessionId: `s-${provider}-${id.toLowerCase()}`, supportsSubagents: true, workItemId: id });
  return createDelegation({ project: root, sessionId: session.session_id, id, role: "developer", agentId: `dev-${id}`, mode: "sequential",
    objective: "Implementar la unit segun su perfil de ejecucion.", skillDecision: { mode: "none", reason: "Sin capability adicional." } });
}

const derive = (scope = {}, semantic = {}) => deriveExecutionProfile(codeUnit("PROFILE-UNIT", scope), { ...FIXTURE_EXECUTION_PROFILE, ...semantic });

test("una unit rutinaria deriva execution y nombra las senales que lo justifican", () => {
  const profile = derive();
  assert.equal(profile.route, "execution");
  assert.equal(profile.reasons.length, 4);
  assert.match(profile.reasons.join("\n"), /bounded-scope/);
  assert.match(profile.reasons.join("\n"), /deterministic-acceptance/);
  // Lo observable sale del code_unit, no de quien planifica.
  assert.deepEqual(profile.scope, { max_files_changed: 2, modules: ["src/helpers"] });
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

test("la ruta control sube el tier del developer sin bajar lo que ya exigen riesgo o entregable", () => {
  assert.equal(effectiveReasoningTier("developer", { route: "execution" }), "execution");
  assert.equal(effectiveReasoningTier("developer", { route: "control" }), "control");
  assert.equal(effectiveReasoningTier("developer", { route: "execution", risk: "high" }), "control");
  assert.equal(effectiveReasoningTier("developer", { route: "execution", deliverable: "report" }), "control");
  assert.equal(effectiveReasoningTier("planner", { route: "control" }), "research");

  const perfil = providerRoleProfile("claude", "developer", { route: "control" });
  assert.equal(perfil.model, "sonnet");
  assert.equal(perfil.tier_escalation, "unit-profile");
  assert.equal(providerRoleProfile("claude", "developer", { route: "control", risk: "high" }).tier_escalation, "unit-risk");
  // El override de rutina de Codex no puede devolver a Luna una unit que subio de tier.
  assert.equal(providerRoleProfile("codex", "developer", { route: "control" }).model, "gpt-5.6-terra");
  assert.equal(providerRoleProfile("codex", "developer", { route: "execution" }).model, "gpt-5.6-luna");
});

test("work:add exige el perfil de una unit de codigo, lo deriva y lo persiste", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await assert.rejects(() => addAuthorizedWorkItem(unitInput(data.root, "PROFILE-MISSING", { executionProfile: null })), /EXECUTION-PROFILE-REQUIRED/);
  await assert.rejects(() => addAuthorizedWorkItem(unitInput(data.root, "PROFILE-PARTIAL", { executionProfile: { ambiguity: "low" } })), /EXECUTION-PROFILE-INCOMPLETE/);
  await assert.rejects(() => getWorkItem(data.root, "PROFILE-MISSING"), /inexistente/, "un rechazo no deja la unit a medias");

  const created = await addAuthorizedWorkItem(unitInput(data.root, "PROFILE-OK"));
  assert.equal(created.execution_profile.route, "execution");
  assert.deepEqual(created.execution_profile.scope, { max_files_changed: 2, modules: ["src/helpers"] });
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

test("la delegacion de una unit rutinaria selecciona Haiku/execution y explica por que", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await addAuthorizedWorkItem(unitInput(data.root, "ROUTINE-UNIT"));
  const delegation = await delegateDeveloper(data.root, "ROUTINE-UNIT");
  assert.equal(delegation.model, "haiku");
  assert.equal(delegation.launch_contract.routing.route, "execution");
  assert.equal(delegation.launch_contract.routing.source, "declared");
  assert.equal(delegation.launch_contract.routing.reasoning_tier, "execution");
  assert.match(delegation.launch_contract.routing.reasons.join("\n"), /deterministic-acceptance/);
  assert.equal(delegation.launch_contract.routing.tier_escalation, undefined);
});

test("una unit con aceptacion no determinista, ambiguedad, arquitectura o alcance excesivo selecciona Sonnet/control", async (t) => {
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
    assert.equal(delegation.model, "sonnet", id);
    assert.equal(delegation.launch_contract.routing.route, "control", id);
    assert.equal(delegation.launch_contract.routing.tier_escalation, "unit-profile", id);
    assert.match(delegation.launch_contract.routing.reasons.join("\n"), expected, id);
  }
});

test("una unit de codigo anterior al perfil se enruta a control hasta que un planner lo declare", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await addAuthorizedWorkItem(unitInput(data.root, "LEGACY-UNIT"));
  const { path, item } = await getWorkItem(data.root, "LEGACY-UNIT");
  const legacy = { ...item };
  delete legacy.execution_profile;
  await writeFile(path, JSON.stringify(legacy), "utf8");

  // Sigue siendo legible, no se migra en silencio y su ruta es la mas conservadora.
  const read = (await getWorkItem(data.root, "LEGACY-UNIT")).item;
  assert.equal(read.execution_profile, undefined);
  assert.deepEqual(resolveExecutionRoute(read), { route: "control", source: "legacy-conservative",
    reasons: ["legacy-unit-without-profile: ningún planner declaró su perfil"] });
  const before = await delegateDeveloper(data.root, "LEGACY-UNIT");
  assert.equal(before.model, "sonnet");
  assert.equal(before.launch_contract.routing.source, "legacy-conservative");

  await declareAuthorizedExecutionProfile({ project: data.root, id: "LEGACY-UNIT", executionProfile: FIXTURE_EXECUTION_PROFILE });
  const after = await delegateDeveloper(data.root, "LEGACY-UNIT", "codex");
  assert.equal(after.model, "gpt-5.6-luna");
  assert.equal(after.launch_contract.routing.source, "declared");
});

test("una unit que no es de codigo conserva el tier de su rol y no lleva routing", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await addAuthorizedWorkItem({ project: data.root, id: "DOCS-UNIT", goal: "Documentar el flujo sin tocar producto", kind: "general", risk: "docs",
    writeSet: ["docs/flujo.md"], acceptance: ["El texto existe"], tests: ["node --version"] });
  const delegation = await delegateDeveloper(data.root, "DOCS-UNIT");
  assert.equal(delegation.model, "haiku");
  assert.equal(delegation.launch_contract.routing, undefined);
});

test("cambiar el contrato de una unit con perfil re-deriva lo observable", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await addAuthorizedWorkItem(unitInput(data.root, "REDERIVE-UNIT"));
  await updateAuthorizedWorkItem(data.root, "REDERIVE-UNIT", { code_unit: codeUnit("REDERIVE-UNIT", { max_files_changed: 9 }) });
  const { item } = await getWorkItem(data.root, "REDERIVE-UNIT");
  assert.equal(item.execution_profile.scope.max_files_changed, 9);
  assert.equal(item.execution_profile.route, "control");
});

test("el planner recibe la jerarquia y las dependencias de su initiative como proyeccion de solo lectura", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  await addAuthorizedWorkItem(unitInput(data.root, "PLAN-BASE"));
  await addAuthorizedWorkItem({ ...unitInput(data.root, "PLAN-NEXT", { executionProfile: { ...FIXTURE_EXECUTION_PROFILE, ambiguity: "high" } }), dependsOn: ["PLAN-BASE"] });

  const session = await startAgentSession({ project: data.root, provider: "claude", sessionId: "planner-session", supportsSubagents: true, planningContext: "FIXTURE" });
  const delegation = await createDelegation({ project: data.root, sessionId: session.session_id, planningContext: "FIXTURE", role: "planner",
    agentId: "planner-1", mode: "sequential", objective: "Planificar la initiative FIXTURE con su jerarquia.", skillDecision: { mode: "none", reason: "Sin capability adicional." } });
  const projection = delegation.planning_projection;
  assert.equal(projection.read_only, true);
  assert.equal(projection.initiative_id, "FIXTURE");
  assert.deepEqual(projection.tree.map((phase) => phase.id), ["FIXTURE-EJECUCION"]);
  assert.deepEqual([...projection.tree[0].sessions[0].blocks[0].units].sort(), ["PLAN-BASE", "PLAN-NEXT"]);
  const next = projection.units.find((unit) => unit.id === "PLAN-NEXT");
  assert.deepEqual(next.depends_on, ["PLAN-BASE"]);
  assert.deepEqual(next.placement, { phase: "FIXTURE-EJECUCION", session: "FIXTURE-TRAMO", block: "FIXTURE-BLOQUE" });
  assert.equal(next.route, "control");
  assert.equal(projection.units.find((unit) => unit.id === "PLAN-BASE").route, "execution");
  assert.deepEqual(projection.derived_views.map((view) => [view.path, view.editable]),
    [[".Nilo/work/index.json", false], [".Nilo/work/snapshot.json", false]]);
  assert.ok(projection.sources.some((source) => source.path === ".Nilo/work/queue/FIXTURE/initiative.json" && source.present === true));

  // Una initiative sin arbol todavia no rompe la delegacion: la proyeccion lo dice.
  const empty = await createDelegation({ project: data.root, sessionId: session.session_id, planningContext: "NUEVA-INITIATIVE", role: "planner",
    agentId: "planner-2", mode: "sequential", objective: "Planificar una initiative nueva sin arbol.", skillDecision: { mode: "none", reason: "Sin capability adicional." } });
  assert.equal(empty.planning_projection.tree, null);
  assert.deepEqual(empty.planning_projection.units, []);
});

test("el arnes rechaza una unit sin ubicacion, con dependencia ausente o sin perfil, y no escribe vistas derivadas", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  // (a) sin los cuatro niveles.
  await assert.rejects(() => addAuthorizedWorkItem({ ...unitInput(data.root, "REJECT-PLACE"), placed: false }), /UNIT-PLACEMENT-REQUIRED/);
  await assert.rejects(() => addAuthorizedWorkItem({ ...unitInput(data.root, "REJECT-PLACE"), initiativeId: "FIXTURE", phase: "FIXTURE-EJECUCION", phaseTitle: "Ejecucion" }), /UNIT-PLACEMENT-INCOMPLETE/);
  // (b) dependencia inexistente.
  await assert.rejects(() => addAuthorizedWorkItem({ ...unitInput(data.root, "REJECT-DEP"), dependsOn: ["NO-EXISTE"] }), /inexistente/);
  // (c) perfil sin senal requerida.
  await assert.rejects(() => addAuthorizedWorkItem(unitInput(data.root, "REJECT-PROFILE", { executionProfile: { deterministic: true, ambiguity: "low" } })), /EXECUTION-PROFILE-INCOMPLETE/);
  for (const id of ["REJECT-PLACE", "REJECT-DEP", "REJECT-PROFILE"]) await assert.rejects(() => getWorkItem(data.root, id), /inexistente/);
  // (d) una escritura directa de una vista derivada no se autoriza: pregunta al propietario.
  for (const path of [".Nilo/work/index.json", ".Nilo/work/snapshot.json"]) {
    const verdict = writeVerdict(null, path);
    assert.equal(verdict.decision, "ask", path);
    assert.match(verdict.reason, /vista derivada/);
  }
  assert.equal(writeVerdict(null, ".Nilo/work/queue/FIXTURE/initiative.json").decision, "allow");
});

test("los schemas instalados describen el perfil y el routing", async () => {
  const work = JSON.parse(await readFile(new URL("../templates/nilo/work-item.schema.json", import.meta.url), "utf8"));
  assert.deepEqual(work.properties.execution_profile.properties.route.enum, ["execution", "control"]);
  assert.ok(work.properties.execution_profile.required.includes("justification"));
  const delegation = JSON.parse(await readFile(new URL("../templates/nilo/delegation.schema.json", import.meta.url), "utf8"));
  assert.deepEqual(delegation.properties.launch_contract.properties.routing.properties.source.enum, ["declared", "legacy-conservative"]);
});
