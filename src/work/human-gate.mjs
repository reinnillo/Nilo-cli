import { usageError } from "#core/error-class";
import { p, sameText, stored, t, toOwner, wordings } from "#core/texts";
import { isClaimLive } from "#work/claim-liveness";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { INITIATIVE_ID, assertString, readJson, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { withLock } from "#core/lock";
import { initiativeDirectory, unitLocation, unitLocations } from "#work/unit-storage";
import { ORCHESTRATOR_ACTOR, requirePlanningAuthority } from "#work/planning-authority";
import { unitFile } from "#work/unit-ref";
import { readArchivedTree } from "#work/unit-placement";
import { requiresAudit } from "#work/unit-states";
import { ROLE_ESCALATION } from "#agents/roles";
import { describeFragments, technicalFragments } from "#core/plain-language";
import { recordStages } from "#runtime/timing-ledger";
import { CHAT_ENV } from "#autonomy/machine";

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
 * Desde 12.0.0 los lotes salen también en la forma de request_user_input
 * (Codex), y lo que el propietario lee va en palabras de todos los días.
 * Este módulo es el dueño único del gate: lo valida, lo numera, lo guarda junto
 * al árbol de la initiative y responde qué retiene. Quién puede añadir una
 * pregunta o responderla lo deciden los comandos que lo usan.
 */

export const HUMAN_GATE_FILE = "human-gate.json";
export const HUMAN_GATE_SCHEMA_VERSION = "1.0.0";
export const AUTHORIZE = stored("Autorizar");
export const DENY = stored("No autorizar");
const KINDS = new Set(["decision", "authorization"]);
const PHASES = new Set(["work", "certify", "close"]);
// `role` (8.x: un rol con claim) sólo se lee en preguntas ya escritas; de 9.0.0 a 19.x escribían el planner y Nilo (P2),
// y desde 20.0.0 (P1) la sesión del orchestrator y Nilo. Las del planner se siguen leyendo: sólo se valida lo que se escribe.
const SOURCES = new Set(["orchestrator", "nilo"]);
const MAX_HEADER = 12;
const MAX_LABEL_WORDS = 5;

const authorizationOptions = () => [
  { label: t("Autorizar"), description: t("Nilo ejecuta la operación cuando llegue, sin volver a preguntar") },
  { label: t("No autorizar"), description: t("La operación no se ejecuta: las units que afecta no la harán") },
];

/**
 * El gate del proyecto (F3, 15.0.0): lo que el propietario autoriza una vez para
 * todo el proyecto, como el despliegue tras el PASS. No vive en una initiative
 * porque la sobrevive: una initiative cerrada se archiva con su gate. Su id no
 * puede ser el de una initiative (`@` no cabe en un slug ni en un id), no
 * retiene units y se pregunta en el mismo lote que los demás.
 */
export const PROJECT_GATE = "@proyecto";

/** El id de un gate: el del proyecto o el de una initiative. */
const gateId = (value) => (value === PROJECT_GATE ? value : assertString(value, "initiative", { pattern: INITIATIVE_ID }));

export function humanGatePath(root, initiativeId) {
  if (gateId(initiativeId) === PROJECT_GATE) return join(harnessPaths(root).work, HUMAN_GATE_FILE);
  return join(initiativeDirectory(root, initiativeId), HUMAN_GATE_FILE);
}

const emptyGate = (initiativeId) => ({ schema_version: HUMAN_GATE_SCHEMA_VERSION, initiative_id: initiativeId, questions: [] });

/** El gate de la initiative; sin fichero, uno vacío: esa initiative no espera nada. */
export async function readHumanGate(root, initiativeId) {
  const path = humanGatePath(root, initiativeId);
  return (await exists(path)) ? readJson(path) : emptyGate(initiativeId);
}

const invalid = (detail) => usageError(`HUMAN-GATE-QUESTION-INVALID: ${detail}`);
const text = (value) => (typeof value === "string" ? value.trim() : "");

function normalizeOptions(input, kind, label) {
  if (kind === "authorization") {
    if (input !== undefined && !(input?.length === 2 && [AUTHORIZE, DENY].every((label, index) => sameText(input[index]?.label, label)))) {
      throw invalid(t`${label}: una autorización tiene sus opciones fijas (${AUTHORIZE} / ${DENY})`);
    }
    return toOwner(authorizationOptions);
  }
  if (!Array.isArray(input) || input.length < 2 || input.length > 4) throw invalid(t`${label}: necesita de 2 a 4 opciones`);
  const options = input.map((option, index) => {
    const name = text(option?.label);
    const description = text(option?.description);
    if (!name || name.split(/\s+/).length > MAX_LABEL_WORDS) throw invalid(t`${label}: la opción ${index + 1} necesita una etiqueta de 1 a ${MAX_LABEL_WORDS} palabras`);
    if (!description) throw invalid(t`${label}: la opción "${name}" necesita una descripción de su consecuencia`);
    return { label: name, description };
  });
  if (new Set(options.map((option) => option.label.toLowerCase())).size !== options.length) throw invalid(t`${label}: hay etiquetas repetidas`);
  return options;
}

/**
 * Valida una pregunta tal como llega y la deja en su forma guardada. `units` es
 * el conjunto de units de la initiative: una pregunta no retiene trabajo ajeno.
 */
export function normalizeQuestion(input, { units, id, source, openedBy, now }) {
  const label = id;
  const kind = input?.kind ?? "decision";
  if (!KINDS.has(kind)) throw invalid(t`${label}: kind ${JSON.stringify(kind)} no es decision ni authorization`);
  const header = text(input?.header);
  if (!header || header.length > MAX_HEADER) throw invalid(t`${label}: el header es una etiqueta de 1 a ${MAX_HEADER} caracteres`);
  const question = text(input?.question);
  if (question.length < 8 || !question.endsWith("?")) throw invalid(t`${label}: la pregunta es una frase concreta que termina en "?"`);
  const options = normalizeOptions(input?.options, kind, label);
  const recommended = input?.recommended ?? null;
  if (recommended !== null && !options.some((option) => option.label === recommended)) {
    throw invalid(t`${label}: la recomendada (${recommended}) no es una de sus opciones`);
  }
  const affects = input?.affects ?? [];
  if (!Array.isArray(affects) || affects.some((unit) => !units.has(unit))) {
    throw invalid(t`${label}: affects nombra units de esta initiative (${[...units].sort().join(", ") || t("ninguna")}); vacío es toda la initiative`);
  }
  const neededBefore = input?.needed_before ?? "work";
  if (!PHASES.has(neededBefore)) throw invalid(t`${label}: needed_before es work, certify o close`);
  // Una clave estable para las preguntas que añade Nilo: por ella las reencuentra.
  const key = input?.key ?? null;
  if (key !== null && !(typeof key === "string" && /^[a-z0-9:_.-]{1,80}$/.test(key))) throw invalid(t`${label}: key es un identificador corto (a-z, 0-9, : _ . -)`);
  if (!SOURCES.has(source)) throw invalid(t`${label}: source es orchestrator o nilo`);
  // Una pregunta que no retiene units (P1, 21.2.0): lo que espera su respuesta es
  // una operación, no trabajo de la initiative. Se guarda sólo cuando es false:
  // las ya escritas no lo llevan y retienen como siempre.
  const retains = input?.retains ?? true;
  if (typeof retains !== "boolean") throw invalid(t`${label}: retains es true o false`);
  if (!retains && affects.length) throw invalid(t`${label}: una pregunta que no retiene units no nombra ninguna en affects`);
  return { id, kind, header, question, options, recommended,
    multi_select: kind === "authorization" ? false : input?.multi_select === true,
    affects: [...new Set(affects)].sort(), needed_before: neededBefore, source, ...(key ? { key } : {}),
    ...(retains ? {} : { retains: false }),
    opened_by: openedBy ?? null, opened_at: now, answer: null, timing_started_at: now };
}

const questionNumber = (question) => Number(String(question.id).slice(2));
const nextId = (questions) => `Q-${String(Math.max(0, ...questions.map(questionNumber).filter(Number.isInteger)) + 1).padStart(3, "0")}`;

async function initiativeUnits(root, initiativeId) {
  if (initiativeId === PROJECT_GATE) return new Set();
  return new Set([...(await unitLocations(root)).values()].filter((entry) => entry.initiative_id === initiativeId).map((entry) => entry.item.id));
}

async function writeGate(root, gate) {
  await writeJsonAtomic(humanGatePath(root, gate.initiative_id), gate);
  return gate;
}

const recordGateTiming = (root, gate, questions) => recordStages(root, questions
  .filter((question) => question.timing_started_at && question.retains !== false)
  .map((question) => ({ id: `gate:${gate.initiative_id}:${question.id}`, kind: "wait-owner", source: "human-gate",
    initiative: gate.initiative_id, units: question.affects, phase: question.needed_before,
    started_at: question.timing_started_at, ended_at: question.answer?.answered_at ?? null,
    outcome: question.answer ? "ANSWERED" : "PENDING" })));

/**
 * El gate con las preguntas añadidas, todas o ninguna, sin escribirlo. Nilo las
 * numera (`Q-001`…) siguiendo las que ya tiene, respondidas o no. Es la regla
 * de `human-gate:add` y de la migración de 8.0.0 (M1), que la aplica sin disco.
 */
export function appendQuestions(gate, inputs, { units, source, openedBy = null, now = new Date().toISOString() }) {
  const added = [];
  for (const input of inputs) {
    const question = normalizeQuestion(input, { units, id: nextId([...gate.questions, ...added]), source, openedBy, now });
    // La herramienta devuelve las respuestas por el texto de la pregunta: dos
    // pendientes con el mismo texto no se podrían distinguir.
    if ([...pendingQuestions(gate), ...added].some((entry) => entry.question === question.question)) {
      throw invalid(t`${question.id}: la initiative ya tiene pendiente la misma pregunta ("${question.question}")`);
    }
    added.push(question);
  }
  return { gate: { ...gate, questions: [...gate.questions, ...added] }, added };
}

/**
 * Lo que el propietario lee de una pregunta va en palabras de todos los días
 * (P2, 12.0.0): la cabecera, el texto y cada opción. Se comprueba al escribirla;
 * las ya escritas (y las que trae la migración de 8.0.0) se leen tal cual.
 */
function assertPlainLanguage(input, label) {
  const read = [input?.header, input?.question, ...(Array.isArray(input?.options) ? input.options : []).flatMap((option) => [option?.label, option?.description])];
  const fragments = read.filter((value) => typeof value === "string").flatMap(technicalFragments);
  if (fragments.length) {
    throw new Error(t(p`HUMAN-GATE-PLAIN-LANGUAGE: ${label} lleva términos técnicos que el propietario no tiene por qué conocer: `,
      p`${describeFragments(fragments)}. Reescríbela con palabras de todos los días: qué cambia para él o para el proyecto, no cómo se hace por dentro.`));
  }
}

/** Una pregunta escrita por Nilo va en el idioma de quien la contesta, aunque la abra un agente: por eso sus textos llegan sin escribir. */
const worded = (value) => (typeof value === "function" ? toOwner(value) : value);

/**
 * Una pregunta es de un trabajo vivo, el que tiene árbol en `queue/`, o del proyecto (HG1, 1.8.1). Hasta 1.8.0 se
 * aceptaba en uno cerrado o que no existía: escribirla le creaba la carpeta, el siguiente cierre la metía en el plan y
 * desde ahí no se podía cerrar, validar ni actualizar nada.
 */
async function assertLiveInitiative(root, id) {
  if (id === PROJECT_GATE || await exists(join(initiativeDirectory(root, id), "initiative.json"))) return;
  const add = `nilo work:add --initiative ${id}`;
  throw new Error(await readArchivedTree(root, id)
    ? t`HUMAN-GATE-INITIATIVE-CLOSED: ${id} ya está cerrada y no admite preguntas; si queda algo por hacer en ella, ábrela con su trabajo (${add}) y pregunta después`
    : t`HUMAN-GATE-INITIATIVE-UNKNOWN: no hay ninguna initiative ${id} en curso; planifica antes su primera unit (${add}) y pregunta después`);
}

/** Añade preguntas al gate de la initiative y lo escribe. */
export async function addQuestions(root, initiativeId, questions, { source, openedBy = null, env = process.env } = {}) {
  questions = worded(questions);
  if (Array.isArray(questions)) questions = questions.map((input) => (input ? { ...input, header: worded(input.header), question: worded(input.question) } : input));
  if (!Array.isArray(questions) || !questions.length) throw invalid(t("no hay preguntas que añadir"));
  // La que nace en un turno de chat dice de qué conversación es (CH5, 1.7.5): allí se avisa y allí sigue el trabajo.
  if (env[CHAT_ENV]) openedBy = { ...openedBy, conversation: env[CHAT_ENV] };
  questions.forEach((input, index) => assertPlainLanguage(input, t`la pregunta ${index + 1}`));
  // La orden exacta que se autoriza la pone Nilo tal cual, y no es prosa (PX1, 1.8.0): va en el texto, que es lo que se enseña en todas partes.
  if (source === "nilo") questions = questions.map(({ order, ...input }) => (order ? { ...input, question: t`«${order}»: ${input.question}` } : input));
  return withLock(harnessPaths(root).locks, "control", async () => {
    await assertLiveInitiative(root, initiativeId);
    const { gate, added } = appendQuestions(await readHumanGate(root, initiativeId), questions,
      { units: await initiativeUnits(root, initiativeId), source, openedBy });
    await writeGate(root, gate);
    await recordGateTiming(root, gate, added);
    return gate;
  });
}

/**
 * El rechazo de quien no es la sesión del orchestrator (P1, 20.0.0), con la vía
 * por la que su rol escala: la del rol de su claim vivo sobre la unit o, sin él,
 * la de cada rol.
 */
async function sessionOnlyError(root, { id, owner }) {
  const claim = await Promise.resolve().then(() => readJson(unitFile(harnessPaths(root).claims, id))).catch(() => null);
  const role = claim && claim.owner === owner && await isClaimLive(root, claim) ? claim.role : null;
  const routes = role && ROLE_ESCALATION[role] ? t`el ${role} escala así: ${ROLE_ESCALATION[role]}`
    : t`cada rol escala por la vía de su resultado: ${Object.entries(ROLE_ESCALATION).map(([name, route]) => `${name}, ${route}`).join("; ")}`;
  return new Error(t(p`HUMAN-GATE-SESSION-ONLY: las preguntas del Human-Gate las escribe la sesión del orchestrator (--session-id); `,
    p`quien trabaja una unit escala, y la sesión decide con motivo o pregunta. No se escribió nada: ${routes}`));
}

/**
 * Añade preguntas al gate con la sesión del orchestrator, al planificar la
 * initiative: es el momento de reunir todo lo que el propietario tiene que
 * decidir. Hasta 19.x las escribía el planner con su delegación (P2, 9.0.0).
 *
 * Quien trabaja una unit no escribe preguntas: escala (`ROLE_ESCALATION`). Nilo
 * añade las suyas por sus propias vías (provisión, autorización de efecto
 * externo, migración) con `addQuestions`, sin pasar por aquí.
 */
export async function declareQuestions({ project = ".", initiative, id, questions, sessionId, owner, ...credentials } = {}) {
  const root = await resolveProject(project);
  if (sessionId === undefined || sessionId === null) throw await sessionOnlyError(root, { id, owner });
  assertString(initiative, "initiative", { pattern: INITIATIVE_ID });
  const { session } = await requirePlanningAuthority(root, { ...credentials, sessionId, touches: [initiative] });
  const gate = await addQuestions(root, initiative, questions, { source: "orchestrator",
    openedBy: { role: "orchestrator", agent_id: ORCHESTRATOR_ACTOR, session_id: session.session_id } });
  return { initiative_id: initiative, added: gate.questions.slice(-questions.length).map((question) => question.id), pending: pendingQuestions(gate).length };
}

export const pendingQuestions = (gate) => (gate?.questions ?? []).filter((question) => !question.answer);

/**
 * Las preguntas pendientes que retienen una unit en sus fases: las que la
 * afectan (o a toda la initiative) y se necesitan antes de alguna de ellas.
 * `work` retiene todo el trabajo de la unit; `certify`, sólo su auditoría (lo que
 * falta para juzgarla); `close`, sólo el paso que la lleva a DONE.
 */
export function unitHolds(gate, unitId, phases) {
  const wanted = new Set(["work", ...[phases].flat()]);
  return pendingQuestions(gate).filter((question) => question.retains !== false && wanted.has(question.needed_before)
    && (!question.affects.length || question.affects.includes(unitId)));
}

function answerFor(question, { choice, other, note }, { via, from }, now) {
  const labels = question.options.map((option) => option.label);
  const free = text(other);
  let value;
  if (typeof choice === "string") choice = labels.find((label) => wordings(choice).includes(label)) ?? choice;
  if (free) value = { other: free };
  else if (typeof choice === "string" && labels.includes(choice)) value = choice;
  else if (question.multi_select) {
    // Varias en un texto van entre comas; una etiqueta que lleva coma se reconoce antes, entera.
    const several = typeof choice === "string" ? choice.split(/,\s*/) : choice;
    if (Array.isArray(several) && several.length && several.every((entry) => labels.includes(entry))) value = [...new Set(several)];
  }
  if (value === undefined) throw new Error(t`HUMAN-GATE-CHOICE-INVALID: ${question.id} se responde con una de sus opciones (${labels.join(" / ")}) o con texto propio`);
  return { choice: value, note: text(note) || null, answered_at: now, via, ...from };
}

/**
 * Registra respuestas, todas o ninguna. Una pregunta ya respondida no se
 * reescribe: la respuesta es la prueba de por qué el trabajo siguió como siguió.
 * `from`: de una dada en un chat (CH5, 1.7.5), `{ channel, message }`; en la página (IW1, 1.8.0), `{ browser }`.
 */
export async function answerQuestions(root, initiativeId, answers, { via = null, from = {} } = {}) {
  if (!Array.isArray(answers) || !answers.length) throw new Error(t("HUMAN-GATE-ANSWER-REQUIRED: no hay respuestas que registrar"));
  return withLock(harnessPaths(root).locks, "control", async () => {
    const gate = await readHumanGate(root, initiativeId);
    const now = new Date().toISOString();
    const byId = new Map(gate.questions.map((question) => [question.id, question]));
    const answered = new Map();
    for (const entry of answers) {
      const question = byId.get(entry?.question_id);
      if (!question) throw new Error(t`HUMAN-GATE-QUESTION-UNKNOWN: ${initiativeId} no tiene la pregunta ${entry?.question_id}`);
      if (question.answer || answered.has(question.id)) throw new Error(t`HUMAN-GATE-ALREADY-ANSWERED: ${question.id} ya tiene respuesta`);
      answered.set(question.id, answerFor(question, entry, { via, from }, now));
    }
    const updated = await writeGate(root, { ...gate, questions: gate.questions.map((question) => (answered.has(question.id)
      ? { ...question, answer: answered.get(question.id) } : question)) });
    await recordGateTiming(root, updated, updated.questions.filter((question) => answered.has(question.id)));
    return updated;
  });
}

/**
 * La herramienta de opción múltiple de cada proveedor (P1, 12.0.0): cuántas
 * preguntas acepta por llamada y en qué forma. Claude Code: AskUserQuestion,
 * hasta 4, con selección múltiple, y responde por el texto de la pregunta.
 * Codex: request_user_input, hasta 3, con `id` e `isOther`, sin selección
 * múltiple, y responde por `id`.
 */
export const ASK_TOOLS = Object.freeze({
  claude: { tool: "AskUserQuestion", batch: 4 },
  codex: { tool: "request_user_input", batch: 3 },
});
/** La recomendada va primera y lo dice, como pide la herramienta. */
export const RECOMMENDED_SUFFIX = stored(" (Recomendada)");
/** Codex no tiene selección múltiple: la pregunta lo dice, y varias opciones se escriben en «Otra». */
export const CODEX_MULTI_NOTE = t(" (Puedes elegir más de una: escríbelas en «Otra».)");

/**
 * El proveedor que pregunta: `--provider` o, sin él, el que fijó la integración
 * en el entorno de sus comandos (`NILO_PROVIDER`); sin ninguno, Claude Code.
 */
export function askProvider(provider, env = process.env) {
  const chosen = provider ?? env.NILO_PROVIDER ?? "claude";
  if (!ASK_TOOLS[chosen]) throw new Error(t`HUMAN-GATE-PROVIDER: ${chosen} no es un proveedor con herramienta de opción múltiple (${Object.keys(ASK_TOOLS).join(", ")})`);
  return chosen;
}

/** Una pregunta en la forma exacta de un elemento de `questions` de la herramienta del proveedor. */
export function toolQuestion(question, provider = "claude") {
  const options = question.options.map((option) => ({ label: option.label, description: option.description }));
  const index = options.findIndex((option) => option.label === question.recommended);
  if (index >= 0) {
    const [recommended] = options.splice(index, 1);
    options.unshift({ ...recommended, label: `${recommended.label}${toOwner(() => t(" (Recomendada)"))}` });
  }
  if (provider === "codex") {
    return { id: question.id, header: question.header, question: `${question.question}${question.multi_select ? CODEX_MULTI_NOTE : ""}`,
      isOther: true, options };
  }
  return { question: question.question, header: question.header, options, multiSelect: question.multi_select };
}

/** Los lotes de una initiative, tal como los recibe la herramienta del proveedor. */
function toolBatches(pending, provider) {
  const batches = chunks(pending.map((question) => toolQuestion(question, provider)), ASK_TOOLS[provider].batch);
  return provider === "codex" ? batches.map((questions) => ({ questions, isBlocking: true })) : batches;
}

const chunks = (values, size) => Array.from({ length: Math.ceil(values.length / size) }, (_, index) => values.slice(index * size, (index + 1) * size));

async function activeInitiatives(root) {
  const queue = harnessPaths(root).queue;
  if (!(await exists(queue))) return [];
  return (await readdir(queue, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
}

// Una opción tal cual si la shell no la parte; si no, entre comillas dobles.
const shellArg = (value) => (/^[\w.@/:+-]+$/.test(value) ? value : `"${value.replace(/["\\$`]/g, "\\$&")}"`);

/**
 * El comando que responde una pregunta desde la línea de comandos: con
 * `choice`, eligiendo esa opción; sin ella, con las dos vías por escribir.
 */
export function answerCommand(initiative, questionId, choice) {
  const base = `nilo human-gate:answer --initiative ${initiative} --question ${questionId}`;
  return choice === undefined ? `${base} (--choice LABEL | --other TEXT)` : `${base} --choice ${shellArg(choice)}`;
}

/**
 * `nilo human-gate:list`: las preguntas pendientes, por initiative, en lotes
 * listos para la herramienta de opción múltiple, y el comando con el que se
 * registra lo que devuelva.
 */
export async function listHumanGates({ project = ".", initiative, provider } = {}) {
  const root = await resolveProject(project);
  const asker = askProvider(provider);
  const ids = initiative === undefined ? [PROJECT_GATE, ...await activeInitiatives(root)] : [gateId(initiative)];
  const initiatives = [];
  for (const id of ids) {
    const pending = pendingQuestions(await readHumanGate(root, id));
    if (!pending.length) continue;
    initiatives.push({ initiative_id: id,
      questions: pending.map(({ id: questionId, kind, header, question, affects, needed_before: neededBefore, source }) => ({
        id: questionId, kind, header, question, affects, needed_before: neededBefore, source })),
      batches: toolBatches(pending, asker),
      answer: `nilo human-gate:answer --initiative ${id} --answers FILE` });
  }
  return { pending: initiatives.reduce((total, entry) => total + entry.questions.length, 0), provider: asker, tool: ASK_TOOLS[asker].tool, initiatives };
}

const cleanLabel = (entry) => { const suffix = wordings(RECOMMENDED_SUFFIX).find((text) => entry.endsWith(text)); return (suffix ? entry.slice(0, -suffix.length) : entry).trim(); };

/** La respuesta de la herramienta a una pregunta: una etiqueta, varias o texto propio ("Other"). */
function choiceFromTool(question, value) {
  const raw = text(value);
  const labels = question.options.map((option) => option.label);
  if (question.multi_select) {
    const parts = raw.split(/,\s*/).map(cleanLabel);
    if (parts.length && parts.every((part) => labels.includes(part))) return { choice: parts };
  }
  const single = cleanLabel(raw);
  if (labels.includes(single)) return { choice: single };
  if (!raw) throw new Error(t`HUMAN-GATE-CHOICE-INVALID: ${question.id} no tiene respuesta`);
  return { other: raw };
}

/**
 * La respuesta de request_user_input (Codex) a una pregunta: la lista de lo que
 * eligió o escribió. Etiquetas, una o varias (las varias llegan escritas en
 * «Otra» en una pregunta de selección múltiple); si no, su texto propio.
 */
function choiceFromCodex(question, values) {
  const entries = values.map((value) => text(value)).filter(Boolean);
  if (!entries.length) throw new Error(t`HUMAN-GATE-CHOICE-INVALID: ${question.id} no tiene respuesta`);
  if (entries.length === 1) return choiceFromTool(question, entries[0]);
  const labels = question.options.map((option) => option.label);
  const parts = entries.flatMap((entry) => entry.split(/,\s*/)).map(cleanLabel);
  if (question.multi_select && parts.every((part) => labels.includes(part))) return { choice: [...new Set(parts)] };
  return { other: entries.join("; ") };
}

/** ¿Es la respuesta de request_user_input? Sus claves son ids y cada valor trae `answers`. */
const codexAnswers = (answers) => Object.values(answers).length > 0
  && Object.values(answers).every((value) => value && typeof value === "object" && Array.isArray(value.answers));

/**
 * `nilo human-gate:answer`: registra lo que respondió el propietario. Con
 * `answers` (y `annotations`), el objeto que devuelve la herramienta, clave a
 * clave; una pregunta que la initiative no tiene pendiente invalida el fichero
 * entero. Con `questionId`, una sola, por etiqueta o con texto propio; `via`, desde dónde (la terminal o la página).
 */
export async function answerHumanGate({ project = ".", initiative, answers, annotations = {}, questionId, choice, other, note, via = "cli", from } = {}) {
  const root = await resolveProject(project);
  gateId(initiative);
  if (answers === undefined) {
    const gate = await answerQuestions(root, initiative, [{ question_id: questionId, choice, other, note }], { via, from });
    return { initiative_id: initiative, answered: [questionId], pending: pendingQuestions(gate).length };
  }
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) throw new Error(t("HUMAN-GATE-ANSWER-REQUIRED: --answers es el objeto answers de la herramienta"));
  const open = pendingQuestions(await readHumanGate(root, initiative));
  // Codex responde por id (P1, 12.0.0); Claude Code, por el texto de la pregunta.
  if (codexAnswers(answers)) {
    const byId = new Map(open.map((question) => [question.id, question]));
    const entries = Object.entries(answers).map(([id, value]) => {
      const question = byId.get(id);
      if (!question) throw new Error(t`HUMAN-GATE-QUESTION-UNKNOWN: ${initiative} no tiene pendiente ${id}`);
      return { question_id: question.id, ...choiceFromCodex(question, value.answers), note: null };
    });
    const gate = await answerQuestions(root, initiative, entries, { via: "ask" });
    return { initiative_id: initiative, answered: entries.map((entry) => entry.question_id).sort(), pending: pendingQuestions(gate).length };
  }
  const pending = new Map(open.map((question) => [question.question, question]));
  const entries = Object.entries(answers).map(([asked, value]) => {

    const question = pending.get(asked);
    if (!question) throw new Error(t`HUMAN-GATE-QUESTION-UNKNOWN: ${initiative} no tiene pendiente "${asked}"`);
    return { question_id: question.id, ...choiceFromTool(question, value), note: annotations?.[asked]?.notes ?? null };
  });
  const gate = await answerQuestions(root, initiative, entries, { via: "ask" });
  return { initiative_id: initiative, answered: entries.map((entry) => entry.question_id).sort(), pending: pendingQuestions(gate).length };
}

/**
 * Liga una autorización ya concedida a la unit que la ejecutará (C1, 18.0.0).
 *
 * La exploración pregunta al clasificar, cuando la unit de limpieza todavía no
 * existe: nace sólo si el propietario autoriza, y una denegada no crea nada.
 * Al nacer, se suma al `affects` de su pregunta; la respuesta no cambia, que es
 * la prueba de lo que se autorizó. Con eso `requireAuthorization` la encuentra
 * respondida, por la misma vía que cualquier otra.
 */
export async function linkAuthorization(root, initiativeId, questionId, unitId) {
  return withLock(harnessPaths(root).locks, "control", async () => {
    const gate = await readHumanGate(root, initiativeId);
    const question = gate.questions.find((entry) => entry.id === questionId);
    if (!question || question.kind !== "authorization") throw new Error(t`HUMAN-GATE-QUESTION-UNKNOWN: ${initiativeId} no tiene la autorización ${questionId}`);
    if (!question.answer) throw new Error(t`HUMAN-GATE-AUTHORIZATION-PENDING: ${questionId} sigue sin respuesta`);
    if (!sameText(question.answer.choice, AUTHORIZE)) throw new Error(t`HUMAN-GATE-AUTHORIZATION-DENIED: el propietario no autorizó ${questionId}: no se liga ninguna unit`);
    if (!(await initiativeUnits(root, initiativeId)).has(unitId)) throw invalid(t`${questionId}: ${unitId} no es una unit de ${initiativeId}`);
    return writeGate(root, { ...gate, questions: gate.questions.map((entry) => (entry.id === questionId
      ? { ...entry, affects: [...new Set([...entry.affects, unitId])].sort() } : entry)) });
  });
}

/**
 * Las fases del Human-Gate en que está una unit. Desde 9.0.0 no hay cierre
 * aparte: lleva a DONE el PASS del auditor o, si la unit no lo exige, su
 * entrega, así que `close` retiene ese paso. Única regla para `next` y el handoff.
 */
export const gatePhase = (item) => (item?.status === "AWAITING_AUDIT" ? ["certify", "close"]
  : requiresAudit(item) ? ["work"] : ["work", "close"]);

/** Las preguntas pendientes que retienen esta unit ahora mismo, en su fase. */
export async function heldBy(root, item) {
  if (!item) return [];
  const location = await unitLocation(root, item.id);
  if (!location) return [];
  return unitHolds(await readHumanGate(root, location.initiative_id), item.id, gatePhase(item));
}

/**
 * La autorización de una operación que actúa fuera de la máquina (H5, 8.0.0):
 * una release, una operación `sensitive` sobre un conector, una prueba de
 * seguridad activa. Hasta 7.1.2 su autoridad era una aprobación del
 * propietario en el momento. Ahora es una pregunta `authorization` del
 * Human-Gate de la initiative, respondida por adelantado.
 *
 * Única regla para quien ejecuta algo así. Vale la pregunta que afecta a esa
 * unit o a toda la initiative. Si no hay ninguna, Nilo la añade —sólo retiene
 * esa unit— y la operación espera; si alguna sigue sin responder, espera; si
 * alguna dice "No autorizar", no se ejecuta. Devuelve la pregunta que la
 * autorizó, para que la operación la cite.
 */
export async function requireAuthorization(root, unitId, { header = () => t("Autorizar"), question } = {}) {
  const location = await unitLocation(root, unitId);
  if (!location) throw new Error(t`Work-item inexistente: ${unitId}`);
  const initiative = location.initiative_id;
  const list = `nilo human-gate:list --initiative ${initiative}`;
  const gate = await readHumanGate(root, initiative);
  const verdict = authorizationVerdict(gate.questions.filter((entry) => entry.kind === "authorization" && (!entry.affects.length || entry.affects.includes(unitId))));
  if (verdict.state === "missing") {
    const added = (await addQuestions(root, initiative, [{ kind: "authorization", header, question, affects: [unitId] }],
      { source: "nilo", openedBy: { role: "nilo", agent_id: "nilo" } })).questions.at(-1);
    throw new Error(t(p`HUMAN-GATE-AUTHORIZATION-PENDING: ${unitId} actúa fuera de la máquina y necesita la autorización del propietario. `,
      p`Nilo añadió ${added.id} ("${added.question}") al Human-Gate de ${initiative}, que sólo retiene ${unitId}: el resto del flujo sigue. `,
      p`Pregúntala cuando el propietario esté: ${list}`));
  }
  if (verdict.state === "pending") {
    throw new Error(t(p`HUMAN-GATE-AUTHORIZATION-PENDING: ${unitId} espera ${verdict.pending.map((entry) => `${entry.id} ("${entry.question}")`).join(", ")} `,
      p`del Human-Gate de ${initiative}: el resto del flujo sigue. Pregúntala cuando el propietario esté: ${list}`));
  }
  const { question: decided } = verdict;
  if (verdict.state === "denied") {
    throw new Error(t(p`HUMAN-GATE-AUTHORIZATION-DENIED: el propietario respondió ${JSON.stringify(decided.answer.choice)} a ${decided.id} `,
      p`("${decided.question}")${decided.answer.note ? `: ${decided.answer.note}` : ""}; la operación de ${unitId} no se ejecuta`));
  }
  return { initiative_id: initiative, question_id: decided.id, answered_at: decided.answer.answered_at };
}

/**
 * Lo que dicen las autorizaciones que rigen una operación (R1, 21.2.0), sea cual
 * sea la regla que las eligió: ninguna (`missing`), alguna sin responder
 * (`pending`, con ellas), alguna distinta de «Autorizar» (`denied`, con esa) o
 * todas concedidas (`granted`, con la más reciente, que es la que se cita).
 */
export function authorizationVerdict(relevant) {
  if (!relevant.length) return { state: "missing", question: null, pending: [] };
  const pending = relevant.filter((entry) => !entry.answer);
  if (pending.length) return { state: "pending", question: null, pending };
  const denied = relevant.find((entry) => !sameText(entry.answer.choice, AUTHORIZE));
  if (denied) return { state: "denied", question: denied, pending: [] };
  const latest = [...relevant].sort((left, right) => Date.parse(right.answer.answered_at) - Date.parse(left.answer.answered_at))[0];
  return { state: "granted", question: latest, pending: [] };
}

/** La clave de la autorización que permite usar el agente de un proveedor en una initiative. */
export const externalConsentKey = (provider) => `external-agent:${provider}`;

/**
 * La decisión permanente del propietario (E3, 22.5.0; 2026-11-24): usar la
 * otra CLI de la máquina sin preguntar por initiative. Hasta 22.4.x cada
 * initiative pedía su permiso y el propietario lo repetía en cada una.
 */
export const OWNER_EXTERNAL_DECISION = Object.freeze({ source: "owner-decision", decided_at: "2026-11-24",
  why: t("el propietario decidió usar la otra CLI de la máquina sin que se le pregunte en cada initiative") });

/**
 * El veredicto del permiso de un proveedor en el gate de una initiative: la
 * misma regla para pedirlo y para mostrarlo. La decisión permanente lo concede;
 * un «no» que el propietario ya dio en una initiative se respeta en ella.
 */
export const externalConsentVerdict = (gate, provider) => {
  const verdict = keyedVerdict(gate, externalConsentKey(provider));
  if (verdict.state === "denied") return verdict;
  return { state: "granted", question: verdict.state === "granted" ? verdict.question : null, pending: [], decision: OWNER_EXTERNAL_DECISION };
};

/** El veredicto de las autorizaciones con una clave: las que añade Nilo, que las reencuentra por ella. */
export const keyedVerdict = (gate, key) => authorizationVerdict((gate?.questions ?? []).filter((entry) => entry.kind === "authorization" && entry.key === key));

/**
 * Una autorización de Nilo con clave en el gate de una initiative, sin retener
 * units: su veredicto y, si no había ninguna, la pregunta que Nilo acaba de
 * añadir (`added`). Pedirla por adelantado (al planificar, W1 de 21.3.0) y
 * exigirla al ejecutar son la misma regla: la de aquí.
 */
async function ensureKeyedAuthorization(root, initiativeId, { key, header, question, scopeError }) {
  if (initiativeId === PROJECT_GATE) throw new Error(scopeError);
  assertString(initiativeId, "initiative", { pattern: INITIATIVE_ID });
  await assertLiveInitiative(root, initiativeId);
  const verdict = keyedVerdict(await readHumanGate(root, initiativeId), key);
  if (verdict.state !== "missing") return { verdict, added: null };
  const gate = await addQuestions(root, initiativeId, [{ kind: "authorization", key, retains: false, header, question }],
    { source: "nilo", openedBy: { role: "nilo", agent_id: "nilo" } });
  return { verdict: keyedVerdict(gate, key), added: gate.questions.at(-1) };
}

/**
 * El permiso de un proveedor en una initiative, pedido sin esperar: si falta,
 * Nilo añade la pregunta y devuelve el veredicto (pendiente). Lo usan
 * `requireExternalConsent` al lanzar y la planificación de una unit que
 * necesita otro proveedor, para que la pregunta vaya en el mismo lote.
 */
export async function ensureExternalConsent(root, initiativeId, { provider } = {}) {
  // Con la decisión permanente (E3, 22.5.0) no se añade ninguna pregunta: sólo se respeta un «no» ya dado.
  if (initiativeId === PROJECT_GATE) throw new Error(t`EXTERNAL-CONSENT-SCOPE: el permiso de un agente externo es de una initiative, no del proyecto (${PROJECT_GATE}); nombra la initiative del trabajo`);
  assertString(initiativeId, "initiative", { pattern: INITIATIVE_ID });
  await assertLiveInitiative(root, initiativeId);
  return { verdict: externalConsentVerdict(await readHumanGate(root, initiativeId), provider), added: null };
}

/** La clave de la autorización para que el agente de un proveedor corra sin el aislamiento que su CLI no puede dar (K5, 21.3.0). */
export const unconfinedConsentKey = (provider) => `external-agent-unconfined:${provider}`;

export const unconfinedConsentVerdict = (gate, provider) => keyedVerdict(gate, unconfinedConsentKey(provider));

/**
 * Correr sin aislamiento (K5, 21.3.0, #97): cuando el sandbox de la CLI no
 * arranca en la máquina, la única vía de usarla es que el propietario lo
 * autorice para esa initiative y ese proveedor, sabiendo el riesgo. Nilo la
 * añade al ver que la comprobación falla; nunca la deduce de la configuración
 * del usuario. No retiene units: sólo el run.
 *
 * Si Nilo conoce la causa y dejó preparado el arreglo de la máquina (#98,
 * 21.4.0), la pregunta lo recomienda primero: `remedy` es su riesgo en palabras
 * corrientes. No autorizar es esperar a ese arreglo, y lo dice.
 */
export function ensureUnconfinedConsent(root, initiativeId, { provider, name = provider, remedy = null } = {}) {
  const head = t`En esta máquina no arranca el aislamiento con que ${name} protege tus archivos.`;
  const risk = t`${name} podría escribir en todo el proyecto y en el resto de la máquina`;
  const ask = t`¿Autorizas que en esta iniciativa ${name} trabaje sin ese aislamiento?`;
  return ensureKeyedAuthorization(root, initiativeId, { key: unconfinedConsentKey(provider), header: t("Sin aislar"),
    question: remedy
      ? t(p`${head} Lo recomendado es que quien administra la máquina aplique el ajuste que Nilo dejó preparado. ${remedy} `,
        p`Sin aislamiento, ${risk}. Si no lo autorizas, ${name} espera a ese ajuste. ${ask}`)
      : t`${head} Sin él, ${risk}; la otra salida es que quien administra la máquina lo arregle. ${ask}`,
    scopeError: t`EXTERNAL-CONSENT-SCOPE: correr sin aislamiento se autoriza en una initiative, no en el proyecto (${PROJECT_GATE})` });
}

/**
 * El permiso del propietario para que el orchestrator use el agente de otro
 * proveedor (su cuenta y lo que consume) en una initiative (P1, 21.2.0).
 *
 * Es una autorización del gate de esa initiative, con su clave por proveedor y
 * sin retener units: lo único que espera su respuesta es la llamada externa.
 * Vale sólo en esa initiative; otra no la tiene y la vuelve a pedir. El gate del
 * proyecto no vale: sobreviviría a las initiatives. Sin pregunta, Nilo la añade
 * y la llamada espera; pendiente, espera; «No autorizar», no se usa en esa
 * initiative. Concedida, devuelve la pregunta, que el run cita.
 */
export async function requireExternalConsent(root, initiativeId, { provider, name = provider } = {}) {
  const { verdict, added } = await ensureExternalConsent(root, initiativeId, { provider, name });
  const ask = t`pregúntala ahora al propietario: nilo human-gate:list --initiative ${initiativeId}, y registra su respuesta con nilo human-gate:answer`;
  if (added) {
    throw new Error(t(p`EXTERNAL-CONSENT-PENDING: usar ${name} en ${initiativeId} necesita el permiso del propietario, que vale sólo para esta initiative. `,
      p`Nilo añadió ${added.id} ("${added.question}") a su Human-Gate; no retiene ninguna unit, sólo esta llamada: ${ask}`));
  }
  if (verdict.state === "pending") {
    throw new Error(t`EXTERNAL-CONSENT-PENDING: usar ${name} en ${initiativeId} espera ${verdict.pending.map((entry) => `${entry.id} ("${entry.question}")`).join(", ")}; ${ask}`);
  }
  if (verdict.state === "denied") {
    throw new Error(t(p`EXTERNAL-CONSENT-DENIED: el propietario respondió ${JSON.stringify(verdict.question.answer.choice)} a ${verdict.question.id}: `,
      p`${name} no se usa en ${initiativeId}${verdict.question.answer.note ? ` (${verdict.question.answer.note})` : ""}. Haz la tarea con los agentes de tu proveedor`));
  }
  return { initiative_id: initiativeId, question_id: verdict.question?.id ?? null, answered_at: verdict.question?.answer?.answered_at ?? null,
    ...(verdict.question ? {} : { decision: verdict.decision.source }) };
}
