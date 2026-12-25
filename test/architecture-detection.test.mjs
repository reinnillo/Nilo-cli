import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { technicalFragments } from "#core/plain-language";
import { composeContract, contractProblems, ecosystemApps, readArchitectureContract } from "#quality/architecture";
import { getWorkItem } from "#work/work-items";
import { detectAppArchitecture, ecosystemCrossings } from "#quality/architecture-detection";
import { PROJECT_GATE, answerHumanGate, readHumanGate } from "#work/human-gate";
import { applyArchitecture, proposeArchitecture } from "#work/architecture-gate";
import { architectureQuestionDue } from "#work/architecture-question";
import { planningSession } from "./support/planning.mjs";

// A2 (22.8.0): la exploración detecta la arquitectura de cada app y del
// ecosistema, y la pregunta al propietario con alternativas reales del catálogo.

async function project(t, files) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-deteccion-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "proyecto");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Detección" }));
  const root = await resolveProject(created);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return root;
}

const react = JSON.stringify({ name: "web", dependencies: { react: "18.0.0", vite: "5.0.0" } });
const service = JSON.stringify({ name: "api", dependencies: { express: "4.0.0" } });
const many = (prefix, count) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`${prefix}/m${index}.js`, `export const m${index} = ${index};\n`]));
const detect = (root, directory) => detectAppArchitecture(root, ecosystemApps(root).find((app) => app.directory === directory));

test("una app web por tipo, como la del #108, sale por tipo con su cajón de sastre y su recomendada", async (t) => {
  const root = await project(t, { "web/package.json": react, "web/src/pages/UsoFotos.jsx": "import { x } from '../lib/m1.js';\n",
    "web/src/components/Boton.jsx": "export const Boton = 1;\n", ...many("web/src/lib", 12) });
  const detection = detect(root, "web");
  assert.deepEqual([detection.kind, detection.shape], ["web", "por-tipo"]);
  assert.deepEqual(detection.catch_all.map((entry) => [entry.folder, entry.files]), [["web/src/lib", 12]]);
  assert.match(detection.catch_all[0].evidence, /^web\/src\/lib\/m\d+\.js:1$/);
});

test("por funcionalidad, con las importaciones de una a otra y su ruta:línea; FSD parcial; hexagonal; sin forma", async (t) => {
  const root = await project(t, {
    "feat/package.json": react,
    "feat/src/features/fotos/Lista.jsx": "import { x } from '../album/api.js';\nimport { y } from '@/features/perfil/y.js';\n",
    "feat/src/features/album/api.js": "export const x = 1;\n", "feat/src/features/perfil/y.js": "export const y = 1;\n",
    "fsd/package.json": react, "fsd/src/pages/a.js": "", "fsd/src/entities/b.js": "", "fsd/src/shared/c.js": "",
    "hex/package.json": service, "hex/src/domain/a.js": "", "hex/src/adapters/b.js": "",
    "nada/package.json": service, "nada/index.js": "",
  });
  const feat = detect(root, "feat");
  assert.equal(feat.shape, "por-funcionalidad");
  assert.deepEqual(feat.cross_feature.map((entry) => [entry.from, entry.to, entry.evidence]),
    [["fotos", "album", "feat/src/features/fotos/Lista.jsx:1"], ["fotos", "perfil", "feat/src/features/fotos/Lista.jsx:2"]]);
  assert.deepEqual([detect(root, "fsd").shape, detect(root, "fsd").partial], ["fsd", true]);
  assert.equal(detect(root, "hex").shape, "hexagonal");
  assert.equal(detect(root, "nada").shape, "ninguna");
});

test("entre apps, una importación directa de una a otra es un cruce con su ruta:línea; sin ella, ninguno", async (t) => {
  const root = await project(t, { "web/package.json": react, "web/src/a.js": "import { b } from '../../api/src/b.js';\n",
    "api/package.json": service, "api/src/b.js": "export const b = 1;\n" });
  assert.deepEqual(ecosystemCrossings(root), [{ from: "web", to: "api", evidence: "web/src/a.js:1" }]);
  const separate = await project(t, { "web/package.json": react, "web/src/a.js": "", "api/package.json": service, "api/src/b.js": "" });
  assert.deepEqual(ecosystemCrossings(separate), []);
});

test("architecture:propose pregunta por cada app y por el ecosistema en palabras del propietario, con la recomendada primero y fijar la actual siempre", async (t) => {
  const root = await project(t, { "web/package.json": react, "web/src/pages/a.jsx": "import { b } from '../../../api/src/b.js';\n", "web/src/components/b.jsx": "",
    ...many("web/src/lib", 11), "api/package.json": service, "api/src/b.js": "" });
  const sessionId = await planningSession(root);
  assert.deepEqual((await architectureQuestionDue(root)).apps, ["api", "web"]);
  const result = await proposeArchitecture({ project: root, sessionId });
  assert.deepEqual(result.asked.map((entry) => entry.key), ["architecture:api", "architecture:web", "architecture:ecosystem", "structure:check"]);
  const gate = await readHumanGate(root, PROJECT_GATE);
  const web = gate.questions.find((question) => question.key === "architecture:web");
  assert.deepEqual(web.options.map((option) => option.label), ["Bulletproof React", "Feature-Sliced Design", "Fijar la actual"]);
  assert.equal(web.recommended, "Bulletproof React");
  assert.match(web.question, /^La app «web» hoy está ordenada por tipo de archivo .*1 carpeta que mezcla de todo\. ¿Qué organización/);
  assert.match(web.options[0].description, /Lo comprobará ESLint, que hay que instalar\. Lo existente: lo que hoy no cumple \(1 cruces o carpetas mezcladas\)/);
  assert.match(web.options[1].description, /Steiger \(en beta\)/);
  assert.deepEqual(gate.questions.find((question) => question.key === "architecture:api").options.map((option) => option.label), ["Hexagonal", "Monolito modular", "Fijar la actual"]);
  const ecosystem = gate.questions.find((question) => question.key === "architecture:ecosystem");
  assert.match(ecosystem.question, /2 apps \(api, web\) y 1 de ellas usa el código de otra/);
  for (const question of gate.questions) {
    assert.deepEqual([question.question, ...question.options.flatMap((option) => [option.label, option.description])].flatMap(technicalFragments), [], question.key);
    assert.equal(question.retains, false, "la pregunta no retiene nada");
  }
  // Lo preguntado y sin responder no se repite, y next deja de proponerlo.
  assert.deepEqual((await proposeArchitecture({ project: root, sessionId })).asked, []);
  assert.equal(await architectureQuestionDue(root), null);
  // Con la respuesta, el contrato; y esa app ya no se pregunta: cambiarla es otra vía.
  await answerHumanGate({ project: root, initiative: PROJECT_GATE, questionId: web.id, choice: "Bulletproof React" });
  await answerHumanGate({ project: root, initiative: PROJECT_GATE, questionId: ecosystem.id, choice: "Fijar la actual" });
  await applyArchitecture({ project: root, sessionId });
  await assert.rejects(proposeArchitecture({ project: root, sessionId, app: "web" }), /ARCHITECTURE-ALREADY-CHOSEN: web ya tiene contrato \(bulletproof-react\)/);
});

test("next propone architecture_question a la sesión del propietario, no a una desatendida ni con todo preguntado", async (t) => {
  const root = await project(t, { "web/package.json": react, "web/src/components/a.jsx": "", "web/src/hooks/b.js": "" });
  const sessionId = await planningSession(root);
  const { nextAction } = await import("#work/next");
  const step = await nextAction({ project: root, sessionId });
  assert.deepEqual(step.architecture_question.apps, ["web"]);
  assert.equal(step.architecture_question.command, `nilo architecture:propose --session-id ${sessionId}`);
  assert.equal(step.architecture_question.guide, "architecture");
  await proposeArchitecture({ project: root, sessionId });
  assert.equal((await nextAction({ project: root, sessionId })).architecture_question, undefined);
});

// P1 (1.0.23): lo que el proyecto ya declaró sobre su arquitectura es evidencia, con ruta:línea.

const mentions = (detection) => detection.declared.documents.flatMap((document) => document.architectures.map((entry) => [entry.architecture, entry.evidence]));

test("un documento de arquitectura que nombra una del catálogo, un ADR y la configuración que ya hace cumplir fronteras entran con su ruta:línea", async (t) => {
  const root = await project(t, { "web/package.json": react, "web/src/components/a.jsx": "", "web/src/hooks/b.js": "",
    "web/ARCHITECTURE.md": "# Arquitectura\n\nEl código sigue Feature-Sliced Design.\nLas capas viven en `src/features` y `src/shared`.\n",
    "web/docs/adr/0001-puertos.md": "# 1. Organización del servidor\n\nUsamos puertos y adaptadores.\n",
    "web/.dependency-cruiser.cjs": "module.exports = { forbidden: [] };\n" });
  const detection = detect(root, "web");
  assert.deepEqual(mentions(detection), [["fsd@2.1", "web/ARCHITECTURE.md:3"], ["hexagonal", "web/docs/adr/0001-puertos.md:3"]]);
  assert.deepEqual(detection.declared.documents.map((document) => [document.path, document.kind, document.own]),
    [["web/ARCHITECTURE.md", "arquitectura", null], ["web/docs/adr/0001-puertos.md", "adr", null]]);
  assert.deepEqual(detection.declared.documents[0].locations, [{ path: "web/src/features", evidence: "web/ARCHITECTURE.md:4" }, { path: "web/src/shared", evidence: "web/ARCHITECTURE.md:4" }]);
  assert.deepEqual(detection.declared.enforcement, [{ tool: "dependency-cruiser", name: "dependency-cruiser", path: "web/.dependency-cruiser.cjs", evidence: "web/.dependency-cruiser.cjs:1" }]);
});

test("un documento de estructura sin arquitectura del catálogo es organización propia; un README sólo cuenta por su sección de estructura", async (t) => {
  const root = await project(t, { "web/package.json": react, "web/src/components/a.jsx": "",
    "web/docs/architecture/overview.md": "# Cómo está hecho\n\nCada pantalla tiene su carpeta en `src/screens`.\n",
    "web/README.md": "# Web\n\nUna app hexagonal de fotos.\n\n## Estructura de carpetas\n\nUsamos clean architecture.\n\n## Licencia\n\nMIT, nada de onion.\n",
    "api/package.json": service, "api/index.js": "", "api/README.md": "# API\n\nSigue Bulletproof React, dicen.\n\n## Instalación\n\nnpm i\n" });
  const web = detect(root, "web");
  assert.deepEqual(web.declared.documents.map((document) => [document.path, document.kind, document.own]),
    [["web/docs/architecture/overview.md", "arquitectura", "web/docs/architecture/overview.md:1"], ["web/README.md", "readme", null]]);
  // Del README sólo cuenta su sección de estructura: lo de la portada y lo de la licencia no.
  assert.deepEqual(mentions(web), [["clean", "web/README.md:7"]]);
  assert.deepEqual(detect(root, "api").declared, { documents: [], enforcement: [] });
});

test("cada configuración que hace cumplir fronteras entra con su herramienta; una de ESLint sin reglas de fronteras no; la de la raíz cuenta para la app", async (t) => {
  const root = await project(t, { "web/package.json": react, "web/src/a.js": "",
    "web/steiger.config.ts": "export default [];\n",
    "web/eslint.config.js": "export default [{\n  rules: {\n    'import/no-restricted-paths': ['error', { zones: [] }],\n  },\n}];\n",
    "web/project.json": "{\n  \"name\": \"web\",\n  \"tags\": [\"scope:web\"]\n}\n",
    "api/package.json": service, "api/index.js": "", "api/eslint.config.mjs": "export default [{ rules: { semi: 'error' } }];\n",
    "movil/package.json": service, "movil/index.js": "", "movil/.eslintrc.json": "{\n  \"rules\": {\n    \"@nx/enforce-module-boundaries\": \"error\"\n  }\n}\n",
    "turbo.json": "{\n  \"boundaries\": { \"tags\": {} }\n}\n", ".dependency-cruiser.json": "{ \"forbidden\": [] }\n" });
  const enforcement = (directory) => detect(root, directory).declared.enforcement.map((entry) => [entry.tool, entry.evidence]);
  assert.deepEqual(enforcement("web"), [["steiger", "web/steiger.config.ts:1"], ["eslint", "web/eslint.config.js:3"], [null, "web/project.json:3"],
    ["dependency-cruiser", ".dependency-cruiser.json:1"], [null, "turbo.json:2"]]);
  // ESLint sólo con reglas de estilo no hace cumplir fronteras.
  assert.deepEqual(enforcement("api"), [["dependency-cruiser", ".dependency-cruiser.json:1"], [null, "turbo.json:2"]]);
  assert.deepEqual(enforcement("movil"), [[null, "movil/.eslintrc.json:3"], ["dependency-cruiser", ".dependency-cruiser.json:1"], [null, "turbo.json:2"]]);
});

test("un ARCHITECTURE.md en la raíz del proyecto cuenta para cada app", async (t) => {
  const root = await project(t, { "web/package.json": react, "web/src/a.js": "", "api/package.json": service, "api/index.js": "",
    "ARCHITECTURE.md": "# Arquitectura\n\nEl servidor es un monolito modular; la web, `web/src/features`.\n" });
  assert.deepEqual(mentions(detect(root, "api")), [["modular-monolith", "ARCHITECTURE.md:3"]]);
  assert.deepEqual(detect(root, "web").declared.documents[0].locations, [{ path: "web/src/features", evidence: "ARCHITECTURE.md:3" }]);
  assert.deepEqual(detect(root, "api").declared.documents[0].locations, []);
});

// P2 (1.0.23): la propuesta pone primero lo declarado y la adopción usa la comprobación que el proyecto ya tiene.

const webQuestion = async (root) => (await readHumanGate(root, PROJECT_GATE)).questions.find((question) => question.key === "architecture:web");

test("con un documento que nombra Feature-Sliced Design y dependency-cruiser ya configurado, va primera y la adopción usa esa configuración", async (t) => {
  const root = await project(t, { "web/package.json": react, "web/src/pages/a.jsx": "", "web/src/components/b.jsx": "", ...many("web/src/lib", 11),
    "web/ARCHITECTURE.md": "# Arquitectura\n\nEl código sigue Feature-Sliced Design.\n", "web/.dependency-cruiser.cjs": "module.exports = { forbidden: [] };\n" });
  const sessionId = await planningSession(root);
  const result = await proposeArchitecture({ project: root, sessionId });
  assert.deepEqual(result.detections[0].declared.documents[0].architectures, [{ architecture: "fsd@2.1", evidence: "web/ARCHITECTURE.md:3" }]);
  const web = await webQuestion(root);
  assert.deepEqual(web.options.map((option) => option.label), ["Feature-Sliced Design", "Bulletproof React", "Fijar la actual"]);
  assert.equal(web.recommended, "Feature-Sliced Design");
  assert.match(web.options[0].description, /Es la que describe el documento de arquitectura del proyecto, en su línea 3\./);
  // La que el proyecto ya tiene, y no una segunda herramienta.
  assert.match(web.options[0].description, /Lo comprobará dependency-cruiser, que el proyecto ya tiene configurado\./);
  assert.match(web.options[1].description, /Lo comprobará dependency-cruiser, que el proyecto ya tiene configurado\./);
  await answerHumanGate({ project: root, initiative: PROJECT_GATE, questionId: web.id, choice: "Feature-Sliced Design" });
  await applyArchitecture({ project: root, sessionId });
  const contract = await readArchitectureContract(root, "web");
  assert.deepEqual([contract.check.tool, contract.check.config, contract.check.command, contract.baseline],
    ["dependency-cruiser", "web/.dependency-cruiser.cjs", "npx depcruise src --config .dependency-cruiser.cjs --ignore-known", "web/.dependency-cruiser-known-violations.json"]);
  assert.ok(contract.protected_paths.includes("web/.dependency-cruiser.cjs"));
  assert.deepEqual(contractProblems(root, contract), []);
  const { item } = await getWorkItem(root, contract.adoption.unit);
  assert.deepEqual(item.code_unit.scope.write_paths, ["web/.dependency-cruiser-known-violations.json", "web/.dependency-cruiser.cjs", "web/package-lock.json", "web/package.json"].sort());
  assert.match(item.code_unit.implementation_guidance.required.join("\n"), /ya existe en web\/\.dependency-cruiser\.cjs: extiéndela en su sitio/);
});

test("un documento de estructura propio pone primero fijar la actual, citándolo", async (t) => {
  const root = await project(t, { "web/package.json": react, "web/src/components/a.jsx": "", "web/src/hooks/b.js": "",
    "web/docs/architecture.md": "# Cómo está hecho\n\nCada pantalla tiene su carpeta.\n" });
  await proposeArchitecture({ project: root, sessionId: await planningSession(root) });
  const web = await webQuestion(root);
  assert.deepEqual(web.options.map((option) => option.label), ["Fijar la actual", "Bulletproof React", "Feature-Sliced Design"]);
  assert.equal(web.recommended, "Fijar la actual");
  assert.match(web.options[0].description, /Es la organización que describe el documento de arquitectura del proyecto, en su línea 1\./);
});

test("con la configuración de la herramienta ya en la app o en la raíz, el contrato la usa con su comando, y sin nada es el de siempre", async (t) => {
  const root = await project(t, {
    "web/package.json": JSON.stringify({ name: "web", dependencies: { react: "18.0.0" }, scripts: { "lint:imports": "eslint src --max-warnings 0" } }),
    "web/src/a.js": "", "web/eslint.config.mjs": "export default [{ rules: { semi: 'error' } }];\n",
    "api/package.json": service, "api/src/b.js": "", ".dependency-cruiser.json": "{ \"forbidden\": [] }\n",
    "cli/package.json": service, "cli/src/c.js": "" });
  // ESLint sin reglas de fronteras sigue siendo la configuración de su herramienta: se extiende, con el comando del proyecto.
  const web = composeContract(root, { directory: "web", ecosystem: "npm", architecture: "bulletproof-react" });
  assert.deepEqual([web.check.config, web.check.command, web.baseline], ["web/eslint.config.mjs", "npm run lint:imports", "web/eslint-suppressions.json"]);
  assert.ok(web.protected_paths.includes("web/eslint.config.mjs"));
  // La de la raíz cuenta para la app, con su ruta desde la app.
  const api = composeContract(root, { directory: "api", ecosystem: "npm", architecture: "hexagonal" });
  assert.deepEqual([api.check.config, api.check.command], [".dependency-cruiser.json", "npx depcruise src --config ../.dependency-cruiser.json --ignore-known"]);
  assert.ok(api.protected_paths.includes(".dependency-cruiser.json"));
  // Una herramienta que sirve para cualquier arquitectura y ya comprueba fronteras sustituye a la del catálogo.
  assert.equal(composeContract(root, { directory: "cli", ecosystem: "npm", architecture: "fsd@2.1" }).check.tool, "dependency-cruiser");
  // Sin nada declarado: la herramienta del catálogo, como en 22.8.0.
  const bare = await project(t, { "cli/package.json": service, "cli/src/c.js": "" });
  const fsd = composeContract(bare, { directory: "cli", ecosystem: "npm", architecture: "fsd@2.1" });
  assert.deepEqual([fsd.check.tool, fsd.check.command, fsd.check.config], ["Steiger", "npx steiger ./src", undefined]);
});

test("un proyecto sin apps con manifiesto no tiene nada que preguntar", async (t) => {
  const root = await project(t, { "README.md": "# Proyecto\n" });
  assert.equal(await architectureQuestionDue(root), null);
});

// AQ1 (1.4.1): la propuesta sólo veía lo que existía, y una pregunta respondida con texto propio bastaba para que
// next no la pidiera nunca más, aunque architecture:apply no pudiera convertirla en contrato.
test("AQ1: lo planificado cuenta como evidencia de carpetas: una app sin código recibe recomendación por lo que va a tener", async (t) => {
  const service = JSON.stringify({ name: "api", dependencies: { express: "4.0.0" } });
  const root = await project(t, { "api/package.json": service });
  const app = ecosystemApps(root).find((entry) => entry.directory === "api");
  assert.equal(detectAppArchitecture(root, app).shape, "ninguna", "sin lo planificado no hay forma");
  const planned = ["api/src/domain/**", "api/src/application/casos/crear.js", "api/src/infrastructure/db.js"];
  const detection = detectAppArchitecture(root, app, undefined, { planned });
  assert.equal(detection.shape, "capas");
  assert.deepEqual(detection.planned, [...planned].sort());
  assert.deepEqual(detection.folders.map(({ name, files, planned: count }) => [name, files, count]).sort(),
    [["application", 0, 1], ["domain", 0, 1], ["infrastructure", 0, 1]]);
  assert.deepEqual(detection.catch_all, [], "lo planificado no es código que mida el cajón de sastre");

  const { addAuthorizedWorkItem } = await import("./support/planning.mjs");
  const { CODE_UNIT } = await import("./support/code-cycle.mjs");
  const write = (paths) => ({ kind: "code", assignedRole: "developer", goal: "Construir el servicio desde cero",
    codeUnit: { ...CODE_UNIT, scope: { ...CODE_UNIT.scope, read_paths: paths, write_paths: paths } }, readSet: paths, writeSet: paths,
    acceptance: CODE_UNIT.acceptance.checks, tests: ["node --version"] });
  await addAuthorizedWorkItem({ project: root, ...write(["api/src/domain/**"]) });
  await addAuthorizedWorkItem({ project: root, ...write(["api/src/application/**", "api/src/infrastructure/**"]) });
  await addAuthorizedWorkItem({ project: root, ...write(["herramientas/generar.js"]) });
  const sessionId = await planningSession(root);
  const proposal = await proposeArchitecture({ project: root, sessionId });
  assert.deepEqual(proposal.planned_without_app, ["herramientas/generar.js"], "lo que no cae en ninguna app se nombra, sin inventarla");
  const question = (await readHumanGate(root, PROJECT_GATE)).questions.find((entry) => entry.key === "architecture:api");
  assert.equal(question.recommended, "Clean Architecture", "sin lo planificado sería Hexagonal");
  assert.match(question.question, /La app «api» aún no tiene código; lo planificado crea application, domain, infrastructure/);
});

test("AQ1: una pregunta respondida con texto propio vuelve a pedirse; una con opción, no", async (t) => {
  const root = await project(t, { "web/package.json": react, "web/src/components/a.jsx": "", "web/src/hooks/b.js": "" });
  const sessionId = await planningSession(root);
  await proposeArchitecture({ project: root, sessionId });
  assert.equal(await architectureQuestionDue(root), null);
  const first = (await readHumanGate(root, PROJECT_GATE)).questions.find((entry) => entry.key === "architecture:web");
  await answerHumanGate({ project: root, initiative: PROJECT_GATE, questionId: first.id, other: "Quiero algo parecido a lo de mi otro proyecto" });
  const applied = await applyArchitecture({ project: root, sessionId });
  assert.match(applied.skipped[0].why, /texto propio/);
  assert.deepEqual(await architectureQuestionDue(root), { apps: ["web"] }, "sin contrato y sin pregunta viva, se vuelve a pedir");
  const { asked } = await proposeArchitecture({ project: root, sessionId });
  assert.deepEqual(asked.map((entry) => entry.key), ["architecture:web"]);
  const second = (await readHumanGate(root, PROJECT_GATE)).questions.filter((entry) => entry.key === "architecture:web").at(-1);
  assert.notEqual(second.id, first.id);
  await answerHumanGate({ project: root, initiative: PROJECT_GATE, questionId: second.id, choice: second.recommended });
  assert.equal(await architectureQuestionDue(root), null, "respondida con una opción, la aplica architecture:apply");
});
