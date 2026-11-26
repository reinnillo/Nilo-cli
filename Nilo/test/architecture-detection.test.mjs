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

test("un proyecto sin apps con manifiesto no tiene nada que preguntar", async (t) => {
  const root = await project(t, { "README.md": "# Proyecto\n" });
  assert.equal(await architectureQuestionDue(root), null);
});
