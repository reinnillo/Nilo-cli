import { hostname } from "node:os";
import { join } from "node:path";
import { readJson } from "#core/json";
import { harnessPaths, resolveProject } from "#core/paths";
import { withLock } from "#core/lock";
import { detachNilo } from "#agents/external-agents";
import { t } from "#core/texts";
import { launchAuditor } from "#execution/auditor-launch";
import { acceptBlock, auditBlock, checkBlock, prepareAccept, prepareAudit, prepareCheck } from "#execution/block-audit";
import { auditTarget } from "#execution/code-run-status";
import { freeAuditorUnits } from "#work/auditor-runs";
import { readUnitCodeRun } from "#work/candidate";
import { ROLE_AGENT_ENV } from "#agents/roles";
import { blockAuditState } from "#work/block-state";
import { blockOf } from "#work/blocks";
import { releaseHolderClaims } from "#work/claims";
import { readLiveClaims } from "#work/claim-liveness";
import { blockRunClosing, forgetClosing, noteClosing, updateClosing } from "#work/closings";
import { BLOCK_RUN_HEARTBEAT_MS, blockRunAhead, blockRunDirectory, liveBlockRuns, newBlockRunId, readBlockRun, readBlockRunRecord, writeBlockRun } from "#work/block-runs";
import { settleStaleBlockRuns } from "#work/block-run-settle";

/**
 * La aceptación y la auditoría de un bloque como run desacoplado (BL2, 1.3.0).
 *
 * `code:block:accept` y `code:block:audit` comprueban al momento lo que antes
 * comprobaban (`prepareAccept`, `prepareAudit`: el mismo código, sin efectos),
 * escriben el run y arrancan su supervisor fuera del árbol de quien llama
 * (`detachNilo`, el de los runs externos). El supervisor late, juzga el bloque
 * con `acceptBlock` o `auditBlock` y deja el veredicto en el registro; el
 * agente lo lee con `code:block:status --run ID [--wait]`. Cortar el comando o
 * terminar el turno no cambia nada: el claim del bloque es del run mientras
 * late (`releaseHolderClaims` no lo suelta) y lo suelta su cierre. Si el
 * supervisor muere, el primero que lo lee sin latido lo asienta y suelta el
 * claim. Pedir otra vez lo mismo con un run vivo devuelve ese run.
 *
 * Los runs de un bloque juzgan de uno en uno (`blockRunAhead`), y cada uno, al
 * cerrarse, lanza el de las entregas que llegaron o quedaron libres mientras
 * tanto (VF2, 1.7.0): ninguna espera a que alguien lo pida.
 */

/** Lo que impidió lanzar, con `busy` si fue que Nilo estaba ocupado: eso se termina después (CA1, 1.8.5). */
const heldBack = (error) => ({ launched: false, reason: error.message, ...(error.code === "LOCK-BUSY" ? { busy: true } : {}) });

const summary = (run) => ({ schema_version: "1.0.0", run_id: run.run_id, kind: run.kind, block: run.block, ...(run.units ? { units: run.units } : {}), status: run.status,
  started_at: run.started_at, ...(run.finished_at ? { finished_at: run.finished_at } : {}),
  ...(run.result ? { verdict: run.result.verdict ?? null, result: run.result } : {}), ...(run.error ? { error: run.error } : {}),
  ...(run.interrupted ? { interrupted: run.interrupted } : {}),
  ...(run.status === "RUNNING" ? { next: `nilo code:block:status --run ${run.run_id} --wait` } : {}) });

/** Arranca `nilo code:block:supervise` para el run, fuera del árbol de quien llama y, con systemd, en su unidad. */
export function detachBlockSupervisor(root, runId, env = process.env, options = {}) {
  return detachNilo(["code:block:supervise", "--run", runId, "--project", root], join(blockRunDirectory(root, runId), "supervisor.log"), env,
    { unit: `nilo-block-${runId}`, ...options });
}

/**
 * Lanza la aceptación (`kind: "accept"`, con `sessionId`), la auditoría
 * (`kind: "audit"`, con la identidad del auditor y sus checks) o la prueba de lo
 * que espera auditor, antes de llamarlo (`kind: "check"`, con `sessionId`).
 */
export async function launchBlockRun({ project = ".", kind, block, sessionId, agentId, claimId, delegationId, model = null, checkResults,
  env = process.env, detach = detachBlockSupervisor, now = Date.now() } = {}) {
  if (!["accept", "audit", "check"].includes(kind)) throw new Error(t`BLOCK-RUN-KIND: ${kind} no es accept, audit ni check`);
  const root = await resolveProject(project);
  await settleStaleBlockRuns(root, { now });
  const prepared = kind !== "audit" ? await (kind === "accept" ? prepareAccept : prepareCheck)({ project: root, block, sessionId })
    : await prepareAudit({ project: root, block, agentId, claimId, delegationId, checkResults });
  const ref = prepared.state.block;
  const { run, launched } = await withLock(harnessPaths(root).locks, `block-run-${ref.replaceAll("/", "-")}`, async () => {
    // La aceptación toma todo lo que esté listo: una basta. Cada auditor juzga lo suyo.
    const live = (await liveBlockRuns(root, { now })).find((run) => run.block === ref && run.kind === kind && (kind !== "audit" || run.claim_id === claimId));
    if (live) return { run: live, launched: false };
    const at = new Date(now).toISOString();
    const record = { schema_version: "1.0.0", run_id: newBlockRunId(), kind, block: ref,
      units: kind === "audit" ? prepared.units : prepared.state.judgeable[kind === "check" ? "auditor" : "acceptance"], status: "RUNNING", started_at: at, heartbeat_at: at,
      requested_by: kind !== "audit" ? { session_id: prepared.session.session_id } : { agent_id: agentId, claim_id: claimId, delegation_id: delegationId, model },
      claim_id: kind === "audit" ? claimId : null, ...(kind === "audit" ? { check_results: checkResults } : {}) };
    return { run: await writeBlockRun(root, record), launched: true };
  });
  if (!launched) return { ...summary(run), reused: true };
  try {
    await detach(root, run.run_id, env);
  } catch (error) {
    // Sin supervisor no hay run: se cierra con su motivo y nada queda tomado (el claim del bloque aún no se tomó, o es del auditor).
    const failed = await writeBlockRun(root, { ...run, status: "FAILED", finished_at: new Date().toISOString(), error: t`el supervisor no arrancó: ${error.message}` });
    return summary(failed);
  }
  return summary(run);
}

/**
 * Lanza la aceptación de lo que el bloque tenga listo, firmada por `sessionId`:
 * las entregas que no exigen auditor o, si todo se cerró por separado, su
 * comprobación conjunta. Lo que lo impida se devuelve como `reason`, y `next`
 * sigue dando el comando.
 */
export async function launchReadyUnits({ root, block, sessionId, env = process.env, detach = detachBlockSupervisor }) {
  try {
    const { run_id: runId, status, error, next } = await launchBlockRun({ project: root, kind: "accept", block, sessionId, env, detach });
    return { launched: status === "RUNNING", block, run_id: runId, ...(error ? { reason: error } : {}), ...(next ? { next } : {}) };
  } catch (error) {
    return { ...heldBack(error), block };
  }
}

/**
 * Lo de riesgo alto que se puede juzgar ya (JU2, 1.8.4): primero corre su prueba, en su propio run, y al cerrarse sale el
 * auditor con el resultado. Si ya corrió sobre cada entrega, o no se puede lanzar, sale él directamente.
 */
async function launchRisky({ root, block, sessionId, env, detach, auditor }) {
  const untested = [];
  for (const unit of await freeAuditorUnits(root, block)) if (!auditTarget(await readUnitCodeRun(root, unit)).entry?.acceptance_run) untested.push(unit);
  if (untested.length) {
    const { status, run_id: runId, next, busy } = await launchBlockRun({ project: root, kind: "check", block, sessionId, env, detach }).catch(heldBack);
    if (busy) return { check: { launched: false, busy } };
    if (status === "RUNNING") return { check: { launched: true, run_id: runId, units: untested, next } };
  }
  const audited = await auditor({ root, block, sessionId, env });
  return audited ? { auditor: audited } : {};
}

/**
 * Lanza el juicio de `unit` al entregarse (VF1, 1.6.1; por entrega desde VF2,
 * 1.7.0).
 *
 * Que una entrega empiece a juzgarse no lo decide nadie: sin riesgo alto la
 * juzga la salida de sus comandos y, con él, un auditor que lanza Nilo (VF5,
 * `auditor`) cuando su prueba ya corrió (`launchRisky`). Quien sabe que ya está lista es la entrega, así que lo lanza ella,
 * firmado por la sesión que delegó la unit. La entrega ya está guardada: lo que
 * impida lanzar se devuelve como `reason`, y `next` sigue dando el comando.
 *
 * Dentro del run de un rol en otra CLI no lanza nada: su aislamiento puede no
 * dejar commitear. Lo lanza su supervisor, que corre fuera, al terminar.
 */
export async function launchDeliveredBlock({ project = ".", unit, delegationId, env = process.env, detach = detachBlockSupervisor, auditor = launchAuditor } = {}) {
  if (env[ROLE_AGENT_ENV]) return { launched: false, reason: t("lo lanza el supervisor de este run al terminar") };
  try {
    const root = await resolveProject(project);
    const block = await blockOf(root, unit);
    if (!block) return { launched: false, reason: t`${unit} no está en ningún bloque` };
    const state = await blockAuditState(root, block.ref);
    const { acceptance, auditor: risky } = state.judgeable;
    if (!acceptance.length && !risky.length) return { launched: false, block: block.ref, reason: heldReason(state, unit) };
    const { session_id: sessionId } = await readJson(delegationFile(root, delegationId));
    const accepted = acceptance.length ? await launchReadyUnits({ root, block: block.ref, sessionId, env, detach })
      : { launched: false, block: block.ref, reason: heldReason(state, unit) };
    return { ...accepted, ...(risky.length ? await launchRisky({ root, block: block.ref, sessionId, env, detach, auditor }) : {}) };
  } catch (error) {
    return { launched: false, reason: error.message };
  }
}

const delegationFile = (root, delegationId) => join(harnessPaths(root).agents, "delegations", `${delegationId}.json`);

/** Por qué no se juzga sola la entrega de `unit`. */
function heldReason(state, unit) {
  const entry = state.units.find((candidate) => candidate.unit === unit);
  if (state.ready === "debug") return t("la comprobación conjunta del bloque falló y espera el diagnóstico del debugger");
  if (entry?.waits_for) return t`espera a ${entry.waits_for.join(", ")}`;
  return entry?.closer === "auditor" && entry.phase === "awaiting" ? t("tiene riesgo alto: lo juzga un auditor") : t("no espera un juicio");
}

/** Al cerrarse un run, el juicio de lo que quedó listo mientras juzgaba y él no juzgó: su aceptación y, si es de riesgo alto, su auditor. */
async function launchFollowing(root, run, { env, detach, auditor }) {
  const state = await blockAuditState(root, run.block).catch(() => null);
  const left = (units) => units?.some((unit) => !(run.units ?? []).includes(unit));
  // La prueba de lo que espera auditor acaba de cerrarse: sale él, también si falló al correr, que la repetirá su juicio.
  const waiting = run.kind === "check" && state?.judgeable.auditor.length > 0;
  if (!left(state?.judgeable.acceptance) && !left(state?.judgeable.auditor) && !waiting) return null;
  const sessionId = run.requested_by.session_id ?? (await readJson(delegationFile(root, run.requested_by.delegation_id)).catch(() => null))?.session_id;
  if (!sessionId) return null;
  const accepted = left(state.judgeable.acceptance) ? await launchReadyUnits({ root, block: run.block, sessionId, env, detach }) : null;
  const risky = left(state.judgeable.auditor) ? await launchRisky({ root, block: run.block, sessionId, env, detach, auditor }) : {};
  const audited = waiting && !risky.check && !risky.auditor ? await auditor({ root, block: run.block, sessionId, env }) : null;
  return accepted || audited || Object.keys(risky).length ? { ...accepted, ...risky, ...(audited ? { auditor: audited } : {}) } : null;
}

/**
 * `nilo code:block:supervise --run ID` (interno): el dueño de la vida del run.
 * Late, espera su turno en el bloque, juzga y deja el veredicto o el error en el
 * registro; al cerrarse hace lo que falta (`finishBlockRun`).
 */
export async function superviseBlockRun({ project = ".", runId, runCommand, beatMs = BLOCK_RUN_HEARTBEAT_MS, turnMs = 1_000, env = process.env, detach = detachBlockSupervisor, auditor = launchAuditor } = {}) {
  const root = await resolveProject(project);
  let current = await readBlockRunRecord(root, runId);
  if (!current) throw new Error(t`BLOCK-RUN-UNKNOWN: no hay un run de bloque ${runId} en este proyecto`);
  // Ya juzgó, y su cierre quedó a medias: sólo falta eso (CA1, 1.8.5).
  const unfinished = await blockRunClosing(root, runId);
  if (unfinished) {
    if (current.status === "RUNNING") await settleStaleBlockRuns(root);
    return finishBlockRun(root, await readBlockRun(root, runId), unfinished, { env, detach, auditor });
  }
  if (current.status !== "RUNNING") return summary(current);
  let queue = Promise.resolve();
  const write = (patch) => {
    current = { ...current, ...patch };
    const snapshot = current;
    queue = queue.then(() => writeBlockRun(root, snapshot)).catch((error) => { current = { ...current, heartbeat_error: error.message }; });
    return queue;
  };
  await write({ runner: { pid: process.pid, host: hostname() }, heartbeat_at: new Date().toISOString() });
  const timer = setInterval(() => { write({ heartbeat_at: new Date().toISOString() }); }, beatMs);
  let ending;
  try {
    while (await blockRunAhead(root, current)) await new Promise((resolve) => { setTimeout(resolve, turnMs); });
    const result = current.kind !== "audit"
      ? await (current.kind === "accept" ? acceptBlock : checkBlock)({ project: root, block: current.block, sessionId: current.requested_by.session_id, runCommand,
        onClaimed: (claim) => write({ claim_id: claim.claim_id, units: claim.work_item_ids }) })
      : await auditBlock({ project: root, block: current.block, agentId: current.requested_by.agent_id, claimId: current.requested_by.claim_id,
        delegationId: current.requested_by.delegation_id, model: current.requested_by.model, checkResults: current.check_results, runCommand });
    ending = { status: "COMPLETED", result };
  } catch (error) {
    ending = { status: "FAILED", error: error.message };
  } finally {
    clearInterval(timer);
  }
  // Lo que falta después del veredicto se apunta antes de darlo: si esto se corta o Nilo está ocupado, otro lo termina.
  const closing = await noteClosing(root, { block_run: runId });
  await write({ ...ending, finished_at: new Date().toISOString() });
  return finishBlockRun(root, current, closing, { env, detach, auditor });
}

/**
 * Lo que sigue al veredicto de un run: suelta el claim del bloque que siga vivo a su nombre y lanza lo que quedó listo. Si Nilo
 * está ocupado, deja dicho que falta (`waiting`), y quien toma `control` arranca otra vez este supervisor para terminarlo.
 */
async function finishBlockRun(root, run, closing, { env, detach, auditor }) {
  // Cerrado el run, su claim deja de estar protegido: lo que el cierre no soltó (un FAIL de auditoría ya lo soltó; un error, no) se suelta aquí.
  if (run.claim_id) await releaseHolderClaims({ project: root, claimIds: [run.claim_id], via: "block-run-closed" });
  // Con el bloque aún tomado, lo siguiente no se podría lanzar.
  const held = Boolean(run.claim_id) && (await readLiveClaims(root)).some((claim) => claim.claim_id === run.claim_id);
  const following = held ? null : await launchFollowing(root, run, { env, detach, auditor });
  if (held || [following, following?.check, following?.auditor].some((entry) => entry?.busy)) await updateClosing(root, { ...closing, waiting: true });
  else await forgetClosing(root, closing);
  return { ...summary(run), ...(following ? { following } : {}) };
}

/** Arranca de nuevo el supervisor de un run ya cerrado, para que termine su cierre. En su propia unidad: la del run puede no haber acabado de irse. */
export const detachClosing = (root, runId) => detachBlockSupervisor(root, runId, process.env, { unit: `nilo-block-${runId}-${Date.now().toString(36)}` });

/** `nilo code:block:status --run ID [--wait]`: el estado y, terminado, el veredicto. Con `wait`, espera hasta `timeoutMs`. */
export async function blockRunStatus({ project = ".", runId, wait = false, timeoutMs = 540_000, pollMs = 2_000, now = () => Date.now() } = {}) {
  const root = await resolveProject(project);
  const deadline = now() + timeoutMs;
  for (;;) {
    await settleStaleBlockRuns(root, { now: now() });
    const run = await readBlockRun(root, runId, { now: now() });
    if (run.status !== "RUNNING" || !wait || now() >= deadline) return summary(run);
    await new Promise((resolve) => { setTimeout(resolve, pollMs); });
  }
}
