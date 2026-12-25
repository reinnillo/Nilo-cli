import { join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { withLock } from "#core/lock";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { UNATTENDED_ENV } from "#autonomy/machine";
import { t } from "#core/texts";
import { readProjectDocker } from "#execution/docker-access";
import { ALREADY, AS_TODAY, SUGGESTIONS, YES, readSignals, suggestedBy, suggestionById, suggestionKey, suggestionQuestion } from "#quality/suggestion-catalog";
import { PROJECT_GATE, readHumanGate } from "#work/human-gate";
import { requirePlanningAuthority } from "#work/planning-authority";
import { answeredInOwnWords, askProjectOwner } from "#work/project-questions";
import { readArchivedTree, readInitiativeTree } from "#work/unit-placement";
import { unregisteredInitiatives } from "#work/unit-storage";

/**
 * Sugerirle al propietario lo que su proyecto va a necesitar (SG1, 1.8.0): una
 * pieza a la vez, una sola vez, y su respuesta manda. Qué piezas hay es de
 * `#quality/suggestion-catalog`. Lo que él contesta vive en su Human-Gate; aquí
 * sólo se guarda lo que no está ahí: qué initiative la lleva, que ya la tiene, o
 * qué quiso decir con sus palabras. Aceptar no instala nada: `next` pide planificarla.
 */

const recordPath = (root) => join(harnessPaths(root).work, "suggestions.json");
const readRecords = async (root) => ((await exists(recordPath(root))) ? (await readJson(recordPath(root))).suggestions ?? {} : {});

/** En qué está cada pieza según lo que se preguntó y se anotó; null si nadie ha dicho nada. */
function answered(entry, gate, record) {
  const question = gate.questions.findLast((candidate) => candidate.key === suggestionKey(entry.id));
  // Una pregunta posterior a lo anotado lo reabre.
  if (record && !(question && Date.parse(question.opened_at) > Date.parse(record.at))) return { ...record };
  if (!question) return null;
  if (!question.answer) return { status: "asked", question: question.id };
  if (answeredInOwnWords(question)) return { status: "said", question: question.id, said: question.answer.choice?.other ?? null };
  return { status: { [YES]: "accepted", [ALREADY]: "already", [AS_TODAY]: "declined" }[question.answer.choice], question: question.id,
    ...(question.answer.note ? { note: question.answer.note } : {}) };
}

/** Las señales que declararon las initiatives vivas. */
async function declaredSignals(root) {
  const declared = [];
  for (const id of (await unregisteredInitiatives(root)).registered) {
    for (const signal of (await readInitiativeTree(root, id))?.tree?.signals ?? []) declared.push({ signal, initiative: id });
  }
  return declared;
}

/** El estado de cada pieza. El árbol sólo se recorre si alguna no tiene respuesta, o si la aceptó y puede estar ya puesta. */
async function suggestionStates(root, { all = false, tree } = {}) {
  const gate = await readHumanGate(root, PROJECT_GATE);
  const records = await readRecords(root);
  const states = SUGGESTIONS.map((entry) => ({ entry, state: answered(entry, gate, records[entry.id]) }));
  if (!all && states.every(({ state }) => state && state.status !== "accepted")) return states;
  const config = await readJson(harnessPaths(root).config).catch(() => null);
  const signals = readSignals(root, { declared: await declaredSignals(root), deploys: Boolean(config?.deploy?.command), docker: Boolean(readProjectDocker(root)), tree: tree?.() });
  return states.map(({ entry, state }) => {
    const because = suggestedBy(entry, signals);
    // Aceptada y ya puesta: no hace falta que nadie lo anote.
    if (state?.status === "accepted" && entry.solved(signals)) return { entry, state: { status: "solved", seen_in: entry.solved(signals) }, because };
    if (state) return { entry, state, because };
    if (!because || !(entry.offered?.(process.platform) ?? true)) return { entry, state: { status: "not-needed" }, because };
    const solved = entry.solved(signals);
    return { entry, state: solved ? { status: "solved", seen_in: solved } : { status: "due" }, because };
  });
}

/**
 * Lo que `next` le dice a la sesión del propietario: una pieza que ya contestó y
 * falta atender o, si no espera ninguna respuesta suya y nadie está
 * entregando (`quiet`), la siguiente por preguntar.
 */
export async function suggestionDue(root, { quiet = true, tree } = {}) {
  const states = await suggestionStates(root, { tree });
  const answeredOne = states.find(({ state }) => ["accepted", "said"].includes(state.status));
  if (answeredOne) return { id: answeredOne.entry.id, title: answeredOne.entry.title, ...answeredOne.state };
  if (!quiet || states.some(({ state }) => state.status === "asked")) return null;
  const next = states.find(({ state }) => state.status === "due");
  return next ? { id: next.entry.id, title: next.entry.title, status: "due", because: next.because.signals } : null;
}

const known = (id) => {
  const entry = suggestionById(id);
  if (!entry) throw new Error(t`SUGGESTION-UNKNOWN: ${id} no está en el catálogo (${SUGGESTIONS.map((candidate) => candidate.id).join(", ")})`);
  return entry;
};
const attended = (env) => {
  if (env?.[UNATTENDED_ENV]) throw new Error(t("SUGGESTION-OWNER-REQUIRED: una sesión desatendida no pregunta ni contesta sugerencias: el propietario no está"));
};

/** `nilo suggest:list`: cada pieza del catálogo, si conviene en este proyecto, por qué y qué dijo el propietario. */
export async function listSuggestions({ project = "." } = {}) {
  const states = await suggestionStates(await resolveProject(project), { all: true });
  return { suggestions: states.map(({ entry, state, because }) => ({ id: entry.id, title: entry.title, ...state, because: because?.signals ?? [] })), guide: "suggestions" };
}

/**
 * `nilo suggest:propose --session-id ID [--id PIEZA]`: escribe en el Human-Gate
 * la pregunta que toca, una. Con `--id`, la de esa pieza aunque ya la
 * contestara: es la vía para cambiar de idea.
 */
export async function proposeSuggestion({ project = ".", sessionId, id, env = process.env } = {}) {
  const root = await resolveProject(project);
  attended(env);
  const { session } = await requirePlanningAuthority(root, { sessionId });
  const wanted = id === undefined ? null : known(id);
  const states = await suggestionStates(root, { all: true });
  const chosen = wanted ? states.find(({ entry }) => entry === wanted)
    : states.some(({ state }) => state.status === "asked") ? null : states.find(({ state }) => state.status === "due");
  const asked = chosen ? await askProjectOwner(root, [suggestionQuestion(chosen.entry, chosen.because)], { sessionId: session.session_id }) : [];
  return { asked, ...(chosen ? { suggestion: chosen.entry.id, because: chosen.because?.signals ?? [] } : {}),
    then: asked.length ? t("pregúntaselo al propietario en el lote del Human-Gate (nilo human-gate:list); lo que siga lo dice next")
      : t("no hay nada nuevo que preguntar") };
}

/**
 * `nilo suggest:apply --session-id ID --id PIEZA --initiative INIT | --already | --decline`:
 * lo que la sesión hizo con ella. `--initiative` dice cuál la construye, la
 * aceptara él ahora o la pidiera desde el principio; `--already`, que el proyecto ya la
 * tiene fuera de lo que Nilo ve. `--decline` sólo traduce lo que él contestó con
 * sus palabras: un «no» que no ha dado no se anota por él.
 */
export async function applySuggestion({ project = ".", sessionId, id, initiative, already = false, decline = false, env = process.env, now = new Date() } = {}) {
  const root = await resolveProject(project);
  attended(env);
  await requirePlanningAuthority(root, { sessionId });
  if (id === undefined) throw new Error(t("SUGGESTION-INVALID: suggest:apply dice de qué pieza habla con --id (nilo suggest:list)"));
  const entry = known(id);
  if ([initiative !== undefined, already, decline].filter(Boolean).length !== 1) {
    throw new Error(t("SUGGESTION-INVALID: suggest:apply lleva una de --initiative ID (la que la construye), --already (ya la tiene) o --decline (él dijo que no con sus palabras)"));
  }
  if (initiative !== undefined && !(await readInitiativeTree(root, initiative))?.tree && !(await readArchivedTree(root, initiative))) {
    throw new Error(t`SUGGESTION-INVALID: la initiative ${initiative} no existe: planifícala primero (nilo guide suggestions)`);
  }
  return withLock(harnessPaths(root).locks, "suggestions", async () => {
    const records = await readRecords(root);
    const state = answered(entry, await readHumanGate(root, PROJECT_GATE), records[entry.id]);
    if (state?.status === "asked") throw new Error(t`SUGGESTION-OWNER-REQUIRED: ${entry.id} espera la respuesta del propietario (${state.question})`);
    if (decline && state?.status !== "said") {
      throw new Error(t`SUGGESTION-OWNER-REQUIRED: el propietario no ha contestado con sus palabras a ${entry.id}; pregúntaselo con nilo suggest:propose --id ${entry.id}`);
    }
    const record = { status: initiative !== undefined ? "planned" : already ? "already" : "declined", ...(initiative !== undefined ? { initiative } : {}), at: now.toISOString() };
    await writeJsonAtomic(recordPath(root), { schema_version: "1.0.0", suggestions: { ...records, [entry.id]: record } });
    return { suggestion: entry.id, ...record };
  });
}
