import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { getWorkItem, updateWorkItem } from "#work/work-items";
import { archiveDoneWork } from "#work/work-plan";
import { AUTHORIZE, DENY, addQuestions, answerHumanGate, answerQuestions, declareQuestions, gatePhase, humanGatePath, listHumanGates, pendingQuestions, readHumanGate, requireAuthorization, unitHolds } from "#work/human-gate";
import { nextAction } from "#work/next";
import { executableStep } from "#agents/relay";
import { claimWorkItem } from "#work/claims";
import { fileURLToPath } from "node:url";
import { auditarPlan } from "./support/code-cycle.mjs";
import { addAuthorizedWorkItem, declareHumanGateAsPlanner } from "./support/planning.mjs";

const INITIATIVE = "fixture";
const PLANNER = { source: "orchestrator", openedBy: { role: "orchestrator", agent_id: "orchestrator" } };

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
  assert.equal(question.source, "orchestrator");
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

// H2: quien planifica declara el gate al planificar la initiative. De 9.0.0 a
// 19.x fue el planner; desde 20.0.0 (P1), la sesión del orchestrator.
test("la sesión del orchestrator declara las preguntas de su initiative al planificarla", async (t) => {
  const data = await fixture("sesion"); t.after(data.cleanup);
  const declared = await declareHumanGateAsPlanner({ project: data.root, initiative: INITIATIVE, questions: [pagos()] });
  assert.deepEqual(declared.added, ["Q-001"]);
  const [question] = (await readHumanGate(data.root, INITIATIVE)).questions;
  assert.equal(question.source, "orchestrator");
  assert.equal(question.opened_by.role, "orchestrator");
  await assert.rejects(declareQuestions({ project: data.root, initiative: INITIATIVE, questions: [pagos()],
    agentId: "intruso", claimId: "inventado", delegationId: "inventada" }), /HUMAN-GATE-SESSION-ONLY/);
});

test("una pregunta que un rol escribió en 8.x se sigue leyendo, reteniendo y respondiendo", async (t) => {
  const data = await fixture("rol-8x"); t.after(data.cleanup);
  await addQuestions(data.root, INITIATIVE, [pagos()], PLANNER);
  const path = humanGatePath(data.root, INITIATIVE);
  const gate = JSON.parse(await readFile(path, "utf8"));
  gate.questions[0] = { ...gate.questions[0], source: "role", opened_by: { role: "developer", agent_id: "dev-1" } };
  await writeFile(path, JSON.stringify(gate, null, 2));
  assert.deepEqual(unitHolds(await readHumanGate(data.root, INITIATIVE), "UNIT-PAGOS", ["work"]).map((entry) => entry.id), ["Q-001"]);
  assert.equal((await listHumanGates({ project: data.root })).pending, 1);
  await answerQuestions(data.root, INITIATIVE, [{ question_id: "Q-001", choice: "Stripe" }], { via: "ask" });
  assert.equal(pendingQuestions(await readHumanGate(data.root, INITIATIVE)).length, 0);
});

test("la CLI declara el gate desde un fichero", () => {
  const cli = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
  const help = execFileSync(process.execPath, [cli, "help", "--all"], { encoding: "utf8" });
  assert.match(help, /^\s{2}nilo human-gate:add --initiative ID --from FILE /m);
});

// H3: el gate se pregunta en lote con la herramienta de opción múltiple. La
// forma de cada lote es la del parámetro `questions` de AskUserQuestion, y su
// respuesta (`answers`, clave = pregunta) se registra tal cual.
const seis = () => ["Pagos", "Moneda", "Idioma", "Correo", "Marca", "Datos"].map((header, index) => ({ header,
  question: `¿Qué decides sobre ${header.toLowerCase()} en la pregunta ${index + 1}?`,
  options: [{ label: "Opción A", description: "La primera" }, { label: "Opción B", description: "La segunda" }],
  recommended: index === 0 ? "Opción B" : null, multi_select: index === 5 }));

test("human-gate:list da los pendientes en lotes de hasta 4 con la forma de la herramienta", async (t) => {
  const data = await fixture("lotes"); t.after(data.cleanup);
  await addQuestions(data.root, INITIATIVE, seis(), PLANNER);
  const listed = await listHumanGates({ project: data.root });
  assert.equal(listed.pending, 6);
  const [entry] = listed.initiatives;
  assert.equal(entry.initiative_id, INITIATIVE);
  assert.deepEqual(entry.batches.map((batch) => batch.length), [4, 2]);
  const [first] = entry.batches[0];
  assert.deepEqual(Object.keys(first).sort(), ["header", "multiSelect", "options", "question"]);
  // La recomendada va primera y lo dice, como pide la herramienta.
  assert.deepEqual(first.options.map((option) => option.label), ["Opción B (Recomendada)", "Opción A"]);
  assert.equal(entry.batches[1][1].multiSelect, true);
  assert.match(entry.answer, /^nilo human-gate:answer --initiative fixture --answers FILE$/);
  assert.equal((await listHumanGates({ project: data.root, initiative: "otra" })).pending, 0);
});

test("las respuestas de la herramienta cierran exactamente sus preguntas, y una ajena no escribe nada", async (t) => {
  const data = await fixture("respuestas"); t.after(data.cleanup);
  const questions = seis();
  await addQuestions(data.root, INITIATIVE, questions, PLANNER);
  const answers = { [questions[0].question]: "Opción B (Recomendada)", [questions[1].question]: "Opción A",
    [questions[5].question]: "Opción A, Opción B", [questions[2].question]: "Ninguna: lo decido la semana que viene" };
  await assert.rejects(answerHumanGate({ project: data.root, initiative: INITIATIVE,
    answers: { ...answers, "¿Una pregunta que no existe?": "Opción A" } }), /HUMAN-GATE-QUESTION-UNKNOWN/);
  assert.equal(pendingQuestions(await readHumanGate(data.root, INITIATIVE)).length, 6, "un fichero con una pregunta ajena no escribe nada");

  const result = await answerHumanGate({ project: data.root, initiative: INITIATIVE, answers,
    annotations: { [questions[1].question]: { notes: "la del piloto" } } });
  assert.deepEqual(result.answered, ["Q-001", "Q-002", "Q-003", "Q-006"]);
  const gate = await readHumanGate(data.root, INITIATIVE);
  const choice = (id) => gate.questions.find((question) => question.id === id).answer;
  assert.equal(choice("Q-001").choice, "Opción B");
  assert.equal(choice("Q-001").via, "ask");
  assert.equal(choice("Q-002").note, "la del piloto");
  assert.deepEqual(choice("Q-003").choice, { other: "Ninguna: lo decido la semana que viene" });
  assert.deepEqual(choice("Q-006").choice, ["Opción A", "Opción B"]);
  assert.deepEqual(pendingQuestions(gate).map((question) => question.id), ["Q-004", "Q-005"]);

  // Una a una, por id y etiqueta.
  await answerHumanGate({ project: data.root, initiative: INITIATIVE, questionId: "Q-004", choice: "Opción A" });
  const single = (await readHumanGate(data.root, INITIATIVE)).questions[3].answer;
  assert.deepEqual({ choice: single.choice, via: single.via }, { choice: "Opción A", via: "cli" });
});

test("dos preguntas pendientes con el mismo texto no se pueden responder por texto: se rechazan al declararlas", async (t) => {
  const data = await fixture("duplicada"); t.after(data.cleanup);
  await addQuestions(data.root, INITIATIVE, [pagos()], PLANNER);
  await assert.rejects(addQuestions(data.root, INITIATIVE, [pagos({ header: "Otra" })], PLANNER), /HUMAN-GATE-QUESTION-INVALID: .*misma pregunta/);
});

test("next publica las preguntas pendientes y el comando para hacerlas", async (t) => {
  const data = await fixture("next"); t.after(data.cleanup);
  assert.equal((await nextAction({ project: data.root })).human_gate, undefined, "sin preguntas no hay nada que publicar");
  await addQuestions(data.root, INITIATIVE, [pagos()], PLANNER);
  const { human_gate: published } = await nextAction({ project: data.root });
  assert.deepEqual(published, { pending: 1, initiatives: [INITIATIVE], command: "nilo human-gate:list", guide: "human-gate" });
});

// H4: una pregunta sin responder retiene sólo lo que afecta. `next` sigue con
// el resto y el relevo no se para mientras haya trabajo ejecutable.
test("una pregunta pendiente no detiene el flujo: next sigue con la unit que no retiene", async (t) => {
  const data = await fixture("no-bloquea"); t.after(data.cleanup);
  await addQuestions(data.root, INITIATIVE, [pagos()], PLANNER);
  const payload = await nextAction({ project: data.root });
  assert.equal(payload.active.unit_id, "UNIT-UI", "la unit retenida no es la que se trabaja");
  assert.ok(!payload.next.owner_decision);
  assert.equal(executableStep(payload).ok, true, "el relevo sigue");
  assert.equal(payload.human_gate.pending, 1, "la pregunta sigue a la vista para hacerla cuando el propietario esté");

  // Aunque la unit retenida tenga un claim vivo, no se le da prioridad.
  await claimWorkItem({ project: data.root, id: "UNIT-PAGOS", owner: "dev-1", role: "developer", ttlSeconds: 300 });
  assert.equal((await nextAction({ project: data.root })).active.unit_id, "UNIT-UI");
});

test("con todo retenido, el paso es preguntar el gate; al responder, la unit vuelve donde estaba", async (t) => {
  const data = await fixture("todo-retenido"); t.after(data.cleanup);
  await addQuestions(data.root, INITIATIVE, [pagos({ affects: [] })], PLANNER);
  const payload = await nextAction({ project: data.root });
  assert.equal(payload.next.command, "nilo human-gate:list");
  assert.equal(payload.next.owner_decision, true);
  assert.equal(payload.next.guide, "human-gate");
  assert.deepEqual(payload.active.human_gate_holds, ["Q-001"]);
  assert.equal(executableStep(payload).ok, false, "sin nada ejecutable, el relevo para");

  await answerQuestions(data.root, INITIATIVE, [{ question_id: "Q-001", choice: "Stripe" }], { via: "cli" });
  const after = await nextAction({ project: data.root });
  assert.match(after.next.command, /^nilo claim --id UNIT-PAGOS /);
  assert.equal(after.active.human_gate_holds, undefined);
});

test("una unit que depende de otra retenida también espera", async (t) => {
  const data = await fixture("dependiente"); t.after(data.cleanup);
  await addAuthorizedWorkItem({ project: data.root, id: "UNIT-RECIBOS", goal: "Recibos que dependen de los pagos", risk: "medium",
    readSet: ["src/recibos/**"], writeSet: ["src/recibos/**"], acceptance: ["ok"], tests: ["node --version"], dependsOn: ["UNIT-PAGOS"] });
  await addQuestions(data.root, INITIATIVE, [pagos(), { ...pagos(), header: "UI", question: "¿Qué tema visual usa la UI?",
    recommended: null, affects: ["UNIT-UI"] }], PLANNER);
  const payload = await nextAction({ project: data.root });
  assert.equal(payload.next.command, "nilo human-gate:list", "PAGOS y UI retenidas, RECIBOS depende de PAGOS");
});

// Sin cierre aparte (9.0.0), `close` retiene el paso que lleva la unit a DONE: el
// PASS del auditor en una unit auditada; la entrega misma en una que no lo es.
test("una pregunta de cierre deja trabajar una unit auditada y sólo retiene el paso que la lleva a DONE", async (t) => {
  const data = await fixture("cierre"); t.after(data.cleanup);
  await addAuthorizedWorkItem({ project: data.root, id: "UNIT-INFORME", goal: "Informe auditado de la initiative", risk: "high",
    readSet: ["src/informe/**"], writeSet: ["src/informe/**"], acceptance: ["ok"], tests: ["node --version"] });
  await addQuestions(data.root, INITIATIVE, [pagos({ affects: ["UNIT-PAGOS", "UNIT-INFORME"], needed_before: "close" })], PLANNER);
  // Con una unit high la initiative espera la auditoría de su plan (AU1, 1.5.0); aquí se prueba el gate, con el plan auditado.
  await auditarPlan(data.root, INITIATIVE);
  const holds = async (id) => unitHolds(await readHumanGate(data.root, INITIATIVE), id, gatePhase((await getWorkItem(data.root, id)).item))
    .map((question) => question.id);
  assert.deepEqual(await holds("UNIT-PAGOS"), ["Q-001"], "sin auditoría, su entrega la lleva a DONE: no se trabaja");
  assert.deepEqual(await holds("UNIT-INFORME"), [], "auditada, se trabaja");
  assert.deepEqual(await holds("UNIT-UI"), [], "una unit que la pregunta no afecta sigue");

  await updateWorkItem(data.root, "UNIT-INFORME", { status: "AWAITING_AUDIT" });
  await updateWorkItem(data.root, "UNIT-UI", { status: "DONE" });
  assert.deepEqual(await holds("UNIT-INFORME"), ["Q-001"], "su auditoría la lleva a DONE: se retiene");
  assert.equal((await nextAction({ project: data.root })).next.command, "nilo human-gate:list");
  await answerQuestions(data.root, INITIATIVE, [{ question_id: "Q-001", choice: "Stripe" }], { via: "cli" });
  assert.equal((await nextAction({ project: data.root })).next.command, "nilo claim --id UNIT-PAGOS --owner OWNER --role ROLE", "respondida, la unit sin auditoría se trabaja");
  assert.deepEqual(await holds("UNIT-INFORME"), []);
});

test("los comandos retirados nombran a su sustituto", () => {
  const cli = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
  const run = (args) => { try { execFileSync(process.execPath, [cli, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); return ""; } catch (error) { return error.stderr; } };
  assert.match(run(["await:owner", "--id", "U"]), /await:owner se retiró en 8\.0\.0.*nilo human-gate:add/);
  assert.match(run(["await:owner:resolve", "--id", "U"]), /await:owner:resolve se retiró en 8\.0\.0.*nilo human-gate:answer/);
  assert.match(run(["work:add", "--human-gate", "texto"]), /--human-gate se retiró en 8\.0\.0.*nilo human-gate:add/);
});

test("el hook de contexto ya no pide renovar claims mientras se espera", async () => {
  const hook = await readFile(new URL("../templates/nilo/claude-context-hook.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(hook, /--renew-claim/, "esperar al propietario ya no retiene claims (H4)");
});

// H5: lo que actúa fuera de la máquina se autoriza por adelantado en el gate.
test("una operación externa sin autorización añade la pregunta, espera, y sólo corre con Autorizar", async (t) => {
  const data = await fixture("autoriza"); t.after(data.cleanup);
  const pedir = () => requireAuthorization(data.root, "UNIT-PAGOS", { header: "Release", question: "¿Autorizas publicar la release de pagos?" });
  await assert.rejects(pedir(), /HUMAN-GATE-AUTHORIZATION-PENDING: .*Nilo añadió Q-001 .*sólo retiene UNIT-PAGOS/);
  const [question] = (await readHumanGate(data.root, INITIATIVE)).questions;
  assert.deepEqual([question.kind, question.source, question.affects], ["authorization", "nilo", ["UNIT-PAGOS"]]);
  assert.equal((await nextAction({ project: data.root })).active.unit_id, "UNIT-UI", "el resto del flujo sigue");
  await assert.rejects(pedir(), /HUMAN-GATE-AUTHORIZATION-PENDING: UNIT-PAGOS espera Q-001/, "no se añade otra");
  assert.equal((await readHumanGate(data.root, INITIATIVE)).questions.length, 1);

  await answerQuestions(data.root, INITIATIVE, [{ question_id: "Q-001", choice: AUTHORIZE }], { via: "ask" });
  const authorized = await pedir();
  assert.deepEqual([authorized.initiative_id, authorized.question_id], [INITIATIVE, "Q-001"]);
});

test("un No autorizar del propietario impide la operación y lo dice", async (t) => {
  const data = await fixture("deniega"); t.after(data.cleanup);
  await addQuestions(data.root, INITIATIVE, [{ kind: "authorization", header: "Release", question: "¿Autorizas publicar las dos units?" }], PLANNER);
  await answerQuestions(data.root, INITIATIVE, [{ question_id: "Q-001", choice: DENY, note: "todavía no, falta revisar textos" }], { via: "ask" });
  await assert.rejects(requireAuthorization(data.root, "UNIT-UI", { question: "¿Autorizas la release de la UI?" }),
    /HUMAN-GATE-AUTHORIZATION-DENIED: .*"No autorizar".*Q-001.*todavía no, falta revisar textos/);
});

// T1: lo que falta para auditar (el runner) retiene sólo la auditoría: el
// desarrollo sigue, y una unit que no se audita no lo espera.
test("una pregunta de certificación retiene sólo la fase de auditoría", async (t) => {
  const data = await fixture("certifica"); t.after(data.cleanup);
  await addQuestions(data.root, INITIATIVE, [pagos({ key: "provision:docker", affects: [], needed_before: "certify" })], { source: "nilo" });
  const gate = await readHumanGate(data.root, INITIATIVE);
  assert.equal(gate.questions[0].key, "provision:docker");
  assert.deepEqual(unitHolds(gate, "UNIT-PAGOS", "work"), [], "desarrollar no necesita el runner");
  assert.deepEqual(unitHolds(gate, "UNIT-PAGOS", "certify").map((question) => question.id), ["Q-001"]);
  assert.deepEqual(unitHolds(gate, "UNIT-PAGOS", gatePhase({ status: "IN_PROGRESS", risk: "medium" })), [], "una unit sin auditoría no espera el runner");
  assert.deepEqual([gatePhase({ status: "IN_PROGRESS", risk: "high" }), gatePhase({ status: "IN_PROGRESS", risk: "medium" }),
    gatePhase({ status: "AWAITING_AUDIT", risk: "high" })], [["work"], ["work", "close"], ["certify", "close"]]);
  await assert.rejects(addQuestions(data.root, INITIATIVE, [pagos({ header: "Otra", question: "¿Una clave que no es texto?", key: 7 })], PLANNER),
    /HUMAN-GATE-QUESTION-INVALID/);
});

/**
 * Codex (P1, 12.0.0): request_user_input acepta hasta 3 preguntas con `id` e
 * `isOther`, no tiene selección múltiple y responde por `id`. La forma sale del
 * proveedor (`--provider` o `NILO_PROVIDER`), y la respuesta se reconoce por la suya.
 */
test("human-gate:list da los lotes en la forma de request_user_input para Codex, por --provider o por NILO_PROVIDER", async (t) => {
  const data = await fixture("lotes-codex"); t.after(data.cleanup);
  await addQuestions(data.root, INITIATIVE, seis(), PLANNER);
  const saved = process.env.NILO_PROVIDER;
  t.after(() => { if (saved === undefined) delete process.env.NILO_PROVIDER; else process.env.NILO_PROVIDER = saved; });
  delete process.env.NILO_PROVIDER;
  const claude = await listHumanGates({ project: data.root });
  assert.equal(claude.tool, "AskUserQuestion");
  for (const listed of [await listHumanGates({ project: data.root, provider: "codex" }),
    (process.env.NILO_PROVIDER = "codex", await listHumanGates({ project: data.root }))]) {
    assert.equal(listed.provider, "codex");
    assert.equal(listed.tool, "request_user_input");
    const [entry] = listed.initiatives;
    assert.deepEqual(entry.batches.map((batch) => batch.questions.length), [3, 3], "lotes de 3");
    assert.ok(entry.batches.every((batch) => batch.isBlocking === true));
    const [first] = entry.batches[0].questions;
    assert.deepEqual(Object.keys(first).sort(), ["header", "id", "isOther", "options", "question"]);
    assert.equal(first.id, "Q-001");
    assert.equal(first.isOther, true);
    assert.deepEqual(first.options.map((option) => option.label), ["Opción B (Recomendada)", "Opción A"]);
    const multi = entry.batches[1].questions[2];
    assert.match(multi.question, /Puedes elegir más de una: escríbelas en «Otra»/, "sin selección múltiple, la pregunta lo dice");
  }
  await assert.rejects(listHumanGates({ project: data.root, provider: "gemini" }), /HUMAN-GATE-PROVIDER/);
});

test("human-gate:answer acepta la respuesta de Codex por id y la de Claude por texto", async (t) => {
  const data = await fixture("respuestas-codex"); t.after(data.cleanup);
  const questions = seis();
  await addQuestions(data.root, INITIATIVE, questions, PLANNER);
  await assert.rejects(answerHumanGate({ project: data.root, initiative: INITIATIVE, answers: { "Q-099": { answers: ["Opción A"] } } }),
    /HUMAN-GATE-QUESTION-UNKNOWN: fixture no tiene pendiente Q-099/);
  const result = await answerHumanGate({ project: data.root, initiative: INITIATIVE, answers: {
    "Q-001": { answers: ["Opción B (Recomendada)"] }, "Q-003": { answers: ["Ninguna: lo decido la semana que viene"] },
    "Q-006": { answers: ["Opción A, Opción B"] } } });
  assert.deepEqual(result.answered, ["Q-001", "Q-003", "Q-006"]);
  const gate = await readHumanGate(data.root, INITIATIVE);
  const choice = (id) => gate.questions.find((question) => question.id === id).answer.choice;
  assert.equal(choice("Q-001"), "Opción B");
  assert.deepEqual(choice("Q-003"), { other: "Ninguna: lo decido la semana que viene" });
  assert.deepEqual(choice("Q-006"), ["Opción A", "Opción B"]);
  // Y la de Claude, por el texto de la pregunta, sigue igual.
  await answerHumanGate({ project: data.root, initiative: INITIATIVE, answers: { [questions[1].question]: "Opción A" } });
  assert.equal((await readHumanGate(data.root, INITIATIVE)).questions[1].answer.choice, "Opción A");
});
