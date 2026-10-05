import { join } from "node:path";
import { readJson } from "#core/json";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { candidate, git, hashWorkingFile } from "#core/git";
import { getWorkItem } from "#work/work-items";
import { unitFile } from "#work/unit-ref";
import { contentFingerprint, passReceiptFor, readHistory } from "#work/history";
import { AFTER_AUDITOR_PASS } from "#work/unit-states";
import { CANDIDATE_ROLES } from "#work/certification-scope";
import { candidateBase } from "#work/candidate-base";
import { contentDigest, foreignOwner, foreignWork, workingBytes } from "#work/foreign-work";

/**
 * Estado de certificación de una unit: si hay candidato y quién lo entregó, qué
 * entrega juzgó el último PASS, si el debugger cerró la recuperación y qué
 * auditor tiene abierta la ventana de certificación.
 *
 * Cada pregunta se respondía en el módulo que la necesitaba (`claim`,
 * `audit:create`, `close`, `next`, los roles obligatorios), cada uno con su
 * fuente y su regla, y cada issue del área (#35, #36, #38, #40, #41, #43, #46,
 * #52) corrigió la respuesta de uno sin tocar las demás. Este módulo es el
 * único que lee `rounds`, `debug_rounds` y sus auditorías, y el rol del último
 * evento del historial, para decidir la certificación. Los demás le preguntan.
 */

/**
 * El documento del code-run de la unit, o `null` si no tiene. Un documento
 * ilegible es un error, no la ausencia de run: tratarlo como "sin run" eximía
 * de la certificación que el run exige.
 */
export async function readUnitCodeRun(root, id) {
  const path = unitFile(harnessPaths(root).codeRuns, id);
  return (await exists(path)) ? readJson(path) : null;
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
      run_id: `code-run-${run.run_id}-developer-${round.round}`, audit: round.audit, at: round.developer.recorded_at })),
    ...(run?.debug_rounds ?? []).filter((round) => round.agent_id && round.diff).map((round) => ({ agent_id: round.agent_id,
      run_id: `code-run-${run.run_id}-debugger-${round.index}`, audit: round.audit, at: round.recorded_at })),
  ].sort((left, right) => Date.parse(left.at) - Date.parse(right.at));
}

/**
 * Roles cuyos eventos entregan o juzgan el candidato: quien lo produce, el
 * debugger, cuyas vueltas son parte de él, y el auditor. El retest de seguridad
 * (sin write_set) y el cierre no lo cambian ni emiten otro veredicto.
 */
const CANDIDATE_EVENT_ROLES = new Set([...CANDIDATE_ROLES, "debugger", "auditor"]);

/**
 * El candidato de la unit: quién lo entregó y qué entrega juzgó el último PASS.
 *
 * En una unit con code-run, la fuente de verdad es el documento del run: guarda
 * cada entrega con su agente, su diff y la auditoría que la juzgó. El historial
 * es un log secundario, y un evento `developer` perdido (#43) no puede dejar sin
 * certificar un candidato cuyo PASS ya está en el run. Sin run, el historial.
 *
 * `authors` son todos los que entregaron alguna parte: ninguno es independiente
 * para certificarlo. Antes, `claim` miraba sólo al último developer del
 * historial y admitía como auditor a quien había entregado la ronda anterior o
 * una vuelta del debugger, y `audit:create` lo rechazaba después (5.18.0).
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

/**
 * ¿Produjo la unit un candidato auditable? Mirar sólo el historial eximía de
 * auditoría a una unit que la tuvo, y `close:prepare` descartaba su recibo PASS (#46).
 */
export function producedCandidate(history, run = null) {
  return candidateExecution(history, run) !== null;
}

/**
 * ¿Tiene la unit un candidato que auditar? `AWAITING_AUDIT` sólo es un estado
 * con salida si lo tiene: sin candidato ningún auditor puede reclamarla (#62).
 */
export async function unitHasCandidate(root, id) {
  return producedCandidate(await readHistory(root, id), await readUnitCodeRun(root, id));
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

/** La entrega que el último PASS del run juzgó: ronda del developer o vuelta del debugger. */
function passedEntry(run) {
  return [...(run?.rounds ?? []), ...(run?.debug_rounds ?? [])]
    .filter((entry) => entry.audit?.result === "PASS")
    .sort((left, right) => Date.parse(left.audit.recorded_at) - Date.parse(right.audit.recorded_at))
    .at(-1) ?? null;
}

/** La certificación que intentó `code:run:audit` junto con el último PASS (C2, 5.12.0), si la hubo. */
export function automaticCertification(run) {
  return passedEntry(run)?.audit?.certification ?? null;
}

/**
 * ¿Cerró el debugger una recuperación INFRASTRUCTURE? Es el carril que admite
 * certificación tras un `debug-complete`: fuera de él, `recordDebuggerRound`
 * rechaza el COMPLETED (5.11.0) y `code:run:reopen` reabre los persistidos (#41).
 * En ese carril el debugger no equivale a un PASS; sólo permite que un auditor
 * con claim vivo presente después una Quality Run V2 independiente, que
 * `audit:create` valida por separado.
 */
export async function infrastructureDebugCompleted(root, id) {
  const run = await readUnitCodeRun(root, id);
  const debug = run?.debug_rounds?.at(-1);
  const terminal = run?.transitions?.at(-1);
  return run?.state === "COMPLETED"
    && run?.escalation?.recovery?.class === "INFRASTRUCTURE"
    && debug?.outcome === "COMPLETED"
    && terminal?.event === "debug-complete"
    && terminal?.actor === debug.agent_id;
}

/**
 * ¿Cambió el candidato desde el PASS? Se mide contra la huella que el PASS
 * dejó (desde 5.11.1) y, en runs anteriores, contra la que dejó el developer.
 * Si no hay con qué medir, no se presume que siga igual.
 *
 * Lo que hoy es de otro, con la regla de `foreignOwner`, no es un cambio del
 * candidato (#84): una huella anterior a 8.0.1 tomaba el diff entero de la
 * ronda, con lo que la unit hermana escribía en curso.
 */
async function candidateDrift(root, run) {
  const entry = passedEntry(run);
  const foreign = await foreignWork(root, run.unit_id);
  const writePaths = run.unit?.scope?.write_paths ?? [];
  const own = (path) => !foreignOwner(foreign, path, { writePaths, digest: () => contentDigest(workingBytes(root, path)) });
  const recorded = entry?.audit?.candidate?.files
    ?? (entry?.developer?.candidate?.mode === "working-tree" ? entry.developer.candidate.files : null);
  if (recorded) {
    const current = await contentFingerprint(root, recorded.map((file) => file.path));
    const changed = recorded.filter((file, index) => current[index]?.content_sha256 !== file.content_sha256).map((file) => file.path);
    return { measurable: true, changed: changed.filter(own) };
  }
  const delivered = entry?.developer?.candidate;
  if (delivered?.mode === "git" && delivered.commit_sha) {
    // Comparar ids de blob de Git, no bytes: el working tree puede diferir del
    // blob sólo por el fin de línea que aplica el checkout.
    const changed = (entry.developer.diff?.changed_paths ?? []).filter((path) =>
      (git(root, ["rev-parse", "--verify", "--quiet", `${delivered.commit_sha}:${path}`], { optional: true }) ?? null)
        !== (hashWorkingFile(root, path) ?? null));
    return { measurable: true, changed: changed.filter(own) };
  }
  return { measurable: false, changed: [] };
}

/**
 * Certificación pendiente tras el PASS de `code:run:audit` (#40).
 *
 * El PASS lleva la unit al orquestador o, en una unit L5 mitigation-retest, al
 * retest de seguridad (`AFTER_AUDITOR_PASS`), y el recibo que `close` exige sólo
 * lo firma el auditor que lo dio. Si su claim vencía mientras el propietario
 * aprobaba la calidad, nadie podía volver a abrir esa firma y la unit quedaba
 * sin ruta a DONE. La firma pendiente se deriva del estado persistido, no del
 * claim, y queda acotada a lo que ese PASS juzgó:
 *
 *   - el último evento que entrega o juzga el candidato es ese PASS del auditor
 *     (`agent_id` es el único que firma); el retest que lo sigue no cuenta (#60);
 *   - no hay recibo PASS emitido para él: no se certifica dos veces;
 *   - el run sigue cerrado por ese PASS y el candidato no cambió desde entonces.
 *
 * @returns {Promise<{ok: true, agent_id: string, pass: object} | {ok: false, code: string, detail: string, agent_id?: string, receipt?: string}>}
 */
export async function pendingCertification(project = ".", id) {
  const root = await resolveProject(project);
  const { item } = await getWorkItem(root, id);
  if (!AFTER_AUDITOR_PASS.includes(item.status)) {
    return { ok: false, code: "CERTIFICATION-NOT-PENDING",
      detail: `${id} está en ${item.status}, no en un estado posterior al PASS (${AFTER_AUDITOR_PASS.join(", ")})` };
  }
  const last = ((await readHistory(root, id))?.events ?? []).findLast((event) => CANDIDATE_EVENT_ROLES.has(event.role));
  if (last?.role !== "auditor" || last.outcome !== "PASS") {
    return { ok: false, code: "CERTIFICATION-NOT-PENDING",
      detail: `el último evento que entrega o juzga el candidato de ${id} es ${last ? `${last.role}/${last.outcome}` : "ninguno"}, `
        + "no un PASS del auditor sin certificar" };
  }
  const receipt = await passReceiptFor(root, id, last);
  if (receipt) {
    return { ok: false, code: "CERTIFICATION-RECEIPT-ISSUED", agent_id: last.agent_id, receipt,
      detail: `el PASS de ${last.agent_id} ya tiene recibo (${receipt}); el cierre lo usa con close:prepare --audit-receipt` };
  }
  const run = await readUnitCodeRun(root, id);
  const terminal = run?.transitions?.at(-1);
  if (run?.state !== "COMPLETED" || terminal?.event !== "audit-pass" || terminal.actor !== last.agent_id) {
    return { ok: false, code: "CERTIFICATION-CANDIDATE-CHANGED", agent_id: last.agent_id,
      detail: `el code-run de ${id} ya no es el que cerró el PASS de ${last.agent_id}` };
  }
  const drift = await candidateDrift(root, run);
  if (!drift.measurable || drift.changed.length) {
    return { ok: false, code: "CERTIFICATION-CANDIDATE-CHANGED", agent_id: last.agent_id,
      detail: drift.measurable
        ? `el candidato cambió después del PASS de ${last.agent_id}: ${drift.changed.join(", ")}`
        : `el run no conserva la huella del candidato que aprobó ${last.agent_id}; no se puede afirmar que siga igual` };
  }
  return { ok: true, agent_id: last.agent_id, pass: last };
}

/**
 * Un candidato vacío no es simplemente un rango Git vacío: sólo existe cuando
 * el code-run que no entregó rutas terminó en PASS y la firma de ese PASS sigue
 * pendiente. `quality:plan` usa esta prueba para no convertir una base errada
 * o una unit sin trabajo en un certificado.
 */
export async function emptyCandidateCertification(root, id, { base, head = "HEAD" } = {}) {
  const pending = await pendingCertification(root, id);
  if (!pending.ok) return { ok: false, code: pending.code, detail: pending.detail };
  const run = await readUnitCodeRun(root, id);
  const entry = passedEntry(run);
  const delivery = entry?.developer ?? entry;
  const paths = delivery?.diff?.changed_paths ?? [];
  if (paths.length) return { ok: false, code: "CERTIFICATION-CANDIDATE-NOT-EMPTY", detail: `${id} entregó ${paths.length} ruta(s)` };
  const current = candidate(root);
  const requestedBase = candidate(root, base).commit_sha;
  const requestedHead = candidate(root, head);
  if (candidateBase(run) !== requestedBase || requestedHead.commit_sha !== current.commit_sha || requestedHead.tree_sha !== current.tree_sha) {
    return { ok: false, code: "CERTIFICATION-CANDIDATE-IDENTITY-MISMATCH", detail: `${id} no conserva el candidato vacío que cerró el code-run` };
  }
  return { ok: true, agent_id: pending.agent_id, run_id: run.run_id };
}

/**
 * ¿Puede `owner` certificar el candidato de la unit en su estado actual? Es la
 * única regla: `claim --role auditor`, la ventana de `audit:create` y `next`
 * la consultan.
 *
 *   - Nadie que haya entregado parte del candidato (`candidateExecution`).
 *   - En AWAITING_AUDIT, cualquier otro auditor.
 *   - Tras el PASS (`AFTER_AUDITOR_PASS`), el auditor del PASS cuya firma sigue
 *     pendiente (#40, #60), o cualquier auditor independiente en el carril
 *     INFRASTRUCTURE (#35, #36).
 *
 * @returns {Promise<{ok: true, source: string} | {ok: false, code: string, detail: string}>}
 */
export async function certifyingAuditor(root, item, owner) {
  const candidate = candidateExecution(await readHistory(root, item.id), await readUnitCodeRun(root, item.id));
  if (!candidate) return { ok: false, code: "CERTIFICATION-NO-CANDIDATE", detail: `${item.id} no tiene un candidato auditable` };
  if (candidate.authors.includes(owner)) {
    return { ok: false, code: "CERTIFICATION-AUDITOR-NOT-INDEPENDENT",
      detail: `${owner} entregó parte del candidato (${candidate.source}) y no es independiente para certificarlo` };
  }
  if (item.status === "AWAITING_AUDIT") return { ok: true, source: "awaiting-audit" };
  if (!AFTER_AUDITOR_PASS.includes(item.status)) {
    return { ok: false, code: "CERTIFICATION-NOT-PENDING", detail: `${item.id} está en ${item.status}, que no se certifica` };
  }
  const pending = await pendingCertification(root, item.id);
  if (pending.ok && pending.agent_id === owner) return { ok: true, source: "code-run-audit-pass" };
  // El historial sólo registra los hitos de rol; el terminal del debugger vive
  // en el code-run. No se infiere desde AWAITING_ORCHESTRATOR ni desde texto.
  if (await infrastructureDebugCompleted(root, item.id)) return { ok: true, source: "infrastructure-debug-complete" };
  if (pending.ok) {
    return { ok: false, code: "CERTIFICATION-OTHER-AUDITOR",
      detail: `la firma pendiente es del auditor que dio el PASS (${pending.agent_id}); otro auditor no la hereda` };
  }
  return pending;
}

/**
 * Ventana de certificación tras el PASS: `code:run:audit` lleva la unit al
 * orquestador o al retest de seguridad en el mismo paso, y el certificado que
 * `close` exige (`audit:create`) y la ejecución que lo respalda (`quality:run`)
 * sólo se abrían en AWAITING_AUDIT. La ventana es de quien `certifyingAuditor`
 * admite, con su claim de auditor vivo: el mismo actor terminando el mismo acto.
 * No permite certificar un veredicto distinto ni certificar dos veces.
 */
/**
 * El auditor que puede decidir sobre el candidato de una unit sin firma del
 * propietario (S2, 8.0.0): eximir una categoría que no aplica o atestar una
 * evidencia perdida. Tiene el claim vivo de auditor de esa unit y no entregó
 * parte del candidato: la independencia que impide eximirse de las propias
 * pruebas es la del flujo, no una passphrase.
 */
export async function independentAuditor(root, id, { claimId, owner } = {}) {
  const claim = await readJson(unitFile(harnessPaths(root).claims, id)).catch(() => null);
  if (!claim || !(Date.parse(claim.expires_at) > Date.now())) {
    throw new Error(`AUDITOR-CLAIM-REQUIRED: decide el auditor con el claim vivo de ${id} (nilo claim --id ${id} --owner AGENT_ID --role auditor)`);
  }
  if (claim.claim_id !== claimId || claim.owner !== owner || claim.role !== "auditor") {
    throw new Error(`AUDITOR-CLAIM-MISMATCH: el claim vivo de ${id} es de ${claim.owner} (${claim.role}), no del auditor ${owner}`);
  }
  const execution = candidateExecution(await readHistory(root, id), await readUnitCodeRun(root, id));
  if (execution?.authors.includes(owner)) {
    throw new Error(`CERTIFICATION-AUDITOR-NOT-INDEPENDENT: ${owner} entregó parte del candidato de ${id} (${execution.source}) y no decide sobre él`);
  }
  return claim;
}

export async function auditorCertificationWindow(project = ".", id, agentId) {
  const root = await resolveProject(project);
  const { item } = await getWorkItem(root, id);
  if (!AFTER_AUDITOR_PASS.includes(item.status)) return { ok: false };
  const claimPath = unitFile(harnessPaths(root).claims, id);
  const claim = (await exists(claimPath)) ? await readJson(claimPath) : null;
  if (!claim || claim.role !== "auditor" || claim.owner !== agentId) return { ok: false };
  if (!(Date.parse(claim.expires_at) > Date.now())) return { ok: false };
  const admitted = await certifyingAuditor(root, item, agentId);
  return admitted.ok ? { ok: true, claim, source: admitted.source } : { ok: false };
}
