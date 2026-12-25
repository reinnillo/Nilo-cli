import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { technicalFragments } from "#core/plain-language";
import { installAutonomy, setInspection } from "#autonomy/autonomy";
import { UNATTENDED_ENV } from "#autonomy/machine";
import { projectIncidents } from "#autonomy/incidents";
import { AUTHORIZE, DENY, PROJECT_GATE, answerHumanGate, pendingQuestions, readHumanGate } from "#work/human-gate";
import { listWorkItems } from "#work/work-items";
import { readInitiativeTree } from "#work/unit-placement";
import { runProbe } from "#knowledge/probes";
import { listExplorationFindings, readExplorationFinding } from "#knowledge/findings-ledger";
import { runInspection } from "#knowledge/inspection";
import { MAINTENANCE_INITIATIVE } from "#knowledge/inspection-runs";
import { decideInspection, inspectionNotice, triageInspection } from "#knowledge/inspection-triage";
import { inspectionSummary } from "#knowledge/inspection-summary";
import { planningSession } from "./support/planning.mjs";
import { initRepository } from "./support/git-repo.mjs";
import { provenInstall } from "./support/autonomy.mjs";

const URL = "http://localhost:3999/salud";
const curl = (status) => async (argv) => (argv[0] === "curl" ? { code: status ? 0 : 7, stdout: status ? `${status}\ttext/html\t10\t` : "", stderr: "" }
  : { code: null, stdout: "", stderr: "", missing: true });

/**
 * Un proyecto con un hallazgo de cada riesgo: la compilación rota (bajo: se
 * arregla en el repositorio), un servicio local caído (alto: toca algo vivo) y
 * una contraseña versionada (crítico).
 */
async function project(t) {
  const directory = await mkdtemp(join(tmpdir(), "nilo inspect triage "));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const created = join(directory, "proyecto");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Triage" }));
  const root = await resolveProject(created);
  const git = initRepository(root);
  await writeFile(join(root, "go.mod"), "module ejemplo\n");
  await writeFile(join(root, "config.ini"), "[db]\npassword = \"supersecreto123\"\n");
  git("add", "go.mod", "config.ini"); git("commit", "-q", "-m", "proyecto");
  const sessionId = await planningSession(root);
  await runProbe({ project: root, type: "http", params: { url: URL }, executor: curl(200) });
  const env = { NILO_HOME: join(directory, "nilo-home") };
  const inspect = () => runInspection({ project: root, env, run: async (command) => ({ exit_code: command === "go build ./..." ? 1 : 0, output: "" }), probeExecutor: curl(null) });
  await inspect();
  const finding = async (subject) => (await listExplorationFindings(root)).filter((entry) => entry.subject === subject).at(-1);
  return { directory, root, git, env, sessionId, inspect, finding, triage: (extra = {}) => triageInspection({ project: root, sessionId, env, ...extra }) };
}

const maintenance = async (root) => (await listWorkItems(root)).filter((item) => item.goal.startsWith("Arreglar"));

test("el triage no decide trabajo: ningún hallazgo se vuelve unit ni pregunta, deja el resumen por gravedad y lo crítico abre su issue (AU2, 1.3.0)", async (t) => {
  const data = await project(t);
  // Cualquiera puede llegar al propietario: lo que lee va sin términos técnicos.
  for (const finding of await listExplorationFindings(data.root)) assert.deepEqual(technicalFragments(`${finding.title}. ${finding.proof}`), [], finding.subject);
  const before = (await listWorkItems(data.root)).length;
  const result = await data.triage();
  const build = await data.finding("go:build");
  const health = await data.finding(URL);
  const secret = await data.finding("config.ini");
  assert.deepEqual([...result.pending].sort(), [build.id, health.id, secret.id].sort(), "todo hallazgo, de cualquier riesgo, espera al propietario");
  assert.equal((await listWorkItems(data.root)).length, before, "ninguna unit");
  assert.equal(await readInitiativeTree(data.root, MAINTENANCE_INITIATIVE), null);
  assert.equal(pendingQuestions(await readHumanGate(data.root, PROJECT_GATE)).length, 0, "ninguna pregunta");
  for (const finding of [build, health, secret]) assert.equal((await readExplorationFinding(data.root, finding.id)).work, undefined);

  const text = await readFile(join(data.root, result.summary), "utf8");
  assert.ok(text.indexOf(secret.id) < text.indexOf(build.id), "por gravedad: lo crítico primero");
  assert.match(text, /Prueba: .+ Impacto: .+ Propuesta: /);
  assert.equal(text.includes("supersecreto123"), false);
  const summary = await inspectionSummary(data.root);
  assert.deepEqual(summary.pending.map((entry) => entry.id), [secret.id, ...summary.pending.slice(1).map((entry) => entry.id)]);

  const incidents = await projectIncidents(data.root);
  assert.deepEqual(incidents.map((incident) => incident.key).filter((key) => key.startsWith("inspect-critical")), [`inspect-critical:${secret.id}`]);
  assert.equal(JSON.stringify(incidents).includes("supersecreto123"), false);

  const again = await data.triage();
  assert.deepEqual([...again.pending].sort(), [...result.pending].sort(), "repetir no cambia nada");
});

test("la decisión del propietario es la única vía al trabajo: autorizado se vuelve una unit en la initiative que elija; descartado no vuelve si no cambia (AU2, 1.3.0)", async (t) => {
  const data = await project(t);
  await data.triage();
  const build = await data.finding("go:build");
  const health = await data.finding(URL);
  const secret = await data.finding("config.ini");
  const decide = (finding, decision, extra = {}) => decideInspection({ project: data.root, sessionId: data.sessionId, env: data.env, finding, decision, ...extra });

  const authorized = await decide(build.id, "authorize");
  assert.deepEqual([authorized.decision, authorized.initiative], ["authorized", MAINTENANCE_INITIATIVE]);
  const [unit] = await maintenance(data.root);
  assert.equal(unit.id, authorized.unit);
  assert.equal(unit.assigned_role, "orchestrator");
  assert.match(unit.acceptance.join("\n"), new RegExp(`initiative ${MAINTENANCE_INITIATIVE}`));
  assert.deepEqual((await readExplorationFinding(data.root, build.id)).work, { initiative: MAINTENANCE_INITIATIVE, unit: unit.id });

  const elsewhere = await decide(health.id, "authorize", { initiative: "salud-del-servicio" });
  assert.equal(elsewhere.initiative, "salud-del-servicio");
  assert.ok(await readInitiativeTree(data.root, "salud-del-servicio"));

  assert.equal((await decide(secret.id, "decline")).decision, "declined");
  assert.equal((await readExplorationFinding(data.root, secret.id)).status, "declined");
  assert.equal((await projectIncidents(data.root)).some((incident) => incident.key.startsWith("inspect-critical")), false, "lo decidido ya no es urgente");
  await assert.rejects(decide(build.id, "decline"), /INSPECT-DECISION-CLOSED/);
  await assert.rejects(decide(secret.id, "authorize"), /INSPECT-DECISION-CLOSED/);
  await assert.rejects(decideInspection({ project: data.root, sessionId: data.sessionId, env: { ...data.env, [UNATTENDED_ENV]: "unattended-1" }, finding: health.id, decision: "decline" }),
    /AUTONOMY-UNATTENDED-FORBIDDEN/);
  assert.deepEqual((await inspectionSummary(data.root)).pending, []);

  const repeated = await data.inspect();
  assert.equal(repeated.results.find((entry) => entry.check === "secretos:config.ini").finding_status, "declined");
  // Con otro detalle es otro hallazgo, y otra decisión.
  await writeFile(join(data.root, "config.ini"), "[db]\nuser = app\npassword = \"otrosecreto4567\"\n");
  data.git("commit", "-q", "-am", "otra credencial");
  await data.inspect();
  assert.equal((await data.triage()).pending.length, 1);
});

test("una autorización respondida en el Human-Gate antes de 1.3.0 se aplica con la misma decisión; la pregunta abierta se responde al decidir (AU2, 1.3.0)", async (t) => {
  const data = await project(t);
  const health = await data.finding(URL);
  const secret = await data.finding("config.ini");
  const { addQuestions } = await import("#work/human-gate");
  const legacy = (finding) => ({ key: `inspect:${finding.id.toLowerCase()}`, kind: "authorization", header: "Arreglo", retains: false, needed_before: "work", question: `${finding.title}. ¿Autorizas que se arregle?` });
  const written = await addQuestions(data.root, PROJECT_GATE, [legacy(health), legacy(secret)], { source: "nilo", openedBy: { role: "orchestrator", agent_id: "orchestrator" } });
  const { annotateExplorationFinding } = await import("#knowledge/findings-ledger");
  for (const [finding, question] of [[health, written.questions[0]], [secret, written.questions[1]]]) {
    await annotateExplorationFinding(data.root, finding.id, { gate: { initiative: PROJECT_GATE, question_id: question.id, kind: question.kind } });
  }
  await answerHumanGate({ project: data.root, initiative: PROJECT_GATE, questionId: written.questions[0].id, choice: AUTHORIZE });
  const result = await data.triage();
  assert.deepEqual(result.applied.map((entry) => [entry.finding, entry.decision]), [[health.id, "authorized"]]);
  await decideInspection({ project: data.root, sessionId: data.sessionId, env: data.env, finding: secret.id, decision: "decline" });
  assert.equal(pendingQuestions(await readHumanGate(data.root, PROJECT_GATE)).length, 0, "la pregunta antigua no queda colgada");
  assert.equal((await readHumanGate(data.root, PROJECT_GATE)).questions.find((entry) => entry.id === written.questions[1].id).answer.choice, DENY);
});

test("el aviso llega a la conversación del propietario una vez, se renueva al cambiar los pendientes y desaparece al decidir (AU2, 1.3.0)", async (t) => {
  const data = await project(t);
  await data.triage();
  // Llega por el hook del mensaje del propietario, sin depender de que el modelo lo cuente.
  const { autonomyHook } = await import("#agents/relay");
  const hooked = await autonomyHook({ project: data.root, input: { hook_event_name: "UserPromptSubmit", session_id: "S-hook" }, env: data.env });
  assert.equal(hooked.hookSpecificOutput.hookEventName, "UserPromptSubmit");
  assert.match(hooked.hookSpecificOutput.additionalContext, /esperan tu decisión/);
  assert.deepEqual(await autonomyHook({ project: data.root, input: { hook_event_name: "UserPromptSubmit", session_id: "S-hook" }, env: data.env }), {});
  assert.deepEqual(await autonomyHook({ project: data.root, input: { hook_event_name: "UserPromptSubmit", session_id: "S-auto" }, env: { ...data.env, [UNATTENDED_ENV]: "u-1" } }), {},
    "una sesión desatendida no es el propietario");
  const first = await inspectionNotice(data.root, "S-owner");
  assert.match(first, /esperan tu decisión/);
  assert.match(first, /nilo inspect:decide/);
  assert.equal(await inspectionNotice(data.root, "S-owner"), null, "una vez por conversación");
  assert.match(await inspectionNotice(data.root, "S-otra"), /esperan tu decisión/, "otra conversación lo recibe");
  const build = await data.finding("go:build");
  await decideInspection({ project: data.root, sessionId: data.sessionId, env: data.env, finding: build.id, decision: "decline" });
  assert.match(await inspectionNotice(data.root, "S-owner"), /esperan tu decisión/, "cambiaron los pendientes: se renueva");
  for (const finding of (await inspectionSummary(data.root)).pending) {
    await decideInspection({ project: data.root, sessionId: data.sessionId, env: data.env, finding: finding.id, decision: "decline" });
  }
  assert.equal(await inspectionNotice(data.root, "S-owner"), null, "sin pendientes no hay aviso");
});

test("la decisión se niega a sí misma en una sesión desatendida, y el triage con la inspección apagada (T1, 21.7.0)", async (t) => {
  const data = await project(t);
  await installAutonomy({ prove: provenInstall, project: data.root, type: "server", account: "claude:default", env: data.env, platform: "linux", home: join(data.directory, "home"),
    run: () => ({ code: 0, stdout: "", stderr: "" }) });
  await setInspection({ project: data.root, enabled: true, env: data.env });
  const unattended = { ...data.env, [UNATTENDED_ENV]: "unattended-1" };
  await data.triage({ env: unattended });
  assert.equal((await maintenance(data.root)).length, 0);
  await setInspection({ project: data.root, enabled: false, env: data.env });
  await assert.rejects(data.triage({ env: unattended }), /INSPECT-OFF/);
});

// C1 (22.8.0): un archivo que acumula va al propietario como mejora; autorizado,
// abre el trabajo de una initiative de reorganización con units de refactor.
test("un hallazgo de estructura, autorizado, se vuelve la unit que planifica la reorganización (C1, 22.8.0; AU2, 1.3.0)", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "nilo triage estructura "));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const created = join(directory, "proyecto");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Estructura" }));
  const root = await resolveProject(created);
  const git = initRepository(root);
  const sessionId = await planningSession(root);
  const runs = join(root, ".Nilo", "runtime", "code-runs");
  await mkdir(join(root, "web"), { recursive: true });
  await mkdir(runs, { recursive: true });
  for (let index = 1; index <= 5; index += 1) {
    await writeFile(join(root, "web", "UsoFotos.jsx"), "const x = 1;\n".repeat(index * 100));
    git("add", "web/UsoFotos.jsx"); git("commit", "-q", "-m", `U${index}`);
    await writeFile(join(runs, `U-00${index}.json`), JSON.stringify({ unit_id: `U-00${index}`, run_id: `r${index}`, rounds: [{ developer: { weight: [] },
      audit: { result: "PASS", recorded_at: new Date(Date.now() - (6 - index) * 3600_000).toISOString(), unit_commit: { sha: git("rev-parse", "HEAD"), paths: ["web/UsoFotos.jsx"] } } }] }));
  }
  const env = { NILO_HOME: join(directory, "nilo-home") };
  await runInspection({ project: root, env, run: async () => ({ exit_code: 0, output: "" }) });
  const [finding] = (await listExplorationFindings(root)).filter((entry) => entry.dimension === "estructura");
  const first = await triageInspection({ project: root, sessionId, env });
  assert.deepEqual(first.pending, [finding.id], "una reorganización espera al propietario como cualquier hallazgo");
  const decided = await decideInspection({ project: root, sessionId, env, finding: finding.id, decision: "authorize" });
  const unit = (await listWorkItems(root)).find((item) => item.id === decided.unit);
  assert.equal(unit.goal, `Reorganizar web/UsoFotos.jsx (${finding.id})`);
  assert.ok(unit.acceptance.some((entry) => /intent refactor/.test(entry)));
});
