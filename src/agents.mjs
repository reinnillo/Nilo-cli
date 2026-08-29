import { mkdir, readdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { assertString, readJson, writeJsonAtomic } from "./json.mjs";
import { exists, harnessPaths, resolveProject } from "./paths.mjs";
import { discoverKnowledge } from "./knowledge.mjs";
import { getWorkItem, listWorkItems } from "./work-items.mjs";
import { listClaims } from "./claims.mjs";

export const AGENT_ROLES = Object.freeze([
  "orchestrator", "planner", "product-designer", "developer", "frontend-developer",
  "auditor", "debugger", "security-adversary", "skill-curator", "plan-maintainer", "harness-maintainer",
]);

const DELEGATE_ROLES = new Set(AGENT_ROLES.filter((role) => role !== "orchestrator"));
const PROVIDERS = new Set(["claude", "codex", "generic"]);

function agentPaths(root) {
  const runtime = harnessPaths(root).runtime;
  return {
    sessions: join(runtime, "agents", "sessions"),
    delegations: join(runtime, "agents", "delegations"),
  };
}

async function readDirectory(path) {
  if (!(await exists(path))) return [];
  const values = [];
  for (const name of (await readdir(path)).filter((entry) => entry.endsWith(".json")).sort()) {
    values.push(await readJson(join(path, name)));
  }
  return values;
}

export async function startAgentSession({ project = ".", provider = "generic", sessionId = randomUUID(), supportsSubagents = false } = {}) {
  if (!PROVIDERS.has(provider)) throw new Error("provider debe ser claude, codex o generic");
  assertString(sessionId, "session-id");
  const root = await resolveProject(project);
  const discovery = await discoverKnowledge(root);
  const items = await listWorkItems(root);
  const active = items.find((item) => ["IN_PROGRESS", "AWAITING_AUDIT", "AWAITING_SECURITY_RETEST", "AWAITING_ORCHESTRATOR", "BLOCKED"].includes(item.status))
    ?? items.find((item) => item.status === "READY") ?? null;
  const claims = await listClaims(root);
  const session = {
    schema_version: "1.0.0",
    session_id: sessionId,
    provider,
    default_role: "orchestrator",
    status: "READY",
    project: root,
    knowledge_mode: discovery.config.mode,
    work_item_id: active?.id ?? null,
    work_item_status: active?.status ?? null,
    risk: active?.risk ?? null,
    conflicts: claims.length,
    supports_subagents: Boolean(supportsSubagents),
    fallback: "DELEGATION-BLOCKED",
    started_at: new Date().toISOString(),
  };
  const paths = agentPaths(root);
  await mkdir(paths.sessions, { recursive: true });
  const destination = join(paths.sessions, `${sessionId}.json`);
  if (await exists(destination)) throw new Error(`La sesión ya existe: ${sessionId}`);
  await writeJsonAtomic(destination, session);
  return {
    ...session,
    acknowledgement: `HARNESS-READY project=${root} mode=${session.knowledge_mode} role=orchestrator unit=${session.work_item_id ?? "none"} status=${session.work_item_status ?? "READY"} risk=${session.risk ?? "none"} conflicts=${session.conflicts}`,
  };
}

export async function listAgentSessions(project = ".") {
  const root = await resolveProject(project);
  return readDirectory(agentPaths(root).sessions);
}

export async function createDelegation({ project = ".", sessionId, id, role, agentId, mode = "background", objective = "" } = {}) {
  assertString(sessionId, "session-id");
  assertString(id, "id");
  assertString(role, "role");
  assertString(agentId, "agent-id");
  assertString(objective, "objective", { min: 12 });
  if (!DELEGATE_ROLES.has(role)) throw new Error(`Rol no delegable: ${role}`);
  if (!new Set(["background", "sequential"]).has(mode)) throw new Error("mode debe ser background o sequential");
  const root = await resolveProject(project);
  const paths = agentPaths(root);
  const sessionPath = join(paths.sessions, `${sessionId}.json`);
  if (!(await exists(sessionPath))) throw new Error(`Sesión inexistente: ${sessionId}`);
  const session = await readJson(sessionPath);
  if (session.default_role !== "orchestrator") throw new Error("Sólo orchestrator puede delegar");
  if (mode === "background" && !session.supports_subagents) {
    throw new Error(`DELEGATION-BLOCKED provider=${session.provider} capability=subagents`);
  }
  await getWorkItem(root, id);
  const delegation = {
    schema_version: "1.0.0",
    delegation_id: randomUUID(),
    session_id: sessionId,
    work_item_id: id,
    from_role: "orchestrator",
    to_role: role,
    agent_id: agentId,
    mode,
    objective,
    status: "DISPATCHED",
    dispatched_at: new Date().toISOString(),
  };
  await mkdir(paths.delegations, { recursive: true });
  await writeJsonAtomic(join(paths.delegations, `${delegation.delegation_id}.json`), delegation);
  return delegation;
}

export async function completeDelegation({ project = ".", delegationId, outcome, evidence = [] } = {}) {
  assertString(delegationId, "delegation-id");
  if (!new Set(["COMPLETED", "BLOCKED", "FAILED"]).has(outcome)) throw new Error("outcome debe ser COMPLETED, BLOCKED o FAILED");
  if (!Array.isArray(evidence) || evidence.some((entry) => typeof entry !== "string")) throw new Error("evidence debe ser una lista");
  const root = await resolveProject(project);
  const path = join(agentPaths(root).delegations, `${delegationId}.json`);
  if (!(await exists(path))) throw new Error(`Delegación inexistente: ${delegationId}`);
  const current = await readJson(path);
  if (current.status !== "DISPATCHED") throw new Error("La delegación ya fue completada");
  const next = { ...current, status: outcome, evidence, completed_at: new Date().toISOString() };
  await writeJsonAtomic(path, next);
  return next;
}

export async function listDelegations(project = ".") {
  const root = await resolveProject(project);
  return readDirectory(agentPaths(root).delegations);
}

export async function agentRuntimeDoctor(project = ".") {
  const root = await resolveProject(project);
  const sessions = await listAgentSessions(root);
  const delegations = await listDelegations(root);
  const sessionIds = new Set(sessions.map((item) => item.session_id));
  const errors = [];
  for (const session of sessions) {
    if (session.default_role !== "orchestrator") errors.push(`${session.session_id}: default_role no es orchestrator`);
  }
  for (const delegation of delegations) {
    if (!sessionIds.has(delegation.session_id)) errors.push(`${delegation.delegation_id}: sesión inexistente`);
    if (!DELEGATE_ROLES.has(delegation.to_role)) errors.push(`${delegation.delegation_id}: rol desconocido`);
  }
  return { ok: errors.length === 0, errors, sessions: sessions.length, delegations: delegations.length };
}
