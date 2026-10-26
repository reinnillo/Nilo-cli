import { resolveProject } from "#core/paths";
import { appendRun } from "#knowledge/exploration-runs";
import { createComposedUnit } from "#work/work-items";
import { creatorOf, planningActor, requirePlanningAuthority } from "#work/planning-authority";
import { readInitiativeTree, locateUnitInTree } from "#work/unit-placement";
import { DIMENSIONS, DIMENSION_IDS } from "#knowledge/findings-ledger";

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
