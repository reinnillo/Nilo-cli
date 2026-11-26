import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { technicalFragments } from "#core/plain-language";
import { ecosystemApps } from "#quality/architecture";
import { detectAppArchitecture, ecosystemCrossings } from "#quality/architecture-detection";
import { PROJECT_GATE, answerHumanGate, readHumanGate } from "#work/human-gate";
import { applyArchitecture, architectureQuestionDue, proposeArchitecture } from "#work/architecture-gate";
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

test("un proyecto sin apps con manifiesto no tiene nada que preguntar", async (t) => {
  const root = await project(t, { "README.md": "# Proyecto\n" });
  assert.equal(await architectureQuestionDue(root), null);
});
