import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
import { triageInspection } from "#knowledge/inspection-triage";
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

test("del hallazgo al trabajo: riesgo bajo es una unit de mantenimiento, riesgo alto una pregunta que no retiene nada y lo crítico además un issue (T1, 21.7.0)", async (t) => {
  const data = await project(t);
  // Cualquiera puede llegar al propietario: lo que lee va sin términos técnicos.
  for (const finding of await listExplorationFindings(data.root)) assert.deepEqual(technicalFragments(`${finding.title}. ${finding.proof}`), [], finding.subject);
  const result = await data.triage();
  const build = await data.finding("go:build");
  const health = await data.finding(URL);
  const secret = await data.finding("config.ini");
  assert.deepEqual(result.work.map((entry) => entry.finding), [build.id]);
  assert.deepEqual(result.asked.map((entry) => [entry.finding, entry.critical]).sort(), [[health.id, false], [secret.id, true]].sort());

  const [unit] = await maintenance(data.root);
  assert.equal(unit.assigned_role, "orchestrator");
  assert.match(unit.acceptance.join("\n"), new RegExp(`initiative ${MAINTENANCE_INITIATIVE}`));
  assert.ok(await readInitiativeTree(data.root, MAINTENANCE_INITIATIVE));
  assert.deepEqual((await readExplorationFinding(data.root, build.id)).work, { initiative: MAINTENANCE_INITIATIVE, unit: unit.id });

  const gate = await readHumanGate(data.root, PROJECT_GATE);
  const questions = pendingQuestions(gate);
  assert.equal(questions.length, 2);
  for (const question of questions) {
    assert.equal(question.kind, "authorization");
    assert.equal(question.retains, false, "esperar al propietario no retiene trabajo");
    assert.deepEqual(question.affects, []);
  }
  const incidents = await projectIncidents(data.root);
  assert.deepEqual(incidents.map((incident) => incident.key).filter((key) => key.startsWith("inspect-critical")), [`inspect-critical:${secret.id}`]);
  assert.equal(JSON.stringify(incidents).includes("supersecreto123"), false);

  const again = await data.triage();
  assert.deepEqual([again.work, again.asked], [[], []], "lo ya convertido no se vuelve a convertir");
  assert.equal((await maintenance(data.root)).length, 1);
});

test("una autorización concedida se vuelve trabajo; una negada descarta el hallazgo, que no vuelve a abrir trabajo si no cambia (T1, 21.7.0)", async (t) => {
  const data = await project(t);
  await data.triage();
  const health = await data.finding(URL);
  const secret = await data.finding("config.ini");
  await answerHumanGate({ project: data.root, initiative: PROJECT_GATE, questionId: health.gate.question_id, choice: AUTHORIZE });
  await answerHumanGate({ project: data.root, initiative: PROJECT_GATE, questionId: secret.gate.question_id, choice: DENY });
  const result = await data.triage();
  assert.deepEqual(result.work.map((entry) => [entry.finding, entry.authorized]), [[health.id, health.gate.question_id]]);
  assert.deepEqual(result.denied, [secret.id]);
  assert.equal((await readExplorationFinding(data.root, secret.id)).status, "declined");
  assert.equal((await projectIncidents(data.root)).some((incident) => incident.key.startsWith("inspect-critical")), false, "lo decidido ya no es urgente");

  const repeated = await data.inspect();
  assert.equal(repeated.results.find((entry) => entry.check === "secretos:config.ini").finding_status, "declined");
  const after = await data.triage();
  assert.deepEqual([after.work, after.asked], [[], []]);
  assert.equal(pendingQuestions(await readHumanGate(data.root, PROJECT_GATE)).length, 0);

  // Con otro detalle es otro hallazgo, y otra decisión.
  await writeFile(join(data.root, "config.ini"), "[db]\nuser = app\npassword = \"otrosecreto4567\"\n");
  data.git("commit", "-q", "-am", "otra credencial");
  await data.inspect();
  assert.equal((await data.triage()).asked.length, 1);
});

test("apagar la inspección no borra la initiative de mantenimiento ya creada, y el triage se niega en una sesión desatendida con ella apagada (T1, 21.7.0)", async (t) => {
  const data = await project(t);
  await installAutonomy({ prove: provenInstall, project: data.root, type: "server", account: "claude:default", env: data.env, platform: "linux", home: join(data.directory, "home"),
    run: () => ({ code: 0, stdout: "", stderr: "" }) });
  await setInspection({ project: data.root, enabled: true, env: data.env });
  const unattended = { ...data.env, [UNATTENDED_ENV]: "unattended-1" };
  await data.triage({ env: unattended });
  await setInspection({ project: data.root, enabled: false, env: data.env });
  assert.ok(await readInitiativeTree(data.root, MAINTENANCE_INITIATIVE));
  assert.equal((await maintenance(data.root)).length, 1);
  assert.equal((await data.finding("go:build")).status, "open");
  await assert.rejects(data.triage({ env: unattended }), /INSPECT-OFF/);
});

// C1 (22.8.0): un archivo que acumula va al propietario como mejora; autorizado,
// abre el trabajo de una initiative de reorganización con units de refactor.
test("un hallazgo de estructura es una pregunta de mejora; autorizado se vuelve la unit que planifica la reorganización (C1, 22.8.0)", async (t) => {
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
  assert.deepEqual(first.work, [], "una reorganización no se trabaja sola en mantenimiento");
  const question = (await readHumanGate(root, PROJECT_GATE)).questions.find((entry) => entry.id === first.asked[0].question);
  assert.equal(question.header, "Mejora");
  assert.match(question.question, /¿Autorizas que se reorganice antes de sumarle trabajo nuevo\?$/);
  assert.deepEqual(technicalFragments(question.question.replace(/web\/UsoFotos\.jsx/g, "")), []);
  await answerHumanGate({ project: root, initiative: PROJECT_GATE, questionId: question.id, choice: AUTHORIZE });
  const second = await triageInspection({ project: root, sessionId, env });
  assert.equal(second.work.length, 1);
  const unit = (await listWorkItems(root)).find((item) => item.id === second.work[0].unit);
  assert.equal(unit.goal, `Reorganizar web/UsoFotos.jsx (${finding.id})`);
  assert.ok(unit.acceptance.some((entry) => /intent refactor/.test(entry)));
});
