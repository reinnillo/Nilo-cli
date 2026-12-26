import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { harnessPaths, resolveProject } from "#core/paths";
import { technicalFragments } from "#core/plain-language";
import { readGuide } from "#agents/guides";
import { ALREADY, AS_TODAY, SIGNAL_IDS, SUGGESTIONS, YES, answerStatus, readSignals, suggestedBy, suggestionQuestion } from "#quality/suggestion-catalog";
import { PROJECT_GATE, answerHumanGate, readHumanGate } from "#work/human-gate";
import { nextAction } from "#work/next";
import { applySuggestion, listSuggestions, proposeSuggestion, suggestionDue } from "#work/suggestions";
import { addWorkItemAsPlanner, planningSession } from "./support/planning.mjs";

/** SG1 (1.8.0): Nilo sugiere lo que el proyecto va a necesitar, una vez, y manda lo que el propietario conteste. */

async function project(t, files = {}) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-sugerencias-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "proyecto");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Sugerencias" }));
  const root = await resolveProject(created);
  const write = async (more) => { for (const [path, content] of Object.entries(more)) { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), content); } };
  await write(files);
  const git = (...args) => execFileSync("git", ["-c", "user.name=Prueba", "-c", "user.email=prueba@example.com", ...args], { cwd: root, stdio: "ignore" });
  git("init", "-q", "-b", "main"); git("config", "user.name", "Prueba"); git("config", "user.email", "prueba@example.com"); git("add", "-A"); git("commit", "-qm", "inicio");
  return { root, write, sessionId: await planningSession(root) };
}
const answer = async (root, choice) => {
  const question = (await readHumanGate(root, PROJECT_GATE)).questions.findLast((entry) => !entry.answer);
  await answerHumanGate({ project: root, initiative: PROJECT_GATE, questionId: question.id, ...choice });
};
const statusOf = async (root, id) => (await listSuggestions({ project: root })).suggestions.find((entry) => entry.id === id);

const DATA = { "api/package.json": JSON.stringify({ name: "api", dependencies: { pg: "8.0.0" } }) };
const PUBLISHED = { ...DATA, "fly.toml": "app = 'tienda'\n" };
const COPIES = { "scripts/respaldo.sh": "#!/bin/sh\npg_dump tienda > copia.sql\n" };

test("guarda datos y se publica sin copias: la pregunta sale una vez, y «Seguir como hoy» la cierra", async (t) => {
  const { root, sessionId } = await project(t, PUBLISHED);
  const { suggestion } = await nextAction({ project: root, sessionId });
  assert.deepEqual([suggestion.id, suggestion.guide, suggestion.because.map((entry) => [entry.signal, entry.seen_in])],
    ["copias", "suggestions", [["guarda-datos", "api/package.json"], ["se-publica", "fly.toml"]]]);
  assert.equal(suggestion.command, `nilo suggest:propose --session-id ${sessionId}`);
  const proposed = await proposeSuggestion({ project: root, sessionId });
  assert.deepEqual([proposed.suggestion, proposed.asked.length], ["copias", 1]);
  assert.deepEqual((await proposeSuggestion({ project: root, sessionId })).asked, [], "mientras espera respuesta no se pregunta ninguna otra");
  assert.equal((await nextAction({ project: root, sessionId })).suggestion, undefined);
  const [question] = (await readHumanGate(root, PROJECT_GATE)).questions;
  assert.deepEqual([question.options.map((option) => option.label), question.recommended, question.retains], [[YES, ALREADY, AS_TODAY], YES, false]);
  await answer(root, { choice: AS_TODAY });
  assert.equal((await statusOf(root, "copias")).status, "declined");
  assert.notEqual((await suggestionDue(root))?.id, "copias");
  assert.equal((await proposeSuggestion({ project: root, sessionId })).suggestion, "pruebas", "después, la siguiente");
  await answer(root, { choice: ALREADY });
  assert.equal(await suggestionDue(root), null);
  assert.deepEqual((await proposeSuggestion({ project: root, sessionId })).asked, []);
});

test("lo que ya está resuelto o no hace falta no se sugiere", async (t) => {
  const solved = await project(t, { ...PUBLISHED, ...COPIES, "compose.staging.yml": "services:\n  api:\n    image: api\n" });
  assert.equal(await suggestionDue(solved.root), null);
  assert.deepEqual([(await statusOf(solved.root, "copias")).seen_in, (await statusOf(solved.root, "pruebas")).seen_in], ["scripts/respaldo.sh", "compose.staging.yml"]);
  const local = await project(t, DATA);
  assert.equal(await suggestionDue(local.root), null, "una base en un proyecto que no se publica no dice nada");
  assert.equal((await statusOf(local.root, "copias")).status, "not-needed");
  assert.equal(await suggestionDue((await project(t)).root), null);
});

test("en una carpeta vacía la señal la declara la initiative; aceptarla no instala nada, y next pide planificarla", async (t) => {
  const { root, sessionId } = await project(t);
  const unit = { goal: "Decidir cómo se guardan los pedidos", kind: "general", risk: "low", assignedRole: "orchestrator", deliverable: "report", writeSet: ["docs/pedidos.md"],
    acceptance: ["El documento dice dónde se guardan"], stream: { id: "tienda", title: "Tienda" }, initiativePurpose: "Guardar los pedidos de la tienda", initiativeRelease: "Los pedidos no se pierden",
    phaseTitle: "Análisis", phaseKind: "planeacion", phaseDeliverable: "La decisión escrita", phaseExitCriteria: "La decisión está revisada", blockTitle: "Decidir", blockScope: ["docs/**"] };
  await assert.rejects(addWorkItemAsPlanner({ project: root, initiativeId: "pedidos", ...unit, initiativeSignals: ["base-de-datos"] }), /signals es una lista sin repetir de guarda-datos, tiene-usuarios, se-publica, varios-servicios/);
  await addWorkItemAsPlanner({ project: root, initiativeId: "pedidos", ...unit, initiativeSignals: ["guarda-datos"] });
  const tree = JSON.parse(await readFile(join(harnessPaths(root).queue, "pedidos", "initiative.json"), "utf8"));
  assert.deepEqual(tree.signals, ["guarda-datos"]);
  const due = await suggestionDue(root);
  assert.deepEqual([due.id, due.because], ["copias", [{ signal: "guarda-datos", means: "guarda datos que se perderían", declared_by: "pedidos" }]]);
  assert.equal(await suggestionDue(root, { quiet: false }), null, "con alguien trabajando, espera");
  await proposeSuggestion({ project: root, sessionId });
  await answer(root, { choice: YES });
  const { suggestion } = await nextAction({ project: root, sessionId });
  assert.deepEqual([suggestion.id, suggestion.command], ["copias", `nilo suggest:apply --id copias --session-id ${sessionId} --initiative ID`]);
  assert.equal((await suggestionDue(root, { quiet: false })).status, "accepted", "lo aceptado no se olvida por estar trabajando");
  await assert.rejects(applySuggestion({ project: root, sessionId, id: "copias", initiative: "no-existe" }), /SUGGESTION-INVALID: la initiative no-existe no existe/);
  await applySuggestion({ project: root, sessionId, id: "copias", initiative: "pedidos" });
  assert.equal((await statusOf(root, "copias")).status, "planned");
  assert.notEqual((await suggestionDue(root))?.id, "copias");
});

test("si la pidió desde el principio se anota y no se le pregunta; cambiar de idea la reabre", async (t) => {
  const { root, sessionId } = await project(t, { ...PUBLISHED, "vercel.json": "{}" });
  await assert.rejects(applySuggestion({ project: root, sessionId, id: "copias", decline: true }), /SUGGESTION-OWNER-REQUIRED/, "un no que él no dio no se anota por él");
  await applySuggestion({ project: root, sessionId, id: "copias", already: true });
  assert.equal(await suggestionDue(root), null);
  await proposeSuggestion({ project: root, sessionId, id: "copias" });
  assert.equal((await statusOf(root, "copias")).status, "asked");
  await assert.rejects(applySuggestion({ project: root, sessionId, id: "copias", already: true }), /SUGGESTION-OWNER-REQUIRED: copias espera la respuesta/);
  await answer(root, { other: "No, los datos se regeneran solos" });
  const said = await suggestionDue(root);
  assert.deepEqual([said.status, said.said], ["said", "No, los datos se regeneran solos"]);
  await applySuggestion({ project: root, sessionId, id: "copias", decline: true });
  assert.deepEqual([(await statusOf(root, "copias")).status, await suggestionDue(root)], ["declined", null]);
  for (const wrong of [{}, { already: true, decline: true }]) await assert.rejects(applySuggestion({ project: root, sessionId, id: "copias", ...wrong }), /SUGGESTION-INVALID/);
  await assert.rejects(proposeSuggestion({ project: root, sessionId, id: "kubernetes" }), /SUGGESTION-UNKNOWN: kubernetes no está en el catálogo \(copias, pruebas/);
});

// LG1 (1.8.1): la respuesta se guardó en el idioma que tenía entonces el propietario.
test("lo que contestó vale aunque después cambie de idioma", async (t) => {
  for (const [status, spanish, english] of [["accepted", "Sí, prepáralo", "Yes, set it up"], ["already", "Ya lo tengo", "I already have it"], ["declined", "Seguir como hoy", "Keep it as today"]]) {
    assert.deepEqual([answerStatus(spanish), answerStatus(english)], [status, status]);
  }
  assert.equal(answerStatus("Quizá"), undefined);
  const { root, sessionId } = await project(t, PUBLISHED);
  await proposeSuggestion({ project: root, sessionId });
  await answer(root, { choice: AS_TODAY });
  const path = join(harnessPaths(root).work, "human-gate.json");
  const text = await readFile(path, "utf8");
  assert.ok(text.includes(`"choice": "${AS_TODAY}"`));
  await writeFile(path, text.replaceAll(AS_TODAY, "Keep it as today"));
  assert.equal((await statusOf(root, "copias")).status, "declined");
});

test("ni una sesión desatendida ni un subagente preguntan", async (t) => {
  const { root, sessionId } = await project(t, PUBLISHED);
  await assert.rejects(proposeSuggestion({ project: root, sessionId, env: { NILO_UNATTENDED: "u-1" } }), /SUGGESTION-OWNER-REQUIRED/);
  await assert.rejects(applySuggestion({ project: root, sessionId, id: "copias", already: true, env: { NILO_UNATTENDED: "u-1" } }), /SUGGESTION-OWNER-REQUIRED/);
  assert.equal((await nextAction({ project: root, sessionId, agentId: "dev-1" })).suggestion, undefined);
  assert.equal((await nextAction({ project: root })).suggestion, undefined);
});

test("las señales salen de lo que instala el proyecto y no de lo que menciona", async (t) => {
  const see = async (files) => { const { root } = await project(t, files); return [...readSignals(root).seen.keys()]; };
  assert.deepEqual(await see({ "package.json": JSON.stringify({ name: "pg", description: "usa postgres", dependencies: { "pg-format-lite": "1.0.0" } }) }), []);
  assert.deepEqual(await see({ "requirements.txt": "# django algún día\nflask==3\n" }), []);
  assert.deepEqual(await see({ "requirements.txt": "psycopg2-binary==2.9\n" }), ["guarda-datos"]);
  assert.deepEqual(await see({ "docker-compose.prod.yml": "services:\n  # la base\n  db:\n    image: docker.io/library/postgres:16\n    environment:\n      A: b\n  api:\n    build: .\nvolumes:\n  datos:\n" }), ["guarda-datos", "varios-servicios"]);
  assert.deepEqual(await see({ "compose.yaml": "services:\n  api:\n    build: .\n    ports:\n      - 80\nvolumes:\n  a:\n  b:\n", ".github/workflows/deploy-web.yml": "on: push\n" }), ["se-publica"]);
});

test("cada pieza del catálogo se pregunta en palabras de todos los días, tiene su guía y sus señales existen", async () => {
  const { content } = await readGuide({ topic: "suggestions" });
  for (const entry of SUGGESTIONS) {
    assert.ok(content.includes(`(\`${entry.id}\`)`), `${entry.id} no dice en la guía qué planificar`);
    for (const signal of [...entry.when, ...entry.planned].flat()) assert.ok(SIGNAL_IDS.includes(signal), signal);
    for (const planned of [true, false]) {
      const question = suggestionQuestion(entry, { planned });
      assert.ok(question.header.length <= 12 && question.question.endsWith("?"));
      assert.deepEqual([question.question, ...question.options.flatMap((option) => [option.label, option.description])].flatMap(technicalFragments), []);
      assert.ok(question.options.some((option) => option.label === AS_TODAY), "siempre se puede seguir como hoy");
    }
    const signals = { seen: new Map(), declared: new Map(entry.planned[0].map((signal) => [signal, "x"])) };
    assert.equal(suggestedBy(entry, signals).planned, true);
    assert.equal(suggestedBy(entry, { seen: new Map(), declared: new Map() }), null);
  }
  const schema = JSON.parse(await readFile(new URL("../templates/nilo/initiative-plan.schema.json", import.meta.url), "utf8"));
  assert.deepEqual(schema.properties.signals.items.enum, SIGNAL_IDS);
});
