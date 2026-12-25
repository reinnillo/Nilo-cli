import { readExplorationOffer } from "#knowledge/exploration-offer";
import { reportStatus } from "#knowledge/exploration-report";
import { currentRun } from "#knowledge/exploration-runs";
import { listExplorationFindings } from "#knowledge/findings-ledger";
import { pendingQuestions, readHumanGate } from "#work/human-gate";
import { readInitiativeTree } from "#work/unit-placement";

export const EXPLORATION_INITIATIVE = "exploracion-proyecto";

/**
 * Cómo está la exploración, para `next`: si está abierta y con informe, lo que
 * se le propuso al propietario (`offer`), lo que espera al orchestrator
 * (`apply`) y las mejoras aprobadas que todavía no son un pedido (`requests`).
 * No retiene nada: abierta, sus units son trabajo como cualquier otro (EI1, 1.8.0).
 */
export async function explorationGate(root) {
  const report = await reportStatus(root);
  const open = Boolean(await readInitiativeTree(root, EXPLORATION_INITIATIVE));
  const run = await currentRun(root);
  const findings = await listExplorationFindings(root);
  const pending = new Set(pendingQuestions(await readHumanGate(root, EXPLORATION_INITIATIVE)).map((question) => question.id));
  const asked = run ? findings.filter((finding) => finding.run === run.id && finding.gate) : [];
  return { open, report, offer: await readExplorationOffer(root), run: run?.id ?? null,
    apply: Boolean(open && run?.classified_at && !run.applied_at && asked.every((finding) => !pending.has(finding.gate.question_id))) ? run.planning_unit : null,
    requests: findings.filter((finding) => finding.decision === "approved" && !finding.request)
      .map((finding) => ({ finding: finding.id, title: finding.title, record: `nilo explore:finding --id ${finding.id} --request SLUG` })) };
}
