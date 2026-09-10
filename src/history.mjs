import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { assertString, readJson, writeJsonAtomic } from "./json.mjs";
import { exists, harnessPaths, resolveProject } from "./paths.mjs";
import { withLock } from "./lock.mjs";
import { getWorkItem, newRunId, updateWorkItem } from "./work-items.mjs";
import { runtimeTiming } from "./telemetry.mjs";
import { ROLE_IDS } from "./roles.mjs";
import { debuggerEscalationEnabled, roleAllowedForPhase } from "./claims.mjs";
import { generateCurrent } from "./handoff.mjs";

const ROLES = new Set(ROLE_IDS);
const OUTCOMES = new Set(["COMPLETED", "PASS", "FAIL", "BLOCKED"]);

function destination(item, role, outcome, counters) {
  if (role === "developer" || role === "product-designer") {
    if (outcome === "BLOCKED") return "BLOCKED";
    if (outcome !== "COMPLETED") throw new Error(`${role} solo puede devolver COMPLETED o BLOCKED`);
    return ["high", "critical", "l5"].includes(item.risk) ? "AWAITING_AUDIT" : "AWAITING_ORCHESTRATOR";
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
    if (outcome === "FAIL") return counters.cycles >= 3 ? "AWAITING_ORCHESTRATOR" : "READY";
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

function legalRole(item, claim, role, history) {
  const phase = { ...item, status: claim.previous_status };
  if (!roleAllowedForPhase(phase, role)) return false;
  if (role === "debugger") return debuggerEscalationEnabled(history);
  return true;
}

export function workflowSummary(item, history, status = item.status) {
  const events = history?.events ?? [];
  const last = events.at(-1);
  const cycles = history?.counters?.cycles ?? 0;
  const debuggerEnabled = status === "BLOCKED" && debuggerEscalationEnabled(history);
  let nextRole = null;
  if (status === "READY" || status === "IN_PROGRESS") nextRole = item.assigned_role ?? "developer";
  else if (status === "AWAITING_AUDIT") nextRole = "auditor";
  else if (status === "AWAITING_SECURITY_RETEST") nextRole = "security-adversary";
  else if (status === "AWAITING_ORCHESTRATOR") nextRole = "orchestrator";
  else if (debuggerEnabled) nextRole = "debugger";
  else if (status === "BLOCKED") nextRole = "orchestrator";
  return {
    cycles,
    resolved: status === "DONE" || last?.outcome === "PASS",
    next_role: nextRole,
    debugger_enabled: debuggerEnabled,
  };
}

export async function recordHistory({ project = ".", id, role, outcome, runId = newRunId(), agentId, claimId, claimGeneration, reason = "", evidence = [], tokens = null, cost = null }) {
  assertString(role, "role");
  assertString(outcome, "outcome");
  assertString(runId, "run-id");
  assertString(agentId, "agent-id");
  assertString(claimId, "claim-id");
  if (!Number.isInteger(claimGeneration) || claimGeneration < 1) throw new Error("HISTORY-CLAIM-GENERATION-REQUIRED");
  if (!ROLES.has(role)) throw new Error(`Rol desconocido: ${role}`);
  if (!OUTCOMES.has(outcome)) throw new Error(`Outcome desconocido: ${outcome}`);
  if (!Array.isArray(evidence) || evidence.some((entry) => typeof entry !== "string")) throw new Error("evidence debe ser una lista de textos");
  const root = await resolveProject(project);
  const paths = harnessPaths(root);
  return withLock(paths.locks, "control", async () => {
    const { item } = await getWorkItem(root, id);
    const historyPath = join(paths.history, `${id}.json`);
    const history = (await exists(historyPath)) ? await readJson(historyPath) : {
      schema_version: "1.0.0", work_item_id: id, events: [], counters: { cycles: 0, escalations: 0 },
    };
    const duplicate = history.events.find((event) => event.run_id === runId && event.role === role && event.outcome === outcome);
    if (duplicate) {
      if (duplicate.agent_id !== agentId) throw new Error("HISTORY-DUPLICATE-IDENTITY-MISMATCH");
      if (duplicate.claim?.claim_id !== claimId) throw new Error("HISTORY-DUPLICATE-CLAIM-MISMATCH");
      if (duplicate.claim?.generation !== claimGeneration) throw new Error("HISTORY-DUPLICATE-GENERATION-MISMATCH");
      return { duplicate: true, event: duplicate, history };
    }
    const claimPath = join(paths.claims, `${id}.json`);
    if (!(await exists(claimPath))) throw new Error(`${id} no tiene claim activo`);
    const claim = await readJson(claimPath);
    if (claim.owner !== agentId || claim.role !== role) throw new Error(`El resultado no pertenece al claim activo de ${claim.owner}/${claim.role}`);
    if (claim.claim_id !== claimId) throw new Error("HISTORY-CLAIM-IDENTITY-MISMATCH");
    if (claim.generation !== claimGeneration) throw new Error("HISTORY-CLAIM-GENERATION-STALE");
    const expiresAt = Date.parse(claim.expires_at);
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) throw new Error("El claim expiro antes de registrar el resultado");
    const expectedCurrentStatus = new Set(["READY", "BLOCKED", "AWAITING_SECURITY_RETEST"]).has(claim.previous_status)
      ? "IN_PROGRESS" : claim.previous_status;
    if (item.status !== expectedCurrentStatus) throw new Error("HISTORY-CLAIM-PHASE-STALE");
    if (!legalRole(item, claim, role, history)) throw new Error(`${role} no puede reportar desde ${claim.previous_status}`);
    await mkdir(paths.history, { recursive: true });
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
      claim: { claim_id: claim.claim_id, generation: claim.generation, role: claim.role },
      cycle: Math.max(1, counters.cycles + (role === "auditor" && outcome === "FAIL" ? 0 : 1)),
      operation_type: operationType,
      ...(Number.isFinite(tokens) ? { tokens } : {}),
      ...(Number.isFinite(cost) ? { cost } : {}),
      recorded_at: new Date().toISOString(),
    };
    const next = { ...history, counters, events: [...history.events, event] };
    const workflow = workflowSummary(item, next, to);
    await writeJsonAtomic(historyPath, next);
    await updateWorkItem(root, id, { status: to, workflow });
    await generateCurrent(root);
    return { duplicate: false, event, history: next, workflow };
  });
}

export async function readHistory(project = ".", id) {
  const root = await resolveProject(project);
  const path = join(harnessPaths(root).history, `${id}.json`);
  return (await exists(path)) ? readJson(path) : null;
}
