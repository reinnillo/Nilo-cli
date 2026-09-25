import { mkdir, readFile, readdir, rename } from "node:fs/promises";
import { join, relative } from "node:path";
import { assertString, readJson, sha256, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { withLock } from "#core/lock";
import { getWorkItem, newRunId, updateWorkItem } from "#work/work-items";
import { runtimeTiming } from "#runtime/telemetry";
import { ROLE_IDS } from "#agents/roles";
import { requiresCertification } from "#work/certification-scope";
import { archiveDoneWork } from "#work/work-plan";

const ROLES = new Set(ROLE_IDS);
const OUTCOMES = new Set(["COMPLETED", "PASS", "FAIL", "BLOCKED"]);

/**
 * Estados a los que lleva un PASS del auditor: el retest de seguridad de una
 * unit L5 mitigation-retest, y después o en su lugar el cierre. La firma de ese
 * PASS (`pendingCertification`) sigue pendiente en todos ellos.
 */
export const AFTER_AUDITOR_PASS = Object.freeze(["AWAITING_SECURITY_RETEST", "AWAITING_ORCHESTRATOR"]);

function destination(item, role, outcome, counters) {
  if (role === "developer" || role === "product-designer") {
    if (outcome === "BLOCKED") return "BLOCKED";
    if (outcome !== "COMPLETED") throw new Error(`${role} solo puede devolver COMPLETED o BLOCKED`);
    // Una code unit produce un candidato auditable aunque llegue por la ruta
    // genérica `history:record` y no por `code:run`. Sin esta condición, una
    // code unit low/medium saltaba al orquestador, mientras close exigía el
    // recibo de auditoría que ya no tenía ventana legal para crear.
    return requiresCertification(item) ? "AWAITING_AUDIT" : "AWAITING_ORCHESTRATOR";
  }
  // architect entrega una propuesta, no un candidato: vuelve al orchestrator
  // para que el propietario decida, nunca a auditoría.
  if (role === "planner" || role === "architect") {
    if (outcome === "BLOCKED") return "BLOCKED";
    if (outcome !== "COMPLETED") throw new Error(`${role} solo puede devolver COMPLETED o BLOCKED`);
    return "AWAITING_ORCHESTRATOR";
  }
  if (role === "skill-curator") {
    if (outcome === "BLOCKED") return "BLOCKED";
    if (outcome !== "COMPLETED") throw new Error("skill-curator solo puede devolver COMPLETED o BLOCKED");
    return "AWAITING_ORCHESTRATOR";
  }
  if (role === "auditor") {
    if (outcome === "PASS") {
      const [retest, closing] = AFTER_AUDITOR_PASS;
      return item.risk === "l5" && item.security?.phase === "mitigation-retest" ? retest : closing;
    }
    if (outcome === "BLOCKED") return "BLOCKED";
    if (outcome === "FAIL") return counters.cycles >= 2 ? "BLOCKED" : "READY";
    throw new Error("auditor solo puede devolver PASS, FAIL o BLOCKED");
  }
  if (role === "debugger") {
    if (outcome !== "COMPLETED" && outcome !== "BLOCKED") throw new Error("debugger solo diagnostica COMPLETED o BLOCKED");
    return outcome === "COMPLETED" ? "READY" : "BLOCKED";
  }
  // El security-adversary prueba sin write_set: no entrega candidato, así que no
  // hay nada que auditar tras él, ni en discovery ni en el retest (#62). Sólo
  // un rol de CANDIDATE_ROLES lleva la unit a AWAITING_AUDIT.
  if (role === "security-adversary") {
    if (outcome === "BLOCKED") return "BLOCKED";
    if (outcome !== "COMPLETED") throw new Error("security-adversary sólo puede devolver COMPLETED o BLOCKED");
    return "AWAITING_ORCHESTRATOR";
  }
  if (role === "orchestrator") {
    if (outcome === "PASS") return "DONE";
    if (outcome === "BLOCKED") return "BLOCKED";
    throw new Error("orchestrator cierra con PASS o BLOCKED");
  }
  return outcome === "BLOCKED" ? "BLOCKED" : "AWAITING_AUDIT";
}

function legalRole(item, role) {
  if (item.status === "IN_PROGRESS") return role === "developer" || role === "product-designer" || role === "architect" || role === "planner" || role === "skill-curator" || role === "debugger" || role === "security-adversary";
  if (item.status === "AWAITING_AUDIT") return role === "auditor";
  if (item.status === "AWAITING_SECURITY_RETEST") return role === "security-adversary";
  if (item.status === "AWAITING_ORCHESTRATOR") return role === "orchestrator";
  if (item.status === "BLOCKED") return role === "debugger" || role === "orchestrator";
  return false;
}

export async function recordHistory({ project = ".", id, role, outcome, runId = newRunId(), agentId, reason = "", evidence = [], tokens = null, cost = null }) {
  return appendHistoryEvent({ project, id, role, outcome, runId, agentId, reason, evidence, tokens, cost,
    authorize: (claim) => {
      if (claim.owner !== agentId || claim.role !== role) throw new Error(`El resultado no pertenece al claim activo de ${claim.owner}/${claim.role}`);
    } });
}

/**
 * El evento de una ronda de `code:run` cuyo actor ya verificó el run.
 *
 * `requireRoundActor` liga la ronda al claim vivo por su `claim_id` y al agente
 * por la delegación; el claim puede tenerlo otro owner (el orchestrator que lo
 * tomó de nuevo). Exigir aquí además `claim.owner === agentId` hacía que el run
 * avanzara y el evento se perdiera (#43): se comprueba el mismo claim, no otra regla.
 */
export async function recordVerifiedRoundHistory({ project = ".", id, role, outcome, runId, agentId, claimId, claimRole = role, evidence = [] }) {
  assertString(claimId, "claim-id");
  return appendHistoryEvent({ project, id, role, outcome, runId, agentId, evidence,
    authorize: (claim) => {
      if (claim.claim_id !== claimId || claim.role !== claimRole) throw new Error(`El resultado no pertenece al claim activo ${claim.claim_id}/${claim.role}`);
    } });
}

async function appendHistoryEvent({ project, id, role, outcome, runId, agentId, reason = "", evidence = [], tokens = null, cost = null, authorize }) {
  assertString(role, "role");
  assertString(outcome, "outcome");
  assertString(runId, "run-id");
  assertString(agentId, "agent-id");
  if (!ROLES.has(role)) throw new Error(`Rol desconocido: ${role}`);
  if (!OUTCOMES.has(outcome)) throw new Error(`Outcome desconocido: ${outcome}`);
  if (!Array.isArray(evidence) || evidence.some((entry) => typeof entry !== "string")) throw new Error("evidence debe ser una lista de textos");
  const root = await resolveProject(project);
  const paths = harnessPaths(root);
  return withLock(paths.locks, "control", async () => {
    const { item } = await getWorkItem(root, id);
    const historyPath = join(paths.workHistoryEvents, `${id}.json`);
    const legacyHistoryPath = join(paths.history, `${id}.json`);
    const history = (await exists(historyPath)) ? await readJson(historyPath) : (await exists(legacyHistoryPath)) ? await readJson(legacyHistoryPath) : {
      schema_version: "1.0.0", work_item_id: id, events: [], counters: { cycles: 0, escalations: 0 },
    };
    const duplicate = history.events.find((event) => event.run_id === runId && event.role === role && event.outcome === outcome);
    if (duplicate) return { duplicate: true, event: duplicate, history };
    if (!legalRole(item, role)) throw new Error(`${role} no puede reportar desde ${item.status}`);
    const claimPath = join(paths.claims, `${id}.json`);
    if (!(await exists(claimPath))) throw new Error(`${id} no tiene claim activo`);
    const claim = await readJson(claimPath);
    authorize(claim);
    if (Date.parse(claim.expires_at) <= Date.now()) throw new Error("El claim expiro antes de registrar el resultado");
    await mkdir(paths.workHistoryEvents, { recursive: true });
    const counters = { ...history.counters };
    if (role === "auditor" && outcome === "FAIL") counters.cycles += 1;
    if (role === "debugger") {
      if (counters.escalations >= 1) throw new Error("Sólo se permite una escalación al Debugger por work-item");
      counters.escalations += 1;
    }
    const to = destination(item, role, outcome, counters);
    const timing = runtimeTiming(claim.acquired_at);
    const operationType = role === "auditor" ? "auditor_analysis"
      : role === "orchestrator" ? "orchestration"
        : role === "security-adversary" ? "security"
          : role;
    const event = {
      event_id: `${runId}:${role}:${outcome}`,
      run_id: runId,
      role,
      agent_id: agentId,
      outcome,
      from: item.status,
      to,
      reason,
      evidence,
      ...timing,
      work_item_id: id,
      cycle: Math.max(1, counters.cycles + (role === "auditor" && outcome === "FAIL" ? 0 : 1)),
      operation_type: operationType,
      ...(Number.isFinite(tokens) ? { tokens } : {}),
      ...(Number.isFinite(cost) ? { cost } : {}),
      recorded_at: new Date().toISOString(),
    };
    const next = { ...history, counters, events: [...history.events, event] };
    await writeJsonAtomic(historyPath, next);
    await updateWorkItem(root, id, { status: to });
    const archive = to === "DONE" ? await archiveDoneWork({ project: root }) : null;
    return { duplicate: false, event, history: next, archive };
  });
}

/**
 * Huella de contenido de un conjunto de rutas: sha256 del fichero, o `deleted`.
 * Leer el contenido y no el commit permite commitear la entrega después del
 * PASS sin que eso cuente como otro candidato.
 */
export async function contentFingerprint(root, paths = []) {
  const files = [];
  for (const path of [...new Set(paths)].sort()) {
    let content = null;
    try { content = await readFile(join(root, path)); } catch { /* borrado */ }
    files.push({ path, content_sha256: content === null ? "deleted" : sha256(content) });
  }
  return files;
}

/** ¿Conserva el quality plan los bytes que el recibo fijó? Si no, `close` nunca lo aceptará (#55). */
async function receiptPlanHolds(root, body) {
  const pinned = body?.quality_plan;
  if (!pinned?.path) return false;
  const bytes = await readFile(join(root, pinned.path)).catch(() => null);
  return bytes !== null && sha256(bytes) === pinned.sha256;
}

async function passReceipts(root, id) {
  const directory = join(harnessPaths(root).runtime, "audits", id);
  if (!(await exists(directory))) return [];
  const receipts = [];
  for (const name of (await readdir(directory)).filter((entry) => entry.endsWith(".json")).sort()) {
    const body = (await readJson(join(directory, name)).catch(() => null))?.body;
    if (body?.verdict === "PASS" && body.work_item_id === id) receipts.push({ body, path: relative(root, join(directory, name)).replaceAll("\\", "/") });
  }
  return receipts;
}

/**
 * Recibo PASS que fija los bytes actuales de ese plan. `quality:plan` no lo
 * reescribe: el plan no es reproducible (presupuesto y evidencia cambian con
 * cada ejecución) y otro sha256 dejaba el recibo sin valor (#55).
 */
export async function pinningReceipt(root, id, planPath) {
  for (const receipt of await passReceipts(root, id)) {
    if (receipt.body.quality_plan?.path === planPath && await receiptPlanHolds(root, receipt.body)) return receipt.path;
  }
  return null;
}

/**
 * Recibo PASS emitido para ese PASS: el mismo acto (run_id) o posterior a él.
 * Uno cuyo plan ya no coincide no cuenta: `close` lo rechaza, y darlo por
 * emitido cerraba la única ventana que permite firmar otro (#55).
 */
export async function passReceiptFor(root, id, pass) {
  if (!pass) return null;
  for (const { body, path } of await passReceipts(root, id)) {
    if (body.run_id !== pass.run_id && !(Date.parse(body.created_at) >= Date.parse(pass.recorded_at))) continue;
    if (await receiptPlanHolds(root, body)) return path;
  }
  return null;
}

export async function readHistory(project = ".", id) {
  const root = await resolveProject(project);
  const paths = harnessPaths(root); const current = join(paths.workHistoryEvents, `${id}.json`); const legacy = join(paths.history, `${id}.json`);
  return (await exists(current)) ? readJson(current) : (await exists(legacy)) ? readJson(legacy) : null;
}

/** Mueve eventos antiguos sin sobrescribir una versión ya migrada. */
export async function migrateHistoryEvents(project = ".") {
  const root = await resolveProject(project); const paths = harnessPaths(root); const moved = [];
  if (!(await exists(paths.history))) return { moved };
  await mkdir(paths.workHistoryEvents, { recursive: true });
  for (const name of (await readdir(paths.history)).filter((entry) => entry.endsWith(".json")).sort()) {
    const source = join(paths.history, name); const destination = join(paths.workHistoryEvents, name);
    if (await exists(destination)) continue;
    await rename(source, destination); moved.push(name);
  }
  return { moved };
}
