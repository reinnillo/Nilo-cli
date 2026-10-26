import { resolveProject } from "#core/paths";
import { appendRun, currentRun, updateRun } from "#knowledge/exploration-runs";
import { listClaims } from "#work/claims";
import { listDelegations } from "#agents/delegation-store";
import { delegationCovers } from "#agents/delegation-scope";
import { addQuestions } from "#work/human-gate";
import { createComposedUnit } from "#work/work-items";
import { creatorOf, planningActor, requirePlanningAuthority } from "#work/planning-authority";
import { readInitiativeTree, locateUnitInTree } from "#work/unit-placement";
import { DIMENSIONS, DIMENSION_IDS, annotateExplorationFinding, listExplorationFindings } from "#knowledge/findings-ledger";

/**
 * `nilo explore` (E2, 18.0.0): el paso que entiende el proyecto contra lo que
 * corre. Hasta 17.0.0 no existía: el análisis tras `init` leía manifiestos y
 * cada unit volvía a descubrir lo mismo.
 *
 * Compone una initiative fija, `exploracion-proyecto`:
 *
 * - la fase `exploracion`, con una unit `report` por dimensión en un mismo
 *   bloque, para lanzarlas en paralelo: cada explorador con sus categorías de
 *   detección, sus sondas y la regla de sólo lectura en su contrato;
 * - la fase `planeacion`, con la unit que clasifica los hallazgos, lleva al
 *   Human-Gate en un solo lote lo que muta y cada mejora (G1) y, con las
 *   respuestas, planifica la limpieza autorizada (C1).
 *
 * Cada corrida queda en `.Nilo/exploration/runs.json`: qué unit explora qué
 * dimensión y cuál clasifica. Repetirla abre otra corrida que se compara con
 * la anterior (S2).
 */

export const EXPLORATION_INITIATIVE = "exploracion-proyecto";
export const EXPLORATION_SCOPE = ".Nilo/exploration";
function explorerAcceptance(dimension) {
  const definition = DIMENSIONS[dimension];
  return [
    `Dimensión ${dimension}: ${definition.title}.`,
    definition.categories.length
      ? `Categorías de detección: ${definition.categories.join(", ")}; cada hallazgo de ellas lleva la evidencia que exige su clase.`
      : "Sin categoría de detección propia: registra lo vigente y las mejoras, cada uno con su evidencia.",
    `Sondas: ${definition.probes.join(", ")} (nilo explore:probe --type TIPO, y --host ALIAS para un servidor del propietario).`,
    "Sólo lectura: no escribe fuera de .Nilo/ ni corre comandos que cambien nada; la evidencia sólo admite sondas registradas y ruta:línea.",
    `Cada conclusión es un hallazgo: nilo explore:finding --from FILE con dimension ${dimension}; lo que no se pudo probar va como no-verificado con missing.`,
    "El método está en la guía: nilo guide explore.",
  ];
}

const PLANNING_ACCEPTANCE = Object.freeze([
  "Revisa los hallazgos de la corrida (nilo explore:findings) y corrige con nilo explore:finding --id los que no se sostengan.",
  "Corre nilo explore:classify --agent-id con tu agent_id: Nilo compone el lote del Human-Gate, el informe EXPLORACION.md y las salidas.",
  "Suelta el claim: la unit queda retenida hasta que el propietario responda el lote.",
  "Con las respuestas, reclámala otra vez y corre nilo explore:apply --agent-id con tu agent_id: crea la limpieza autorizada y su verificación.",
  "Registra la entrega con nilo history:record.",
]);

/**
 * Abre una corrida de exploración con la sesión del orchestrator. Rechaza
 * abrir otra mientras la anterior sigue en el plan.
 */
export async function startExploration({ project = ".", sessionId } = {}) {
  const root = await resolveProject(project);
  if (await readInitiativeTree(root, EXPLORATION_INITIATIVE)) {
    throw new Error(`EXPLORE-OPEN: la exploración ${EXPLORATION_INITIATIVE} sigue en el plan; termínala antes de abrir otra (nilo next la trabaja)`);
  }
  const authority = await requirePlanningAuthority(root, { sessionId, adds: EXPLORATION_INITIATIVE });
  const createdBy = creatorOf(planningActor(authority));
  const units = {};
  let where = null;
  for (const dimension of DIMENSION_IDS) {
    const placement = where
      ? { phase: where.phase.id, block: where.block.id }
      : { phaseTitle: "Exploración", phaseKind: "exploracion", phaseDeliverable: "Los hallazgos de cada dimensión, cada uno con su evidencia",
        phaseExitCriteria: "Cada dimensión registró sus hallazgos o dijo qué no pudo probar",
        blockTitle: "Exploradores en paralelo", blockScope: [EXPLORATION_SCOPE] };
    const unit = await createComposedUnit(root, { goal: `Explorar ${DIMENSIONS[dimension].title}`, kind: "general", risk: "medium", deliverable: "report",
      assignedRole: "planner", writeSet: [EXPLORATION_SCOPE], acceptance: explorerAcceptance(dimension), initiativeId: EXPLORATION_INITIATIVE, ...placement },
    { createdBy });
    units[unit.id] = dimension;
    where ??= locateUnitInTree((await readInitiativeTree(root, EXPLORATION_INITIATIVE)).tree, unit.id);
  }
  const planning = await createComposedUnit(root, { goal: "Clasificar los hallazgos y llevar al Human-Gate, en un solo lote, lo que muta y cada mejora",
    kind: "general", risk: "medium", deliverable: "report", assignedRole: "planner", writeSet: [EXPLORATION_SCOPE], acceptance: [...PLANNING_ACCEPTANCE],
    initiativeId: EXPLORATION_INITIATIVE, phaseTitle: "Clasificación", phaseKind: "planeacion",
    phaseDeliverable: "El lote del Human-Gate y la limpieza autorizada planificada", phaseExitCriteria: "El propietario respondió el lote y la limpieza autorizada está en el plan",
    blockTitle: "Clasificar y pedir autorización", blockScope: [EXPLORATION_SCOPE] }, { createdBy });
  const run = await appendRun(root, (runs) => ({ id: `R-${String(runs.length + 1).padStart(3, "0")}`, initiative: EXPLORATION_INITIATIVE, started_at: new Date().toISOString(),
      started_by: createdBy, units, planning_unit: planning.id, previous: runs.at(-1)?.id ?? null, classified_at: null, applied_at: null }));
  return { run: run.id, initiative: EXPLORATION_INITIATIVE, explorers: Object.entries(units).map(([unit, dimension]) => ({ unit, dimension })),
    planning_unit: planning.id, next: "nilo next" };
}

/**
 * Quien clasifica y planifica la limpieza (G1 y C1): el planner con el claim
 * vivo de la unit de `planeacion` de la corrida, y su delegación. Devuelve la
 * corrida, el claim y lo que la unit nueva guarda de quien la creó.
 */
export async function requireClassifier(root, agentId) {
  const run = await currentRun(root);
  if (!run) throw new Error("EXPLORE-NO-RUN: no hay exploración abierta; ábrela con nilo explore");
  if (typeof agentId !== "string" || !agentId.trim()) throw new Error("EXPLORE-AUTHORITY: --agent-id es el del planner que tiene la unit de clasificación");
  const claim = (await listClaims(root)).find((entry) => entry.work_item_id === run.planning_unit && !entry.expired
    && (entry.owner === agentId || entry.agent_id === agentId));
  if (!claim || claim.role !== "planner") {
    throw new Error(`EXPLORE-AUTHORITY: clasificar es de la unit ${run.planning_unit}; reclámala como planner (nilo claim --id ${run.planning_unit} --owner ${agentId} --role planner)`);
  }
  const delegation = (await listDelegations(root)).filter((entry) => entry.status === "DISPATCHED" && entry.to_role === "planner"
    && entry.agent_id === agentId && delegationCovers(entry, run.planning_unit)).at(-1);
  if (!delegation) throw new Error(`EXPLORE-AUTHORITY: ${agentId} no tiene la delegación de ${run.planning_unit} (nilo delegation:add --id ${run.planning_unit} --role planner)`);
  return { run, claim, createdBy: { agent_id: agentId, delegation_id: delegation.delegation_id, planning_context: EXPLORATION_INITIATIVE } };
}

/** La cabecera de la pregunta de un hallazgo: hasta 12 caracteres, en palabras de todos los días. */
const HEADERS = Object.freeze({ "publicado-sin-registrar": "Publicado", "migracion-a-mano": "Migración", "ruta-del-proxy": "Rutas web",
  "servicio-duplicado": "Duplicado", "pieza-sin-uso": "Sin uso", "definicion-que-miente": "Definición", "programa-cumplido": "Programa",
  "programa-peligroso": "Programa", "documentacion-que-engana": "Documentos", resto: "Restos", seguridad: "Seguridad" });

export const IMPROVEMENT_OPTIONS = Object.freeze({ take: "Llevarla al trabajo", later: "Más adelante", drop: "Descartarla" });

const sentence = (value) => String(value ?? "").trim().replace(/[.\s]+$/, "");
/** La clave de su pregunta: por ella Nilo la reencuentra (las claves del gate van en minúsculas). */
export const findingKey = (finding) => `explore:${finding.id.toLowerCase()}`;

/**
 * La pregunta de un hallazgo, compuesta por Nilo de sus campos: qué es, la
 * prueba y qué pasa si se hace. Una que muta es una autorización; una mejora,
 * una decisión. Las dos retienen la unit de clasificación hasta la respuesta.
 */
export function findingQuestion(finding, planningUnit) {
  const base = { key: findingKey(finding), affects: [planningUnit], needed_before: "work" };
  if (finding.class === "mejora") {
    const urgent = ["critica", "alta"].includes(finding.severity);
    return { ...base, kind: "decision", header: "Mejora",
      question: `${sentence(finding.title)}. Prueba: ${sentence(finding.proof)}. ¿La llevamos al trabajo?`,
      options: [{ label: IMPROVEMENT_OPTIONS.take, description: "Entra como pedido al flujo y se planifica" },
        { label: IMPROVEMENT_OPTIONS.later, description: "Queda anotada en el informe, sin pedido por ahora" },
        { label: IMPROVEMENT_OPTIONS.drop, description: "No se hará" }],
      recommended: urgent ? IMPROVEMENT_OPTIONS.take : IMPROVEMENT_OPTIONS.later };
  }
  return { ...base, kind: "authorization", header: HEADERS[finding.category] ?? "Limpieza",
    question: `${sentence(finding.title)}. Prueba: ${sentence(finding.proof)}. Si se hace: ${sentence(finding.consequence)}. ¿Lo autorizas?` };
}

/** Lo que llega al Human-Gate: lo que muta y cada mejora, y todavía no se preguntó. */
const askable = (finding) => !finding.gate && (finding.mutates || finding.class === "mejora");

/**
 * `nilo explore:classify` (G1, 18.0.0): lleva al Human-Gate, en un solo lote,
 * cada hallazgo de la corrida que borra datos, apaga algo vivo, toca
 * producción o cambia un repo, y cada mejora. Hasta 17.0.0 una autorización se
 * pedía al ejecutar (`requireAuthorization`), de una en una y sin la prueba:
 * una limpieza de veinte piezas llegaba al propietario a goteo. Ahora todas
 * salen juntas, y la unit de cada una nace sólo si se concede (C1).
 */
export async function classifyExploration({ project = ".", agentId } = {}) {
  const root = await resolveProject(project);
  const { run } = await requireClassifier(root, agentId);
  if (run.classified_at) throw new Error(`EXPLORE-CLASSIFIED: ${run.id} ya se clasificó (${run.classified_at}); con las respuestas sigue nilo explore:apply`);
  const findings = await listExplorationFindings(root, { run: run.id });
  const pending = findings.filter(askable);
  const asked = [];
  if (pending.length) {
    const gate = await addQuestions(root, EXPLORATION_INITIATIVE, pending.map((finding) => findingQuestion(finding, run.planning_unit)),
      { source: "nilo", openedBy: { role: "planner", agent_id: agentId } });
    for (const finding of pending) {
      const question = gate.questions.find((entry) => entry.key === findingKey(finding) && !entry.answer);
      await annotateExplorationFinding(root, finding.id, { gate: { initiative: EXPLORATION_INITIATIVE, question_id: question.id, kind: question.kind } });
      asked.push({ finding: finding.id, question: question.id, kind: question.kind });
    }
  }
  const classified = await updateRun(root, run.id, { classified_at: new Date().toISOString(), classified_by: agentId });
  return { run: classified.id, findings: findings.length, asked,
    ...(asked.length ? { human_gate: `nilo human-gate:list --initiative ${EXPLORATION_INITIATIVE}`,
      then: `suelta el claim de ${run.planning_unit}; con las respuestas, reclámala y corre nilo explore:apply` }
      : { then: `nada que preguntar: nilo explore:apply planifica la verificación` }) };
}
