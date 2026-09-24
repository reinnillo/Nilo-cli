import { mkdir, readFile, readdir, rename } from "node:fs/promises";
import { join, relative } from "node:path";
import { assertString, readJson, sha256, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { git, hashWorkingFile } from "#core/git";
import { withLock } from "#core/lock";
import { getWorkItem, newRunId, updateWorkItem } from "#work/work-items";
import { runtimeTiming } from "#runtime/telemetry";
import { ROLE_IDS } from "#agents/roles";
import { archiveDoneWork } from "#work/work-plan";

const ROLES = new Set(ROLE_IDS);
const OUTCOMES = new Set(["COMPLETED", "PASS", "FAIL", "BLOCKED"]);

function destination(item, role, outcome, counters) {
  if (role === "developer" || role === "product-designer") {
    if (outcome === "BLOCKED") return "BLOCKED";
    if (outcome !== "COMPLETED") throw new Error(`${role} solo puede devolver COMPLETED o BLOCKED`);
    // Una code unit produce un candidato auditable aunque llegue por la ruta
    // genérica `history:record` y no por `code:run`. Sin esta condición, una
    // code unit low/medium saltaba al orquestador, mientras close exigía el
    // recibo de auditoría que ya no tenía ventana legal para crear.
    return item.kind === "code" || ["high", "critical", "l5"].includes(item.risk)
      ? "AWAITING_AUDIT" : "AWAITING_ORCHESTRATOR";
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
    if (outcome === "PASS") return item.risk === "l5" && item.security?.phase === "mitigation-retest"
      ? "AWAITING_SECURITY_RETEST" : "AWAITING_ORCHESTRATOR";
    if (outcome === "BLOCKED") return "BLOCKED";
    if (outcome === "FAIL") return counters.cycles >= 2 ? "BLOCKED" : "READY";
    throw new Error("auditor solo puede devolver PASS, FAIL o BLOCKED");
  }
  if (role === "debugger") {
    if (outcome !== "COMPLETED" && outcome !== "BLOCKED") throw new Error("debugger solo diagnostica COMPLETED o BLOCKED");
    return outcome === "COMPLETED" ? "READY" : "BLOCKED";
  }
  if (role === "security-adversary") {
    if (outcome === "BLOCKED") return "BLOCKED";
    if (outcome !== "COMPLETED") throw new Error("security-adversary sólo puede devolver COMPLETED o BLOCKED");
    return item.security?.phase === "discovery" ? "AWAITING_AUDIT" : "AWAITING_ORCHESTRATOR";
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
 * Ventana de certificación de una unit de código.
 *
 * `code:run:audit` da el PASS y la unit pasa a AWAITING_ORCHESTRATOR en el mismo
 * paso. Pero el certificado que `close` exige (`audit:create`) y la ejecución
 * que lo respalda (`quality:run`) sólo se abrían en AWAITING_AUDIT, así que el
 * PASS cerraba la única puerta que llevaba al certificado: el orquestador
 * recibía una unit que no podía cerrar. Hacerlo antes tampoco servía, porque
 * `audit:create` registra su propio PASS y entrega la unit al orquestador con el
 * run aún en AUDITING.
 *
 * La ventana existe mientras el auditor que dio ese último PASS tenga un claim
 * vivo y la certificación siga pendiente (`pendingCertification`): es el mismo
 * actor, sobre el mismo candidato, terminando el mismo acto. Si su claim vence,
 * el mismo auditor puede volver a reclamar; nadie más.
 * También cubre una recuperación excepcional: un run escalado por
 * INFRASTRUCTURE que el debugger cerró. En ese carril el debugger no equivale a
 * un PASS; sólo permite que un auditor con claim vivo presente después una
 * Quality Run V2 independiente, que `audit:create` valida por separado.
 * No abre nada a otro auditor ni a otro rol, ni permite certificar un
 * veredicto distinto ni certificar dos veces.
 *
 * @returns {Promise<{ok: true, claim: object} | {ok: false}>}
 */
export async function infrastructureDebugCompleted(root, id) {
  const runPath = join(harnessPaths(root).codeRuns, `${id}.json`);
  const run = (await exists(runPath)) ? await readJson(runPath) : null;
  const debug = run?.debug_rounds?.at(-1);
  const terminal = run?.transitions?.at(-1);
  return run?.state === "COMPLETED"
    && run?.escalation?.recovery?.class === "INFRASTRUCTURE"
    && debug?.outcome === "COMPLETED"
    && terminal?.event === "debug-complete"
    && terminal?.actor === debug.agent_id;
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

/** La entrega que el último PASS del run juzgó: ronda del developer o vuelta del debugger. */
function passedEntry(run) {
  return [...(run?.rounds ?? []), ...(run?.debug_rounds ?? [])]
    .filter((entry) => entry.audit?.result === "PASS")
    .sort((left, right) => Date.parse(left.audit.recorded_at) - Date.parse(right.audit.recorded_at))
    .at(-1) ?? null;
}

/**
 * ¿Cambió el candidato desde el PASS? Se mide contra la huella que el PASS
 * dejó (desde 5.11.1) y, en runs anteriores, contra la que dejó el developer.
 * Si no hay con qué medir, no se presume que siga igual.
 */
async function candidateDrift(root, run) {
  const entry = passedEntry(run);
  const recorded = entry?.audit?.candidate?.files
    ?? (entry?.developer?.candidate?.mode === "working-tree" ? entry.developer.candidate.files : null);
  if (recorded) {
    const current = await contentFingerprint(root, recorded.map((file) => file.path));
    const changed = recorded.filter((file, index) => current[index]?.content_sha256 !== file.content_sha256).map((file) => file.path);
    return { measurable: true, changed };
  }
  const delivered = entry?.developer?.candidate;
  if (delivered?.mode === "git" && delivered.commit_sha) {
    // Comparar ids de blob de Git, no bytes: el working tree puede diferir del
    // blob sólo por el fin de línea que aplica el checkout.
    const changed = (entry.developer.diff?.changed_paths ?? []).filter((path) =>
      (git(root, ["rev-parse", "--verify", "--quiet", `${delivered.commit_sha}:${path}`], { optional: true }) ?? null)
        !== (hashWorkingFile(root, path) ?? null));
    return { measurable: true, changed };
  }
  return { measurable: false, changed: [] };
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

/**
 * Certificación pendiente tras el PASS de `code:run:audit` (#40).
 *
 * El PASS entrega la unit al orquestador, y el recibo que `close` exige sólo lo
 * firma el auditor que lo dio. Si su claim vencía mientras el propietario
 * aprobaba la calidad, nadie podía volver a abrir esa firma y la unit quedaba
 * sin ruta a DONE. La firma pendiente se deriva del estado persistido, no del
 * claim, y queda acotada a lo que ese PASS juzgó:
 *
 *   - el último evento es ese PASS del auditor (`agent_id` es el único que firma);
 *   - no hay recibo PASS emitido para él: no se certifica dos veces;
 *   - el run sigue cerrado por ese PASS y el candidato no cambió desde entonces.
 *
 * Lo comparten `claim`, la ventana de `audit:create` y `next`, para que ninguno
 * aplique una regla distinta.
 *
 * @returns {Promise<{ok: true, agent_id: string, pass: object} | {ok: false, code: string, detail: string, agent_id?: string, receipt?: string}>}
 */
export async function pendingCertification(project = ".", id) {
  const root = await resolveProject(project);
  const { item } = await getWorkItem(root, id);
  if (item.status !== "AWAITING_ORCHESTRATOR") {
    return { ok: false, code: "CERTIFICATION-NOT-PENDING", detail: `${id} está en ${item.status}, no en AWAITING_ORCHESTRATOR` };
  }
  const last = (await readHistory(root, id))?.events?.at(-1);
  if (last?.role !== "auditor" || last.outcome !== "PASS") {
    return { ok: false, code: "CERTIFICATION-NOT-PENDING",
      detail: `el último evento de ${id} es ${last ? `${last.role}/${last.outcome}` : "ninguno"}, no un PASS del auditor sin certificar` };
  }
  const receipt = await passReceiptFor(root, id, last);
  if (receipt) {
    return { ok: false, code: "CERTIFICATION-RECEIPT-ISSUED", agent_id: last.agent_id, receipt,
      detail: `el PASS de ${last.agent_id} ya tiene recibo (${receipt}); el cierre lo usa con close:prepare --audit-receipt` };
  }
  const runPath = join(harnessPaths(root).codeRuns, `${id}.json`);
  const run = (await exists(runPath)) ? await readJson(runPath) : null;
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

export async function auditorCertificationWindow(project = ".", id, agentId) {
  const root = await resolveProject(project);
  const { item } = await getWorkItem(root, id);
  if (item.status !== "AWAITING_ORCHESTRATOR") return { ok: false };
  const claimPath = join(harnessPaths(root).claims, `${id}.json`);
  const claim = (await exists(claimPath)) ? await readJson(claimPath) : null;
  if (!claim || claim.role !== "auditor" || claim.owner !== agentId) return { ok: false };
  if (!(Date.parse(claim.expires_at) > Date.now())) return { ok: false };
  const pending = await pendingCertification(root, id);
  if (pending.ok && pending.agent_id === agentId) {
    return { ok: true, claim, source: "code-run-audit-pass" };
  }
  // El historial sólo registra los hitos de rol; el terminal del debugger vive
  // en el code-run. No se infiere desde AWAITING_ORCHESTRATOR ni desde texto.
  if (!(await infrastructureDebugCompleted(root, id))) return { ok: false };
  return { ok: true, claim, source: "infrastructure-debug-complete" };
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
