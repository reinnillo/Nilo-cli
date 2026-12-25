import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { UNATTENDED_ENV } from "#autonomy/machine";
import { PROJECT_GATE, addQuestions, answerHumanGate } from "#work/human-gate";
import { writeDecision } from "#work/reservations";
import { ARCHITECTURES, ARCHITECTURE_IDS, composeContract, contractFor, contractProblems, listArchitectureContracts, placementOf,
  readArchitectureContract } from "#quality/architecture";
import { applyArchitecture, architectureQuestionKey, showArchitecture } from "#work/architecture-gate";
import { planningSession } from "./support/planning.mjs";

// A1 (22.8.0): el contrato de arquitectura, uno por app y uno del ecosistema,
// que sólo escribe la respuesta del propietario.

async function ecosystem(t, apps = { web: { dependencies: { react: "18.0.0" } }, api: { dependencies: { express: "4.0.0" } } }) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-arquitectura-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "ecosistema");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Ecosistema" }));
  const root = await resolveProject(created);
  for (const [name, manifest] of Object.entries(apps)) {
    await mkdir(join(root, name, "src", "lib"), { recursive: true });
    await writeFile(join(root, name, "package.json"), JSON.stringify({ name, ...manifest }));
    await writeFile(join(root, name, "src", "lib", "util.js"), "export const x = 1;\n");
  }
  return { root, sessionId: await planningSession(root) };
}

/** La pregunta de arquitectura de una app, respondida por el propietario. */
async function answered(root, directory, choice, options = ["Bulletproof React", "Feature-Sliced Design", "Fijar la actual"]) {
  const gate = await addQuestions(root, PROJECT_GATE, [{ key: architectureQuestionKey(directory), kind: "decision", header: "Arquitectura", retains: false,
    question: `¿Qué organización quieres para la app «${directory}»?`,
    options: options.map((label) => ({ label, description: ARCHITECTURES[Object.keys(ARCHITECTURES).find((id) => ARCHITECTURES[id].title === label)]?.change ?? "Las apps no se usan entre sí" })) }],
  { source: "nilo" });
  const question = gate.questions.at(-1);
  await answerHumanGate({ project: root, initiative: PROJECT_GATE, questionId: question.id, choice });
  return question;
}

test("cada arquitectura del catálogo compone un contrato válido para una app de su ecosistema", async (t) => {
  const { root } = await ecosystem(t);
  for (const architecture of ARCHITECTURE_IDS) {
    const contract = { ...composeContract(root, { directory: "web", ecosystem: "npm", architecture }), adoption: null,
      decided_by: { gate: PROJECT_GATE, question_id: "Q-001", choice: ARCHITECTURES[architecture].title, answered_at: new Date().toISOString() } };
    assert.deepEqual(contractProblems(root, contract), [], architecture);
    assert.ok(contract.protected_paths.includes(".Nilo/architecture/**"), "el contrato se protege a sí mismo");
    assert.ok(Object.values(contract.placement).flat().every((glob) => glob.startsWith("web/")), `${architecture}: todo cae dentro de la app`);
  }
  // Bulletproof con su herramienta: su configuración y su registro quedan protegidos.
  const bulletproof = composeContract(root, { directory: "web", ecosystem: "npm", architecture: "bulletproof-react" });
  assert.equal(bulletproof.baseline, "web/eslint-suppressions.json");
  assert.ok(bulletproof.protected_paths.includes("web/eslint.config.js"));
  assert.equal(placementOf(bulletproof, "web/src/features/fotos/api/subir.js"), "funcionalidad");
  assert.equal(placementOf(bulletproof, "web/src/sueltos/regla.js"), null);
  // Fijar la actual: sus partes son las carpetas de hoy, sin herramienta.
  const current = composeContract(root, { directory: "web", ecosystem: "npm", architecture: "current" });
  assert.deepEqual(current.units, [{ name: "lib", path: "web/src/lib" }]);
  assert.equal(current.check, null);
  // Sin herramienta para su ecosistema (una app Go), el contrato lo dice: sólo colocación.
  assert.equal(composeContract(root, { directory: "api", ecosystem: "go", architecture: "hexagonal" }).check, null);
});

test("un contrato inválido se rechaza por campo, y una app que no existe también", async (t) => {
  const { root } = await ecosystem(t);
  const base = { ...composeContract(root, { directory: "web", ecosystem: "npm", architecture: "bulletproof-react" }), adoption: null,
    decided_by: { gate: PROJECT_GATE, question_id: "Q-001", choice: "Bulletproof React", answered_at: new Date().toISOString() } };
  assert.match(contractProblems(root, { ...base, architecture: "mvc" }).join("; "), /architecture es una de/);
  assert.match(contractProblems(root, { ...base, decided_by: undefined }).join("; "), /decided_by lleva la pregunta/);
  assert.match(contractProblems(root, { ...base, placement: { pantalla: ["api/src/**"] } }).join("; "), /fuera de la app web/);
  assert.match(contractProblems(root, { ...base, inventado: true }).join("; "), /inventado es una clave desconocida/);
  assert.match(contractProblems(root, { ...base, app: "movil" }).join("; "), /la app movil no existe/);
});

test("sin respuesta del propietario, architecture:apply se niega; con ella, el contrato queda con quién lo decidió", async (t) => {
  const { root, sessionId } = await ecosystem(t);
  await assert.rejects(applyArchitecture({ project: root, sessionId }), /ARCHITECTURE-OWNER-REQUIRED: no hay ninguna respuesta del propietario/);
  const question = await answered(root, "web", "Bulletproof React");
  const result = await applyArchitecture({ project: root, sessionId });
  assert.deepEqual(result.applied.map((entry) => [entry.app, entry.architecture, entry.version]), [["web", "bulletproof-react", 1]]);
  const contract = await readArchitectureContract(root, "web");
  assert.deepEqual([contract.decided_by.question_id, contract.decided_by.choice], [question.id, "Bulletproof React"]);
  assert.ok(existsSync(join(root, ".Nilo", "architecture", "app-web.json")));
  // Aplicarla otra vez no hace nada nuevo: sin otra respuesta, se niega.
  await assert.rejects(applyArchitecture({ project: root, sessionId }), /ARCHITECTURE-OWNER-REQUIRED/);
  const shown = await showArchitecture({ project: root });
  assert.deepEqual(shown.without_contract, ["api"]);
  assert.equal(shown.apps.find((entry) => entry.app === "web").architecture, "bulletproof-react");
  assert.equal(contractFor(await listArchitectureContracts(root), "web/src/app/main.jsx").app, "web");
  assert.equal(contractFor(await listArchitectureContracts(root), "api/src/index.js"), null);
});

test("en una sesión desatendida architecture:apply se niega aunque haya respuesta", async (t) => {
  const { root, sessionId } = await ecosystem(t);
  await answered(root, "web", "Feature-Sliced Design");
  await assert.rejects(applyArchitecture({ project: root, sessionId, env: { [UNATTENDED_ENV]: "1" } }), /ARCHITECTURE-OWNER-REQUIRED: una sesión desatendida/);
  assert.equal(await readArchitectureContract(root, "web"), null);
});

test("un agente no escribe el contrato: el gate de escritura deniega .Nilo/architecture/ con su vía", async (t) => {
  const { root } = await ecosystem(t);
  for (const path of [".Nilo/architecture/app-web.json", ".Nilo/architecture/ecosystem.json", ".Nilo/architecture/history/app-web.1.json"]) {
    const verdict = await writeDecision(root, path, { agentId: "dev-1" });
    assert.equal(verdict.decision, "deny", path);
    assert.match(verdict.reason, /contrato de arquitectura que eligió el propietario: sólo cambia con su respuesta del Human-Gate y nilo architecture:apply/);
  }
});

test("el contrato del ecosistema declara sus apps y qué puede usar cada una de otra", async (t) => {
  const { root, sessionId } = await ecosystem(t);
  const gate = await addQuestions(root, PROJECT_GATE, [{ key: architectureQuestionKey("ecosystem"), kind: "decision", header: "Ecosistema", retains: false,
    question: "¿Cómo quieres que se relacionen las apps del proyecto?",
    options: [{ label: "Apps independientes", description: "Ninguna usa el código de otra" }, { label: "Fijar la actual", description: "Se conserva cómo se relacionan hoy" }] }],
  { source: "nilo" });
  await answerHumanGate({ project: root, initiative: PROJECT_GATE, questionId: gate.questions.at(-1).id, choice: "Fijar la actual" });
  await applyArchitecture({ project: root, sessionId, crossings: async () => [{ from: "web", to: "api", evidence: "web/src/lib/util.js:1" }] });
  const contract = await readArchitectureContract(root, "ecosystem");
  assert.equal(contract.scope, "ecosystem");
  assert.deepEqual(contract.apps.map((app) => [app.directory, app.depends_on]), [["api", []], ["web", ["api"]]]);
  const schema = JSON.parse(await readFile(join(root, ".Nilo", "schema", "architecture-contract.schema.json"), "utf8"));
  assert.ok(schema.properties.architecture.enum.includes("independent-apps"), "la instalación trae el schema del contrato");
});

// A3 (22.8.0): adoptar es una unit de refactor que instala la comprobación de
// la arquitectura elegida y registra lo existente con la propia herramienta.
test("aplicar una arquitectura con herramienta abre su unit de adopción, una reorganización que la instala y registra lo existente", async (t) => {
  const { checkEnforced } = await import("#quality/architecture");
  const { getWorkItem } = await import("#work/work-items");
  const { root, sessionId } = await ecosystem(t, { web: { dependencies: { react: "18.0.0" } }, api: { dependencies: { express: "4.0.0" } },
    worker: { dependencies: {} } });
  await answered(root, "web", "Bulletproof React");
  await answered(root, "api", "Hexagonal", ["Hexagonal", "Monolito modular", "Fijar la actual"]);
  await answered(root, "worker", "Fijar la actual");
  const result = await applyArchitecture({ project: root, sessionId });
  const web = await readArchitectureContract(root, "web");
  assert.deepEqual([web.adoption.initiative, web.adoption.kind], ["arquitectura-web", "adopcion"]);
  const { item } = await getWorkItem(root, web.adoption.unit);
  assert.equal(item.kind, "code");
  assert.equal(item.code_unit.intent, "refactor", "adoptar conserva el comportamiento");
  assert.equal(item.code_unit.acceptance.test_command, "npm --prefix web ls eslint eslint-plugin-import");
  assert.ok(["web/eslint.config.js", "web/eslint-suppressions.json", "web/package.json"].every((path) => item.code_unit.scope.write_paths.includes(path)));
  assert.match(item.code_unit.implementation_guidance.required.join("\n"), /npx eslint src --suppress-all .*sólo puede encoger/);
  // La comprobación rige cuando la adopción llega a DONE: antes, la herramienta todavía no está.
  assert.equal(await checkEnforced(web, async () => "READY"), false);
  assert.equal(await checkEnforced(web, async () => "DONE"), true);
  // Hexagonal con dependency-cruiser y su registro de violaciones conocidas.
  const api = await readArchitectureContract(root, "api");
  assert.equal(api.baseline, "api/.dependency-cruiser-known-violations.json");
  assert.match((await getWorkItem(root, api.adoption.unit)).item.code_unit.implementation_guidance.required.join("\n"), /--output-type baseline/);
  // Fijar la actual no tiene herramienta: no hay unit de adopción y rige sólo la colocación.
  const worker = await readArchitectureContract(root, "worker");
  assert.deepEqual([worker.check, worker.adoption], [null, null]);
  assert.deepEqual(result.applied.map((entry) => entry.adoption?.kind ?? null).sort(), [null, "adopcion", "adopcion"].sort());
});

test("una app de un ecosistema sin herramienta para su arquitectura no abre adopción: el contrato dice que sólo rige la colocación", async (t) => {
  const { root, sessionId } = await ecosystem(t, {});
  await mkdir(join(root, "svc", "internal"), { recursive: true });
  await writeFile(join(root, "svc", "go.mod"), "module svc\n");
  await answered(root, "svc", "Hexagonal", ["Hexagonal", "Monolito modular", "Fijar la actual"]);
  await applyArchitecture({ project: root, sessionId });
  const contract = await readArchitectureContract(root, "svc");
  assert.deepEqual([contract.architecture, contract.check, contract.adoption], ["hexagonal", null, null]);
});

// A6 (22.8.0): sólo el propietario cambia la arquitectura. El cambio es otra
// respuesta suya, que abre una initiative de migración separada de las features.
test("cambiar la arquitectura es otra respuesta del propietario: versiona el contrato y abre una migración propia", async (t) => {
  const { proposeArchitecture, KEEP_CURRENT } = await import("#work/architecture-gate");
  const { contractHistory } = await import("#quality/architecture");
  const { readHumanGate } = await import("#work/human-gate");
  const { getWorkItem } = await import("#work/work-items");
  const { root, sessionId } = await ecosystem(t);
  await answered(root, "web", "Bulletproof React");
  await applyArchitecture({ project: root, sessionId });
  await assert.rejects(proposeArchitecture({ project: root, sessionId, change: true }), /ARCHITECTURE-CHANGE-APP-REQUIRED/);
  await assert.rejects(proposeArchitecture({ project: root, sessionId, change: true, app: "api" }), /ARCHITECTURE-NOT-CHOSEN: api/);
  await proposeArchitecture({ project: root, sessionId, change: true, app: "web" });
  const question = (await readHumanGate(root, PROJECT_GATE)).questions.find((entry) => entry.key === "architecture-change:web");
  assert.deepEqual(question.options.map((option) => option.label), ["Feature-Sliced Design", "Fijar la actual", KEEP_CURRENT]);
  assert.equal(question.recommended, KEEP_CURRENT, "no cambiar es lo que se recomienda: cambiar es una decisión del propietario");
  await answerHumanGate({ project: root, initiative: PROJECT_GATE, questionId: question.id, choice: "Feature-Sliced Design" });
  const result = await applyArchitecture({ project: root, sessionId });
  assert.deepEqual(result.applied[0].replaced, { architecture: "bulletproof-react", version: 1 });
  const contract = await readArchitectureContract(root, "web");
  assert.deepEqual([contract.architecture, contract.version, contract.adoption.initiative, contract.adoption.kind], ["fsd@2.1", 2, "arquitectura-web-v2", "migracion"]);
  assert.deepEqual((await contractHistory(root, "web")).map((entry) => [entry.version, entry.architecture]), [[1, "bulletproof-react"]]);
  assert.equal((await getWorkItem(root, contract.adoption.unit)).item.code_unit.intent, "refactor");
  // Mientras dura la migración, lo nuevo ya sigue el contrato nuevo: un hook compartido de Bulletproof no cabe en FSD.
  const { placementOf } = await import("#quality/architecture");
  assert.equal(placementOf(contract, "web/src/hooks/useFotos.js"), null);
  assert.equal(placementOf(contract, "web/src/features/fotos/ui/Lista.jsx"), "accion");
});

test("conservar la elegida no cambia nada, y ninguna vía lateral cambia el contrato", async (t) => {
  const { proposeArchitecture, KEEP_CURRENT } = await import("#work/architecture-gate");
  const { readHumanGate } = await import("#work/human-gate");
  const { root, sessionId } = await ecosystem(t);
  await answered(root, "web", "Bulletproof React");
  await applyArchitecture({ project: root, sessionId });
  await proposeArchitecture({ project: root, sessionId, change: true, app: "web" });
  const question = (await readHumanGate(root, PROJECT_GATE)).questions.find((entry) => entry.key === "architecture-change:web");
  await answerHumanGate({ project: root, initiative: PROJECT_GATE, questionId: question.id, choice: KEEP_CURRENT });
  const kept = await applyArchitecture({ project: root, sessionId });
  assert.match(kept.skipped[0].why, /el propietario conserva bulletproof-react en web/);
  assert.equal((await readArchitectureContract(root, "web")).version, 1);
  // work:update no tiene un campo de arquitectura, decision:record escribe en una unit y no en el contrato,
  // una sesión desatendida no aplica nada y un agente no lo escribe a mano.
  const { updateAuthorizedUnit } = await import("./support/planning.mjs");
  const { recordDecision } = await import("#work/role-decision");
  const adoption = (await readArchitectureContract(root, "web")).adoption.unit;
  await assert.rejects(updateAuthorizedUnit({ project: root, id: adoption, reason: "Pasar la app a Feature-Sliced Design", spec: { architecture: "fsd@2.1" } }),
    /architecture: no es un campo de la unit/);
  await recordDecision({ project: root, id: adoption, sessionId, decision: "La app web pasa a Feature-Sliced Design desde hoy" });
  assert.equal((await readArchitectureContract(root, "web")).architecture, "bulletproof-react");
  await assert.rejects(applyArchitecture({ project: root, sessionId, env: { [UNATTENDED_ENV]: "1" } }), /ARCHITECTURE-OWNER-REQUIRED/);
  assert.equal((await writeDecision(root, ".Nilo/architecture/app-web.json", { agentId: null })).decision, "deny");
});
