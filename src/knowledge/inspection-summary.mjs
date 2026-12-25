import { sha256 } from "#core/json";
import { resolveProject } from "#core/paths";
import { p, t, toOwner } from "#core/texts";
import { inspectionRisk, listExplorationFindings, ofMachine, sentence } from "#knowledge/findings-ledger";

/** ¿Espera este hallazgo la decisión del propietario? Abierto, del proyecto, de la inspección y sin decidir ni convertir. */
export const awaitsDecision = (finding) => finding.source === "inspection" && !ofMachine(finding) && finding.status === "open" && !finding.work && !finding.decision;

const SEVERITY_ORDER = Object.freeze(["critica", "alta", "media", "baja"]);

const bySeverity = (left, right) => (SEVERITY_ORDER.indexOf(left.severity) - SEVERITY_ORDER.indexOf(right.severity)) || left.id.localeCompare(right.id);

/** El fichero del resumen: `.Nilo/exploration/INSPECCION.md`, generado del registro de hallazgos, nunca a mano. */
export const SUMMARY_FILE = "INSPECCION.md";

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
  const text = toOwner(() => {
    const lines = pending.map((entry) => t(p`- **${entry.id}** (${entry.severity ?? t("sin gravedad")}): ${entry.title}. Prueba: ${entry.proof}. `,
    p`Impacto: ${entry.impact}. Propuesta: ${entry.action}.`));
    return pending.length ? [t`La inspección encontró ${pending.length} cosa(s) que esperan tu decisión:`, ...lines,
    t("Nada se arregla sin ti: di cuáles se convierten en trabajo, cuáles se descartan y cuáles quedan para más adelante en una nota (nilo inspect:decide).")].join("\n") : null;
  });
  return { pending, fingerprint, text, command: "nilo inspect:decide --finding ID --authorize|--decline|--later [--initiative ID] --session-id ID" };
}
