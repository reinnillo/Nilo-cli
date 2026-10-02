import { join } from "node:path";
import { INITIATIVE_ID, UNIT_REF, assertString, readJson, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { withLock } from "#core/lock";
import { initiativeDirectory, unitLocations } from "#work/unit-storage";
import { requirePlanningAuthority } from "#work/planning-authority";
import { unitFile } from "#work/unit-ref";

/**
 * El Human-Gate de una initiative (8.0.0): lo único que Nilo pregunta al
 * propietario, y por adelantado.
 *
 * Hasta 7.1.2 lo que exigía al propietario aparecía a mitad del flujo, de una
 * en una y en texto libre: el `human_gate` de cada unit, `await:owner`, la firma
 * de un candidato, la decisión de una escalación. Cada una paraba el trabajo
 * hasta que volviera. El propietario decidió (2026-10-02) que lo que de verdad
 * requiere su presencia se reúne en un gate por initiative, se le pregunta en
 * lote con la herramienta de opción múltiple del proveedor y, respondido, Nilo
 * trabaja solo. Una pregunta sin responder no bloquea el flujo: sólo retiene las
 * units que afecta, y sólo en la fase que declara.
 *
 * La forma de cada pregunta es la que la herramienta acepta tal cual
 * (AskUserQuestion: `header` de hasta 12 caracteres, de 2 a 4 opciones con
 * etiqueta y descripción): una pregunta que no se puede hacer así no se escribe.
 * Este módulo es el dueño único del gate: lo valida, lo numera, lo guarda junto
 * al árbol de la initiative y responde qué retiene. Quién puede añadir una
 * pregunta o responderla lo deciden los comandos que lo usan.
 */

export const HUMAN_GATE_FILE = "human-gate.json";
export const HUMAN_GATE_SCHEMA_VERSION = "1.0.0";
export const AUTHORIZE = "Autorizar";
export const DENY = "No autorizar";
const KINDS = new Set(["decision", "authorization"]);
const PHASES = new Set(["work", "close"]);
const SOURCES = new Set(["planner", "role", "nilo"]);
const MAX_HEADER = 12;
const MAX_LABEL_WORDS = 5;

const AUTHORIZATION_OPTIONS = Object.freeze([
  { label: AUTHORIZE, description: "Nilo ejecuta la operación cuando llegue, sin volver a preguntar" },
  { label: DENY, description: "La operación no se ejecuta y las units que afecta quedan bloqueadas con este motivo" },
]);

export function humanGatePath(root, initiativeId) {
  return join(initiativeDirectory(root, assertString(initiativeId, "initiative", { pattern: INITIATIVE_ID })), HUMAN_GATE_FILE);
}

const emptyGate = (initiativeId) => ({ schema_version: HUMAN_GATE_SCHEMA_VERSION, initiative_id: initiativeId, questions: [] });

/** El gate de la initiative; sin fichero, uno vacío: esa initiative no espera nada. */
export async function readHumanGate(root, initiativeId) {
  const path = humanGatePath(root, initiativeId);
  return (await exists(path)) ? readJson(path) : emptyGate(initiativeId);
}

const invalid = (detail) => new Error(`HUMAN-GATE-QUESTION-INVALID: ${detail}`);
const text = (value) => (typeof value === "string" ? value.trim() : "");

function normalizeOptions(input, kind, label) {
  if (kind === "authorization") {
    if (input !== undefined && JSON.stringify((input ?? []).map((option) => option?.label)) !== JSON.stringify([AUTHORIZE, DENY])) {
      throw invalid(`${label}: una autorización tiene sus opciones fijas (${AUTHORIZE} / ${DENY})`);
    }
    return AUTHORIZATION_OPTIONS.map((option) => ({ ...option }));
  }
  if (!Array.isArray(input) || input.length < 2 || input.length > 4) throw invalid(`${label}: necesita de 2 a 4 opciones`);
  const options = input.map((option, index) => {
    const name = text(option?.label);
    const description = text(option?.description);
    if (!name || name.split(/\s+/).length > MAX_LABEL_WORDS) throw invalid(`${label}: la opción ${index + 1} necesita una etiqueta de 1 a ${MAX_LABEL_WORDS} palabras`);
    if (!description) throw invalid(`${label}: la opción "${name}" necesita una descripción de su consecuencia`);
    return { label: name, description };
  });
  if (new Set(options.map((option) => option.label.toLowerCase())).size !== options.length) throw invalid(`${label}: hay etiquetas repetidas`);
  return options;
}

/**
 * Valida una pregunta tal como llega y la deja en su forma guardada. `units` es
 * el conjunto de units de la initiative: una pregunta no retiene trabajo ajeno.
 */
export function normalizeQuestion(input, { units, id, source, openedBy, now }) {
  const label = id;
  const kind = input?.kind ?? "decision";
  if (!KINDS.has(kind)) throw invalid(`${label}: kind ${JSON.stringify(kind)} no es decision ni authorization`);
  const header = text(input?.header);
  if (!header || header.length > MAX_HEADER) throw invalid(`${label}: el header es una etiqueta de 1 a ${MAX_HEADER} caracteres`);
  const question = text(input?.question);
  if (question.length < 8 || !question.endsWith("?")) throw invalid(`${label}: la pregunta es una frase concreta que termina en "?"`);
  const options = normalizeOptions(input?.options, kind, label);
  const recommended = input?.recommended ?? null;
  if (recommended !== null && !options.some((option) => option.label === recommended)) {
    throw invalid(`${label}: la recomendada (${recommended}) no es una de sus opciones`);
  }
  const affects = input?.affects ?? [];
  if (!Array.isArray(affects) || affects.some((unit) => !units.has(unit))) {
    throw invalid(`${label}: affects nombra units de esta initiative (${[...units].sort().join(", ") || "ninguna"}); vacío es toda la initiative`);
  }
  const neededBefore = input?.needed_before ?? "work";
  if (!PHASES.has(neededBefore)) throw invalid(`${label}: needed_before es work o close`);
  if (!SOURCES.has(source)) throw invalid(`${label}: source es planner, role o nilo`);
  return { id, kind, header, question, options, recommended,
    multi_select: kind === "authorization" ? false : input?.multi_select === true,
    affects: [...new Set(affects)].sort(), needed_before: neededBefore, source,
    opened_by: openedBy ?? null, opened_at: now, answer: null };
}

const questionNumber = (question) => Number(String(question.id).slice(2));
const nextId = (questions) => `Q-${String(Math.max(0, ...questions.map(questionNumber).filter(Number.isInteger)) + 1).padStart(3, "0")}`;

async function initiativeUnits(root, initiativeId) {
  return new Set([...(await unitLocations(root)).values()].filter((entry) => entry.initiative_id === initiativeId).map((entry) => entry.item.id));
}

async function writeGate(root, gate) {
  await writeJsonAtomic(humanGatePath(root, gate.initiative_id), gate);
  return gate;
}

/**
 * Añade preguntas al gate de la initiative, todas o ninguna. Nilo las numera
 * (`Q-001`…) siguiendo las que ya tiene, respondidas o no.
 */
export async function addQuestions(root, initiativeId, questions, { source, openedBy = null } = {}) {
  if (!Array.isArray(questions) || !questions.length) throw invalid("no hay preguntas que añadir");
  return withLock(harnessPaths(root).locks, "control", async () => {
    const gate = await readHumanGate(root, initiativeId);
    const units = await initiativeUnits(root, initiativeId);
    const now = new Date().toISOString();
    const added = [];
    for (const input of questions) {
      added.push(normalizeQuestion(input, { units, id: nextId([...gate.questions, ...added]), source, openedBy, now }));
    }
    return writeGate(root, { ...gate, questions: [...gate.questions, ...added] });
  });
}

/** El claim vivo de una unit, de este agente. Sin él, nadie puede retener su trabajo. */
async function liveClaim(root, id, { claimId, owner }) {
  const claim = await readJson(unitFile(harnessPaths(root).claims, id)).catch(() => null);
  if (!claim || !(Date.parse(claim.expires_at) > Date.now())) throw new Error(`HUMAN-GATE-CLAIM-REQUIRED: ${id} no tiene un claim vivo`);
  if (claim.claim_id !== claimId || claim.owner !== owner) throw new Error(`HUMAN-GATE-CLAIM-MISMATCH: el claim vivo de ${id} es de ${claim.owner}`);
  return claim;
}

/**
 * Añade preguntas al gate con la autoridad de quien las declara.
 *
 * El planner lo hace al planificar la initiative, con su autoridad de
 * planificación sobre ella (`--agent-id --claim-id --delegation-id`): es el
 * momento de reunir todo lo que el propietario tiene que decidir. Un rol que
 * descubre a mitad del trabajo algo que sólo decide el propietario, con el claim
 * vivo de su unit (`--id --claim-id --owner`), puede añadir una pregunta que
 * retiene esa unit y ninguna otra: no congela trabajo ajeno.
 */
export async function declareQuestions({ project = ".", initiative, id, questions, agentId, claimId, delegationId, planningContext, owner } = {}) {
  const root = await resolveProject(project);
  if (delegationId !== undefined) {
    assertString(initiative, "initiative", { pattern: INITIATIVE_ID });
    await requirePlanningAuthority(root, { agentId, claimId, delegationId, planningContext, touches: [initiative] });
    const gate = await addQuestions(root, initiative, questions, { source: "planner", openedBy: { role: "planner", agent_id: agentId } });
    return { initiative_id: initiative, added: gate.questions.slice(-questions.length).map((question) => question.id), pending: pendingQuestions(gate).length };
  }
  assertString(id, "id", { pattern: UNIT_REF });
  const claim = await liveClaim(root, id, { claimId, owner });
  const location = (await unitLocations(root)).get(id);
  if (!location) throw new Error(`Work-item inexistente: ${id}`);
  if (initiative !== undefined && initiative !== location.initiative_id) {
    throw new Error(`HUMAN-GATE-ROLE-SCOPE: ${id} es de la initiative ${location.initiative_id}, no de ${initiative}`);
  }
  const scoped = (Array.isArray(questions) ? questions : []).map((question) => {
    const affects = question?.affects?.length ? question.affects : [id];
    if (affects.some((unit) => unit !== id)) {
      throw new Error(`HUMAN-GATE-ROLE-SCOPE: desde el claim de ${id} sólo se retiene ${id}; lo que afecta a otras units lo declara el planner`);
    }
    return { ...question, affects };
  });
  const gate = await addQuestions(root, location.initiative_id, scoped, { source: "role", openedBy: { role: claim.role, agent_id: owner } });
  return { initiative_id: location.initiative_id, added: gate.questions.slice(-scoped.length).map((question) => question.id), pending: pendingQuestions(gate).length };
}

export const pendingQuestions = (gate) => (gate?.questions ?? []).filter((question) => !question.answer);

/**
 * Las preguntas pendientes que retienen una unit en una fase: las que la
 * afectan (o a toda la initiative) y se necesitan antes de esa fase. `work`
 * retiene todo el trabajo de la unit; `close`, sólo su cierre, así que para
 * cerrar cuentan las dos.
 */
export function unitHolds(gate, unitId, phase) {
  const phases = phase === "close" ? new Set(["work", "close"]) : new Set(["work"]);
  return pendingQuestions(gate).filter((question) => phases.has(question.needed_before)
    && (!question.affects.length || question.affects.includes(unitId)));
}

function answerFor(question, { choice, other, note }, via, now) {
  const labels = question.options.map((option) => option.label);
  const free = text(other);
  let value;
  if (free) value = { other: free };
  else if (question.multi_select && Array.isArray(choice) && choice.length && choice.every((entry) => labels.includes(entry))) value = [...new Set(choice)];
  else if (typeof choice === "string" && labels.includes(choice)) value = choice;
  else throw new Error(`HUMAN-GATE-CHOICE-INVALID: ${question.id} se responde con una de sus opciones (${labels.join(" / ")}) o con texto propio`);
  return { choice: value, note: text(note) || null, answered_at: now, via };
}

/**
 * Registra respuestas, todas o ninguna. Una pregunta ya respondida no se
 * reescribe: la respuesta es la prueba de por qué el trabajo siguió como siguió.
 */
export async function answerQuestions(root, initiativeId, answers, { via } = {}) {
  if (!Array.isArray(answers) || !answers.length) throw new Error("HUMAN-GATE-ANSWER-REQUIRED: no hay respuestas que registrar");
  return withLock(harnessPaths(root).locks, "control", async () => {
    const gate = await readHumanGate(root, initiativeId);
    const now = new Date().toISOString();
    const byId = new Map(gate.questions.map((question) => [question.id, question]));
    const answered = new Map();
    for (const entry of answers) {
      const question = byId.get(entry?.question_id);
      if (!question) throw new Error(`HUMAN-GATE-QUESTION-UNKNOWN: ${initiativeId} no tiene la pregunta ${entry?.question_id}`);
      if (question.answer || answered.has(question.id)) throw new Error(`HUMAN-GATE-ALREADY-ANSWERED: ${question.id} ya tiene respuesta`);
      answered.set(question.id, answerFor(question, entry, via ?? null, now));
    }
    return writeGate(root, { ...gate, questions: gate.questions.map((question) => (answered.has(question.id)
      ? { ...question, answer: answered.get(question.id) } : question)) });
  });
}
