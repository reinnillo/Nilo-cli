import { mkdir, readFile, readdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { assertString, canonicalJson, readJson, writeJsonAtomic } from "./json.mjs";
import { exists, harnessPaths, resolveProject } from "./paths.mjs";
import { discoverKnowledge } from "./knowledge.mjs";
import { getWorkItem, listWorkItems } from "./work-items.mjs";
import { listClaims } from "./claims.mjs";
import { readHarnessConfig } from "./install.mjs";
import { executionDoctor } from "./execution.mjs";
import { connectorDoctor } from "./connectors.mjs";
import { assertProviderId, DELEGATE_ROLE_IDS, PROVIDER_IDS, RETIRED_ROLE_IDS, ROLE_IDS, roleCatalogDocument, roleContractBlock, roleModelMatrix, providerRoleProfile } from "./roles.mjs";
import { resolveSkillDecision } from "./capabilities.mjs";

export const AGENT_ROLES = ROLE_IDS;

const DELEGATE_ROLES = new Set(DELEGATE_ROLE_IDS);
// El historial es inmutable: hay delegaciones ya escritas con roles retirados y
// leerlas como "rol desconocido" convertiría evidencia válida en un error.
const HISTORICAL_ROLES = new Set([...DELEGATE_ROLE_IDS, ...RETIRED_ROLE_IDS]);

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

export async function startAgentSession({ project = ".", provider = "generic", sessionId = randomUUID(), supportsSubagents = false, workItemId } = {}) {
  assertProviderId(provider);
  assertString(sessionId, "session-id");
  const root = await resolveProject(project);
  const discovery = await discoverKnowledge(root);
  const items = await listWorkItems(root);
  const candidates = items.filter((item) => ["IN_PROGRESS", "AWAITING_AUDIT", "AWAITING_SECURITY_RETEST", "AWAITING_ORCHESTRATOR", "READY", "BLOCKED"].includes(item.status));
  const active = workItemId ? (await getWorkItem(root, workItemId)).item : candidates.length === 1 ? candidates[0] : null;
  if (active && !candidates.some((item) => item.id === active.id)) throw new Error("La unit seleccionada no está abierta");
  const claims = await listClaims(root);
  const config = await readHarnessConfig(root);
  const execution = await executionDoctor(root);
  const connectors = await connectorDoctor(root);
  const roles = await roleMatrixDoctor(root);
  const enforcementReady = config.execution?.mode === "approval-required"
    && config.execution?.network?.unenforced === "record-only" && execution.ok && connectors.ok && roles.ok;
  const session = {
    schema_version: "1.0.0",
    session_id: sessionId,
    provider,
    role_profile: providerRoleProfile(provider, "orchestrator"),
    unit_selection: workItemId ? "explicit" : candidates.length === 1 ? "sole-open-unit" : "unbound",
    available_units: active ? [] : candidates.map((item) => item.id),
    default_role: "orchestrator",
    status: enforcementReady ? "READY" : "READ_ONLY",
    project: root,
    knowledge_mode: discovery.config.mode,
    work_item_id: active?.id ?? null,
    work_item_status: active?.status ?? null,
    risk: active?.risk ?? null,
    conflicts: claims.length,
    supports_subagents: Boolean(supportsSubagents),
    fallback: "DELEGATION-BLOCKED",
    execution_enforcement: enforcementReady ? "APPROVAL-REQUIRED-RECEIPT-RECORDED" : "UNAVAILABLE",
    connector_inventory: connectors.entries,
    role_matrix: roles.ok ? "COMPLETE" : "INVALID",
    role_count: roles.roles,
    started_at: new Date().toISOString(),
  };
  const paths = agentPaths(root);
  await mkdir(paths.sessions, { recursive: true });
  const destination = join(paths.sessions, `${sessionId}.json`);
  if (await exists(destination)) throw new Error(`La sesión ya existe: ${sessionId}`);
  await writeJsonAtomic(destination, session);
  return {
    ...session,
    acknowledgement: `HARNESS-READY project=${root} mode=${session.knowledge_mode} role=orchestrator unit=${session.work_item_id ?? "none"} status=${session.work_item_status ?? "READY"} risk=${session.risk ?? "none"} conflicts=${session.conflicts} runtime=${session.status}`,
  };
}

export async function listAgentSessions(project = ".") {
  const root = await resolveProject(project);
  return readDirectory(agentPaths(root).sessions);
}

/**
 * El perfil del rol declara modelo y nivel de razonamiento. `model` es opcional
 * porque el caso normal es que el orchestrator no lo repita; si lo pasa, no
 * puede contradecir el perfil. Un proveedor sin mapeo no tiene modelo declarado
 * contra el que comprobar, así que tampoco puede aceptarse uno arbitrario: se
 * rechaza igual, con el motivo explícito, en vez de registrar un modelo que el
 * perfil no respalda.
 */
function assertDelegationModel(profile, requested) {
  if (requested === undefined || requested === null || requested === "") return profile.model;
  assertString(requested, "model");
  if (profile.model === null) {
    throw new Error(`DELEGATION-MODEL-MISMATCH provider=${profile.provider} role=${profile.role} requested=${requested} profile=none reason=no-provider-mapping`);
  }
  if (requested !== profile.model) {
    throw new Error(`DELEGATION-MODEL-MISMATCH provider=${profile.provider} role=${profile.role} requested=${requested} profile=${profile.model}`);
  }
  return profile.model;
}

export async function createDelegation({ project = ".", sessionId, id, role, agentId, mode = "background", objective = "", skillDecision, permissions = [], model } = {}) {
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
  const { item } = await getWorkItem(root, id);
  if (session.work_item_id && session.work_item_id !== id) throw new Error("Delegación fuera de la unit de sesión");
  const roleProfile = providerRoleProfile(session.provider, role);
  const resolvedModel = assertDelegationModel(roleProfile, model);
  // Role/skill metadata never grants OS permissions; the execution broker applies the effective envelope.
  const skill = await resolveSkillDecision({ project: root, decision: skillDecision, provider: session.provider, permissions });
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
    read_set: item.read_set,
    write_set: item.write_set,
    permissions: [...new Set(permissions)].sort(),
    skill_decision: skill,
    role_profile: roleProfile,
    model: resolvedModel,
    thinking: roleProfile.thinking,
    status: skill.mode === "request" ? "BLOCKED" : "DISPATCHED",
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

export async function listRoles(project = ".") {
  const root = await resolveProject(project);
  return readJson(join(root, ".harness", "roles", "catalog.json"));
}

function compareIds(actual, expected, label, errors) {
  const left = [...actual].sort(); const right = [...expected].sort();
  if (canonicalJson(left) !== canonicalJson(right)) errors.push(`${label}: esperado=${right.join(",")} actual=${left.join(",")}`);
}

export async function roleMatrixDoctor(project = ".", { profileFor = providerRoleProfile } = {}) {
  const root = await resolveProject(project);
  const errors = [];
  const catalogPath = join(root, ".harness", "roles", "catalog.json");
  const ownershipPath = join(root, ".harness", "ownership.json");
  let catalog = null;
  try { catalog = await readJson(catalogPath); } catch (error) { errors.push(`role catalog: ${error.message}`); }
  if (catalog) {
    compareIds(Object.keys(catalog.roles ?? {}), ROLE_IDS, "role catalog ids", errors);
    if (catalog.default_role !== "orchestrator") errors.push("role catalog default_role debe ser orchestrator");
    if (canonicalJson(catalog) !== canonicalJson(roleCatalogDocument())) errors.push("role catalog difiere del runtime instalado");
  }
  try {
    const ownership = await readJson(ownershipPath);
    compareIds(Object.keys(ownership.roles ?? {}), ROLE_IDS, "ownership ids", errors);
  } catch (error) { errors.push(`ownership: ${error.message}`); }

  const promptRoot = join(root, ".harness", "prompts");
  const promptFiles = (await readdir(promptRoot).catch(() => [])).filter((name) => name.endsWith(".md"));
  compareIds(promptFiles.map((name) => name.slice(0, -3)), ROLE_IDS, "prompt ids", errors);
  // Que el archivo exista no prueba que diga lo que el catálogo exige. Sin esta
  // comprobación, el contrato y las prohibiciones del rol vivían sólo en el JSON
  // y el prompt que el agente sí lee podía no mencionarlos.
  for (const role of ROLE_IDS) {
    const content = await readFile(join(promptRoot, `${role}.md`), "utf8").catch(() => "");
    if (!content.includes(roleContractBlock(role))) errors.push(`prompt ${role}: no declara el contrato del catálogo`);
  }
  for (const provider of PROVIDER_IDS) {
    const profileRoot = join(root, ".harness", "profiles", provider);
    const files = (await readdir(profileRoot).catch(() => [])).filter((name) => name.endsWith(".md"));
    compareIds(files.map((name) => name.slice(0, -3)), ROLE_IDS, `${provider} profile ids`, errors);
    for (const role of ROLE_IDS) {
      const path = join(profileRoot, `${role}.md`);
      const content = await readFile(path, "utf8").catch(() => "");
      if (!content.includes(`.harness/prompts/${role}.md`)) errors.push(`${provider}/${role}: no referencia su prompt canónico`);
    }
  }
  // Un profile que existe y referencia su prompt seguía sin decir con qué
  // modelo se lanza el subagente. La matriz se informa siempre y un rol sin
  // modelo declarado para un proveedor con mapeo es un error, no un aviso.
  const models = roleModelMatrix(profileFor);
  errors.push(...models.errors);
  return { ok: errors.length === 0, roles: ROLE_IDS.length, prompts: promptFiles.length,
    profiles: PROVIDER_IDS.length * ROLE_IDS.length, providers: PROVIDER_IDS,
    reasoning_tiers: models.tiers, model_matrix: models.roles, errors };
}

export async function agentRuntimeDoctor(project = ".") {
  const root = await resolveProject(project);
  const sessions = await listAgentSessions(root);
  const delegations = await listDelegations(root);
  const sessionIds = new Set(sessions.map((item) => item.session_id));
  const errors = [];
  const matrix = await roleMatrixDoctor(root);
  errors.push(...matrix.errors.map((error) => `roles: ${error}`));
  for (const session of sessions) {
    if (session.default_role !== "orchestrator") errors.push(`${session.session_id}: default_role no es orchestrator`);
  }
  for (const delegation of delegations) {
    if (!sessionIds.has(delegation.session_id)) errors.push(`${delegation.delegation_id}: sesión inexistente`);
    if (!HISTORICAL_ROLES.has(delegation.to_role)) errors.push(`${delegation.delegation_id}: rol desconocido`);
  }
  return { ok: errors.length === 0, errors, sessions: sessions.length, delegations: delegations.length, role_matrix: matrix };
}
