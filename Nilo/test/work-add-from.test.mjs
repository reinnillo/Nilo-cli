import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { harnessPaths, resolveProject } from "#core/paths";
import { startAgentSession } from "#agents/agents";
import { addWorkItemFromSpec, listWorkItems, updateWorkItem } from "#work/work-items";
import { runCli } from "#cli/cli";

const CLI = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
const CONTEXT = "normalizacion-rutas";

/** Proyecto con la sesión del orchestrator, que planifica (P1, 20.0.0). */
async function fixture(name) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-work-from-"));
  const created = join(parent, name);
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Desde fichero" }));
  const root = await resolveProject(created);
  const session = await startAgentSession({ project: root, provider: "codex" });
  const identity = { sessionId: session.session_id };
  return { root, identity, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

const codeUnit = () => ({
  title: "Anadir el helper de rutas",
  objective: { outcome: "El helper normaliza las rutas del proyecto", non_goals: ["Tocar el CLI"] },
  scope: { read_paths: ["src/**"], write_paths: ["src/paths.mjs", "test/paths.test.mjs"], forbidden_paths: [], max_files_changed: 2 },
  contract: { inputs: ["Una ruta como texto"], outputs: ["Una funcion normalizar exportada"], invariants: ["No cambia la firma publica"], edge_cases: ["Ruta vacia"] },
  implementation_guidance: { required: ["Reutilizar scopedRelativePath"], forbidden: ["Anadir dependencias"], references: ["src/paths.mjs"] },
  acceptance: { checks: ["normalizar convierte separadores de Windows", "normalizar conserva la ruta vacia"], test_command: "node --test test/paths.test.mjs" },
});

const specDeCodigo = (overrides = {}) => ({
  goal: "Normalizar las rutas del proyecto en el helper compartido", kind: "code", risk: "medium",
  placement: { initiative: CONTEXT, stream: { id: "normalizacion-rutas", title: "Normalizar rutas" }, initiative_purpose: "Normalizar las rutas del proyecto", initiative_release: "Las rutas normalizadas en el helper publicado",
    phase: { title: "Helpers compartidos", kind: "desarrollo", deliverable: "Los helpers compartidos normalizados",
    exit_criteria: "Sus suites pasan en verde" }, block: { title: "Normalizar rutas", scope: ["src/**", "test/**"] } },
  execution_profile: { deterministic: true, ambiguity: "low", architecture_dependency: false,
    justification: "Cambio acotado a un módulo con aceptación por comando" },
  code_unit: codeUnit(),
  ...overrides,
});

test("una initiative nueva exige declarar el frente del pedido", async (t) => {
  const data = await fixture("frente-obligatorio"); t.after(data.cleanup);
  const spec = specDeCodigo(); delete spec.placement.stream;
  await assert.rejects(addWorkItemFromSpec({ project: data.root, spec, ...data.identity }), /placement\.stream/);
});

test("work:add --from conserva visual false en la unit de lógica", async (t) => {
  const data = await fixture("logica-no-visual"); t.after(data.cleanup);
  const configPath = join(data.root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  await writeFile(configPath, JSON.stringify({ ...config, ui: { paths: ["src/**"] } }));
  const item = await addWorkItemFromSpec({ project: data.root, spec: specDeCodigo({ visual: false }), ...data.identity });
  assert.equal(item.visual, false);
  assert.equal((await listWorkItems(data.root))[0].visual, false);
});

test("las initiatives del mismo pedido conservan su frente y se listan juntas", async (t) => {
  const data = await fixture("frente-compartido"); t.after(data.cleanup);
  const base = specDeCodigo();
  for (const initiative of ["rutas-uno", "rutas-dos", "rutas-tres"]) {
    const placement = { ...base.placement, initiative, stream: { id: "rutas", title: "Normalización de rutas" } };
    await addWorkItemFromSpec({ project: data.root, spec: { ...base, placement }, ...data.identity });
  }
  const { listStreams } = await import("#work/work-plan");
  const frente = (await listStreams(data.root)).find((entry) => entry.id === "rutas");
  assert.deepEqual(frente.initiatives.map((entry) => entry.id).sort(), ["rutas-dos", "rutas-tres", "rutas-uno"]);
  assert.deepEqual(frente.progress, { closed: 0, total: 3 });
  await updateWorkItem(data.root, "rutas-uno/U-000", { status: "DONE" });
  assert.deepEqual((await listStreams(data.root)).find((entry) => entry.id === "rutas").progress, { closed: 1, total: 3 });
});

test("una unit de código sale en un solo intento: alcance, aceptación, tests y rol salen del code_unit", async (t) => {
  const data = await fixture("un-intento"); t.after(data.cleanup);
  const item = await addWorkItemFromSpec({ project: data.root, spec: specDeCodigo(), ...data.identity });
  assert.deepEqual(item.read_set, ["src/**"]);
  assert.deepEqual(item.write_set, ["src/paths.mjs", "test/paths.test.mjs"]);
  assert.deepEqual(item.acceptance, codeUnit().acceptance.checks);
  assert.deepEqual(item.tests, ["node --test test/paths.test.mjs"]);
  assert.equal(item.assigned_role, "developer");
  assert.equal(item.execution_profile.route, "execution");
  assert.equal(item.placement_review.ok, true);
  // Nilo asigna la referencia y la devuelve con la ruta del fichero.
  assert.equal(item.id, `${CONTEXT}/U-000`);
  assert.equal(item.code_unit.id, item.id);
  assert.match(item.path, /^\.Nilo\/work\/queue\/normalizacion-rutas\/units\//);
  // La siguiente referencia los nodos existentes por su número (también con las claves planas de flags).
  const second = await addWorkItemFromSpec({ project: data.root, ...data.identity,
    spec: specDeCodigo({ goal: "Documentar el helper de rutas en la guía compartida", placement: undefined, initiative: CONTEXT, phase: "P-000", block_title: "Guía de rutas", block_scope: ["src/**", "test/**"] }) });
  assert.equal(second.id, `${CONTEXT}/U-001`);
  assert.equal(second.placement_review.placement.block.id, "B-001");
});

test("un fichero con cinco errores los devuelve los cinco, con su campo y un ejemplo", async (t) => {
  const data = await fixture("cinco-errores"); t.after(data.cleanup);
  const spec = { id: "unit-rutas", goal: "corto", kind: "general", risk: "extremo", deliverable: "video",
    assigned_role: "orchestrator",
    placement: { initiative: CONTEXT, phase: { title: "Helpers", kind: "planeacion", deliverable: "El análisis de rutas", exit_criteria: "El análisis está revisado" } } };
  await assert.rejects(addWorkItemFromSpec({ project: data.root, spec, source: "unit.json", ...data.identity }), (error) => {
    assert.equal(error.code, "WORK-ADD-INVALID");
    assert.deepEqual(error.errors.map((entry) => entry.field).sort(), ["deliverable", "goal", "id", "placement.block", "risk"]);
    assert.match(error.message, /^WORK-ADD-INVALID: 5 error\(es\) en unit\.json; no se escribió nada/);
    assert.match(error.message, /- id: Nilo asigna la referencia de la unit \(normalizacion-rutas\/U-000\); quita id del fichero/);
    return true;
  });
  assert.deepEqual(await listWorkItems(data.root), []);
});

test("una sesión en la ubicación se rechaza con la forma nueva, anidada o con sus claves planas (A1, 9.0.0)", async (t) => {
  const data = await fixture("sin-sesion"); t.after(data.cleanup);
  const { block, ...sinBloque } = specDeCodigo().placement;
  for (const placement of [{ ...specDeCodigo().placement, session: { title: "Rutas", goal: "Normalizar las rutas" } },
    { ...specDeCodigo().placement, session: "S-000" }, { ...sinBloque, session_title: "Rutas", block },
    { ...specDeCodigo().placement, session_goal: "Normalizar las rutas" }]) {
    await assert.rejects(addWorkItemFromSpec({ project: data.root, spec: specDeCodigo({ placement }), dryRun: true, ...data.identity }), (error) => {
      assert.equal(error.code, "WORK-ADD-INVALID");
      assert.match(error.message, /UNIT-PLACEMENT-SESSION-RETIRED: la sesión ya no es un nivel del árbol/);
      assert.match(error.message, /--phase P-000 --block B-000/, "dice la forma nueva");
      return true;
    }, JSON.stringify(placement));
  }
  assert.deepEqual(await listWorkItems(data.root), []);
});

test("lo que repite el code_unit tiene que coincidir con él", async (t) => {
  const data = await fixture("contradice"); t.after(data.cleanup);
  const spec = specDeCodigo({ write_set: ["src/**"], tests: ["npm test"], assigned_role: "auditor" });
  await assert.rejects(addWorkItemFromSpec({ project: data.root, spec, ...data.identity }), (error) => {
    assert.deepEqual(error.errors.map((entry) => entry.field).sort(), ["assigned_role", "tests", "write_set"]);
    return true;
  });
  // Repetido y coincidente, se acepta.
  const coincide = specDeCodigo({ write_set: ["test/paths.test.mjs", "src/paths.mjs"], tests: ["node --test test/paths.test.mjs"] });
  assert.equal((await addWorkItemFromSpec({ project: data.root, spec: coincide, ...data.identity })).id, `${CONTEXT}/U-000`);
});

test("--dry-run valida todo y no crea ni la unit ni los nodos de su ubicación", async (t) => {
  const data = await fixture("ensayo"); t.after(data.cleanup);
  const ensayo = await addWorkItemFromSpec({ project: data.root, spec: specDeCodigo(), dryRun: true, ...data.identity });
  assert.equal(ensayo.dry_run, true);
  assert.equal(ensayo.written, false);
  assert.deepEqual(await listWorkItems(data.root), []);
  await assert.rejects(readFile(join(harnessPaths(data.root).queue, CONTEXT, "initiative.json")), /ENOENT/);
  // Un nodo nuevo sin título también se caza en el ensayo, sin escribir nada.
  const sinTitulo = specDeCodigo({ placement: { ...specDeCodigo().placement, block: {} } });
  await assert.rejects(addWorkItemFromSpec({ project: data.root, spec: sinTitulo, dryRun: true, ...data.identity }), /placement\.block\.title/);
  // Y un número que la initiative no tiene, también.
  const inventado = specDeCodigo({ placement: { initiative: CONTEXT, stream: { id: "normalizacion-rutas", title: "Normalizar rutas" }, phase: "P-003", block: "B-000" } });
  await assert.rejects(addWorkItemFromSpec({ project: data.root, spec: inventado, dryRun: true, ...data.identity }), /UNIT-PLACEMENT-UNKNOWN-NUMBER/);
  // El ensayo dice qué referencia y qué nodos recibiría.
  assert.equal(ensayo.id, `${CONTEXT}/U-000`);
  assert.equal(ensayo.placement.phase.id, "P-000");
  // Un code_unit con id se rechaza: la referencia es de Nilo.
  const conId = specDeCodigo({ code_unit: { ...codeUnit(), id: "UNIT-ELEGIDA" } });
  await assert.rejects(addWorkItemFromSpec({ project: data.root, spec: conId, dryRun: true, ...data.identity }), /code_unit\.id: es la referencia de la unit/);
});

test("la unit guarda quién la creó, sacado de la sesión que planifica, y el ensayo lo muestra sin escribir (C1, 10.0.0)", async (t) => {
  const data = await fixture("creada-por"); t.after(data.cleanup);
  const expected = { agent_id: "orchestrator", session_id: data.identity.sessionId, planning_context: CONTEXT };
  const ensayo = await addWorkItemFromSpec({ project: data.root, spec: specDeCodigo(), dryRun: true, ...data.identity });
  assert.deepEqual(ensayo.created_by, expected);
  assert.deepEqual(await listWorkItems(data.root), []);
  const item = await addWorkItemFromSpec({ project: data.root, spec: specDeCodigo(), ...data.identity });
  assert.deepEqual(item.created_by, expected);
  const stored = JSON.parse(await readFile(join(data.root, item.path), "utf8"));
  assert.deepEqual(stored.created_by, expected);
  // El instante de creación es el de la unit: created_by no lo repite.
  assert.equal(typeof stored.created_at, "string");
  // Es identidad: el fichero --from no la declara.
  await assert.rejects(addWorkItemFromSpec({ project: data.root, spec: specDeCodigo({ created_by: { agent_id: "otro" } }), dryRun: true, ...data.identity }),
    (error) => error.code === "WORK-ADD-INVALID" && error.errors.some((entry) => entry.field === "created_by"));
});

test("la CLI lee la unit y su code_unit de ficheros del proyecto, y el error sale estructurado", async (t) => {
  const data = await fixture("cli"); t.after(data.cleanup);
  await writeFile(join(data.root, "code-unit.json"), JSON.stringify(codeUnit()), "utf8");
  await writeFile(join(data.root, "unit.json"), JSON.stringify(specDeCodigo({ code_unit: "code-unit.json" })), "utf8");
  const flags = ["--session-id", data.identity.sessionId, "--project", data.root];
  let salida = "";
  const original = console.log;
  console.log = (value) => { salida += value; };
  // Desde la raíz, como la sesión: `--from` es relativo al cwd y el `code_unit` que nombra, a la raíz (E1, 20.1.0).
  const cwd = process.cwd();
  process.chdir(data.root);
  try { await runCli(["work:add", "--from", "unit.json", ...flags]); } finally { console.log = original; process.chdir(cwd); }
  assert.equal(JSON.parse(salida).id, `${CONTEXT}/U-000`);

  await writeFile(join(data.root, "mala.json"), JSON.stringify({ id: "UNIT-OTRA", kind: "code" }), "utf8");
  const result = spawnSync(process.execPath, [CLI, "work:add", "--from", "mala.json", ...flags, "--json-errors"], { encoding: "utf8", cwd: data.root });
  assert.equal(result.status, 2, "un fichero de entrada inválido es un error de uso");
  const { error } = JSON.parse(result.stderr);
  assert.equal(error.code, "WORK-ADD-INVALID");
  assert.match(error.message, /- goal: /);
  assert.match(error.message, /- code_unit: /);
  assert.match(error.message, /- execution_profile: /);
});

test("un forbidden que recorta un write se dice al crear y al cambiar la unit; uno que lo anula se rechaza (R2, 20.1.0)", async (t) => {
  const data = await fixture("recortes"); t.after(data.cleanup);
  const withScope = (write_paths, forbidden_paths) => ({ ...codeUnit(), scope: { ...codeUnit().scope, write_paths, forbidden_paths } });
  const item = await addWorkItemFromSpec({ project: data.root, ...data.identity,
    spec: specDeCodigo({ code_unit: withScope(["src/**", "test/paths.test.mjs"], ["src/migrations/**"]) }) });
  assert.deepEqual(item.definition_review.scope_notes,
    ["scope.forbidden_paths src/migrations/** recorta scope.write_paths src/**: lo que caiga en src/migrations/** no se podrá escribir"]);
  // Un forbidden que contiene al write con un comodín delante del primer directorio: el prefijo estático no lo veía.
  await assert.rejects(addWorkItemFromSpec({ project: data.root, ...data.identity,
    spec: specDeCodigo({ code_unit: withScope(["src/**/*.mjs"], ["src/**"]) }) }), /src\/\*\* anula por completo scope\.write_paths src\/\*\*\/\*\.mjs/);

  const { updateWorkUnit } = await import("#work/work-update");
  const updated = await updateWorkUnit({ project: data.root, id: item.id, reason: "Acotar lo que la unit puede escribir", ...data.identity,
    spec: { code_unit: { ...withScope(["src/**", "test/paths.test.mjs"], ["src/legacy/*.mjs"]), id: item.id } } });
  assert.deepEqual(updated.scope_notes,
    ["scope.forbidden_paths src/legacy/*.mjs recorta scope.write_paths src/**: lo que caiga en src/legacy/*.mjs no se podrá escribir"]);
});

test("los ficheros de entrada se nombran como en cualquier CLI: absolutos o relativos al cwd, y siempre dentro de la instalación (E1, 20.1.0)", async (t) => {
  const data = await fixture("entrada"); t.after(data.cleanup);
  const flags = ["--session-id", data.identity.sessionId, "--project", data.root];
  await mkdir(join(data.root, "planes", "hoy"), { recursive: true });
  await writeFile(join(data.root, "code-unit.json"), JSON.stringify(codeUnit()), "utf8");
  const spec = (goal) => JSON.stringify(specDeCodigo({ goal, code_unit: "code-unit.json" }));
  await writeFile(join(data.root, "planes", "hoy", "absoluta.json"), spec("Normalizar las rutas leyendo la unit por ruta absoluta"), "utf8");
  await writeFile(join(data.root, "planes", "hoy", "relativa.json"), JSON.stringify(specDeCodigo({ goal: "Normalizar las rutas leyendo la unit desde un subdirectorio",
    code_unit: "code-unit.json", placement: undefined, initiative: CONTEXT, phase: "P-000", block: "B-000" })), "utf8");
  const nilo = (from, cwd) => spawnSync(process.execPath, [CLI, "work:add", "--from", from, ...flags, "--json-errors"], { encoding: "utf8", cwd });

  const absolute = nilo(join(data.root, "planes", "hoy", "absoluta.json"), tmpdir());
  assert.equal(absolute.status, 0, absolute.stderr);
  // Desde un subdirectorio, relativa a él; el code_unit que nombra el fichero sigue relativo a la raíz.
  const nested = nilo("relativa.json", join(data.root, "planes", "hoy"));
  assert.equal(nested.status, 0, nested.stderr);
  assert.deepEqual((await listWorkItems(data.root)).map((item) => item.goal).sort(),
    ["Normalizar las rutas leyendo la unit desde un subdirectorio", "Normalizar las rutas leyendo la unit por ruta absoluta"]);

  // Fuera de la instalación no se lee, ni absoluta ni relativa.
  const outside = join(data.root, "..", "fuera.json");
  await writeFile(outside, spec("Una unit que no debería leerse nunca"), "utf8");
  for (const [from, cwd] of [[outside, data.root], ["../fuera.json", data.root]]) {
    const rejected = nilo(from, cwd);
    assert.notEqual(rejected.status, 0);
    assert.match(JSON.parse(rejected.stderr).error.message, /--from está fuera de la instalación/);
  }
  assert.equal((await listWorkItems(data.root)).length, 2);
});

test("los rechazos traen la forma válida y una unit sin risk toma el mínimo de su alcance (E2, 20.1.0)", async (t) => {
  const data = await fixture("formas"); t.after(data.cleanup);
  const api = { ...codeUnit(), scope: { ...codeUnit().scope, read_paths: ["src/**"], write_paths: ["src/api/paths.mjs", "test/paths.test.mjs"] } };
  const sinRiesgo = specDeCodigo({ code_unit: api });
  delete sinRiesgo.risk;
  const item = await addWorkItemFromSpec({ project: data.root, ...data.identity, spec: sinRiesgo });
  assert.equal(item.risk, "high", "nace con el riesgo que exige el alcance, no rechazada");

  // Declarado por debajo se sigue rechazando, con el mínimo y por qué.
  await assert.rejects(addWorkItemFromSpec({ project: data.root, ...data.identity,
    spec: specDeCodigo({ goal: "Normalizar las rutas de la API con riesgo bajo", risk: "low", code_unit: api }) }),
  /por debajo de high, el mínimo que exige el alcance: contrato o integración \(src\/api\/paths\.mjs\)\. Declara risk "high"/);

  const shell = { ...codeUnit(), acceptance: { ...codeUnit().acceptance, test_command: "cd web && npm test" } };
  await assert.rejects(addWorkItemFromSpec({ project: data.root, ...data.identity, spec: specDeCodigo({ code_unit: shell }) }),
    /test_command no puede usar shell .*npm --prefix DIR test.*quality\.validations con su cwd/s);
});
