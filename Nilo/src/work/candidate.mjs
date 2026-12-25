import { harnessPaths } from "#core/paths";
import { scopedText } from "#core/read-scope";
import { t } from "#core/texts";
import { unitFile } from "#work/unit-ref";
import { readHistory } from "#work/history-store";
import { CANDIDATE_ROLES } from "#work/unit-states";

/**
 * El candidato de una unit: si lo hay y quién lo entregó. Es lo que decide la
 * independencia del auditor: nadie que haya entregado una parte lo juzga.
 *
 * Este módulo es el único que lee `rounds` y `debug_rounds` para eso, y el rol de
 * los eventos del historial cuando la unit no tiene run. Hasta 8.1.0 decidía
 * además la certificación de cada PASS (recibos, firmas pendientes y ventanas),
 * que 9.0.0 retira.
 */

/**
 * El documento del code-run de la unit, o `null` si no tiene. Un documento
 * ilegible es un error, no la ausencia de run.
 */
export async function readUnitCodeRun(root, id) {
  const text = await scopedText(unitFile(harnessPaths(root).codeRuns, id));
  return text === null ? null : JSON.parse(text);
}

/**
 * Entregas del candidato registradas en el documento del code-run: cada ronda
 * de developer y cada vuelta de debugger que dejó diff, en orden.
 *
 * El documento del run es la fuente de verdad de quién entregó qué; el
 * historial es un log secundario que puede haber perdido el evento `developer`
 * (#43).
 */
export function codeRunDeliveries(run) {
  return [
    ...(run?.rounds ?? []).filter((round) => round.developer?.agent_id).map((round) => ({ agent_id: round.developer.agent_id,
      run_id: `code-run-${run.run_id}-developer-${round.round}`, audit: round.audit, interfaces: round.developer.interfaces ?? [],
      at: round.developer.recorded_at })),
    ...(run?.debug_rounds ?? []).filter((round) => round.agent_id && round.diff).map((round) => ({ agent_id: round.agent_id,
      run_id: `code-run-${run.run_id}-debugger-${round.index}`, audit: round.audit, interfaces: round.interfaces ?? [],
      at: round.recorded_at })),
  ].sort((left, right) => Date.parse(left.at) - Date.parse(right.at));
}

/**
 * El candidato de la unit: quién lo entregó y qué entrega juzgó el último PASS.
 *
 * En una unit con code-run, la fuente de verdad es el documento del run. Sin
 * run, el historial. `authors` son todos los que entregaron alguna parte:
 * ninguno es independiente para juzgarlo (5.18.0).
 *
 * @returns {{agent_id: string, run_id: string, source: "code-run" | "history", authors: string[]} | null}
 */
export function candidateExecution(history, run) {
  const deliveries = codeRunDeliveries(run);
  if (deliveries.length) {
    const judged = [...deliveries].reverse().find((entry) => entry.audit?.result === "PASS") ?? deliveries.at(-1);
    return { agent_id: judged.agent_id, run_id: judged.run_id, source: "code-run",
      authors: [...new Set(deliveries.map((entry) => entry.agent_id))] };
  }
  const events = (history?.events ?? []).filter((event) => CANDIDATE_ROLES.has(event.role));
  const judged = events.at(-1);
  return judged ? { agent_id: judged.agent_id, run_id: judged.run_id, source: "history",
    authors: [...new Set(events.map((event) => event.agent_id))] } : null;
}

/** ¿Produjo la unit un candidato auditable? Mirar sólo el historial eximía de auditoría a una unit que la tuvo (#46). */
export function producedCandidate(history, run = null) {
  return candidateExecution(history, run) !== null;
}

/**
 * Un run en AUDITING con una entrega registrada: la unit espera auditoría
 * aunque la haya dejado en otro estado una versión anterior a que code-run
 * sincronizara el work-item.
 */
export async function runAwaitsAudit(root, item) {
  const run = await readUnitCodeRun(root, item.id);
  return run?.unit_id === item.id && run.state === "AUDITING" && codeRunDeliveries(run).length > 0;
}

/**
 * ¿Puede `owner` juzgar el candidato de la unit? Hace falta que haya candidato y
 * que `owner` no haya entregado ninguna parte de él (`candidateExecution`).
 *
 * @returns {Promise<{ok: true} | {ok: false, code: string, detail: string}>}
 */
export async function auditorIndependence(root, item, owner) {
  const candidate = candidateExecution(await readHistory(root, item.id), await readUnitCodeRun(root, item.id));
  if (!candidate) return { ok: false, code: "AUDIT-NO-CANDIDATE", detail: t`${item.id} no tiene un candidato auditable` };
  if (candidate.authors.includes(owner)) {
    return { ok: false, code: "AUDITOR-NOT-INDEPENDENT",
      detail: t`${owner} entregó parte del candidato (${candidate.source}) y no es independiente para juzgarlo` };
  }
  return { ok: true };
}

