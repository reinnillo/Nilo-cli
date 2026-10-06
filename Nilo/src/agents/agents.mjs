import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { assertString, canonicalJson, readJson, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { discoverKnowledge } from "#knowledge/knowledge";
import { getWorkItem, listWorkItems } from "#work/work-items";
import { resolveExecutionRoute } from "#work/execution-profile";
import { buildPlanningProjection } from "#work/planning-projection";
import { listClaims } from "#work/claims";
import { blockOf, readBlock } from "#work/blocks";
import { blockAuditState, blockAwaitsDiagnosis } from "#execution/block-audit";
import { isOpenStatus } from "#work/unit-states";
import { delegationCovers } from "#agents/delegation-scope";
import { readHarnessConfig } from "#install/install";
import { executionDoctor } from "#execution/execution";
import { gitIdentityBlockers } from "#install/git-identity";
import { connectorDoctor } from "#agents/connectors";
import { assertProviderId, BRIEF_ROLES, DELEGATE_ROLE_IDS, PROVIDER_IDS, RETIRED_ROLE_IDS, ROLE_IDS, retiredRoleError, GENERATED_PROFILE_MARKER, roleCatalogDocument, roleContractBlock, ownerDecisionBlock, roleModelMatrix, providerRoleProfile, SUBAGENT_MARKER } from "#agents/roles";
import { resolveSkillDecision } from "#agents/capabilities";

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

/**
 * La capacidad era una auto-declaración que fallaba cerrada: sin
 * `--supports-subagents` la sesión quedaba en `false`, y un agente prudente no
 * la pasaba aunque tuviera `Agent`. Un proveedor con lanzador en
 * `delegationLaunchContract` la tiene por defecto; `--without-subagents` es la
 * declaración honesta de un runtime que no la expone.
 */
export function providerSupportsSubagents(provider, { supportsSubagents, withoutSubagents } = {}) {
  if (supportsSubagents && withoutSubagents) throw new Error("session no puede mezclar supports-subagents y without-subagents");
  if (withoutSubagents) return false;
  if (supportsSubagents) return true;
  return delegationLaunchContract({ provider }).launcher !== null;
}

export async function startAgentSession({ project = ".", provider = "generic", sessionId = randomUUID(), supportsSubagents, withoutSubagents, workItemId, planningContext } = {}) {
  assertProviderId(provider);
  assertString(sessionId, "session-id");
  const subagents = providerSupportsSubagents(provider, { supportsSubagents, withoutSubagents });
  const root = await resolveProject(project);
  const discovery = await discoverKnowledge(root);
  const items = await listWorkItems(root);
  const candidates = items.filter((item) => isOpenStatus(item.status));
  if (planningContext !== undefined) assertString(planningContext, "planning-context");
  if (workItemId !== undefined && planningContext !== undefined) throw new Error("session no puede mezclar work-item-id y planning-context");
  const active = workItemId ? (await getWorkItem(root, workItemId)).item : planningContext !== undefined ? null : candidates.length === 1 ? candidates[0] : null;
  if (active && !candidates.some((item) => item.id === active.id)) throw new Error("La unit seleccionada no está abierta");
  // La sesión trabaja una initiative (#79): la de su unit o su contexto de planificación.
  const initiativeId = active ? (await getWorkItem(root, active.id)).initiative_id : planningContext ?? null;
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
    ...(planningContext === undefined ? {} : { planning_context: planningContext }),
    initiative_id: initiativeId,
    work_item_status: active?.status ?? null,
    risk: active?.risk ?? null,
    conflicts: claims.length,
    supports_subagents: subagents,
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
    // Lo que va a bloquear un commit o un push se dice al abrir la sesión, no al chocar.
    blockers: [...providerBlockers(provider, sessionTarget(session.work_item_id, planningContext)), ...await gitIdentityBlockers(root)],
    acknowledgement: `HARNESS-READY project=${root} mode=${session.knowledge_mode} role=orchestrator unit=${session.work_item_id ?? "none"} status=${session.work_item_status ?? "READY"} risk=${session.risk ?? "none"} conflicts=${session.conflicts} runtime=${session.status}`,
  };
}

/** Los flags con los que se reabre la misma sesión: su unit o su contexto de planificación. */
function sessionTarget(unit, planningContext) {
  return unit ? `--work-item-id ${unit}` : planningContext !== undefined ? `--planning-context ${planningContext}` : "";
}

/**
 * `--provider` nombra la familia del runtime, no la superficie: `claude` vale
 * para Claude Code, la app de escritorio o el IDE. Un id sin perfil se acepta
 * a propósito (runtimes genéricos), pero deja la sesión sin lanzador ni
 * modelos, y hasta #61 nada lo decía: un agente en Claude Code escribía
 * `claude-code` y lo descubría al delegar. No se adivina el id por el nombre;
 * se dice cuáles existen.
 */
function providerBlockers(provider, target) {
  if (PROVIDER_IDS.includes(provider) || provider === "generic") return [];
  return [{ code: "PROVIDER-WITHOUT-PROFILE",
    detail: `provider=${provider} no tiene perfil en Nilo: esta sesión no crea subagentes y los roles no tienen modelo. `
      + `--provider nombra la familia del runtime, no la superficie: ${PROVIDER_IDS.join(" y ")} valen en cualquier terminal, app o IDE `
      + "de su familia. Si tu runtime es uno de ellos, reabre la sesión con ese id; si no, declara --provider generic.",
    command: `nilo session:start --provider ${PROVIDER_IDS.join("|")} ${target}`.trim() }];
}

/**
 * La initiative que trabaja una sesión (#79): la que guardó al abrirse, o, en una
 * sesión anterior a 7.1.0, la de su unit o su contexto de planificación. Una
 * sesión sin unit ni contexto no trabaja ninguna en concreto.
 */
export async function sessionInitiative(root, session) {
  if (!session) return null;
  if (session.initiative_id !== undefined) return session.initiative_id;
  if (session.work_item_id) return (await getWorkItem(root, session.work_item_id).catch(() => null))?.initiative_id ?? null;
  return session.planning_context ?? null;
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

/**
 * `delegation:add` no puede invocar herramientas del proveedor por sí mismo,
 * pero sí puede entregar un contrato ejecutable al orchestrator. Antes sólo
 * registrábamos el perfil: el agente podía crear un subagente sin override y
 * el proveedor heredaba el modelo del padre. Este objeto es la única fuente
 * para construir la llamada de lanzamiento; nunca se debe sustituir por el
 * default de la sesión.
 */
export function delegationLaunchContract(profile, { nativeProfile = false, routing = null } = {}) {
  const common = {
    required_model: profile.model,
    required_thinking: profile.thinking,
    default_model_forbidden: true,
    on_unavailable: "DELEGATION-MODEL-PROFILE-BLOCKED",
    // Por qué esta unit se lanzó en este tier: la señal que la llevó a
    // rutina o a control, no sólo el resultado.
    ...(routing ? { routing } : {}),
  };
  if (profile.provider === "claude") {
    return {
      ...common,
      thinking_policy: nativeProfile ? "required" : "advisory",
      launcher: "Agent",
      arguments: nativeProfile ? { subagent_type: `nilo-${profile.role}` } : { subagent_type: "general-purpose", model: profile.model },
      native_profile: nativeProfile ? `nilo-${profile.role}` : null,
      instruction: nativeProfile
        ? "Lanza el subagente Nilo nombrado. Su frontmatter fija model y effort; no lo reemplaces por general-purpose ni por un override heredado."
        : "Lanza Agent con el argumento model exacto; no omitas model ni dependas del modelo heredado. required_thinking es advisory en Agent genérico: aplícalo sólo si el runtime lo expone y no bloquees la delegación por esa capacidad. Bloquea si no puede aplicar el modelo requerido.",
    };
  }
  if (profile.provider === "codex") {
    return {
      ...common,
      thinking_policy: "required",
      launcher: "spawn_agent",
      arguments: { model: profile.model, reasoning_effort: profile.thinking },
      instruction: "Lanza spawn_agent con model y reasoning_effort exactos; no omitas ninguno ni dependas de los valores heredados.",
    };
  }
  return {
    ...common,
    launcher: null,
    arguments: {},
    instruction: "No hay adaptador de lanzamiento para este proveedor; no crees el subagente con valores heredados.",
  };
}

function claudeProfilePath(root, role) {
  return join(root, ".claude", "agents", `nilo-${role}.md`);
}

/** Los perfiles de proveedor son opt-in: nunca los crean init, upgrade ni una sesión. */
export async function syncClaudeSubagentProfiles({ project = ".", target } = {}) {
  const root = await resolveProject(project);
  const directory = target ? resolve(target) : join(root, ".claude", "agents");
  const profiles = [];
  for (const role of DELEGATE_ROLE_IDS) {
    const profile = providerRoleProfile("claude", role);
    const prompt = await readFile(join(root, ".Nilo", "prompts", `${role}.md`), "utf8");
    const content = [
      "---", `name: nilo-${role}`, `description: Rol Nilo ${role}; úsalo sólo para trabajo delegado de este rol.`,
      `model: ${profile.model}`, `effort: ${profile.thinking}`, "---", "",
      GENERATED_PROFILE_MARKER, "", prompt.trimEnd(), "",
    ].join("\n");
    profiles.push({ role, model: profile.model, effort: profile.thinking, path: join(directory, `nilo-${role}.md`), content });
  }
  for (const entry of profiles) {
    if (await exists(entry.path) && (await readFile(entry.path, "utf8")) !== entry.content) {
      throw new Error(`NILO-SUBAGENT-PROFILE-CONFLICT path=${entry.path}`);
    }
  }
  await mkdir(directory, { recursive: true });
  await Promise.all(profiles.map((entry) => writeFile(entry.path, entry.content, "utf8")));
  return { provider: "claude", directory, profiles: profiles.map(({ role, model, effort, path }) => ({ role, model, effort, path })), policy: "explicit-sync-only" };
}

export async function createDelegation({ project = ".", sessionId, id, planningContext, block: blockRef, role, agentId, mode = "background", objective = "", skillDecision, permissions = [], model } = {}) {
  assertString(sessionId, "session-id");
  const targets = [id, planningContext, blockRef].filter((value) => value !== undefined);
  if (!targets.length) throw new Error("delegation requiere id, planning-context o block");
  if (targets.length > 1) throw new Error("delegation no puede mezclar id, planning-context y block");
  if (id !== undefined) assertString(id, "id");
  if (planningContext !== undefined) assertString(planningContext, "planning-context");
  assertString(role, "role");
  assertString(agentId, "agent-id");
  assertString(objective, "objective", { min: 12 });
  if (!DELEGATE_ROLES.has(role)) throw retiredRoleError(role) ?? new Error(`Rol no delegable: ${role}`);
  if (!new Set(["background", "sequential"]).has(mode)) throw new Error("mode debe ser background o sequential");
  const root = await resolveProject(project);
  const paths = agentPaths(root);
  const sessionPath = join(paths.sessions, `${sessionId}.json`);
  if (!(await exists(sessionPath))) throw new Error(`Sesión inexistente: ${sessionId}`);
  const session = await readJson(sessionPath);
  if (session.default_role !== "orchestrator") throw new Error("Sólo orchestrator puede delegar");
  if (mode === "background" && !session.supports_subagents) throw delegationBlocked(session, { id, planningContext });
  if (planningContext !== undefined && role !== "planner") throw new Error("planning-context sólo se delega a planner");
  const block = blockRef === undefined ? null : await blockDelegationTarget(root, blockRef, role);
  const item = id !== undefined ? (await getWorkItem(root, id)).item : block?.representative ?? null;
  // El auditor de código juzga el bloque entero (U1, 9.0.0): un subagente con la
  // unit sola no podría reclamarla (CLAIM-AUDIT-BY-BLOCK).
  if (id !== undefined && role === "auditor" && item.kind === "code") {
    const own = await blockOf(root, id);
    throw new Error(`DELEGATION-AUDIT-BY-BLOCK: ${id} es de código y se audita con su bloque; `
      + (own ? `delega el bloque: nilo delegation:add --session-id ${sessionId} --block ${own.ref} --role auditor ...` : `ubícala antes con nilo work:place --id ${id}`));
  }
  // La initiative de la sesión acota qué unit se delega (#79): el propietario
  // pide una initiative, no una unit, y atar la sesión a una sola obligaba a abrir
  // otra por cada unit. Planificar no es trabajo sobre otra unit: la unit destino
  // de un follow-up la crea el planner (#67).
  const scope = await sessionInitiative(root, session);
  if ((id !== undefined || block) && scope) {
    const unitInitiative = block ? block.initiative_id : (await getWorkItem(root, id)).initiative_id;
    if (unitInitiative !== scope) {
      const target = block ? block.ref : id;
      throw new Error(`DELEGATION-OUTSIDE-SESSION: ${target} es de ${unitInitiative} y la sesión ${sessionId} trabaja ${scope}; `
        + `para delegarla, abre una sesión para esa initiative: nilo session:start --provider ${session.provider} --work-item-id ${block ? block.units[0] : id}`);
    }
  }
  // El perfil se resuelve contra la unit, no sólo contra el rol: lo que la
  // unit entrega y el riesgo que declara cambian qué hace falta para hacerla.
  const executionRoute = item ? resolveExecutionRoute(item) : null;
  const roleProfile = providerRoleProfile(session.provider, role,
    { deliverable: item?.deliverable ?? null, risk: item?.risk ?? null, route: executionRoute?.route ?? null });
  // La decisión queda escrita con sus señales: el orchestrator no necesita
  // reconstruir por qué esta unit era rutina o era control.
  const routing = executionRoute ? {
    route: executionRoute.route, source: executionRoute.source, reasons: executionRoute.reasons,
    reasoning_tier: roleProfile.reasoning_tier,
    ...(roleProfile.tier_escalation ? { tier_escalation: roleProfile.tier_escalation } : {}),
  } : null;
  const resolvedModel = assertDelegationModel(roleProfile, model);
  const nativeProfile = session.provider === "claude" && await exists(claudeProfilePath(root, role));
  // Role/skill metadata never grants OS permissions; the execution broker applies the effective envelope.
  const skill = await resolveSkillDecision({ project: root, decision: skillDecision, provider: session.provider, permissions });
  // El subagente pide su propio contexto: el orchestrator no le copia el suyo.
  const briefCommand = id !== undefined && BRIEF_ROLES.includes(role) ? `nilo brief --role ${role} --id ${id}` : null;
  const delegationId = randomUUID();
  const launchPrompt = subagentLaunchPrompt({ role, id, planningContext, block, briefCommand, objective, agentId, delegationId, item });
  const delegation = {
    schema_version: "1.0.0",
    delegation_id: delegationId,
    session_id: sessionId,
    work_item_id: id ?? null,
    // Un bloque se delega entero al auditor que lo audita (8.1.0): cubre cada unit que nombra.
    ...(block ? { block: block.ref, work_item_ids: block.units } : {}),
    ...(planningContext === undefined ? {} : { planning_context: planningContext }),
    from_role: "orchestrator",
    to_role: role,
    agent_id: agentId,
    mode,
    objective,
    read_set: block ? block.read_set : item?.read_set ?? [],
    write_set: block ? block.write_set : item?.write_set ?? [],
    permissions: [...new Set(permissions)].sort(),
    skill_decision: skill,
    role_profile: roleProfile,
    model: resolvedModel,
    thinking: roleProfile.thinking,
    launch_prompt: launchPrompt,
    launch_contract: { ...delegationLaunchContract({ ...roleProfile, model: resolvedModel }, { nativeProfile, routing }), prompt: launchPrompt },
    ...(planningContext === undefined ? {} : { planning_projection: await buildPlanningProjection(root, planningContext) }),
    status: skill.mode === "request" ? "BLOCKED" : "DISPATCHED",
    dispatched_at: new Date().toISOString(),
  };
  await mkdir(paths.delegations, { recursive: true });
  await writeJsonAtomic(join(paths.delegations, `${delegation.delegation_id}.json`), delegation);
  return briefCommand ? { ...delegation, brief_command: briefCommand } : delegation;
}

/**
 * Lo que se delega de un bloque (8.1.0, #84): sus units de código
 * sin cerrar, la unión de lo que leen y escriben, y la unit que decide el
 * perfil del auditor (la de ruta `control` si la hay: el bloque se juzga con el
 * tier que pide su unit más exigente).
 */
async function blockDelegationTarget(root, ref, role) {
  if (!["auditor", "debugger"].includes(role)) {
    throw new Error(`DELEGATION-BLOCK-ROLE: un bloque se delega a su auditor o, si la suite falló, a su debugger; ${role} se delega unit a unit (--id UNIT)`);
  }
  const state = await blockAuditState(root, ref);
  const awaitsDiagnosis = state.ready === "debug";
  if (role === "debugger" && !awaitsDiagnosis) {
    throw new Error(`DELEGATION-BLOCK-ROLE: el debugger se delega sobre ${ref} sólo cuando su suite falló y espera diagnóstico`);
  }
  if (role === "auditor" && awaitsDiagnosis) throw blockAwaitsDiagnosis(ref);
  const block = await readBlock(root, ref);
  // Lo que se delega es lo que juzga la auditoría del bloque: sus units de código sin cerrar (U1, 9.0.0).
  const items = [];
  for (const { unit } of state.units) items.push((await getWorkItem(root, unit)).item);
  if (!items.length) throw new Error(`BLOCK-CLAIM-EMPTY: ${block.ref} no tiene units de código sin cerrar`);
  const union = (field) => [...new Set(items.flatMap((item) => item[field] ?? []))].sort();
  return { ...block, units: items.map((item) => item.id), read_set: union("read_set"), write_set: union("write_set"),
    representative: items.find((item) => resolveExecutionRoute(item)?.route === "control") ?? items[0] };
}

/**
 * El bloqueo sin salida se leía como una decisión del propietario. Con un
 * proveedor que sí tiene lanzador, lo más probable es que la sesión se abriera
 * mal: el error dice cómo reabrirla. Sin lanzador no hay nada que reabrir.
 */
function delegationBlocked(session, { id, planningContext }) {
  const prefix = `DELEGATION-BLOCKED provider=${session.provider} capability=subagents`;
  const launcher = delegationLaunchContract({ provider: session.provider }).launcher;
  const target = sessionTarget(session.work_item_id ?? id, session.planning_context ?? planningContext);
  const reopen = (provider) => `\`${`nilo session:start --provider ${provider} ${target}`.trim()}\``;
  // `generic` es la declaración honesta de un runtime sin lanzador; un id sin
  // perfil puede ser la superficie de una familia que sí lo tiene (#61).
  const runtime = session.provider === "generic" ? "; hace falta un runtime que los cree"
    : `. Si tu runtime es de la familia ${PROVIDER_IDS.join(" o ")}, en cualquier superficie, abre otra sesión con `
      + `${reopen(PROVIDER_IDS.join("|"))} y delega desde ella; si no, hace falta un runtime que los cree`;
  const message = launcher
    ? `${prefix}: esta sesión se abrió sin subagentes y ${session.provider} los crea con ${launcher}. Si tu runtime expone ${launcher}, la declaración está mal: abre otra sesión con ${reopen(session.provider)} y delega desde ella. No es una decisión del propietario.`
    : `${prefix}: ${session.provider} no tiene lanzador de subagentes${runtime}. Informa el bloqueo en una línea: no es una decisión del propietario.`;
  return Object.assign(new Error(message), { code: "DELEGATION-BLOCKED" });
}

/**
 * La instrucción exacta con la que el orchestrator crea el subagente. Con el
 * lanzamiento por defecto (sin perfiles nativos) el subagente sólo recibía el
 * objetivo y el brief: no sabía qué prompt leer ni que no es el orchestrator, y
 * el adaptador que carga le decía que lo era. Empieza con la marca que el
 * adaptador le manda obedecer.
 *
 * En una unit, lo primero es su claim (#61): lo reclama el subagente con su
 * agent_id, porque el claim_id es la credencial de quien trabaja y un segundo
 * claim del mismo rol choca. Aquí están todos los valores que lo forman, así
 * que el prompt lo da entero junto con la identidad con la que registra.
 */
function subagentLaunchPrompt({ role, id, planningContext, block = null, briefCommand, objective, agentId, delegationId, item }) {
  const opening = `${SUBAGENT_MARKER.replace("<rol>", role)} ${id ?? (block ? `del bloque ${block.ref}` : `del planning-context ${planningContext}`)}.`;
  const authorization = role === "security-adversary" && item?.security?.mode === "active" ? " --security-authorization PATH" : "";
  const register = `Registra con \`--agent-id ${agentId} --delegation-id ${delegationId}\` y el claim_id que devuelva.`;
  const claim = block
    ? ` Antes de nada reclama el bloque tú: \`nilo claim --block ${block.ref} --owner ${agentId} --role ${role}\`. ${register}`
    : id === undefined ? ""
      : ` Antes de nada reclama la unit tú: \`nilo claim --id ${id} --owner ${agentId} --role ${role}${authorization}\`. ${register}`;
  const context = block
    ? ` Contexto: ${block.units.map((unit) => `\`nilo brief --role ${role} --id ${unit}\``).join(", ")}.`
    : briefCommand ? ` Contexto: \`${briefCommand}\`.` : "";
  return `${opening} Prompt: \`.Nilo/prompts/${role}.md\`.${claim}${context} Objetivo: ${objective.trim().replace(/\.?$/, ".")} No ejecutes session:start ni delegues.`;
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

/**
 * Cierra las delegaciones que una unit dejó abiertas.
 *
 * Nada las completaba: tras `DONE` seguían DISPATCHED para siempre. No pueden
 * cerrarse antes, porque `requireRoundActor` exige DISPATCHED en cada ronda
 * (reintento tras FAIL, debugger); el cierre de la unit es el primer momento en
 * que ninguna ronda posterior puede necesitarlas. Las del planner no se barren
 * aquí: cuelgan de un `planning_context`, no de una unit.
 */
export async function completeUnitDelegations({ project = ".", id, evidence = [] } = {}) {
  assertString(id, "id");
  const root = await resolveProject(project);
  const completed = [];
  for (const delegation of await listDelegations(root)) {
    if (!delegationCovers(delegation, id) || delegation.status !== "DISPATCHED") continue;
    // La de un bloque sigue abierta mientras quede una unit suya sin cerrar: la
    // siguiente auditoría del bloque la necesita.
    const others = (delegation.work_item_ids ?? []).filter((unit) => unit !== id);
    let open = false;
    for (const unit of others) if ((await getWorkItem(root, unit)).item.status !== "DONE") open = true;
    if (open) continue;
    completed.push(await completeDelegation({ project: root, delegationId: delegation.delegation_id, outcome: "COMPLETED", evidence }));
  }
  return completed;
}

export async function listDelegations(project = ".") {
  const root = await resolveProject(project);
  return readDirectory(agentPaths(root).delegations);
}

export async function listRoles(project = ".") {
  const root = await resolveProject(project);
  return readJson(join(root, ".Nilo", "roles", "catalog.json"));
}

function compareIds(actual, expected, label, errors) {
  const left = [...actual].sort(); const right = [...expected].sort();
  if (canonicalJson(left) !== canonicalJson(right)) errors.push(`${label}: esperado=${right.join(",")} actual=${left.join(",")}`);
}

export async function roleMatrixDoctor(project = ".", { profileFor = providerRoleProfile } = {}) {
  const root = await resolveProject(project);
  const errors = [];
  const catalogPath = join(root, ".Nilo", "roles", "catalog.json");
  const ownershipPath = join(root, ".Nilo", "ownership.json");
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

  const promptRoot = join(root, ".Nilo", "prompts");
  const promptFiles = (await readdir(promptRoot).catch(() => [])).filter((name) => name.endsWith(".md"));
  compareIds(promptFiles.map((name) => name.slice(0, -3)), ROLE_IDS, "prompt ids", errors);
  // Que el archivo exista no prueba que diga lo que el catálogo exige. Sin esta
  // comprobación, el contrato y las prohibiciones del rol vivían sólo en el JSON
  // y el prompt que el agente sí lee podía no mencionarlos.
  for (const role of ROLE_IDS) {
    const content = await readFile(join(promptRoot, `${role}.md`), "utf8").catch(() => "");
    if (!content.includes(roleContractBlock(role))) errors.push(`prompt ${role}: no declara el contrato del catálogo`);
    if (!content.includes(ownerDecisionBlock(role))) errors.push(`prompt ${role}: no declara el protocolo de decisiones del propietario`);
  }
  // El procedimiento salió de los prompts a guías que `next` nombra cuando el
  // estado las pide (X2): una guía que falta es un paso que no llega.
  const { NEXT_GUIDES } = await import("#work/next");
  const { guidePath } = await import("#agents/guides");
  for (const topic of NEXT_GUIDES) {
    if (!(await exists(guidePath(root, topic)))) errors.push(`guide ${topic}: next la nombra y falta .Nilo/guides/${topic}.md; nilo upgrade la crea`);
  }
  // Un profile que existe y referencia su prompt seguía sin decir con qué
  // modelo se lanza el subagente. La matriz se informa siempre y un rol sin
  // modelo declarado para un proveedor con mapeo es un error, no un aviso.
  const models = roleModelMatrix(profileFor);
  errors.push(...models.errors);
  return { ok: errors.length === 0, roles: ROLE_IDS.length, prompts: promptFiles.length,
    profiles: 0, providers: PROVIDER_IDS,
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
