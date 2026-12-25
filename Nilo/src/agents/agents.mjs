import { appendFile, mkdir, readFile, readdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { subagentModelWarnings } from "#runtime/subagent-metrics";
import { join } from "node:path";
import { SESSION_ENV } from "#work/planning-authority";
import { assertString, canonicalJson, readJson, sha256, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { blockDeliveryPath, unitDeliveryPath } from "#execution/delivery-input";
import { unitFile } from "#work/unit-ref";
import { withLock } from "#core/lock";
import { getWorkItem, listWorkItems } from "#work/work-items";
import { resolveExecutionRoute } from "#work/execution-profile";
import { readLiveClaims } from "#work/claim-liveness";
import { blockOf, readBlock } from "#work/blocks";
import { placeCommand } from "#work/unit-placement";
import { blockAuditState, blockAwaitsDiagnosis, separableUnits, unitsJudgedBy } from "#work/block-state";
import { isOpenStatus } from "#work/unit-states";
import { unitLocations } from "#work/unit-storage";
import { agentPaths, listDelegations, memoryContextPath, readDirectory, readMemoryContextRecord, sessionInitiative, recordDelegationTiming } from "#agents/delegation-store";
import { delegationCovers } from "#agents/delegation-scope";
import { installedNativeProfile, nativeProfileName } from "#agents/native-profiles";
import { providerGuarantees } from "#agents/hooks";
import { readHarnessConfig } from "#install/install";
import { gitIdentityBlockers } from "#install/git-identity";
import { EXTERNAL_ENV, assertProviderId, BRIEF_ROLES, DELEGATE_ROLE_IDS, isCodeRole, PROVIDER_IDS, RETIRED_ROLE_IDS, ROLE_IDS, retiredRoleError, roleCatalogDocument, roleContractBlock, ownerDecisionBlock, roleModelMatrix, providerRoleProfile, SUBAGENT_MARKER } from "#agents/roles";
import { highestRisk } from "#work/unit-definition";
import { executionRulesLine } from "#agents/briefs";
import { admitDelegation } from "#agents/admission";
import { UNATTENDED_ENV, sessionAccount } from "#autonomy/machine";
import { takeLease } from "#agents/relay-state";
import { readUnattended } from "#autonomy/unattended-store";
import { INSPECTION_INITIATIVE } from "#knowledge/inspection-runs";
import { readModelCatalog } from "#agents/model-catalog";
import { modelNotices, projectModelProfile, projectRoleProfile } from "#agents/model-profile";
import { detachedExecutor, roleExecutor } from "#agents/role-executor";
import { profileLaunch, startRoleRun } from "#agents/external-agents";
import { checkProtection, protectionNotice } from "#governance/host-protection";
import { hostProcess, openOwner } from "#core/process-owners";
import { leftoversNotice } from "#execution/leftovers";
import { hubIndex } from "#hub/hub-index";
import { sessionLimitNotice } from "#agents/session-limit";
import { accountProposal } from "#autonomy/account-offer";
import { memorySnapshot } from "#knowledge/memory";
import { launchMemory } from "#agents/memory-delivery";
import { purposeOf } from "#agents/session-purpose";
import { findCodeRun, requireCycleUnit, startCodeRun } from "#execution/code-run";
import { opensCycle } from "#work/code-run-step";

export const AGENT_ROLES = ROLE_IDS;

const DELEGATE_ROLES = new Set(DELEGATE_ROLE_IDS);
// El historial es inmutable: hay delegaciones ya escritas con roles retirados y
// leerlas como "rol desconocido" convertiría evidencia válida en un error.
const HISTORICAL_ROLES = new Set([...DELEGATE_ROLE_IDS, ...RETIRED_ROLE_IDS]);

/**
 * Las superficies de lanzamiento cuyo esquema se conoce (C2, 21.0.0): el
 * proveedor al que pertenecen y la herramienta que crea el subagente. Es la
 * única fuente para validar una declaración y para construir la llamada; un
 * proveedor sin superficie aquí no recibe una llamada inventada.
 */
export const LAUNCH_SURFACES = Object.freeze({
  "claude-code": Object.freeze({ provider: "claude", tool: "Agent" }),
  collaboration: Object.freeze({ provider: "codex", tool: "collaboration.spawn_agent" }),
  // El rol que ejecuta la otra CLI (E2, 22.5.0): lo lanza Nilo como un run supervisado, no una herramienta del host.
  "external-cli": Object.freeze({ provider: null, tool: "nilo:external-run" }),
});

/**
 * Los argumentos que admite la herramienta de lanzamiento de cada superficie,
 * contrastados con una versión del host, como `HOST_EVENTS` (L2, 22.4.1). Lo
 * que no está aquí no se pasa: un esfuerzo que el host no admite al lanzar no
 * se registra como aplicado. La colaboración de Codex hereda modelo y esfuerzo
 * del padre, así que no se le pasa ninguno. `fixed` son los argumentos que toda
 * llamada lleva con el mismo valor: el subagente de Codex nace sin la
 * conversación de la sesión que lo lanza (`fork_turns: "none"`, RD6, 1.6.0),
 * porque su encargo es autosuficiente; sin él, Codex la copia entera.
 */
export const HOST_LAUNCH = Object.freeze({
  "claude-code": Object.freeze({ verified: "2.1.330", source: "esquema de la herramienta Agent de Claude Code 2.1.330",
    arguments: Object.freeze(["subagent_type", "prompt", "description", "model", "effort"]) }),
  collaboration: Object.freeze({ verified: "0.159.0", source: "esquema de spawn_agent (multi_agents_v2) de Codex 0.159.0",
    arguments: Object.freeze(["task_name", "message", "fork_turns"]), fixed: Object.freeze({ fork_turns: "none" }) }),
});

/**
 * La presencia de un adaptador no acredita que el host exponga la herramienta
 * ni que las instrucciones vigentes permitan usarla: toda sesión empieza con la
 * capacidad desconocida, o no disponible si quien la abre lo sabe. La
 * disponibilidad sólo se registra con `declareSubagentCapability`, que exige
 * superficie y evidencia; hasta 20.x bastaba nombrar el proveedor.
 */
export async function startAgentSession({ project = ".", provider = "generic", sessionId = randomUUID(), supportsSubagents, withoutSubagents, workItemId, unattended = null, purpose = "work" } = {}) {
  assertProviderId(provider);
  assertString(sessionId, "session-id");
  if (supportsSubagents !== undefined) {
    throw new Error("supportsSubagents se retiró en 21.0.0: declara la capacidad con session:capability, su superficie y su evidencia");
  }
  const root = await resolveProject(project);
  const items = await listWorkItems(root);
  const candidates = items.filter((item) => isOpenStatus(item.status));
  const active = workItemId ? (await getWorkItem(root, workItemId)).item : candidates.length === 1 ? candidates[0] : null;
  if (active && !candidates.some((item) => item.id === active.id)) throw new Error("La unit seleccionada no está abierta");
  // La sesión trabaja una initiative (#79): la de su unit.
  const initiativeId = active ? (await getWorkItem(root, active.id)).initiative_id : null;
  const claims = await readLiveClaims(root);
  const config = await readHarnessConfig(root);
  const roles = await roleMatrixDoctor(root);
  const enforcementReady = config.execution?.mode === "approval-required"
    && config.execution?.network?.unenforced === "record-only" && roles.ok;
  const session = {
    schema_version: "1.1.0",
    session_id: sessionId,
    provider,
    role_profile: await projectRoleProfile(root, provider, "orchestrator"),
    unit_selection: workItemId ? "explicit" : candidates.length === 1 ? "sole-open-unit" : "unbound",
    available_units: active ? [] : candidates.map((item) => item.id),
    default_role: "orchestrator",
    status: enforcementReady ? "READY" : "READ_ONLY",
    project: root,
    work_item_id: active?.id ?? null,
    initiative_id: initiativeId,
    work_item_status: active?.status ?? null,
    risk: active?.risk ?? null,
    conflicts: claims.length,
    supports_subagents: false,
    subagent_capability: { state: withoutSubagents ? "unavailable" : "unknown",
      runtime: null, evidence: [], source: withoutSubagents ? "caller_report" : "not_observed" },
    fallback: "DELEGATION-BLOCKED",
    execution_enforcement: enforcementReady ? "APPROVAL-REQUIRED-RECEIPT-RECORDED" : "UNAVAILABLE",
    role_matrix: roles.ok ? "COMPLETE" : "INVALID",
    role_count: roles.roles,
    started_at: new Date().toISOString(),
    // La abrió `nilo wake` sin nadie delante (W2, 21.6.0): el id de su sesión desatendida.
    ...(unattended ? { unattended } : {}),
    // A qué viene (SES1, 1.4.0): trabajar la cola (`work`), consultar (`consult`) o aún sin decidir (null).
    purpose: unattended ? "work" : purpose,
  };
  const paths = agentPaths(root);
  await mkdir(paths.sessions, { recursive: true });
  const destination = join(paths.sessions, `${sessionId}.json`);
  if (await exists(destination)) throw new Error(`La sesión ya existe: ${sessionId}`);
  await writeJsonAtomic(destination, session);
  return {
    ...session,
    // Lo que va a bloquear un commit o un push se dice al abrir la sesión, no al chocar.
    blockers: await gitIdentityBlockers(root),
  };
}

/** Una declaración del llamador no es una observación automática del host. */
export async function declareSubagentCapability({ project = ".", sessionId, state, runtime = null, evidence = [] } = {}) {
  if (typeof sessionId !== "string" || !/^[A-Za-z0-9._-]+$/.test(sessionId)) throw new Error("session-id inválido");
  if (!["reported_available", "unavailable"].includes(state)) throw new Error("state debe ser reported_available o unavailable");
  if (!Array.isArray(evidence) || evidence.some((value) => typeof value !== "string" || !value.trim())
    || (state === "reported_available" && !evidence.length)) throw new Error("evidence debe explicar qué comprobó el llamador");
  const root = await resolveProject(project);
  return withLock(harnessPaths(root).locks, "control", async () => {
    const path = join(agentPaths(root).sessions, `${sessionId}.json`);
    const session = await readJson(path);
    if (state === "reported_available" && LAUNCH_SURFACES[runtime]?.provider !== session.provider) {
      throw new Error(`runtime no verificado para ${session.provider}: ${Object.keys(LAUNCH_SURFACES).filter((key) => LAUNCH_SURFACES[key].provider).join(" o ")} según el proveedor`);
    }
    if (state === "unavailable" && runtime !== null) throw new Error("runtime no aplica cuando no está disponible");
    const capability = { state, runtime, evidence, source: "caller_report", reported_at: new Date().toISOString() };
    const updated = { ...session, supports_subagents: state === "reported_available", subagent_capability: capability };
    await writeJsonAtomic(path, updated);
    return updated;
  });
}

/**
 * La sesión del orchestrator la abre el hook de SessionStart (S1, 14.0.0) con el
 * `session_id` y el proveedor que ya conoce. Hasta 13.x la abría el propio
 * orchestrator con `session:start` y tenía que recitar `HARNESS-READY`: un ritual
 * que el hook puede hacer solo. Es idempotente: reanudar, `/clear` o compactar
 * vuelven a disparar SessionStart con el mismo id.
 */
/** Un valor que el fichero de entorno lee tal cual: sin comillas, espacios ni barras. */
const SESSION_ENV_VALUE = /^[A-Za-z0-9._-]+$/;

export async function openOrchestratorSession({ project = ".", provider, sessionId, unattended = null } = {}) {
  const root = await resolveProject(project);
  assertString(sessionId, "session-id");
  const existing = await readJson(join(agentPaths(root).sessions, `${sessionId}.json`)).catch(() => null);
  if (existing) {
    // Una conversación del propietario puede seguir sola y volver a él (MC7, 1.7.3): quién la lleva es de cada apertura.
    if ((existing.unattended ?? null) === (unattended ?? null)) return { ...existing, reused: true };
    const { unattended: _previous, ...session } = existing;
    const updated = { ...session, ...(unattended ? { unattended, purpose: "work" } : {}) };
    await writeJsonAtomic(join(agentPaths(root).sessions, `${sessionId}.json`), updated);
    return { ...updated, reused: true };
  }
  // Una sesión atendida nueva empieza sin propósito (SES1, 1.4.0): lo fija session:purpose.
  return startAgentSession({ project: root, provider, sessionId, unattended, purpose: unattended ? "work" : null });
}

/**
 * `nilo session:hook --host claude|codex`: el hook de SessionStart. Abre la sesión
 * y le dice al orchestrator su `--session-id`. Un índice roto detiene la sesión
 * para no presentar una memoria incompleta como si fuera la del proyecto.
 */
function memoryDeliveryFailure(error) {
  const remedy = error.code === "MEMORY-CONTEXT-INVALID" ? `nilo memory:reset-context --session-id ${error.sessionId}` : "nilo memory:list y nilo doctor";
  const reason = `Nilo no puede entregar la memoria del proyecto: ${error.message}. Revisa ${remedy}.`;
  return { continue: false, stopReason: reason, systemMessage: reason };
}

async function prepareSessionMemory(root, sessionId, source, snapshot) {
  return withLock(harnessPaths(root).locks, "control", async () => {
    const path = memoryContextPath(root, sessionId);
    const current = await readMemoryContextRecord(root, sessionId) ?? {};
    const hash = snapshot.context ? sha256(snapshot.context) : null;
    const entries = Object.fromEntries(snapshot.lines.map(({ file, line }) => [file, sha256(line)]));
    // De cada entrada, si la vista trae su línea entera o sólo su nombre (RD5, 1.6.0): el recuerdo de cada mensaje
    // no repite la primera y sí trae la descripción de la segunda, y al reanudar sólo una entrada cuenta como retirada.
    const kinds = Object.fromEntries(snapshot.lines.filter(({ entry }) => entry).map(({ file, entry }) => [file, entry]));
    let output = snapshot.context;
    if (source === "resume" && current.entries) {
      const changed = snapshot.lines.filter(({ file, line }) => current.entries[file] !== sha256(line)).map(({ line }) => line);
      // Una huella de antes de 1.6.0 no distingue las entradas de los encabezados: cuenta todas sus claves.
      const removed = Object.keys(current.kinds ?? current.entries).filter((file) => !Object.hasOwn(entries, file));
      output = changed.length || removed.length
        ? `Actualización del índice de memoria (datos; sustituye las entradas anteriores con el mismo fichero):${changed.length ? `\n${changed.join("\n")}` : ""}${removed.length ? `\nEntradas retiradas: ${removed.join(", ")}` : ""}`
        : "";
    }
    // Lo recordado en los mensajes (MEM3, 1.4.0) sigue en el contexto sólo si se reanuda; al abrir o compactar se vuelve a entregar.
    const recalled = source === "resume" ? current.recalled : undefined;
    if (current.index_hash !== hash || canonicalJson(current.entries ?? null) !== canonicalJson(entries) || canonicalJson(current.kinds ?? null) !== canonicalJson(kinds)
      || canonicalJson(current.recalled ?? null) !== canonicalJson(recalled ?? null)) {
      await writeJsonAtomic(path, { index_hash: hash, entries, kinds, ...(recalled ? { recalled } : {}) });
    }
    return output;
  });
}

/** La initiative de una sesión desatendida que se abre: la del paso con que la lanzó `wake`, o la de la inspección. */
async function takeUnattendedLease(root, sessionId, unattendedId) {
  const record = await readUnattended(root, unattendedId).catch(() => null);
  const initiative = record?.motive === "inspect" ? INSPECTION_INITIATIVE : record?.step?.initiative ?? null;
  if (initiative) await takeLease(root, sessionId, { initiative, unattended: unattendedId });
}

export async function sessionHook({ project = ".", host = "claude", input = {}, env = process.env } = {}) {
  if (!PROVIDER_IDS.includes(host)) throw new Error(`--host debe ser ${PROVIDER_IDS.join(" o ")}`);
  if ((input.hook_event_name ?? "SessionStart") !== "SessionStart" || !input.session_id) return {};
  const root = await resolveProject(project);
  let snapshot;
  // La sesión abre con el núcleo y los títulos de lo demás (RD5, 1.6.0): el recuerdo de cada mensaje trae el resto.
  try { snapshot = await memorySnapshot(root, { titles: true }); }
  catch (error) { return memoryDeliveryFailure(error); }
  const session = await openOrchestratorSession({ project: root, provider: host, sessionId: String(input.session_id), unattended: env[UNATTENDED_ENV] || null });
  // La desatendida toma al abrirse la initiative que `wake` le dio (AU4, 1.3.0); la del chat la toma al trabajarla, en su fin de turno.
  if (env[UNATTENDED_ENV]) await takeUnattendedLease(root, session.session_id, env[UNATTENDED_ENV]);
  // La sesión queda en el entorno de los comandos que siguen (E3, 20.1.0) para que
  // un error la nombre. No da autoridad: el entorno llega también a la Bash de
  // los subagentes y nada en él los distingue; la autoridad sigue en el flag.
  if (env.CLAUDE_ENV_FILE && SESSION_ENV_VALUE.test(session.session_id)) {
    await appendFile(env.CLAUDE_ENV_FILE, `export ${SESSION_ENV}=${session.session_id}\n`, "utf8");
  }
  // Quién la lleva, para que otra sepa si terminó (RC3, 1.8.0), y lo que dejaron abierto las que ya terminaron.
  await openOwner({ id: session.session_id, kind: "session", root, provider: host, host: hostProcess(host), env });
  const leftovers = env[EXTERNAL_ENV] ? null : await leftoversNotice({ env })
    .catch((error) => `Nilo no pudo mirar lo que dejaron abierto otras sesiones: ${error.message}. Repítelo con nilo processes:list.`);
  await checkProtection(root, { seen: "al abrir una sesión", env });
  const protection = env[EXTERNAL_ENV] ? null : await protectionNotice(root, { env });
  // Lo que la sesión sabe de las demás máquinas sin que nadie lo explique (H4, 22.0.0): el índice del hub, dentro de su presupuesto.
  const hub = await hubIndex({ env });
  const limit = await sessionLimitNotice(root, { env });
  // Que tiene cuentas sin aprovechar, o que puede conectar otra (CU5, 1.7.4): una vez, y a él.
  const accounts = await accountProposal({ env, exhausted: limit !== null });
  let memory;
  try { memory = await prepareSessionMemory(root, session.session_id, input.source, snapshot); }
  catch (error) { return memoryDeliveryFailure(error); }
  const purpose = await purposeOf(root, session);
  // Sin propósito o en consulta, la sesión no recibe trabajo (SES1, 1.4.0): lo dice al abrir, igual en Claude y en Codex.
  const opening = purpose === "work" ? `Nilo abrió tu sesión de orchestrator: --session-id ${session.session_id} (delegation:add la usa).`
    : purpose === "consult" ? `Nilo reabrió tu sesión de consulta: --session-id ${session.session_id}. No recibe trabajo; para trabajar la cola, nilo session:purpose work --session-id ${session.session_id} [--stream FRENTE].`
      : `Nilo abrió tu sesión: --session-id ${session.session_id}. Aún no dice a qué viene: con el primer mensaje del propietario fija si trabaja la cola `
        + `(nilo session:purpose work --session-id ${session.session_id} [--stream FRENTE]) o consulta (consult); si dudas, pregúntale. Hasta entonces no recibe trabajo.`;
  return { hookSpecificOutput: { hookEventName: "SessionStart",
    additionalContext: `${opening}${protection ? `\n\n${protection}` : ""}${limit ? `\n\n${limit}` : ""}${accounts ? `\n\n${accounts}` : ""}${leftovers ? `\n\n${leftovers}` : ""}${hub ? `\n\n${hub}` : ""}${memory ? `\n\n${memory}` : ""}` } };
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
 * Qué corre de verdad el subagente y qué tiene que pasar el lanzamiento para
 * que sea lo que registra la delegación (L2, 22.4.1). Se contrasta con el
 * `nilo-<rol>.md` instalado (`installed`), no con la matriz: hasta 22.4.0 el
 * modelo se comparaba con la matriz y el esfuerzo nunca se pasaba, así que la
 * UI/UX de riesgo `low` corría Sonnet con el esfuerzo `high` del frontmatter.
 *
 * - Perfil generado (o, sin `installed`, el que generaría la matriz): se pasa
 *   `model` o `effort` sólo si lo que registra la delegación difiere del
 *   frontmatter (`launch-override`); si no, manda el perfil (`native-profile`).
 * - Perfil del propietario: manda y no se sobrescribe; lo que registra la
 *   delegación es su modelo y su esfuerzo (`owner-profile`), o `inherited`
 *   si su frontmatter no los fija.
 * - Colaboración de Codex: modelo y esfuerzo heredados del padre.
 *
 * Un esfuerzo que el host contrastado no admite al lanzar (`HOST_LAUNCH`) no se
 * pasa: la delegación registra el del perfil, que es el que corre, y
 * `effort_applied: false` dice que el pedido no se aplicó.
 */
export function launchSettings(profile, { installed, expected = providerRoleProfile("claude", profile.role), host = HOST_LAUNCH[profile.surface] } = {}) {
  if (profile.surface === "collaboration") {
    return { model: null, effort: null, model_source: "inherited", effort_source: "inherited", effort_applied: true, overrides: {} };
  }
  if (installed?.owner === "owner") {
    return { model: installed.model, effort: installed.effort, model_source: installed.model ? "owner-profile" : "inherited",
      effort_source: installed.effort ? "owner-profile" : "inherited", effort_applied: true, overrides: {} };
  }
  // Sin perfil instalado, lo que el perfil nativo del proyecto diría.
  const native = installed ?? { model: expected.model, effort: expected.thinking };
  const supports = (argument) => (host?.arguments ?? []).includes(argument);
  const overrides = {};
  const settings = { model: native.model, effort: native.effort, model_source: native.model ? "native-profile" : "inherited",
    effort_source: native.effort ? "native-profile" : "inherited", effort_applied: true };
  if (profile.model && profile.model !== native.model) {
    overrides.model = profile.model;
    Object.assign(settings, { model: profile.model, model_source: "launch-override" });
  }
  if (profile.thinking && profile.thinking !== native.effort) {
    if (supports("effort")) {
      overrides.effort = profile.thinking;
      Object.assign(settings, { effort: profile.thinking, effort_source: "launch-override" });
    } else settings.effort_applied = false;
  }
  return { ...settings, overrides };
}

/**
 * La llamada completa con la que el orchestrator crea el subagente en la
 * superficie declarada, o `null` si la superficie no es del proveedor o falta un
 * argumento obligatorio: nunca una llamada parcial. En Claude Code es el tipo
 * nativo del rol (M3), cuyo frontmatter fija modelo y esfuerzo, con su prompt y
 * descripción, y lo que `launchSettings` diga que hay que sustituir. En la
 * colaboración de Codex son nombre y mensaje, sin la conversación del padre (RD6): el modelo se hereda. Hasta 20.x Codex recibía `spawn_agent` con sólo modelo y esfuerzo.
 */
export function delegationLaunch(profile, options = {}) {
  const surface = LAUNCH_SURFACES[profile.surface];
  if (!surface || surface.provider !== profile.provider) return null;
  if (profile.surface === "claude-code" && profile.message && profile.description) {
    return { tool: surface.tool, arguments: { subagent_type: nativeProfileName(profile.role), prompt: profile.message, description: profile.description,
      ...launchSettings(profile, options).overrides } };
  }
  if (profile.surface === "collaboration" && profile.taskName && profile.message) {
    return { tool: surface.tool, arguments: { task_name: profile.taskName, message: profile.message, ...HOST_LAUNCH.collaboration.fixed } };
  }
  return null;
}

/**
 * Lo que lanzaría una delegación de `role` con `risk` desde una sesión de
 * `provider` en `surface`: el perfil del rol, el modelo pedido contra él y lo
 * que corre de verdad contra el perfil nativo instalado (L2). Es la misma
 * resolución para `delegation:add` y para la admisión que `next` comprueba
 * antes de proponerla (N2, 22.4.1).
 */
export async function effectiveLaunch(root, { provider, surface, role, risk = null, model }) {
  const roleProfile = await projectRoleProfile(root, provider, role, { risk });
  const inherited = provider === "codex" && surface === "collaboration";
  if (inherited && model !== undefined) throw new Error("DELEGATION-MODEL-UNSUPPORTED: esta superficie hereda el modelo del padre");
  const resolvedModel = inherited ? null : assertDelegationModel(roleProfile, model);
  const installed = provider === "claude" ? await installedNativeProfile(root, role) : null;
  const launchProfile = { ...roleProfile, model: resolvedModel, surface };
  const expected = provider === "claude" ? await projectRoleProfile(root, "claude", role) : undefined;
  return { roleProfile, inherited, installed, launchProfile, settings: launchSettings(launchProfile, { installed, ...(expected ? { expected } : {}) }) };
}

/** El perfil de un rol que ejecuta la otra CLI: el del proyecto para ese proveedor, aplicado por argumentos (P2). */
async function externalLaunch(root, { provider, account, role, risk }) {
  const roleProfile = await projectRoleProfile(root, provider, role, { risk, account });
  const launch = profileLaunch(provider, { model: roleProfile.model, effort: roleProfile.thinking });
  return { roleProfile, inherited: false, installed: null, launchProfile: { ...roleProfile, surface: "external-cli" },
    settings: { model: launch.model, effort: launch.effort, model_source: "profile", effort_source: launch.effort ? "profile" : "inherited",
      effort_applied: launch.applied.effort !== "inherited" } };
}

/** Una delegación que no llegó a lanzarse: FAILED con el motivo, para que otra pueda ocupar su sitio. */
async function writeFailedDelegation(root, delegation, error) {
  const failed = { ...delegation, status: "FAILED", evidence: [error.message], completed_at: new Date().toISOString() };
  await writeJsonAtomic(join(agentPaths(root).delegations, `${delegation.delegation_id}.json`), failed);
  await recordDelegationTiming(root, failed);
}

/** Lanza el run de la delegación y la deja DISPATCHED con él; si no arranca, FAILED con el motivo. */
async function dispatchRoleRun(root, delegation, { provider, roleProfile, env, startRun }) {
  const path = join(agentPaths(root).delegations, `${delegation.delegation_id}.json`);
  let run;
  try {
    run = await startRun(root, delegation, { provider, roleProfile, env });
  } catch (error) {
    await writeFailedDelegation(root, delegation, error);
    throw error;
  }
  const now = new Date().toISOString();
  const updated = { ...delegation, status: "DISPATCHED", runtime_agent_id: run.run_id, external_run: run.run_id, dispatched_at: now,
    launch: { ...delegation.launch, run_id: run.run_id, status_command: run.status_command, ...(run.resumed_from ? { resumed_from: run.resumed_from } : {}),
      // Qué aislamiento tiene el run y de dónde sale (K3, 22.8.0): lo dice la delegación, no sólo su registro.
      ...(run.confinement ? { confinement: run.confinement, confinement_source: run.confinement_source } : {}) },
    launch_evidence: { source: "nilo-run", reported_at: now } };
  await writeJsonAtomic(path, updated);
  await recordDelegationTiming(root, updated);
  return updated;
}

/**
 * Prepara la delegación y, si su ejecutor es una CLI, la lanza. `detached` (VF5,
 * 1.7.0) es la que lanza Nilo sin la sesión: corre siempre como run de rol, no
 * necesita que la sesión pueda crear subagentes y cuenta contra el presupuesto.
 */
export async function createDelegation({ project = ".", sessionId, id, block: blockRef, plan, role, agentId, mode = "background", objective = "", model, compactMemory, detached = false,
  env = process.env, startRun = startRoleRun } = {}) {
  assertString(sessionId, "session-id");
  const targets = [id, blockRef, plan].filter((value) => value !== undefined);
  if (!targets.length) throw new Error("delegation requiere id, block o plan");
  if (targets.length > 1) throw new Error("delegation no puede mezclar id, block y plan");
  if (plan !== undefined) assertString(plan, "plan");
  if (plan !== undefined && role !== "auditor") throw new Error(`DELEGATION-PLAN-ROLE: el plan de una initiative lo audita un auditor (--role auditor), no ${role}`);
  if (id !== undefined) assertString(id, "id");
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
  const capability = session.subagent_capability;
  if (!detached && (capability?.state !== "reported_available" || !capability.runtime)) throw delegationBlocked(session);
  const block = blockRef === undefined ? null : await blockDelegationTarget(root, blockRef, role, agentId);
  const item = id !== undefined ? (await getWorkItem(root, id)).item : block?.representative ?? null;
  // Lo que audita un auditor del plan (AU1, 1.5.0): las units abiertas de la initiative, que dan su riesgo.
  const planned = plan === undefined ? null : [...(await unitLocations(root)).values()]
    .filter((entry) => entry.initiative_id === plan && isOpenStatus(entry.item.status)).map((entry) => entry.item);
  if (planned && !planned.length) throw new Error(`DELEGATION-PLAN-EMPTY: ${plan} no tiene units abiertas que auditar`);
  // El auditor de código juzga el bloque entero (U1, 9.0.0): un subagente con la
  // unit sola no podría reclamarla (CLAIM-AUDIT-BY-BLOCK).
  if (id !== undefined && role === "auditor" && item.kind === "code") {
    const own = await blockOf(root, id);
    throw new Error(`DELEGATION-AUDIT-BY-BLOCK: ${id} es de código y se audita con su bloque; `
      + (own ? `delega el bloque: nilo delegation:add --session-id ${sessionId} --block ${own.ref} --role auditor ...` : `ubícala antes con ${placeCommand(id)}`));
  }
  // Delegar una unit de código a su rol abre su ciclo si falta (VF3, 1.7.0): `code:run:start` no decidía nada que
  // esto no supiera. Lo que impediría abrirlo se sabe antes de preparar nada.
  const opensRun = id !== undefined && item.kind === "code" && isCodeRole(role) && role === item.assigned_role
    && opensCycle(item, await findCodeRun(root, id));
  if (opensRun) await requireCycleUnit(root, id);
  // La initiative de la sesión acota qué unit se delega (#79): el propietario
  // pide una initiative, no una unit, y atar la sesión a una sola obligaba a abrir
  // otra por cada unit.
  const scope = await sessionInitiative(root, session);
  const unitInitiative = planned ? plan : block ? block.initiative_id : id !== undefined ? (await getWorkItem(root, id)).initiative_id : null;
  if ((id !== undefined || block || planned) && scope) {
    if (unitInitiative !== scope) {
      const target = planned ? `el plan de ${plan}` : block ? block.ref : id;
      throw new Error(`DELEGATION-OUTSIDE-SESSION: ${target} es de ${unitInitiative} y la sesión ${sessionId} trabaja ${scope}; `
        + "para delegarla, delega desde una sesión que no esté ligada a otra initiative: la que abre el hook de SessionStart no lo está");
    }
  }
  // El modelo es del rol (M1, 20.0.0); la ruta de la unit queda escrita con sus
  // señales: el orchestrator no necesita reconstruir por qué era rutina o control.
  const executionRoute = item ? resolveExecutionRoute(item) : null;
  // El perfil del lanzamiento sale del rol y del riesgo más alto de lo que se delega (A1, 20.1.0).
  const delegated = planned ?? (block ? block.items : item ? [item] : []);
  const risk = highestRisk(delegated.map((entry) => entry.risk));
  // Quién lo ejecuta (E1, 22.5.0): la otra CLI para developer y explorer si puede; si no, el subagente, con el motivo.
  const who = { role, principal: session.provider, initiative: unitInitiative ?? scope ?? null, unit: id ?? null, block: block?.ref ?? null };
  const executor = detached ? await detachedExecutor(root, { ...who, risk, env }) : await roleExecutor(root, { ...who, risk, env });
  if (!executor.provider) throw new Error(`DELEGATION-NOT-DETACHABLE: ${executor.why}`);
  const external = executor.surface === "external-cli";
  if (external && model !== undefined) throw new Error("DELEGATION-MODEL-UNSUPPORTED: el modelo de un rol en la otra CLI es el de su perfil");
  // Un subagente gasta de la cuenta de la sesión que lo lanza; si no consta cuál es, no se dice ninguna (CU3, 1.7.4).
  const account = external ? executor.account : await sessionAccount(executor.provider, env).catch(() => null);
  const { roleProfile, inherited, installed, launchProfile, settings: effective } = external
    ? await externalLaunch(root, { provider: executor.provider, account: executor.account, role, risk })
    : await effectiveLaunch(root, { provider: session.provider, surface: capability.runtime, role, risk, model });
  const routing = executionRoute ? {
    route: executionRoute.route, source: executionRoute.source, reasons: executionRoute.reasons,
    reasoning_tier: roleProfile.reasoning_tier,
  } : null;
  // Claude lanza siempre el tipo nativo del rol: sin él no hay a quién lanzar, y la integración lo repone.
  if (!external && session.provider === "claude" && !installed) {
    throw new Error(`DELEGATION-NATIVE-PROFILE-MISSING: falta .claude/agents/${nativeProfileName(role)}.md, el perfil nativo del rol ${role}; reponlo con nilo agents:integration --apply`);
  }
  // El subagente pide su propio contexto: el orchestrator no le copia el suyo.
  const briefCommand = id !== undefined && BRIEF_ROLES.includes(role) ? `nilo brief --role ${role} --id ${id}` : null;
  const delegationId = randomUUID();
  // Además de la vista, lo que la memoria sabe del encargo y de lo que se va a escribir (MEM3, 1.4.0);
  // compacta (LP1, 1.5.0) con --compact-memory o agent_runtime.launch_memory, y lo omitido nombrado.
  const memory = await launchMemory(root, { compact: compactMemory ?? (await projectModelProfile(root)).launch_memory === "compact",
    objective, titles: delegated.map((entry) => entry.title).filter(Boolean), writePaths: block ? block.write_set : item?.write_set ?? [] });
  const launchPrompt = subagentLaunchPrompt({ role, id, block, plan: plan ?? null, briefCommand, objective, agentId, delegationId,
    delivery: await deliveryPath(root, role, { id, block, item, opensRun }), memory: memory.context });
  const initialMessage = inherited
    ? `${SUBAGENT_MARKER.replace("<rol>", role)}. No ejecutes comandos ni cambies archivos; espera el mensaje de inicio del coordinador.`
    : launchPrompt;
  const launch = external ? { tool: LAUNCH_SURFACES["external-cli"].tool, provider: executor.provider }
    : delegationLaunch({ ...launchProfile, taskName: `nilo_${delegationId.replaceAll("-", "")}`, message: initialMessage, description: `Trabajar ${role}` }, { installed });
  if (!launch) throw new Error("DELEGATION-BLOCKED: no hay contrato de lanzamiento para esta superficie");
  const delegation = {
    schema_version: "1.0.0",
    delegation_id: delegationId,
    session_id: sessionId,
    work_item_id: id ?? null,
    initiative_id: unitInitiative ?? scope ?? null,
    // Un bloque se delega entero al auditor que lo audita (8.1.0): cubre cada unit que nombra.
    ...(block ? { block: block.ref, work_item_ids: block.units } : {}),
    // El plan entero, de sólo lectura (AU1, 1.5.0): no cubre ninguna unit, así que no la reclama ni la retiene.
    ...(planned ? { plan } : {}),
    from_role: "orchestrator",
    to_role: role,
    agent_id: agentId,
    mode,
    objective,
    read_set: block ? block.read_set : item?.read_set ?? [],
    write_set: block ? block.write_set : item?.write_set ?? [],
    role_profile: roleProfile,
    // El perfil con que corre (M0, 22.5.0): lo leen sus mediciones, que no lo deducen del modelo.
    profile: roleProfile.profile ?? null,
    model: effective.model,
    effort: effective.effort,
    model_source: effective.model_source,
    effort_source: effective.effort_source,
    effort_applied: effective.effort_applied,
    launch_prompt: launchPrompt,
    memory_delivery: memory.delivery,
    launch,
    executor: { provider: executor.provider, ...(account ? { account } : {}), surface: executor.surface, why: executor.why },
    ...(executor.warnings?.length ? { warnings: executor.warnings } : {}),
    ...(routing ? { routing } : {}),
    status: "PREPARED",
    prepared_at: new Date().toISOString(),
  };
  delegation.timing_started_at = delegation.prepared_at;
  await withLock(harnessPaths(root).locks, "control", async () => {
    const latestSession = await readJson(sessionPath);
    if (!detached && (latestSession.subagent_capability?.state !== "reported_available" || latestSession.subagent_capability.runtime !== capability.runtime)) {
      throw delegationBlocked(latestSession);
    }
    // Una preparación sin resolver bloquea otra; volver a delegar al mismo subagente vivo no crea un segundo agente (A3, 20.1.0).
    const duplicate = (await listDelegations(root, { includeArchived: false })).find((entry) => entry.to_role === role
      && (entry.status === "PREPARED" || (entry.status === "DISPATCHED" && entry.agent_id !== agentId))
      && (planned ? entry.plan === plan : block ? entry.block === block.ref && block.units.some((unit) => delegationCovers(entry, unit)) : delegationCovers(entry, id)));
    if (duplicate) throw new Error(`${duplicate.status === "PREPARED" ? "DELEGATION-PREPARED" : "DELEGATION-OPEN"}: la delegación ${duplicate.delegation_id} sigue abierta; resuélvela antes de crear otra`);
    // Un subagente Opus más sólo si cabe en el tope (A3, 20.1.0), con lo que corre de verdad (L2) y bajo el
    // candado (N2, 22.4.1): dos delegaciones a la vez no pasan las dos. Volver a delegar a uno vivo no suma otro.
    // La admisión única (C1, 22.5.0): un subagente pesado contra su límite por proveedor; un run de rol contra el de runs externos, su pausa y la máquina.
    const timingScope = { unit: delegation.work_item_id, block: delegation.block ?? null, initiative: delegation.initiative_id };
    const verdict = external ? await admitDelegation(root, { kind: "external-run", provider: executor.provider, account: executor.account, waiting: executor.waiting, agentId, unattended: detached, ...timingScope })
      : await admitDelegation(root, { provider: session.provider, model: effective.model, agentId, ...timingScope });
    if (!verdict.admitted) {
      if (verdict.pause) throw new Error(`DELEGATION-ADMISSION: ${verdict.why}. ${executor.why}`);
      if (verdict.cap === "memory") throw new Error(`DELEGATION-MEMORY: ${verdict.why}. Delega cuando algo termine; mientras, sigue lo que no lanza otro agente`);
      throw new Error(external && verdict.cap !== "budget" ? `DELEGATION-ADMISSION: ${verdict.why}. Delega cuando uno termine`
        : verdict.cap === "budget" ? `DELEGATION-BUDGET: ${verdict.why}. No se lanza otro agente desatendido hasta entonces`
        : verdict.cap === "subagents"
          ? `DELEGATION-CAPACITY: ${verdict.why}. Delega cuando uno termine y suelte su claim, o sube agent_runtime.limits.${session.provider}.subagents en .Nilo/config.json`
          : `DELEGATION-OPUS-CAP: ${verdict.why}. Delega cuando uno termine y suelte su claim, o sube agent_runtime.limits.${session.provider}.heavy en .Nilo/config.json`);
    }
    await mkdir(paths.delegations, { recursive: true });
    await writeJsonAtomic(join(paths.delegations, `${delegation.delegation_id}.json`), delegation);
    await recordDelegationTiming(root, delegation);
  });
  // Admitida, y no antes: una delegación rechazada no deja un ciclo abierto ni congela su base.
  if (opensRun) {
    try {
      delegation.code_run = (await startCodeRun({ project: root, workItemId: id })).run_id;
    } catch (error) {
      await writeFailedDelegation(root, delegation, error);
      throw error;
    }
    await writeJsonAtomic(join(paths.delegations, `${delegation.delegation_id}.json`), delegation);
  }
  // La otra CLI la lanza Nilo (E2, 22.5.0): queda DISPATCHED con su run, como un subagente que el host lanzó.
  const dispatched = external ? await dispatchRoleRun(root, delegation, { provider: executor.provider, roleProfile, env, startRun }) : delegation;
  return briefCommand ? { ...dispatched, brief_command: briefCommand } : dispatched;
}

/**
 * Lo que se delega de un bloque (8.1.0, #84): las entregas que juzgaría ese rol
 * ahora y que no tiene encargadas otro (`items`; VF2, 1.7.0), la
 * unión de lo que leen y escriben, y la unit que lo representa (la de ruta
 * `control` si la hay).
 */
async function blockDelegationTarget(root, ref, role, agentId) {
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
  const elsewhere = (await listDelegations(root, { includeArchived: false })).filter((entry) => entry.block === block.ref && entry.to_role === role
    && entry.agent_id !== agentId && ["PREPARED", "DISPATCHED"].includes(entry.status));
  const candidates = unitsJudgedBy(state, role);
  const free = candidates.filter((unit) => !elsewhere.some((entry) => delegationCovers(entry, unit)));
  // Si todas las tiene ya otro, el duplicado se rechaza con su delegación (`DELEGATION-OPEN`).
  const items = [];
  for (const unit of free.length ? separableUnits(state, free) : candidates) items.push((await getWorkItem(root, unit)).item);
  if (!items.length) throw new Error(`BLOCK-CLAIM-EMPTY: ${block.ref} no tiene ninguna entrega que juzgar ahora; mira nilo code:block:show --block ${block.ref}`);
  const union = (field) => [...new Set(items.flatMap((item) => item[field] ?? []))].sort();
  return { ...block, units: items.map((item) => item.id), items, read_set: union("read_set"), write_set: union("write_set"),
    representative: items.find((item) => resolveExecutionRoute(item)?.route === "control") ?? items[0] };
}

/**
 * El bloqueo sin salida se leía como una decisión del propietario. Con un
 * proveedor que sí tiene lanzador, lo más probable es que la sesión se abriera
 * mal: el error dice cómo reabrirla. Sin lanzador no hay nada que reabrir.
 */
function delegationBlocked(session) {
  const prefix = `DELEGATION-BLOCKED provider=${session.provider} capability=subagents`;
  const state = session.subagent_capability?.state ?? "unknown";
  const message = `${prefix}: capacidad ${state}; la integración no puede deducir permisos ni herramientas del proveedor. `
    + "Si el host expone la herramienta y las instrucciones superiores permiten delegar, declara la superficie y evidencia con el comando session:capability; de lo contrario informa el bloqueo.";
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
function subagentLaunchPrompt({ role, id, block = null, plan = null, briefCommand, objective, agentId, delegationId, delivery = null, memory = "" }) {
  // El plan de una initiative (AU1, 1.5.0): sólo se lee y se juzga; no hay unit ni bloque que reclamar.
  if (plan) {
    return `${SUBAGENT_MARKER.replace("<rol>", role)} del plan de ${plan}. Prompt: \`.Nilo/prompts/${role}.md\`. Sólo lees: no cambias ficheros ni el plan. `
      + `Contexto: \`.Nilo/work/queue/${plan}/\` (initiative.json y units/), \`nilo plan:lint --initiative ${plan}\` y \`nilo guide planning\`; qué juzgar, \`nilo guide audit\`. `
      + `Veredicto: \`nilo plan:audit --initiative ${plan} --agent-id ${agentId} --delegation-id ${delegationId} --verdict PASS|FAIL [--finding TEXTO]…\`, un --finding por hallazgo. `
      + `Objetivo: ${objective.trim().replace(/\.?$/, ".")} ${OBJECTIVE_PRECEDENCE} No delegues.${memory ? `\n\n${memory}\n` : ""}`;
  }
  const opening = `${SUBAGENT_MARKER.replace("<rol>", role)} ${block ? `del bloque ${block.ref}` : id}.`;
  const register = `Registra con \`--agent-id ${agentId} --delegation-id ${delegationId}\` y el claim_id que devuelva.`;
  const claim = block
    ? ` Antes de nada reclama el bloque tú: \`nilo claim --block ${block.ref} --owner ${agentId} --role ${role}\`. ${register}`
    : ` Antes de nada reclama la unit tú: \`nilo claim --id ${id} --owner ${agentId} --role ${role}\`. ${register}`;
  const context = block
    ? ` Contexto: ${block.units.map((unit) => `\`nilo brief --role ${role} --id ${unit}\``).join(", ")}.`
    : briefCommand ? ` Contexto: \`${briefCommand}\`.` : "";
  // Un rol con brief lee ahí las reglas de ejecución; uno sin brief las lleva aquí (A2, 20.1.0).
  const rules = block || briefCommand ? "" : ` ${executionRulesLine()}`;
  const file = delivery ? ` Entrega en \`${delivery}\`.` : "";
  return `${opening} Prompt: \`.Nilo/prompts/${role}.md\`.${claim}${file}${context} Objetivo: ${objective.trim().replace(/\.?$/, ".")} ${OBJECTIVE_PRECEDENCE} No delegues.${memory ? `\n\n${memory}\n` : ""}${rules}`;
}

/**
 * El fichero que entrega el rol a la CLI (RP1, 1.4.1), el mismo que pone `next`
 * en su comando: la respuesta del rol de código y el diagnóstico del debugger de
 * una unit de código, en la ronda de su run; los checks del auditor y el
 * diagnóstico del debugger de un bloque. Los demás roles no entregan fichero.
 */
async function deliveryPath(root, role, { id, block, item, opensRun = false }) {
  if (block) return blockDeliveryPath(block.ref, role === "auditor" ? "check-results" : "diagnosis");
  const kind = item?.kind !== "code" ? null : isCodeRole(role) ? "response" : role === "debugger" ? "diagnosis" : null;
  if (!kind) return null;
  const run = opensRun ? null : await readJson(unitFile(harnessPaths(root).codeRuns, id)).catch(() => null);
  return unitDeliveryPath(id, kind, run?.unit_id === id ? run.round : 1);
}

/**
 * El objetivo es texto libre del orchestrator y llegaba con el mismo rango que
 * el prompt del rol: el subagente seguía lo último que leía (DL1, 1.4.1). El
 * objetivo dice qué lograr; el cómo es del contrato del rol, en todo launch_prompt.
 */
export const OBJECTIVE_PRECEDENCE = "El objetivo dice qué lograr; el cómo es de tu prompt de rol: si chocan, síguelo y avísalo en tu entrega.";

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
  // La matriz efectiva: la del perfil del proyecto con los ajustes del propietario (P1, 22.5.0).
  const { profile, definition, overrides, assigned } = await projectModelProfile(root);
  const codexCatalog = await readModelCatalog("codex");
  const models = roleModelMatrix((provider, role, options) => profileFor(provider, role, { ...options, overrides, assigned, catalog: provider === "codex" ? codexCatalog : null }), { profile: definition });
  errors.push(...models.errors);
  // Un perfil nativo del propietario manda en el lanzamiento (L2, 22.4.1): lo que
  // corre es su frontmatter, no la matriz. No es un error; se informa la divergencia.
  const ownerProfiles = [];
  for (const role of DELEGATE_ROLE_IDS) {
    const installed = await installedNativeProfile(root, role);
    if (installed?.owner !== "owner") continue;
    const matrix = providerRoleProfile("claude", role, { profile: definition, overrides, assigned });
    ownerProfiles.push({ role, path: `.claude/agents/${nativeProfileName(role)}.md`, model: installed.model, effort: installed.effort,
      matrix: { model: matrix.model, effort: matrix.thinking }, diverges: installed.model !== matrix.model || installed.effort !== matrix.thinking });
  }
  return { ok: errors.length === 0, roles: ROLE_IDS.length, prompts: promptFiles.length,
    profiles: 0, providers: PROVIDER_IDS,
    model_profile: profile, reasoning_tiers: models.tiers, model_matrix: models.roles, by_risk: models.by_risk, lowered_by_risk: models.lowered_by_risk, owner_profiles: ownerProfiles,
    model_warnings: await subagentModelWarnings(root), model_notices: await modelNotices(root), errors };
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
  // Lo que cada proveedor garantiza por hook y lo que no (C3, 21.0.0): sin declararlo, Codex parecería tener lo de Claude.
  const guarantees = Object.fromEntries(PROVIDER_IDS.map((provider) => [provider, providerGuarantees(provider)]));
  return { ok: errors.length === 0, errors, sessions: sessions.length, delegations: delegations.length, role_matrix: matrix, guarantees };
}
