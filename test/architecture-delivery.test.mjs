import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { acceptBlock } from "#execution/block-audit";
import { readCodeRun, startCodeRun } from "#execution/code-run";
import { blockOf } from "#work/blocks";
import { readBlockRecord } from "#work/block-record";
import { getWorkItem } from "#work/work-items";
import { writeDecision } from "#work/reservations";
import { PROJECT_GATE } from "#work/human-gate";
import { composeContract, writeArchitectureContract } from "#quality/architecture";
import { CODE_UNIT, UNIT, entregar, gitIn, proyecto } from "./support/code-cycle.mjs";
import { addAuthorizedWorkItem, planningSession } from "./support/planning.mjs";

// A4 (22.8.0): absoluto al entregar. El check de la app corre en cada bloque que
// la toca, una violación nueva reprueba sea cual sea el riesgo, y nadie edita lo
// protegido.

const decided = () => ({ gate: PROJECT_GATE, question_id: "Q-001", choice: "Bulletproof React", answered_at: new Date().toISOString() });

/** Un proyecto con su unit de riesgo bajo y el contrato de `apps` (directorios bajo src/) ya adoptado. */
async function conContrato(t, { apps = ["src/web"], adoption = null, files = {} } = {}) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-arq-entrega-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "entrega", { risk: "low" });
  for (const app of apps) await mkdir(join(root, app), { recursive: true });
  for (const [path, content] of Object.entries(files)) { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), content); }
  gitIn(root, ["add", "-A"]); gitIn(root, ["commit", "-q", "--allow-empty", "-m", "apps"]);
  const initiative = (await getWorkItem(root, UNIT)).initiative_id;
  for (const app of apps) {
    await writeArchitectureContract(root, { ...composeContract(root, { directory: app, ecosystem: "npm", architecture: "bulletproof-react" }),
      adoption: adoption === "own" ? { initiative, unit: "otra/U-000", kind: "adopcion" } : null, decided_by: decided() });
  }
  // Lo que el árbol ya tenía sin commitear al abrir el run no es de la entrega (R3, 20.1.0): se abre antes de escribir.
  await startCodeRun({ project: root, workItemId: UNIT });
  return { root, initiative };
}

/** El runner del bloque: la comprobación de la arquitectura falla si `rompe(cwd)`; lo demás pasa. */
function runner(rompe = () => false) {
  const checks = [];
  const run = async ({ command, cwd }) => {
    const architecture = command === "npx eslint src";
    if (architecture) checks.push(cwd);
    const failed = architecture && rompe(cwd);
    return { exit_code: failed ? 1 : 0, stdout: "", stderr: failed ? `${cwd}/src/x.js  error  import/no-restricted-paths: features/fotos importa de features/album` : "",
      started_at: new Date().toISOString(), finished_at: new Date().toISOString(), enforcement: null };
  };
  return { run, checks };
}

async function aceptar(root, run) {
  return acceptBlock({ project: root, block: (await blockOf(root, UNIT)).ref, sessionId: await planningSession(root), runCommand: run });
}

test("una violación nueva reprueba un bloque de riesgo bajo, sin auditor, con ARCHITECTURE-CHECK-FAILED", async (t) => {
  const { root } = await conContrato(t);
  await writeFile(join(root, "src", "web", "nuevo.js"), "import x from '../album/x.js';\n");
  await entregar(root);
  const { run, checks } = runner(() => true);
  const block = (await blockOf(root, UNIT)).ref;
  const result = await aceptar(root, run);
  assert.equal(result.verdict, "FAIL");
  assert.deepEqual(checks, ["src/web"], "corre una vez, en la app que el bloque toca");
  assert.deepEqual((await readBlockRecord(root, block)).entries.at(-1).architecture_checks.map(({ app, exit_code }) => ({ app, exit_code })),
    [{ app: "src/web", exit_code: 1 }]);
  const failure = (await readCodeRun(root, UNIT)).rounds[0].audit.failures.find((entry) => /ARCHITECTURE-CHECK-FAILED/.test(entry.check));
  assert.match(failure.observed, /import\/no-restricted-paths/);
  assert.match(failure.constraint, /que eligió el propietario/);
});

test("un bloque que toca una librería de la que depende la app corre la comprobación de la app (BL1, 1.3.0)", async (t) => {
  const { root } = await conContrato(t, { files: { "src/web/package.json": `${JSON.stringify({ name: "web", dependencies: { shared: "*" } })}\n`,
    "src/shared/package.json": `${JSON.stringify({ name: "shared" })}\n` } });
  await writeFile(join(root, "src", "shared", "x.js"), "export const x = 1;\n");
  await entregar(root);
  const { run, checks } = runner(() => false);
  assert.equal((await aceptar(root, run)).verdict, "PASS");
  assert.deepEqual(checks, ["src/web"], "la misma regla que las validaciones: la app depende de lo que cambió");
});

test("lo existente ya registrado no reprueba: con la comprobación en verde el bloque pasa", async (t) => {
  const { root } = await conContrato(t);
  await writeFile(join(root, "src", "web", "nuevo.js"), "export const x = 1;\n");
  await entregar(root);
  const { run, checks } = runner(() => false);
  const block = (await blockOf(root, UNIT)).ref;
  assert.equal((await aceptar(root, run)).verdict, "PASS");
  assert.deepEqual(checks, ["src/web"]);
  const record = await readBlockRecord(root, block);
  assert.deepEqual(record.entries.at(-1).architecture_checks.map(({ app, exit_code }) => ({ app, exit_code })),
    [{ app: "src/web", exit_code: 0 }], "el resultado del check queda registrado aunque pase");
});

test("el check de arquitectura queda registrado aunque después falle la suite del bloque", async (t) => {
  const { root } = await conContrato(t);
  await writeFile(join(root, "src", "web", "nuevo.js"), "export const x = 1;\n");
  await entregar(root);
  const block = (await blockOf(root, UNIT)).ref;
  let checked = false;
  const run = async ({ command }) => {
    const architecture = command === "npx eslint src";
    const exit_code = checked && !architecture ? 1 : 0;
    if (architecture) checked = true;
    return { exit_code, stdout: "", stderr: exit_code ? "falló la suite" : "", started_at: new Date().toISOString(), finished_at: new Date().toISOString(), enforcement: null };
  };
  assert.equal((await aceptar(root, run)).verdict, "BLOCKED");
  assert.deepEqual((await readBlockRecord(root, block)).entries.at(-1).architecture_checks.map(({ app, exit_code }) => ({ app, exit_code })),
    [{ app: "src/web", exit_code: 0 }]);
});

test("un bloque que no toca la app no corre su comprobación", async (t) => {
  const { root } = await conContrato(t);
  await entregar(root);
  const { run, checks } = runner(() => true);
  assert.equal((await aceptar(root, run)).verdict, "PASS");
  assert.deepEqual(checks, []);
});

test("un bloque que toca dos apps corre las dos comprobaciones", async (t) => {
  const { root } = await conContrato(t, { apps: ["src/web", "src/admin"] });
  await writeFile(join(root, "src", "web", "a.js"), "export const a = 1;\n");
  await writeFile(join(root, "src", "admin", "b.js"), "export const b = 1;\n");
  await entregar(root);
  const { run, checks } = runner((cwd) => cwd === "src/admin");
  assert.equal((await aceptar(root, run)).verdict, "FAIL");
  assert.deepEqual([...checks].sort(), ["src/admin", "src/web"]);
});

test("el registro de lo existente es un trinquete: crecer reprueba y encoger pasa y queda en el veredicto", async (t) => {
  const baseline = "src/web/eslint-suppressions.json";
  const grows = await conContrato(t, { adoption: "own", files: { [baseline]: "{\n  \"a\": 1\n}\n" } });
  await writeFile(join(grows.root, baseline), "{\n  \"a\": 1,\n  \"b\": 2,\n  \"c\": 3\n}\n");
  await entregar(grows.root);
  assert.equal((await aceptar(grows.root, runner().run)).verdict, "FAIL");
  assert.match(JSON.stringify((await readCodeRun(grows.root, UNIT)).rounds[0].audit.failures), /sólo encoge/);

  const shrinks = await conContrato(t, { adoption: "own", files: { [baseline]: "{\n  \"a\": 1,\n  \"b\": 2\n}\n" } });
  await writeFile(join(shrinks.root, baseline), "{}\n");
  await entregar(shrinks.root);
  assert.equal((await aceptar(shrinks.root, runner().run)).verdict, "PASS");
  assert.deepEqual((await readCodeRun(shrinks.root, UNIT)).rounds[0].audit.architecture.baseline_shrank, { app: "src/web", baseline, before: 4, after: 1 });
});

test("lo protegido no lo escribe una unit ajena a la adopción: se suma a sus forbidden_paths al entregar", async (t) => {
  const { root } = await conContrato(t);
  await writeFile(join(root, "src", "web", "eslint.config.js"), "export default [];\n");
  await entregar(root);
  const verification = (await readCodeRun(root, UNIT)).rounds[0].developer.scope_verification;
  assert.equal(verification.ok, false);
  assert.deepEqual(verification.violations.map((entry) => [entry.kind, entry.path]), [["forbidden-path", "src/web/eslint.config.js"]]);
});

test("al planificar, un write_paths en lo protegido se rechaza, y el gate de escritura lo deniega a cualquier rol", async (t) => {
  const { root } = await conContrato(t);
  const unit = { ...CODE_UNIT, scope: { ...CODE_UNIT.scope, write_paths: ["src/web/eslint-suppressions.json"] } };
  await assert.rejects(addAuthorizedWorkItem({ project: root, goal: "Silenciar las violaciones nuevas de la app web", kind: "code", risk: "low",
    codeUnit: unit, readSet: ["src/**"], writeSet: unit.scope.write_paths, acceptance: CODE_UNIT.acceptance.checks, tests: ["node --version"], assignedRole: "developer" }),
  /WORK-ARCHITECTURE-PROTECTED: src\/web\/eslint-suppressions\.json cae en src\/web\/eslint-suppressions\.json, que protege el contrato de arquitectura de la app src\/web/);
  for (const agentId of ["dev-a", null]) {
    const verdict = await writeDecision(root, "src/web/eslint.config.js", { agentId });
    assert.equal(verdict.decision, "deny", String(agentId));
    assert.match(verdict.reason, /lo protege el contrato de arquitectura de la app src\/web/);
  }
  assert.equal((await writeDecision(root, "src/web/pantalla.jsx", { agentId: null })).decision, "allow");
});

// A5 (22.8.0): absoluto al planificar. Cada archivo nuevo cae en un lugar del
// contrato, y el brief lleva el contrato al agente.
const planned = (root, writes, extra = {}) => {
  const unit = { ...CODE_UNIT, scope: { ...CODE_UNIT.scope, read_paths: ["src/**"], write_paths: writes } };
  return addAuthorizedWorkItem({ project: root, goal: "Añadir la regla de fotos a la app web", kind: "code", risk: "low", codeUnit: unit,
    readSet: ["src/**"], writeSet: writes, acceptance: CODE_UNIT.acceptance.checks, tests: ["node --version"], assignedRole: "developer", ...extra });
};

test("una ruta nueva fuera de todo lugar del contrato se rechaza al planificar con sus lugares válidos y los dos remedios", async (t) => {
  const { root } = await conContrato(t);
  await assert.rejects(planned(root, ["src/web/src/reglas/fotos.js"]), (error) => {
    assert.match(error.message, /^WORK-ARCHITECTURE-PLACEMENT: src\/web\/src\/reglas\/fotos\.js no cae en ningún lugar del contrato de la app src\/web \(bulletproof-react\)/);
    assert.match(error.message, /funcionalidad: src\/web\/src\/features\/\*\*/);
    assert.match(error.message, /recoloca el archivo .* o pide al propietario un cambio de arquitectura/);
    return true;
  });
  // Un patrón nuevo cae si un lugar lo contiene entero.
  await assert.rejects(planned(root, ["src/web/src/reglas/**"]), /WORK-ARCHITECTURE-PLACEMENT/);
});

test("dentro de su lugar se planifica; lo que ya existe no se juzga por colocación; una unit sólo de pruebas cae en las pruebas", async (t) => {
  const { root } = await conContrato(t, { files: { "src/web/legado.js": "export const x = 1;\n" } });
  assert.ok((await planned(root, ["src/web/src/features/fotos/regla.js"])).id);
  assert.ok((await planned(root, ["src/web/src/features/album/**"])).id);
  assert.ok((await planned(root, ["src/web/legado.js"])).id, "lo existente lo juzga su check, no la colocación");
  assert.ok((await planned(root, ["src/web/src/features/fotos/regla.test.js"])).id);
});

test("sin contrato, la app se planifica como hoy", async (t) => {
  const { root } = await conContrato(t, { apps: [] });
  assert.ok((await planned(root, ["src/cualquier/sitio.js"])).id);
});

test("el brief del developer lleva el contrato de la app que toca; sin contrato no lleva nada", async (t) => {
  const { roleBrief } = await import("#agents/briefs");
  const { root } = await conContrato(t, { apps: ["src"] });
  const brief = await roleBrief({ project: root, role: "developer", id: UNIT });
  assert.equal(brief.architecture.length, 1);
  assert.deepEqual([brief.architecture[0].app, brief.architecture[0].architecture], ["src", "bulletproof-react"]);
  assert.ok(brief.architecture[0].placement.funcionalidad.includes("src/src/features/**"));
  assert.match(brief.architecture[0].how, /el contrato manda sobre la tarea/);
  const sin = await conContrato(t, { apps: [] });
  assert.equal((await roleBrief({ project: sin.root, role: "developer", id: UNIT })).architecture, undefined);
});

// AQ2 (1.4.1): entre que se compone la pregunta de arquitectura y el propietario la responde, lo nuevo crecía sin
// señal. La colocación de la opción que propone la pregunta se mide con la misma regla, pero sólo avisa.
async function conPregunta(t, { recommended = "Bulletproof React" } = {}) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-arq-pregunta-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "pregunta", { risk: "low" });
  await mkdir(join(root, "src", "web"), { recursive: true });
  await writeFile(join(root, "src", "web", "package.json"), "{\"name\":\"web\"}\n");
  gitIn(root, ["add", "-A"]); gitIn(root, ["commit", "-q", "-m", "app"]);
  if (recommended) {
    const { addQuestions } = await import("#work/human-gate");
    const { architectureQuestionKey } = await import("#quality/architecture");
    await addQuestions(root, PROJECT_GATE, [{ key: architectureQuestionKey("src/web"), kind: "decision", header: "Arquitectura", retains: false,
      needed_before: "work", question: "¿Qué organización quieres que Nilo haga cumplir desde ahora?",
      options: [{ label: "Bulletproof React", description: "Por funcionalidad" }, { label: "Fijar la actual", description: "Lo de hoy" }], recommended }],
    { source: "nilo", openedBy: { role: "orchestrator", agent_id: "orchestrator" } });
  }
  return root;
}

const advisoriesOf = (result) => (result.definition_review?.advisory ?? result.advisory ?? []).filter((entry) => /ARCHITECTURE-PLACEMENT-ADVISORY/.test(entry));

test("AQ2: con la pregunta pendiente, lo nuevo fuera de la colocación propuesta se avisa al planificar sin rechazar", async (t) => {
  const root = await conPregunta(t);
  const misplaced = await planned(root, ["src/web/src/reglas/x.ts"]);
  assert.ok(misplaced.id, "no se rechaza");
  const [advisory] = advisoriesOf(misplaced);
  assert.match(advisory, /^ARCHITECTURE-PLACEMENT-ADVISORY: src\/web\/src\/reglas\/x\.ts no cae donde lo pondría Bulletproof React/);
  assert.match(advisory, /funcionalidad: src\/web\/src\/features\/\*\*/);
  assert.match(advisory, /pasa a exigirse cuando el propietario la elija/);
  assert.deepEqual(advisoriesOf(await planned(root, ["src/web/src/features/fotos/regla.ts"])), [], "dentro de su lugar no avisa");
  // work:update avisa con la misma regla.
  const { updateAuthorizedUnit } = await import("./support/planning.mjs");
  const updated = await updateAuthorizedUnit({ project: root, id: misplaced.id, reason: "Mover el helper a otra carpeta nueva",
    spec: { code_unit: { ...CODE_UNIT, id: misplaced.id, scope: { ...CODE_UNIT.scope, read_paths: ["src/**"], write_paths: ["src/web/src/ayudas/y.ts"] } } } });
  assert.match(advisoriesOf(updated)[0] ?? "", /src\/web\/src\/ayudas\/y\.ts no cae donde lo pondría/);
});

test("AQ2: sin pregunta pendiente, o con «Fijar la actual» recomendada, no hay aviso; con contrato, el mismo caso se rechaza", async (t) => {
  assert.deepEqual(advisoriesOf(await planned(await conPregunta(t, { recommended: null }), ["src/web/src/reglas/x.ts"])), []);
  assert.deepEqual(advisoriesOf(await planned(await conPregunta(t, { recommended: "Fijar la actual" }), ["src/web/src/reglas/x.ts"])), []);
  const { root } = await conContrato(t);
  await assert.rejects(planned(root, ["src/web/src/reglas/x.ts"]), /WORK-ARCHITECTURE-PLACEMENT/);
});

test("AQ2: lo que la entrega crea fuera de la colocación propuesta queda como aviso en el veredicto, sin reprobar", async (t) => {
  const root = await conPregunta(t);
  await startCodeRun({ project: root, workItemId: UNIT });
  await mkdir(join(root, "src", "web", "src", "reglas"), { recursive: true });
  await writeFile(join(root, "src", "web", "src", "reglas", "x.ts"), "export const x = 1;\n");
  await entregar(root);
  assert.equal((await aceptar(root, runner().run)).verdict, "PASS");
  const [advisory, ...rest] = (await readCodeRun(root, UNIT)).rounds[0].audit.architecture.placement_advisories;
  assert.deepEqual(rest, []);
  assert.match(advisory, /^ARCHITECTURE-PLACEMENT-ADVISORY: src\/web\/src\/reglas\/x\.ts no cae donde lo pondría Bulletproof React/);
});
