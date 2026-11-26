import { resolveProject } from "#core/paths";
import { assertInspectionAllowed } from "#autonomy/machine";
import { AUTHORIZE, PROJECT_GATE, addQuestions, readHumanGate } from "#work/human-gate";
import { createComposedUnit } from "#work/work-items";
import { ORCHESTRATOR_ACTOR, creatorOf, planningActor, requirePlanningAuthority } from "#work/planning-authority";
import { locateUnitInTree, readInitiativeTree } from "#work/unit-placement";
import { annotateExplorationFinding, inspectionRisk, listExplorationFindings } from "#knowledge/findings-ledger";
import { EXPLORATION_SCOPE } from "#knowledge/explore";
import { MAINTENANCE_INITIATIVE } from "#knowledge/inspection-runs";
import { closeModelInspection } from "#knowledge/inspection-explore";

/**
 * Del hallazgo al trabajo (T1, 21.7.0). Hasta aquí un hallazgo no tenía camino
 * propio a trabajo desatendido: esperaba a que el orchestrator lo clasificara
 * en una sesión con el propietario. El propietario decidió la regla:
 *
 * - riesgo bajo (su arreglo cambia sólo el repositorio): trabajo en la
 *   initiative `mantenimiento`, que la sesión desatendida hace en su rama;
 * - riesgo alto: una autorización en el Human-Gate del proyecto, que no retiene
 *   nada mientras espera; concedida, se vuelve trabajo de mantenimiento; negada,
 *   el hallazgo queda descartado y no vuelve si no cambia;
 * - crítico: además, el issue de lo urgente (A2, 21.6.0), que abre `wake`.
 *
 * El riesgo lo dice `inspectionRisk`, una sola regla. Lo ejecuta la sesión del
 * orchestrator (`nilo inspect:triage`), que es quien planifica.
 */

const questionKey = (finding) => `inspect:${finding.id.toLowerCase()}`;
const sentence = (value) => String(value ?? "").trim().replace(/[.\s]+$/, "");

/** La autorización de un hallazgo de riesgo alto, compuesta de sus campos en palabras del propietario. */
export function inspectionQuestion(finding) {
  const structure = finding.dimension === "estructura";
  return { key: questionKey(finding), kind: "authorization", header: structure ? "Mejora" : "Arreglo", retains: false, needed_before: "work",
    question: `${sentence(finding.title)}. Prueba: ${sentence(finding.proof)}. ${structure ? "¿Autorizas que se reorganice antes de sumarle trabajo nuevo?" : "¿Autorizas que se arregle?"}` };
}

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
const workSpec = (finding, authorization = null) => (finding.dimension === "estructura"
  ? reorganizationSpec(finding, authorization) : maintenanceSpec(finding, authorization));

/** La unit de mantenimiento de un hallazgo: el orchestrator lo diagnostica y planifica su arreglo como units de código. */
function maintenanceSpec(finding, authorization = null) {
  return { goal: `Arreglar ${finding.id}: ${finding.title}`, kind: "general", risk: "medium", deliverable: "report", assignedRole: "orchestrator",
    writeSet: [EXPLORATION_SCOPE], acceptance: [
      `${finding.id} (${finding.subject}): ${finding.impact}.${authorization ? ` Autorizado por el propietario en ${authorization}.` : ""}`,
      `Diagnostica la causa y planifica el arreglo como units de código de la initiative ${MAINTENANCE_INITIATIVE} con tu sesión (nilo work:add --initiative ${MAINTENANCE_INITIATIVE}); se trabajan en la rama de lo desatendido.`,
      "Si el arreglo tocaría algo vivo, producción o datos, o borraría algo, no lo planifiques: pregúntalo en el Human-Gate.",
      `Qué hacer: ${finding.action}.`,
      "Registra la entrega con nilo history:record.",
    ] };
}

/** Coloca las units de este triage: la primera abre su fase y su bloque (y la initiative si no existe), las demás van en ellos. */
async function placer(root, createdBy, day) {
  let where = null;
  return async (spec) => {
    const tree = where ? null : await readInitiativeTree(root, MAINTENANCE_INITIATIVE);
    const placement = where ? { phase: where.phase.id, block: where.block.id } : {
      ...(tree ? {} : { initiativePurpose: "Arreglar en una rama lo que la inspección diaria encuentra de riesgo bajo",
        initiativeRelease: "Cada hallazgo de mantenimiento arreglado en la rama de lo desatendido, a la espera de que el propietario lo publique" }),
      phaseTitle: `Mantenimiento del ${day}`, phaseKind: "planeacion", phaseDeliverable: "El arreglo de cada hallazgo planificado como units de código",
      phaseExitCriteria: "Cada hallazgo de la fase tiene su arreglo planificado o su pregunta", blockTitle: "Diagnóstico de los hallazgos", blockScope: [EXPLORATION_SCOPE] };
    const unit = await createComposedUnit(root, { ...spec, initiativeId: MAINTENANCE_INITIATIVE, ...placement }, { createdBy });
    where ??= locateUnitInTree((await readInitiativeTree(root, MAINTENANCE_INITIATIVE)).tree, unit.id);
    return unit;
  };
}

/**
 * `nilo inspect:triage --session-id ID`: cada hallazgo abierto de la inspección
 * sin decidir pasa a trabajo o a pregunta; las autorizaciones ya respondidas se
 * aplican; y la pasada con modelo en curso se cierra (su línea base avanza).
 */
export async function triageInspection({ project = ".", sessionId, env = process.env, now = new Date() } = {}) {
  const root = await resolveProject(project);
  await assertInspectionAllowed(root, env, "el triage de la inspección");
  const authority = await requirePlanningAuthority(root, { sessionId, adds: MAINTENANCE_INITIATIVE });
  const createdBy = creatorOf(planningActor(authority));
  const place = await placer(root, createdBy, now.toISOString().slice(0, 10));
  const findings = (await listExplorationFindings(root)).filter((finding) => finding.source === "inspection");
  const work = [], asked = [], denied = [];

  // Las autorizaciones que el propietario ya respondió.
  const gate = await readHumanGate(root, PROJECT_GATE);
  for (const finding of findings.filter((entry) => entry.gate && !entry.work && !entry.decision)) {
    const answer = gate.questions.find((question) => question.id === finding.gate.question_id)?.answer;
    if (!answer) continue;
    if (answer.choice === AUTHORIZE) {
      const unit = await place(workSpec(finding, finding.gate.question_id));
      await annotateExplorationFinding(root, finding.id, { decision: "authorized", work: { initiative: MAINTENANCE_INITIATIVE, unit: unit.id } });
      work.push({ finding: finding.id, unit: unit.id, authorized: finding.gate.question_id });
    } else {
      // Negado: no vuelve mientras su detalle no cambie (la huella de I1 lo reconoce).
      await annotateExplorationFinding(root, finding.id, { decision: "denied", status: "declined", declined_at: now.toISOString() });
      denied.push(finding.id);
    }
  }

  const pending = findings.filter((entry) => entry.status === "open" && !entry.gate && !entry.work && !entry.decision);
  const risky = [];
  for (const finding of pending) {
    if ((finding.risk ?? inspectionRisk(finding)) === "high") { risky.push(finding); continue; }
    const unit = await place(workSpec(finding));
    await annotateExplorationFinding(root, finding.id, { work: { initiative: MAINTENANCE_INITIATIVE, unit: unit.id } });
    work.push({ finding: finding.id, unit: unit.id });
  }
  if (risky.length) {
    const written = await addQuestions(root, PROJECT_GATE, risky.map(inspectionQuestion),
      { source: "nilo", openedBy: { role: "orchestrator", agent_id: ORCHESTRATOR_ACTOR, session_id: authority.session.session_id } });
    for (const finding of risky) {
      const question = written.questions.find((entry) => entry.key === questionKey(finding) && !entry.answer);
      await annotateExplorationFinding(root, finding.id, { gate: { initiative: PROJECT_GATE, question_id: question.id, kind: question.kind } });
      asked.push({ finding: finding.id, question: question.id, critical: finding.severity === "critica" });
    }
  }
  const closed = await closeModelInspection(root, { now, by: authority.session.session_id });
  return { work, asked, denied, ...(closed ? { inspection: closed.id, baseline: closed.head } : {}),
    then: work.length ? `nilo next trabaja ${MAINTENANCE_INITIATIVE}` : asked.length ? "las preguntas esperan al propietario; lo crítico abre además un issue" : "nada nuevo que trabajar" };
}
