import { readJson } from "#core/json";
import { harnessPaths } from "#core/paths";
import { reportStatus } from "#knowledge/exploration-report";
import { currentRun } from "#knowledge/exploration-runs";
import { listExplorationFindings } from "#knowledge/findings-ledger";
import { pendingQuestions, readHumanGate } from "#work/human-gate";
import { readInitiativeTree } from "#work/unit-placement";

export const EXPLORATION_INITIATIVE = "exploracion-proyecto";

/**
 * Lo que la exploración pide al flujo (F1, 18.0.0), para `next`:
 *
 * - `required`: una instalación nueva (`exploration.mandatory`, que fija `init`)
 *   sin informe sólo trabaja la exploración. Con el informe escrito, la
 *   limpieza pendiente es trabajo como cualquier otro y no retiene nada.
 * - `proposed`: en una instalación anterior, o sin corrida, se propone sin
 *   parar lo que está en curso.
 * - lo que espera al planner (`apply`), el informe viejo (`stale`) y las
 *   mejoras aprobadas que todavía no son un pedido (`requests`).
 */
export async function explorationGate(root) {
  const config = await readJson(harnessPaths(root).config).catch(() => null);
  const mandatory = config?.exploration?.mandatory === true;
  const report = await reportStatus(root);
  const open = Boolean(await readInitiativeTree(root, EXPLORATION_INITIATIVE));
  const run = await currentRun(root);
  const findings = await listExplorationFindings(root);
  const pending = new Set(pendingQuestions(await readHumanGate(root, EXPLORATION_INITIATIVE)).map((question) => question.id));
  const asked = run ? findings.filter((finding) => finding.run === run.id && finding.gate) : [];
  return { mandatory, required: mandatory && !report.exists, open, report, run: run?.id ?? null,
    apply: Boolean(open && run?.classified_at && !run.applied_at && asked.every((finding) => !pending.has(finding.gate.question_id))) ? run.planning_unit : null,
    requests: findings.filter((finding) => finding.decision === "approved" && !finding.request)
      .map((finding) => ({ finding: finding.id, title: finding.title, record: `nilo explore:finding --id ${finding.id} --request SLUG` })) };
}
