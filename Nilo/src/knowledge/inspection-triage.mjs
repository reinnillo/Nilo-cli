import { join } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { readJson, sha256, writeJsonAtomic } from "#core/json";
import { withLock } from "#core/lock";
import { assertAttended, assertInspectionAllowed } from "#autonomy/machine";
import { AUTHORIZE, DENY, PROJECT_GATE, answerHumanGate, readHumanGate } from "#work/human-gate";
import { createComposedUnit } from "#work/work-items";
import { creatorOf, planningActor, requirePlanningAuthority } from "#work/planning-authority";
import { locateUnitInTree, readInitiativeTree } from "#work/unit-placement";
import { annotateExplorationFinding, inspectionRisk, listExplorationFindings, readExplorationFinding } from "#knowledge/findings-ledger";
import { EXPLORATION_SCOPE } from "#knowledge/explore";
import { MAINTENANCE_INITIATIVE } from "#knowledge/inspection-runs";
import { closeModelInspection } from "#knowledge/inspection-explore";
import { deferToNote } from "#knowledge/notes";

/**
 * Del hallazgo a la decisión del propietario (AU2, 1.3.0). La inspección vigila
 * y no decide trabajo: hasta 1.3.0 el triage convertía cada hallazgo de riesgo
 * bajo en una unit de `mantenimiento` que lo desatendido programaba sin que el
 * propietario lo supiera (T1, 21.7.0). Ahora:
 *
 * - `nilo inspect:triage` deja cada hallazgo abierto pendiente de decisión,
 *   escribe el resumen (`INSPECCION.md`) y cierra la pasada con modelo;
 * - `nilo inspect:decide` es la decisión del propietario, la única vía de un
 *   hallazgo al trabajo: autorizado, se vuelve una unit del orchestrator en la
 *   initiative que él elija (`mantenimiento` si no dice otra); descartado, no
 *   vuelve mientras su detalle no cambie; aplazado (NT4, 1.4.0), queda en una
 *   nota y sale de la pregunta con la misma regla;
 * - el hook del mensaje del propietario le recuerda los pendientes una vez por
 *   conversación y por cambio (`inspectionNotice`);
 * - lo crítico abre además el issue de lo urgente (A2, 21.6.0), que abre `wake`.
 *
 * Una autorización que el propietario ya respondió en el Human-Gate antes de
 * 1.3.0 se aplica con la misma decisión.
 */

const sentence = (value) => String(value ?? "").trim().replace(/[.\s]+$/, "");

/**
 * La unit de un archivo que acumula (C1, 22.8.0), autorizada como mejora: el
 * orchestrator abre una initiative de reorganización con units de refactor
 * (F1), que conservan el comportamiento y prueban su aceptación en la base y en
 * el candidato. No es mantenimiento de un defecto: es estructura.
 */
function reorganizationSpec(finding, authorization) {
  return { goal: `Reorganizar ${finding.subject} (${finding.id})`, kind: "general", risk: "medium", deliverable: "report", assignedRole: "orchestrator",
    writeSet: [EXPLORATION_SCOPE], acceptance: [
      `${finding.id} (${finding.subject}): ${finding.proof}. ${finding.impact}. Autorizado por el propietario en ${authorization} como mejora.`,
      `Abre una initiative de reorganización de ${finding.subject} (guía initiatives) con tu sesión, y planifícala como units de código con intent refactor: conservan el comportamiento y su aceptación pasa en la base y en el candidato.`,
      "No mezcles funcionalidad nueva en esas units: lo que el archivo necesite además va en otra initiative, que depende de esta.",
      `Qué hacer: ${finding.action}.`,
      "Registra la entrega con nilo history:record.",
    ] };
}

/** La unit que abre un hallazgo cuando se trabaja: reorganizar lo que acumula, o mantener lo que falla. */
const workSpec = (finding, authorization, initiative) => (finding.dimension === "estructura"
  ? reorganizationSpec(finding, authorization) : maintenanceSpec(finding, authorization, initiative));

/** La unit de mantenimiento de un hallazgo: el orchestrator lo diagnostica y planifica su arreglo como units de código. */
function maintenanceSpec(finding, authorization, initiative) {
  return { goal: `Arreglar ${finding.id}: ${finding.title}`, kind: "general", risk: "medium", deliverable: "report", assignedRole: "orchestrator",
    writeSet: [EXPLORATION_SCOPE], acceptance: [
      `${finding.id} (${finding.subject}): ${finding.impact}. Autorizado por el propietario en ${authorization}.`,
      `Diagnostica la causa y planifica el arreglo como units de código de la initiative ${initiative} con tu sesión (nilo work:add --initiative ${initiative}).`,
      "Si el arreglo tocaría algo vivo, producción o datos, o borraría algo, no lo planifiques: pregúntalo en el Human-Gate.",
      `Qué hacer: ${finding.action}.`,
      "Registra la entrega con nilo history:record.",
    ] };
}

/** Coloca las units de esta decisión en `initiative`: la primera abre su fase y su bloque (y la initiative si no existe). */
async function placer(root, initiative, createdBy, day) {
  let where = null;
  return async (spec) => {
    const tree = where ? null : await readInitiativeTree(root, initiative);
    const placement = where ? { phase: where.phase.id, block: where.block.id } : {
      ...(tree ? {} : { initiativePurpose: "Arreglar lo que la inspección encontró y el propietario autorizó",
        initiativeRelease: "Cada hallazgo autorizado arreglado, a la espera de que el propietario lo publique" }),
      phaseTitle: `Hallazgos autorizados el ${day}`, phaseKind: "planeacion", phaseDeliverable: "El arreglo de cada hallazgo planificado como units de código",
      phaseExitCriteria: "Cada hallazgo de la fase tiene su arreglo planificado o su pregunta", blockTitle: "Diagnóstico de los hallazgos", blockScope: [EXPLORATION_SCOPE] };
    const unit = await createComposedUnit(root, { ...spec, initiativeId: initiative, ...placement }, { createdBy });
    where ??= locateUnitInTree((await readInitiativeTree(root, initiative)).tree, unit.id);
    return unit;
  };
}

/** ¿Espera este hallazgo la decisión del propietario? Abierto, de la inspección y sin decidir ni convertir. */
export const awaitsDecision = (finding) => finding.source === "inspection" && finding.status === "open" && !finding.work && !finding.decision;

const SEVERITY_ORDER = Object.freeze(["critica", "alta", "media", "baja"]);
const bySeverity = (left, right) => (SEVERITY_ORDER.indexOf(left.severity) - SEVERITY_ORDER.indexOf(right.severity)) || left.id.localeCompare(right.id);

/** El fichero del resumen: `.Nilo/exploration/INSPECCION.md`, generado del registro de hallazgos, nunca a mano. */
export const SUMMARY_FILE = "INSPECCION.md";
const summaryPath = (root) => join(harnessPaths(root).exploration, SUMMARY_FILE);

/**
 * Lo que la inspección encontró y espera al propietario, por gravedad: cada
 * hallazgo en pocas líneas (qué, prueba, impacto y propuesta). `fingerprint`
 * cambia cuando cambia lo pendiente; sin pendientes, `pending` está vacío y no
 * hay nada que avisar.
 */
export async function inspectionSummary(project = ".") {
  const root = await resolveProject(project);
  const pending = (await listExplorationFindings(root)).filter(awaitsDecision).sort(bySeverity)
    .map((finding) => ({ id: finding.id, severity: finding.severity ?? null, risk: finding.risk ?? inspectionRisk(finding), subject: finding.subject,
      title: sentence(finding.title), proof: sentence(finding.proof), impact: sentence(finding.impact), action: sentence(finding.action) }));
  const fingerprint = pending.length ? sha256(JSON.stringify(pending.map((entry) => [entry.id, entry.title, entry.proof]))).slice(0, 24) : null;
  const lines = pending.map((entry) => `- **${entry.id}** (${entry.severity ?? "sin gravedad"}): ${entry.title}. Prueba: ${entry.proof}. `
    + `Impacto: ${entry.impact}. Propuesta: ${entry.action}.`);
  const text = pending.length ? [`La inspección encontró ${pending.length} cosa(s) que esperan tu decisión:`, ...lines,
    "Nada se arregla sin ti: di cuáles se convierten en trabajo, cuáles se descartan y cuáles quedan para más adelante en una nota (nilo inspect:decide)."].join("\n") : null;
  return { pending, fingerprint, text, command: "nilo inspect:decide --finding ID --authorize|--decline|--later [--initiative ID] --session-id ID" };
}

async function writeSummary(root, summary, now) {
  await mkdir(harnessPaths(root).exploration, { recursive: true });
  await writeFile(summaryPath(root), summary.text
    ? `# Resumen de la inspección\n\nGenerado el ${now.toISOString()} desde el registro de hallazgos.\n\n${summary.text}\n`
    : `# Resumen de la inspección\n\nGenerado el ${now.toISOString()}: nada espera tu decisión.\n`, "utf8");
  return `.Nilo/exploration/${SUMMARY_FILE}`;
}

/**
 * Aplica la decisión del propietario sobre un hallazgo que la espera: la única
 * vía de un hallazgo al trabajo. `authorization` dice dónde la dio.
 */
async function applyDecision(root, finding, { decision, initiative = MAINTENANCE_INITIATIVE, authorization, sessionId, now }) {
  if (decision === "decline") {
    // Descartado: no vuelve mientras su detalle no cambie (la huella de I1 lo reconoce).
    await annotateExplorationFinding(root, finding.id, { decision: "denied", status: "declined", declined_at: now.toISOString() });
    return { finding: finding.id, decision: "declined" };
  }
  if (decision === "later") {
    // Aplazado: no es trabajo ni se descarta; queda en una nota con lo que es, su prueba y qué pasa si se deja, y lo
    // que pase después es de la nota. Sale de la pregunta como uno descartado.
    const deferred = await deferToNote(root, { title: sentence(finding.title), kind: finding.class === "mejora" ? "mejora" : "error",
      paths: finding.paths ?? [], origin: `hallazgo ${finding.id} de la inspección, aplazado por el propietario en ${authorization}`, now: () => now,
      body: [`${finding.id} (${finding.subject}): ${sentence(finding.title)}.`, `Prueba: ${sentence(finding.proof)}.`,
        `Si se deja: ${sentence(finding.impact)}.`, `Propuesta: ${sentence(finding.action)}.`].join("\n\n") });
    await annotateExplorationFinding(root, finding.id, { decision: "deferred", status: "deferred", deferred_at: now.toISOString(), note: deferred.note.id });
    return { finding: finding.id, decision: "deferred", note: deferred.note.id, note_status: deferred.status };
  }
  const authority = await requirePlanningAuthority(root, { sessionId, adds: initiative });
  const place = await placer(root, initiative, creatorOf(planningActor(authority)), now.toISOString().slice(0, 10));
  const unit = await place(workSpec(finding, authorization, initiative));
  await annotateExplorationFinding(root, finding.id, { decision: "authorized", work: { initiative, unit: unit.id } });
  return { finding: finding.id, decision: "authorized", initiative, unit: unit.id };
}

/**
 * `nilo inspect:triage --session-id ID`: cierra la pasada de la inspección sin
 * decidir nada. Cada hallazgo abierto queda pendiente del propietario, el
 * resumen se reescribe y la pasada con modelo en curso se cierra (su línea base
 * avanza). Las autorizaciones que él ya respondió en el Human-Gate (antes de
 * 1.3.0) se aplican.
 */
export async function triageInspection({ project = ".", sessionId, env = process.env, now = new Date() } = {}) {
  const root = await resolveProject(project);
  await assertInspectionAllowed(root, env, "el triage de la inspección");
  const authority = await requirePlanningAuthority(root, { sessionId });
  const applied = [];
  const gate = await readHumanGate(root, PROJECT_GATE);
  for (const finding of (await listExplorationFindings(root)).filter((entry) => awaitsDecision(entry) && entry.gate)) {
    const answer = gate.questions.find((question) => question.id === finding.gate.question_id)?.answer;
    if (!answer) continue;
    applied.push(await applyDecision(root, finding, { decision: answer.choice === AUTHORIZE ? "authorize" : "decline", authorization: finding.gate.question_id, sessionId, now }));
  }
  const summary = await inspectionSummary(root);
  const file = await writeSummary(root, summary, now);
  const closed = await closeModelInspection(root, { now, by: authority.session.session_id });
  return { pending: summary.pending.map((entry) => entry.id), summary: file, ...(applied.length ? { applied } : {}),
    ...(closed ? { inspection: closed.id, baseline: closed.head } : {}),
    then: summary.pending.length ? "los hallazgos esperan la decisión del propietario: se le avisa en su próxima conversación" : "nada espera al propietario" };
}

/**
 * `nilo inspect:decide --finding ID --authorize|--decline|--later
 * [--initiative ID] --session-id ID`: lo que el propietario decidió sobre un
 * hallazgo, con la sesión del orchestrator que lo planifica. Se niega en una
 * sesión desatendida: la decisión es suya.
 */
export async function decideInspection({ project = ".", sessionId, finding: id, decision, initiative, env = process.env, now = new Date() } = {}) {
  assertAttended(env, "decidir un hallazgo de la inspección");
  if (!["authorize", "decline", "later"].includes(decision)) throw new Error("INSPECT-DECISION-REQUIRED: di --authorize, --decline o --later");
  if (decision !== "authorize" && initiative) throw new Error("INSPECT-DECISION-INVALID: --initiative sólo acompaña a --authorize");
  const root = await resolveProject(project);
  const finding = await readExplorationFinding(root, id);
  if (!awaitsDecision(finding)) {
    const decided = { authorized: "autorizado", deferred: `aplazado en la nota ${finding.note}` }[finding.decision] ?? "descartado";
    throw new Error(`INSPECT-DECISION-CLOSED: ${id} no espera decisión (${finding.decision ? `ya está ${decided}` : finding.status})`);
  }
  const result = await applyDecision(root, finding, { decision, initiative: initiative ?? MAINTENANCE_INITIATIVE,
    authorization: "nilo inspect:decide", sessionId, now });
  // Una pregunta que el triage abrió antes de 1.3.0 queda respondida con la misma decisión. Sus opciones son las fijas
  // de una autorización: aplazar es no autorizar ahora, con la nota que lo guarda.
  if (finding.gate && !(await readHumanGate(root, PROJECT_GATE)).questions.find((question) => question.id === finding.gate.question_id)?.answer) {
    await answerHumanGate({ project: root, initiative: PROJECT_GATE, questionId: finding.gate.question_id, choice: decision === "authorize" ? AUTHORIZE : DENY,
      ...(result.note ? { note: `Aplazado: queda en la nota ${result.note}` } : {}) });
  }
  await writeSummary(root, await inspectionSummary(root), now);
  return result;
}

const noticesPath = (root) => join(harnessPaths(root).exploration, "inspection-notices.json");

/**
 * El aviso de lo que espera al propietario, para su conversación: el texto la
 * primera vez que una sesión lo ve con estos pendientes, y null después, hasta
 * que cambien. Sin pendientes no hay aviso.
 */
export async function inspectionNotice(root, sessionId) {
  if (!sessionId) return null;
  const summary = await inspectionSummary(root);
  if (!summary.fingerprint) return null;
  return withLock(harnessPaths(root).locks, "inspection-notices", async () => {
    const path = noticesPath(root);
    const seen = (await exists(path)) ? (await readJson(path).catch(() => null))?.sessions ?? {} : {};
    if (seen[sessionId] === summary.fingerprint) return null;
    seen[sessionId] = summary.fingerprint;
    await writeJsonAtomic(path, { sessions: seen });
    return `${summary.text}\nCuéntaselo al propietario y pregúntale qué decide; aplica su respuesta con ${summary.command}.`;
  });
}
