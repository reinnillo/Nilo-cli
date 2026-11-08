import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { technicalFragments } from "#core/plain-language";
import { AUTHORIZE, DENY, PROJECT_GATE, addQuestions, answerQuestions, externalConsentKey, gatePhase, listHumanGates, readHumanGate,
  requireExternalConsent, unitHolds } from "#work/human-gate";
import { getWorkItem } from "#work/work-items";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

const INITIATIVE = "fixture";
const CODEX = { provider: "codex", name: "Codex" };

async function fixture(name) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-external-consent-"));
  const created = join(parent, name);
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "External consent" }));
  const git = (args) => execFileSync("git", args, { cwd: created, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(["init"]); git(["config", "user.email", "e@e.invalid"]); git(["config", "user.name", "E"]);
  git(["add", "."]); git(["commit", "-m", "baseline"]);
  const root = await resolveProject(created);
  for (const [id, path] of [["UNIT-PAGOS", "src/pagos/**"], ["UNIT-UI", "src/ui/**"]]) {
    await addAuthorizedWorkItem({ project: root, id, goal: `Trabajo de ${id} en la initiative`, risk: "medium",
      readSet: [path], writeSet: [path], acceptance: ["ok"], tests: ["node --version"] });
  }
  return { root, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

const pendingCode = (error) => error.message.startsWith("EXTERNAL-CONSENT-PENDING");

test("una pregunta que no retiene units no retiene ninguna en ninguna fase, y la que sí retiene sigue igual", async (t) => {
  const data = await fixture("retains"); t.after(data.cleanup);
  const nilo = { source: "nilo", openedBy: { role: "nilo", agent_id: "nilo" } };
  const gate = await addQuestions(data.root, INITIATIVE, [
    { kind: "authorization", header: "Usar algo", question: "¿Autorizas usar algo ajeno en esta iniciativa?", retains: false },
    { kind: "authorization", header: "Publicar", question: "¿Autorizas publicar la versión nueva?", needed_before: "close" },
  ], nilo);
  const [free, held] = gate.questions;
  assert.equal(free.retains, false);
  assert.equal(Object.hasOwn(held, "retains"), false, "sólo se guarda cuando es false: las ya escritas retienen");
  for (const unit of ["UNIT-PAGOS", "UNIT-UI"]) {
    for (const phases of [["work"], ["certify", "close"], ["work", "close"]]) {
      const holds = unitHolds(gate, unit, phases).map((question) => question.id);
      assert.equal(holds.includes(free.id), false, `${unit} ${phases} no la espera`);
    }
    assert.deepEqual(unitHolds(gate, unit, ["work", "close"]).map((question) => question.id), [held.id]);
    const { item } = await getWorkItem(data.root, unit);
    assert.deepEqual(unitHolds(gate, unit, gatePhase(item)).map((question) => question.id).includes(free.id), false);
  }
  // Se pregunta como cualquier otra.
  const listed = await listHumanGates({ project: data.root, initiative: INITIATIVE });
  assert.deepEqual(listed.initiatives[0].questions.map((question) => question.id), [free.id, held.id]);
  await assert.rejects(addQuestions(data.root, INITIATIVE, [{ kind: "authorization", header: "X", question: "¿Autorizas otra cosa ajena?", retains: "no" }], nilo),
    /retains es true o false/);
  await assert.rejects(addQuestions(data.root, INITIATIVE, [{ kind: "authorization", header: "X", question: "¿Autorizas otra cosa ajena?", retains: false, affects: ["UNIT-UI"] }], nilo),
    /no nombra ninguna en affects/);
});

test("el permiso de un agente externo se pide una vez por initiative: sin pregunta, pendiente, denegado y concedido", async (t) => {
  const data = await fixture("consent"); t.after(data.cleanup);
  await assert.rejects(requireExternalConsent(data.root, INITIATIVE, CODEX), (error) => pendingCode(error) && /Q-001/.test(error.message) && /no retiene ninguna unit/.test(error.message));
  let gate = await readHumanGate(data.root, INITIATIVE);
  assert.equal(gate.questions.length, 1);
  const [question] = gate.questions;
  assert.equal(question.key, externalConsentKey("codex"));
  assert.equal(question.kind, "authorization");
  assert.equal(question.retains, false);
  assert.equal(question.source, "nilo");
  assert.match(question.question, /Codex/);
  assert.deepEqual([question.header, question.question, ...question.options.flatMap((option) => [option.label, option.description])].flatMap(technicalFragments), [],
    "el propietario la lee en palabras corrientes");
  assert.deepEqual(unitHolds(gate, "UNIT-PAGOS", ["work", "close"]), [], "esperar el permiso no retiene trabajo");

  // Pendiente: no se añade otra.
  await assert.rejects(requireExternalConsent(data.root, INITIATIVE, CODEX), (error) => pendingCode(error) && /espera Q-001/.test(error.message));
  assert.equal((await readHumanGate(data.root, INITIATIVE)).questions.length, 1);

  // Otro proveedor es otro permiso.
  await assert.rejects(requireExternalConsent(data.root, INITIATIVE, { provider: "gemini", name: "Gemini" }), pendingCode);
  gate = await readHumanGate(data.root, INITIATIVE);
  assert.deepEqual(gate.questions.map((entry) => entry.key), [externalConsentKey("codex"), externalConsentKey("gemini")]);

  await answerQuestions(data.root, INITIATIVE, [{ question_id: "Q-001", choice: AUTHORIZE }, { question_id: "Q-002", choice: DENY, note: "no quiero gastar ahí" }]);
  const granted = await requireExternalConsent(data.root, INITIATIVE, CODEX);
  assert.equal(granted.initiative_id, INITIATIVE);
  assert.equal(granted.question_id, "Q-001");
  await assert.rejects(requireExternalConsent(data.root, INITIATIVE, { provider: "gemini", name: "Gemini" }),
    (error) => /^EXTERNAL-CONSENT-DENIED/.test(error.message) && /no quiero gastar ahí/.test(error.message));
});

test("otra initiative vuelve a pedir el permiso; el gate del proyecto y una initiative inexistente no valen", async (t) => {
  const data = await fixture("scope"); t.after(data.cleanup);
  await requireExternalConsent(data.root, INITIATIVE, CODEX).catch(() => {});
  await answerQuestions(data.root, INITIATIVE, [{ question_id: "Q-001", choice: AUTHORIZE }]);
  assert.equal((await requireExternalConsent(data.root, INITIATIVE, CODEX)).question_id, "Q-001");

  await mkdir(join(data.root, ".Nilo", "work", "queue", "otra"), { recursive: true });
  await assert.rejects(requireExternalConsent(data.root, "otra", CODEX), pendingCode, "lo concedido en otra initiative no vale aquí");
  assert.equal((await readHumanGate(data.root, "otra")).questions[0].key, externalConsentKey("codex"));

  await assert.rejects(requireExternalConsent(data.root, PROJECT_GATE, CODEX), /^Error: EXTERNAL-CONSENT-SCOPE/);
  await assert.rejects(requireExternalConsent(data.root, "no-existe", CODEX), /EXTERNAL-INITIATIVE-UNKNOWN/);
  assert.deepEqual((await readHumanGate(data.root, PROJECT_GATE)).questions, []);
});
