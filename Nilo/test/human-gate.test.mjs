import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { updateWorkItem } from "#work/work-items";
import { archiveDoneWork } from "#work/work-plan";
import { AUTHORIZE, DENY, addQuestions, answerQuestions, declareQuestions, humanGatePath, pendingQuestions, readHumanGate, unitHolds } from "#work/human-gate";
import { claimWorkItem } from "#work/claims";
import { fileURLToPath } from "node:url";
import { addAuthorizedWorkItem, declareHumanGateAsPlanner } from "./support/planning.mjs";

const INITIATIVE = "fixture";
const PLANNER = { source: "planner", openedBy: { role: "planner", agent_id: "planner-1" } };

async function fixture(name) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-human-gate-"));
  const created = join(parent, name);
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Human gate" }));
  const git = (args) => execFileSync("git", args, { cwd: created, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(["init"]); git(["config", "user.email", "h@e.invalid"]); git(["config", "user.name", "H"]);
  git(["add", "."]); git(["commit", "-m", "baseline"]);
  const root = await resolveProject(created);
  for (const [id, path] of [["UNIT-PAGOS", "src/pagos/**"], ["UNIT-UI", "src/ui/**"]]) {
    await addAuthorizedWorkItem({ project: root, id, goal: `Trabajo de ${id} en la initiative`, risk: "medium",
      readSet: [path], writeSet: [path], acceptance: ["ok"], tests: ["node --version"] });
  }
  return { root, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

const pagos = (extra = {}) => ({
  header: "Pagos", question: "¿Qué proveedor de pagos usa el checkout?",
  options: [{ label: "Stripe", description: "Tarjetas y SEPA con su SDK" }, { label: "PayPal", description: "Cuenta PayPal y tarjetas" }],
  recommended: "Stripe", affects: ["UNIT-PAGOS"], ...extra,
});

test("una pregunta válida queda en el gate de su initiative, numerada y pendiente", async (t) => {
  const data = await fixture("valida"); t.after(data.cleanup);
  const gate = await addQuestions(data.root, INITIATIVE, [pagos()], PLANNER);
  assert.equal(humanGatePath(data.root, INITIATIVE), join(data.root, ".Nilo", "work", "queue", INITIATIVE, "human-gate.json"));
  const stored = JSON.parse(await readFile(humanGatePath(data.root, INITIATIVE), "utf8"));
  assert.deepEqual(stored, gate);
  const [question] = gate.questions;
  assert.equal(question.id, "Q-001");
  assert.equal(question.kind, "decision");
  assert.equal(question.needed_before, "work", "por defecto retiene el trabajo de lo que afecta");
  assert.equal(question.multi_select, false);
  assert.deepEqual(question.opened_by, PLANNER.openedBy);
  assert.equal(question.source, "planner");
  assert.equal(question.answer, null);
  assert.equal(pendingQuestions(gate).length, 1);
  // La siguiente sigue la numeración, también en otra llamada.
  const next = await addQuestions(data.root, INITIATIVE, [pagos({ header: "Moneda", question: "¿En qué moneda se cobra?", recommended: null })], PLANNER);
  assert.deepEqual(next.questions.map((entry) => entry.id), ["Q-001", "Q-002"]);
  // Sin gate escrito, la initiative no espera nada.
  assert.deepEqual((await readHumanGate(data.root, "otra-initiative")).questions, []);
});

test("una pregunta que no se puede preguntar con opción múltiple no se escribe", async (t) => {
  const data = await fixture("invalida"); t.after(data.cleanup);
  const option = (label) => ({ label, description: `Opción ${label}` });
  const casos = {
    "sin opciones": pagos({ options: [] }),
    "una opción": pagos({ options: [option("Stripe")], recommended: null }),
    "cinco opciones": pagos({ options: ["A", "B", "C", "D", "E"].map(option), recommended: null }),
    "etiqueta repetida": pagos({ options: [option("Stripe"), option("Stripe")] }),
    "etiqueta de seis palabras": pagos({ options: [option("uno dos tres cuatro cinco seis"), option("Stripe")] }),
    "opción sin descripción": pagos({ options: [{ label: "Stripe" }, option("PayPal")] }),
    "sin interrogación": pagos({ question: "Elige el proveedor de pagos" }),
    "encabezado largo": pagos({ header: "Proveedor de pagos" }),
    "recomendada ajena": pagos({ recommended: "Adyen" }),
    "unit de otra initiative": pagos({ affects: ["OTRA-UNIT"] }),
    "fase desconocida": pagos({ needed_before: "deploy" }),
    "tipo desconocido": pagos({ kind: "votacion" }),
  };
  for (const [caso, question] of Object.entries(casos)) {
    await assert.rejects(addQuestions(data.root, INITIATIVE, [question], PLANNER), /HUMAN-GATE-QUESTION-INVALID/, caso);
  }
  await assert.rejects(access(humanGatePath(data.root, INITIATIVE)), "un rechazo no deja el gate a medias");
  // Un lote con una inválida no escribe ninguna.
  await assert.rejects(addQuestions(data.root, INITIATIVE, [pagos(), casos["sin opciones"]], PLANNER), /HUMAN-GATE-QUESTION-INVALID/);
  await assert.rejects(access(humanGatePath(data.root, INITIATIVE)));
});

test("una autorización tiene sus dos opciones fijas", async (t) => {
  const data = await fixture("autorizacion"); t.after(data.cleanup);
  const gate = await addQuestions(data.root, INITIATIVE, [{ kind: "authorization", header: "Release",
    question: "¿Autorizas publicar la release 2.0 en producción?", affects: ["UNIT-PAGOS"] }], PLANNER);
  assert.deepEqual(gate.questions[0].options.map((option) => option.label), [AUTHORIZE, DENY]);
  await assert.rejects(addQuestions(data.root, INITIATIVE, [{ kind: "authorization", header: "Release",
    question: "¿Autorizas publicar la release 2.0?", options: pagos().options }], PLANNER), /HUMAN-GATE-QUESTION-INVALID/);
});

test("responder cierra la pregunta; una respuesta ajena a sus opciones se guarda como texto", async (t) => {
  const data = await fixture("responder"); t.after(data.cleanup);
  await addQuestions(data.root, INITIATIVE, [pagos(), pagos({ header: "Moneda", question: "¿En qué moneda se cobra?", recommended: null })], PLANNER);
  const gate = await answerQuestions(data.root, INITIATIVE, [{ question_id: "Q-001", choice: "Stripe", note: "ya hay cuenta" },
    { question_id: "Q-002", other: "En euros y en dólares" }], { via: "cli" });
  assert.deepEqual(gate.questions.map((entry) => entry.answer && { choice: entry.answer.choice, note: entry.answer.note, via: entry.answer.via }),
    [{ choice: "Stripe", note: "ya hay cuenta", via: "cli" }, { choice: { other: "En euros y en dólares" }, note: null, via: "cli" }]);
  assert.equal(pendingQuestions(gate).length, 0);
  await assert.rejects(answerQuestions(data.root, INITIATIVE, [{ question_id: "Q-001", choice: "PayPal" }], { via: "cli" }), /HUMAN-GATE-ALREADY-ANSWERED/);
  await assert.rejects(answerQuestions(data.root, INITIATIVE, [{ question_id: "Q-009", choice: "Stripe" }], { via: "cli" }), /HUMAN-GATE-QUESTION-UNKNOWN/);
});

test("una pregunta pendiente retiene sólo lo que afecta y en la fase que declara", async (t) => {
  const data = await fixture("retiene"); t.after(data.cleanup);
  await addQuestions(data.root, INITIATIVE, [
    pagos(),
    { header: "Textos", question: "¿Los textos van en español y en inglés?", options: [{ label: "Ambos", description: "ES y EN" },
      { label: "Sólo español", description: "ES" }], affects: [], needed_before: "close" },
  ], PLANNER);
  const gate = await readHumanGate(data.root, INITIATIVE);
  assert.deepEqual(unitHolds(gate, "UNIT-PAGOS", "work").map((entry) => entry.id), ["Q-001"]);
  assert.deepEqual(unitHolds(gate, "UNIT-UI", "work"), [], "una unit que la pregunta no afecta sigue");
  // `affects` vacío es toda la initiative; `close` sólo retiene el cierre.
  assert.deepEqual(unitHolds(gate, "UNIT-UI", "close").map((entry) => entry.id), ["Q-002"]);
  assert.deepEqual(unitHolds(gate, "UNIT-PAGOS", "close").map((entry) => entry.id), ["Q-001", "Q-002"]);
  await answerQuestions(data.root, INITIATIVE, [{ question_id: "Q-001", choice: "Stripe" }], { via: "cli" });
  assert.deepEqual(unitHolds(await readHumanGate(data.root, INITIATIVE), "UNIT-PAGOS", "work"), []);
});

test("al archivar la initiative entera, su gate se conserva en el historial", async (t) => {
  const data = await fixture("archivo"); t.after(data.cleanup);
  await addQuestions(data.root, INITIATIVE, [pagos()], PLANNER);
  await answerQuestions(data.root, INITIATIVE, [{ question_id: "Q-001", choice: "Stripe" }], { via: "cli" });
  for (const id of ["UNIT-PAGOS", "UNIT-UI"]) await updateWorkItem(data.root, id, { status: "DONE" });
  await archiveDoneWork({ project: data.root });
  await assert.rejects(access(join(data.root, ".Nilo", "work", "queue", INITIATIVE)));
  const archived = JSON.parse(await readFile(join(data.root, ".Nilo", "work", "history", INITIATIVE, "human-gate.json"), "utf8"));
  assert.equal(archived.questions[0].answer.choice, "Stripe");
});

// H2: el planner declara el gate al planificar la initiative, con su autoridad
// de planificación; un rol bloqueado sólo puede retener su propia unit.
test("el planner declara las preguntas de su initiative con su autoridad de planificación", async (t) => {
  const data = await fixture("planner"); t.after(data.cleanup);
  const declared = await declareHumanGateAsPlanner({ project: data.root, initiative: INITIATIVE, questions: [pagos()] });
  assert.deepEqual(declared.added, ["Q-001"]);
  const [question] = (await readHumanGate(data.root, INITIATIVE)).questions;
  assert.equal(question.source, "planner");
  assert.equal(question.opened_by.role, "planner");
  await assert.rejects(declareQuestions({ project: data.root, initiative: INITIATIVE, questions: [pagos()],
    agentId: "intruso", claimId: "inventado", delegationId: "inventada" }), /PLANNING-AUTHORITY/);
});

test("un rol bloqueado añade una pregunta que sólo retiene su unit", async (t) => {
  const data = await fixture("rol"); t.after(data.cleanup);
  const claim = await claimWorkItem({ project: data.root, id: "UNIT-PAGOS", owner: "dev-1", role: "developer", ttlSeconds: 300 });
  const role = { project: data.root, id: "UNIT-PAGOS", claimId: claim.claim_id, owner: "dev-1" };
  const declared = await declareQuestions({ ...role, questions: [pagos({ affects: [] })] });
  const [question] = (await readHumanGate(data.root, INITIATIVE)).questions;
  assert.deepEqual(declared.added, ["Q-001"]);
  assert.deepEqual(question.affects, ["UNIT-PAGOS"], "sin affects, retiene sólo la unit de quien pregunta");
  assert.deepEqual({ source: question.source, opened_by: question.opened_by }, { source: "role", opened_by: { role: "developer", agent_id: "dev-1" } });
  await assert.rejects(declareQuestions({ ...role, questions: [pagos({ affects: ["UNIT-UI"] })] }), /HUMAN-GATE-ROLE-SCOPE/);
  await assert.rejects(declareQuestions({ ...role, owner: "otro", questions: [pagos()] }), /HUMAN-GATE-CLAIM-MISMATCH/);
  await assert.rejects(declareQuestions({ ...role, id: "UNIT-UI", questions: [pagos({ affects: [] })] }), /HUMAN-GATE-CLAIM-REQUIRED/);
});

test("la CLI declara el gate desde un fichero", () => {
  const cli = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
  const help = execFileSync(process.execPath, [cli, "--help"], { encoding: "utf8" });
  assert.match(help, /^\s{2}nilo human-gate:add --initiative ID --from FILE /m);
});
