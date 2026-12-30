import { either, inEveryLanguage, p, t, toAgent, toOwner } from "#core/texts";
import { PROJECT_DOCKER_NOTE, dockerEnvironment, exportedLines } from "#execution/docker-access";
import { appendFile, mkdir, readFile, readdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { subagentModelWarnings } from "#runtime/subagent-metrics";
import { join } from "node:path";
import { SESSION_ENV } from "#work/planning-authority";
import { assertString, canonicalJson, readJson, sha256, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { blockDeliveryPath, unitDeliveryPath } from "#execution/delivery-input";
import { unitFile } from "#work/unit-ref";
import { RECEIVER } from "#core/improve-ledger";
import { withLock } from "#core/lock";
import { getWorkItem, listWorkItems } from "#work/work-items";
import { resolveExecutionRoute } from "#work/execution-profile";
import { readLiveClaims } from "#work/claim-liveness";
import { blockOf, readBlock } from "#work/blocks";
import { placeCommand } from "#work/unit-placement";
import { blockAuditState, blockAwaitsDiagnosis, separableUnits, unitsJudgedBy } from "#work/block-state";
import { isOpenStatus } from "#work/unit-states";
import { unitLocations } from "#work/unit-storage";
import { retireSubagents } from "#runtime/live-subagents";
import { updateMessage } from "#runtime/update-record";
import { agentPaths, listDelegations, memoryContextPath, readDirectory, readMemoryContextRecord, sessionInitiative, recordDelegationTiming, settledAgents } from "#agents/delegation-store";
import { delegationCovers } from "#agents/delegation-scope";
import { installedNativeProfile, nativeProfileName } from "#agents/native-profiles";
import { providerGuarantees, readAgentIntegration, settleRelocation } from "#agents/hooks";
import { HOOKS_FROM_ENV, relocationNotice } from "#agents/relocation";
import { claudeMemory } from "#agents/native-memory";
import { readHarnessConfig } from "#install/install";
import { gitIdentityBlockers } from "#install/git-identity";
import { EXTERNAL_ENV, assertProviderId, BRIEF_ROLES, DELEGATE_ROLE_IDS, isCodeRole, PROVIDER_IDS, RETIRED_ROLE_IDS, ROLE_IDS, retiredRoleError, roleCatalogDocument, roleContractBlock, ownerDecisionBlock, roleModelMatrix, providerRoleProfile, SUBAGENT_MARKER } from "#agents/roles";
import { highestRisk } from "#work/unit-definition";
import { executionRulesLine } from "#agents/briefs";
import { ownFilesRule } from "#work/runtime-areas";
import { admitDelegation, preparationLive } from "#agents/admission";
import { assertClaimable } from "#work/claims";
import { CHAT_ENV, UNATTENDED_ENV, sessionAccount } from "#autonomy/machine";
import { takeLease } from "#agents/relay-state";
import { canDelegate, hostCapability } from "#agents/session-capability";
import { carryInitiative, purposeOf } from "#agents/session-carry";
import { readUnattended } from "#autonomy/unattended-store";
import { INSPECTION_INITIATIVE } from "#knowledge/inspection-runs";
import { readModelCatalog } from "#agents/model-catalog";
import { modelNotices, projectModelProfile, projectRoleProfile } from "#agents/model-profile";
import { detachedExecutor, observeDetached, roleExecutor } from "#agents/role-executor";
import { detachNilo, startRoleRun } from "#agents/external-agents";
import { profileLaunch } from "#agents/external-catalog";
import { checkProtection, protectionNotice } from "#governance/host-protection";
import { rememberProject } from "#autonomy/installed-projects";
import { hostProcess, openOwner } from "#core/process-owners";
import { leftoversNotice } from "#execution/leftovers";
import { hubIndex } from "#hub/hub-index";
import { sessionLimitNotice } from "#agents/session-limit";
import { accountProposal } from "#autonomy/account-offer";
import { memorySnapshot } from "#knowledge/memory";
import { startLearning } from "#knowledge/memory-learning";
import { launchMemory } from "#agents/memory-delivery";
import { resetManual } from "#agents/memory-touch";
import { findCodeRun, requireCycleUnit, startCodeRun } from "#execution/code-run";
import { unstableAudit } from "#execution/code-run-status";
import { opensCycle } from "#work/code-run-step";
import { HOST_LAUNCH, effectiveLaunch, launchSettings } from "#agents/launch-settings";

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
 * Abre la sesión. Su capacidad de delegar es la que sabe quien la abre
 * (`capability`, del hook; `withoutSubagents`) o desconocida, hasta que alguien
 * la declara con superficie y evidencia (`#agents/session-capability`).
 */
export async function startAgentSession({ project = ".", provider = "generic", sessionId = randomUUID(), supportsSubagents, withoutSubagents, capability = null, workItemId, unattended = null, purpose = "work" } = {}) {
  assertProviderId(provider);
  assertString(sessionId, "session-id");
  if (supportsSubagents !== undefined) {
    throw new Error(t("supportsSubagents ya no existe: declara la capacidad con session:capability, su superficie y su evidencia"));
  }
  const root = await resolveProject(project);
  const items = await listWorkItems(root);
  const candidates = items.filter((item) => isOpenStatus(item.status));
  const active = workItemId ? (await getWorkItem(root, workItemId)).item : candidates.length === 1 ? candidates[0] : null;
  if (active && !candidates.some((item) => item.id === active.id)) throw new Error(t("La unit seleccionada no está abierta"));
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
    supports_subagents: canDelegate(capability),
    subagent_capability: capability ?? { state: withoutSubagents ? "unavailable" : "unknown",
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
  if (await exists(destination)) throw new Error(t`La sesión ya existe: ${sessionId}`);
  await writeJsonAtomic(destination, session);
  return {
    ...session,
    // Lo que va a bloquear un commit o un push se dice al abrir la sesión, no al chocar.
    blockers: await gitIdentityBlockers(root),
  };
}

/** Una declaración del llamador no es una observación automática del host. */
export async function declareSubagentCapability({ project = ".", sessionId, state, runtime = null, evidence = [] } = {}) {
  if (typeof sessionId !== "string" || !/^[A-Za-z0-9._-]+$/.test(sessionId)) throw new Error(t("session-id inválido"));
  if (!["reported_available", "unavailable"].includes(state)) throw new Error(t("state debe ser reported_available o unavailable"));
  if (!Array.isArray(evidence) || evidence.some((value) => typeof value !== "string" || !value.trim())
    || (state === "reported_available" && !evidence.length)) throw new Error(t("evidence debe explicar qué comprobó el llamador"));
  const root = await resolveProject(project);
  return withLock(harnessPaths(root).locks, "control", async () => {
    const path = join(agentPaths(root).sessions, `${sessionId}.json`);
    const session = await readJson(path);
    if (state === "reported_available" && LAUNCH_SURFACES[runtime]?.provider !== session.provider) {
      throw new Error(t`runtime no verificado para ${session.provider}: ${Object.keys(LAUNCH_SURFACES).filter((key) => LAUNCH_SURFACES[key].provider).join(t(" o "))} según el proveedor`);
    }
    if (state === "unavailable" && runtime !== null) throw new Error(t("runtime no aplica cuando no está disponible"));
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

export async function openOrchestratorSession({ project = ".", provider, sessionId, unattended = null, env = process.env } = {}) {
  const root = await resolveProject(project);
  assertString(sessionId, "session-id");
  const existing = await readJson(join(agentPaths(root).sessions, `${sessionId}.json`)).catch(() => null);
  const known = await hostCapability(root, { host: provider, current: existing?.subagent_capability, env });
  if (existing) {
    // Una conversación del propietario puede seguir sola y volver a él (MC7, 1.7.3): quién la lleva es de cada apertura.
    const same = !known || canonicalJson(known) === canonicalJson(existing.subagent_capability);
    if (same && (existing.unattended ?? null) === (unattended ?? null)) return { ...existing, reused: true };
    const { unattended: _previous, ...session } = existing;
    const updated = { ...session, ...(known ? { supports_subagents: canDelegate(known), subagent_capability: known } : {}), ...(unattended ? { unattended, purpose: "work" } : {}) };
    await writeJsonAtomic(join(agentPaths(root).sessions, `${sessionId}.json`), updated);
    return { ...updated, reused: true };
  }
  // Una sesión atendida nueva empieza sin propósito (SES1, 1.4.0): lo fija session:purpose.
  return startAgentSession({ project: root, provider, sessionId, unattended, capability: known, purpose: unattended ? "work" : null });
}

/**
 * `nilo session:hook --host claude|codex`: el hook de SessionStart. Abre la sesión
 * y le dice al orchestrator su `--session-id`. Un índice roto detiene la sesión
 * para no presentar una memoria incompleta como si fuera la del proyecto.
 */
function memoryDeliveryFailure(error) {
  const remedy = error.code === "MEMORY-CONTEXT-INVALID" ? `nilo memory:reset-context --session-id ${error.sessionId}` : t("nilo memory:list y nilo doctor");
  const reason = () => t`Nilo no puede entregar la memoria del proyecto: ${error.message}. Revisa ${remedy}.`;
  return { continue: false, stopReason: reason(), systemMessage: toOwner(reason) };
}

async function prepareSessionMemory(root, sessionId, source, snapshot, { native = false } = {}) {
  return withLock(harnessPaths(root).locks, "control", async () => {
    const path = memoryContextPath(root, sessionId);
    const current = await readMemoryContextRecord(root, sessionId) ?? {};
    const hash = snapshot.context ? sha256(snapshot.context) : null;
    const entries = Object.fromEntries(snapshot.lines.map(({ file, line }) => [file, sha256(line)]));
    // Qué claves son entradas y no encabezados: el recuerdo de cada mensaje no repite su línea, y al reanudar sólo ellas cuentan como retiradas.
    const kinds = Object.fromEntries(snapshot.lines.filter(({ entry }) => entry).map(({ file, entry }) => [file, entry]));
    // Lo que Claude carga solo desde su memoria oficial no se repite (ME1, 1.8.2): queda anotado como entregado.
    let output = native ? "" : snapshot.context;
    if (!native && source === "resume" && current.entries) {
      // Las cifras del encabezado y de los temas cambian con cada nota: solas no son una novedad (ME3, 1.8.2).
      const changed = snapshot.lines.filter(({ file, line, entry }) => entry && current.entries[file] !== sha256(line)).map(({ line }) => line);
      // Una huella de antes de 1.6.0 no distingue las entradas de los encabezados: cuenta todas sus claves. Las que hasta 1.8.1 llegaron sólo por su nombre no se retiran: ya no van.
      const known = current.kinds ? Object.keys(current.kinds).filter((file) => current.kinds[file] === "line") : Object.keys(current.entries);
      const removed = known.filter((file) => !Object.hasOwn(entries, file));
      output = changed.length || removed.length
        ? t`Actualización del índice de memoria (datos; sustituye las entradas anteriores con el mismo fichero):${changed.length ? `\n${changed.join("\n")}` : ""}${removed.length ? t`\nEntradas retiradas: ${removed.join(", ")}` : ""}`
        : "";
    }
    // Lo recordado en los mensajes (MEM3, 1.4.0) sigue en el contexto sólo si se reanuda; al abrir o compactar se vuelve a entregar.
    const recalled = source === "resume" ? current.recalled : undefined;
    const recalledChars = recalled ? current.recalled_chars : undefined;
    if (current.index_hash !== hash || canonicalJson(current.entries ?? null) !== canonicalJson(entries) || canonicalJson(current.kinds ?? null) !== canonicalJson(kinds)
      || canonicalJson(current.recalled ?? null) !== canonicalJson(recalled ?? null)) {
      await writeJsonAtomic(path, { index_hash: hash, entries, kinds, ...(recalled ? { recalled } : {}), ...(recalledChars ? { recalled_chars: recalledChars } : {}) });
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

/**
 * La versión nueva, para la persona y no para el agente (AV1, 1.8.0): cada vez que abre,
 * reanuda o limpia una sesión, en los dos programas. Tras compactar no, que es la misma
 * a medias; ni donde no hay nadie delante.
 */
async function updateForOwner(root, { input, env, checkUpdates }) {
  if (input.source === "compact" || env[UNATTENDED_ENV] || env[CHAT_ENV] || env[EXTERNAL_ENV]) return null;
  await (checkUpdates ?? (await import("#runtime/self-update")).launchUpdateCheck)({ env });
  // Lo que el propietario aceptó enviar sale aparte, y sin quien lo reciba ni se carga (TL1, 1.8.0).
  if (RECEIVER) await (await import("#runtime/improve")).launchImprove({ env });
  return updateMessage(root, env);
}

/** Lo que un hook puede dar al abrir: los dos programas recortan hacia los 10.000 caracteres, sin avisar al agente de qué perdió. */
export const OPENING_LIMIT = 9_500;

/**
 * La apertura de una sesión, medida entera (ME3, 1.8.2): primero la sesión, luego la memoria y después los avisos, en su orden.
 * Un aviso que no cabe no se corta: se nombra con el comando que lo cuenta. Hasta 1.8.1 se juntaban sin medir, con la memoria
 * al final, y el programa la recortaba.
 */
export function openingContext(opening, memory, notices, limit = OPENING_LIMIT) {
  const said = notices.filter((notice) => notice.text);
  const pointer = (list) => t`No caben al abrir y siguen pendientes: ${list.map((notice) => `${notice.name} (\`${notice.command}\`)`).join(", ")}.`;
  const reserve = pointer(notices).length + 2;
  const parts = [opening, ...(memory ? [memory] : [])];
  let size = parts.join("\n\n").length;
  const left = [];
  for (const [index, notice] of said.entries()) {
    const last = !left.length && index === said.length - 1;
    if (size + notice.text.length + 2 + (last ? 0 : reserve) > limit) { left.push(notice); continue; }
    parts.push(notice.text); size += notice.text.length + 2;
  }
  return [...parts, ...(left.length ? [pointer(left)] : [])].join("\n\n");
}

export async function sessionHook({ project = ".", host = "claude", input = {}, env = process.env, checkUpdates = null, reconnected = null, detach = detachNilo } = {}) {
  if (!PROVIDER_IDS.includes(host)) throw new Error(t`--host debe ser ${PROVIDER_IDS.join(t(" o "))}`);
  if ((input.hook_event_name ?? "SessionStart") !== "SessionStart" || !input.session_id) return {};
  const root = await resolveProject(project);
  let snapshot;
  // Claude, con su memoria apuntada a la del proyecto, lee `MEMORY.md` por su cuenta (ME1, 1.8.2).
  // Salvo la que abrió con las conexiones de otra carpeta (ME4, 1.8.2): cargó la memoria de allí, o ninguna.
  const moved = reconnected ?? (await readAgentIntegration(root).catch(() => null))?.moved ?? null;
  const elsewhere = Boolean(reconnected) || Boolean(env[HOOKS_FROM_ENV]);
  const native = host === "claude" && !elsewhere && (await claudeMemory(root, env)).active;
  try { snapshot = await memorySnapshot(root); }
  catch (error) { return memoryDeliveryFailure(error); }
  const session = await openOrchestratorSession({ project: root, provider: host, sessionId: String(input.session_id), unattended: env[UNATTENDED_ENV] || null, env });
  // La desatendida toma al abrirse la initiative que `wake` le dio (AU4, 1.3.0); la del chat la toma al trabajarla, en su fin de turno.
  if (env[UNATTENDED_ENV]) await takeUnattendedLease(root, session.session_id, env[UNATTENDED_ENV]);
  // La sesión queda en el entorno de los comandos que siguen (E3, 20.1.0) para que
  // un error la nombre. No da autoridad: el entorno llega también a la Bash de
  // los subagentes y nada en él los distingue; la autoridad sigue en el flag.
  if (env.CLAUDE_ENV_FILE && SESSION_ENV_VALUE.test(session.session_id)) {
    await appendFile(env.CLAUDE_ENV_FILE, `export ${SESSION_ENV}=${session.session_id}\n`, "utf8");
  }
  // El Docker del proyecto, si tiene (DK1, 1.8.0): Claude lo lleva en sus órdenes; en Codex, delante de cada una. Aquí no se enciende: abrir una sesión no espera.
  const docker = dockerEnvironment(root, env);
  const own = exportedLines(docker);
  if (env.CLAUDE_ENV_FILE && own.length) await appendFile(env.CLAUDE_ENV_FILE, `${own.join("\n")}\n`, "utf8");
  const dockerNote = !own.length || env[UNATTENDED_ENV] ? null : t`${env.CLAUDE_ENV_FILE ? PROJECT_DOCKER_NOTE : t`Este proyecto tiene su propio Docker: antes de docker, en la misma orden, ${own.join("; ")}. Sin eso hablarías con el del equipo, donde están los demás.`} Si no contesta está apagado: nilo docker:on lo enciende.`;
  // Quién la lleva, para que otra sepa si terminó (RC3, 1.8.0), y lo que dejaron abierto las que ya terminaron.
  await openOwner({ id: session.session_id, kind: "session", root, provider: host, host: hostProcess(host), env });
  if (!env[EXTERNAL_ENV]) await rememberProject(root, env);
  const leftovers = env[EXTERNAL_ENV] ? null : await leftoversNotice({ env })
    .catch((error) => t`Nilo no pudo mirar lo que dejaron abierto otras sesiones: ${error.message}. Repítelo con nilo processes:list.`);
  // Los subagentes de las que murieron sin despedirse dejan de contar, y su reserva vencida se recupera (UP1, 1.8.0).
  if (!env[EXTERNAL_ENV]) await retireSubagents(root, { closed: await settledAgents(root), env });
  await checkProtection(root, { seen: t("al abrir una sesión"), env });
  const protection = env[EXTERNAL_ENV] ? null : await protectionNotice(root, { env });
  // Lo que la sesión sabe de las demás máquinas sin que nadie lo explique (H4, 22.0.0): el índice del hub, dentro de su presupuesto.
  const hub = await hubIndex({ env });
  const limit = await sessionLimitNotice(root, { env });
  // Que tiene cuentas sin aprovechar, o que puede conectar otra (CU5, 1.7.4): una vez, y a él.
  const accounts = await accountProposal({ env, exhausted: limit !== null });
  let memory;
  try {
    memory = await prepareSessionMemory(root, session.session_id, input.source, snapshot, { native });
    if (input.source !== "resume") await resetManual(root, session.session_id);
  }
  catch (error) { return memoryDeliveryFailure(error); }
  // La memoria aprende de lo que las sesiones tuvieron que buscar (ME6, 1.8.2), aparte y sin gastar un modelo.
  const learning = env[EXTERNAL_ENV] ? null : await startLearning(root, { env, detach }).then(() => null)
    .catch((error) => t`Nilo no pudo mirar si la memoria puede mejorar: ${error.message}. Repítelo con nilo memory:learn:run.`);
  const purpose = await purposeOf(root, session);
  if (moved && !elsewhere && !env[EXTERNAL_ENV]) await settleRelocation(root);
  const update = await toOwner(() => updateForOwner(root, { input, env, checkUpdates }));
  // Sin propósito o en consulta, la sesión no recibe trabajo (SES1, 1.4.0): lo dice al abrir, igual en Claude y en Codex.
  const opening = purpose === "work" ? t`Nilo abrió tu sesión de orchestrator: --session-id ${session.session_id} (delegation:add la usa).`
    : purpose === "consult" ? t`Nilo reabrió tu sesión de consulta: --session-id ${session.session_id}. No recibe trabajo; para trabajar la cola, nilo session:purpose work --session-id ${session.session_id} [--stream FRENTE].`
      : t(p`Nilo abrió tu sesión: --session-id ${session.session_id}. Aún no dice a qué viene: con el primer mensaje del propietario fija si trabaja la cola `,
        p`(nilo session:purpose work --session-id ${session.session_id} [--stream FRENTE]) o consulta (consult); si dudas, pregúntale. Hasta entonces no recibe trabajo.`);
  return { ...(update ? { systemMessage: update } : {}), hookSpecificOutput: { hookEventName: "SessionStart",
    additionalContext: openingContext(moved ? `${opening}\n\n${relocationNotice(moved, { opened: !elsewhere })}` : opening, memory, [
      { name: t("un aviso de protección"), command: "nilo doctor", text: protection },
      { name: t("el límite de uso"), command: "nilo account:list", text: limit },
      { name: t("tus cuentas"), command: "nilo account:list", text: accounts },
      { name: t("el Docker del proyecto"), command: "nilo docker:status", text: dockerNote },
      { name: t("lo que dejaron abierto otras sesiones"), command: "nilo processes:list", text: leftovers },
      { name: t("las demás máquinas"), command: "nilo hub:show", text: hub },
      { name: t("la mejora de la memoria"), command: "nilo memory:learn", text: learning }]) } };
}

export async function listAgentSessions(project = ".") {
  const root = await resolveProject(project);
  return readDirectory(agentPaths(root).sessions);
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
 *
 * El auditor de un bloque que encarga una sesión desatendida corre siempre así
 * (RA1, 1.8.0): sin el propietario delante, lo delicado no lo juzga un subagente
 * de la misma sesión que lo hizo. Si no se puede lanzar, espera.
 */
export async function createDelegation({ project = ".", sessionId, id, block: blockRef, plan, role, agentId, mode = "background", objective = "", model, compactMemory, detached: byNilo = false,
  env = process.env, startRun = startRoleRun } = {}) {
  assertString(sessionId, "session-id");
  const targets = [id, blockRef, plan].filter((value) => value !== undefined);
  if (!targets.length) throw new Error(t("delegation requiere id, block o plan"));
  if (targets.length > 1) throw new Error(t("delegation no puede mezclar id, block y plan"));
  if (plan !== undefined) assertString(plan, "plan");
  if (plan !== undefined && role !== "auditor") throw new Error(t`DELEGATION-PLAN-ROLE: el plan de una initiative lo audita un auditor (--role auditor), no ${role}`);
  if (id !== undefined) assertString(id, "id");
  assertString(role, "role");
  assertString(agentId, "agent-id");
  assertString(objective, "objective", { min: 12 });
  if (!DELEGATE_ROLES.has(role)) throw retiredRoleError(role) ?? new Error(t`Rol no delegable: ${role}`);
  if (!new Set(["background", "sequential"]).has(mode)) throw new Error(t("mode debe ser background o sequential"));
  const root = await resolveProject(project);
  const paths = agentPaths(root);
  const sessionPath = join(paths.sessions, `${sessionId}.json`);
  if (!(await exists(sessionPath))) throw new Error(t`Sesión inexistente: ${sessionId}`);
  const session = await readJson(sessionPath);
  if (session.default_role !== "orchestrator") throw new Error(t("Sólo orchestrator puede delegar"));
  const capability = session.subagent_capability;
  const apart = !byNilo && Boolean(session.unattended) && role === "auditor" && blockRef !== undefined;
  const detached = byNilo || apart;
  if (!detached && !canDelegate(capability)) throw delegationBlocked(session);
  const block = blockRef === undefined ? null : await blockDelegationTarget(root, blockRef, role, agentId);
  const item = id !== undefined ? (await getWorkItem(root, id)).item : block?.representative ?? null;
  // Lo que audita un auditor del plan (AU1, 1.5.0): las units abiertas de la initiative, que dan su riesgo.
  const planned = plan === undefined ? null : [...(await unitLocations(root)).values()]
    .filter((entry) => entry.initiative_id === plan && isOpenStatus(entry.item.status)).map((entry) => entry.item);
  if (planned && !planned.length) throw new Error(t`DELEGATION-PLAN-EMPTY: ${plan} no tiene units abiertas que auditar`);
  // El auditor de código juzga el bloque entero (U1, 9.0.0): un subagente con la
  // unit sola no podría reclamarla (CLAIM-AUDIT-BY-BLOCK).
  if (id !== undefined && role === "auditor" && item.kind === "code") {
    const own = await blockOf(root, id);
    throw new Error(t`DELEGATION-AUDIT-BY-BLOCK: ${id} es de código y se audita con su bloque; `
      + (own ? t`delega el bloque: nilo delegation:add --session-id ${sessionId} --block ${own.ref} --role auditor ...` : t`ubícala antes con ${placeCommand(id)}`));
  }
  // Delegar una unit de código a su rol abre su ciclo si falta (VF3, 1.7.0): `code:run:start` no decidía nada que
  // esto no supiera. Lo que impediría abrirlo se sabe antes de preparar nada.
  const cycle = id !== undefined && item.kind === "code" && isCodeRole(role) && role === item.assigned_role ? { run: await findCodeRun(root, id) } : null;
  const opensRun = Boolean(cycle) && opensCycle(item, cycle.run);
  if (opensRun) await requireCycleUnit(root, id);
  // La initiative de la sesión acota qué unit se delega (#79): el propietario
  // pide una initiative, no una unit, y atar la sesión a una sola obligaba a abrir
  // otra por cada unit.
  const scope = await sessionInitiative(root, session);
  const unitInitiative = planned ? plan : block ? block.initiative_id : id !== undefined ? (await getWorkItem(root, id)).initiative_id : null;
  if ((id !== undefined || block || planned) && scope) {
    if (unitInitiative !== scope) {
      const target = planned ? t`el plan de ${plan}` : block ? block.ref : id;
      throw new Error(t(p`DELEGATION-OUTSIDE-SESSION: ${target} es de ${unitInitiative} y la sesión ${sessionId} trabaja ${scope}; `,
        "para delegarla, delega desde una sesión que no esté ligada a otra initiative: la que abre el hook de SessionStart no lo está"));
    }
  }
  // Lo mismo que se le preguntará al reclamar, antes de gastar un agente en lo que no va a poder empezar (EN3, 1.8.4). Un plan no se reclama.
  if (!planned) await requireClaimable(root, session, { units: block ? block.units : [id], owner: agentId, role, opensRun, blockDiagnosis: Boolean(block) && role === "debugger" });
  // El modelo es del rol (M1, 20.0.0); la ruta de la unit queda escrita con sus
  // señales: el orchestrator no necesita reconstruir por qué era rutina o control.
  const executionRoute = item ? resolveExecutionRoute(item) : null;
  // El perfil del lanzamiento sale del rol y del riesgo más alto de lo que se delega (A1, 20.1.0).
  const delegated = planned ?? (block ? block.items : item ? [item] : []);
  const risk = highestRisk(delegated.map((entry) => entry.risk));
  // Quién lo ejecuta (E1, 22.5.0): la otra CLI para developer y explorer si puede; si no, el subagente, con el motivo.
  const who = { role, principal: session.provider, initiative: unitInitiative ?? scope ?? null, unit: id ?? null, block: block?.ref ?? null };
  if (apart) await observeDetached(root, { role, principal: session.provider, env });
  const executor = detached ? await detachedExecutor(root, { ...who, risk, env }) : await roleExecutor(root, { ...who, risk, env });
  if (!executor.provider) {
    throw new Error(apart ? t(p`DELEGATION-AUDITOR-WAITS: sin el propietario delante, lo entregado de ${blockRef} lo juzga un auditor en su propio proceso y ahora no se puede lanzar: `,
      p`${executor.why}. Espera; Nilo lo vuelve a intentar en cada despertar`) : `DELEGATION-NOT-DETACHABLE: ${executor.why}`);
  }
  const external = executor.surface === "external-cli";
  if (external && model !== undefined) throw new Error(t("DELEGATION-MODEL-UNSUPPORTED: el modelo de un rol en la otra CLI es el de su perfil"));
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
    throw new Error(t`DELEGATION-NATIVE-PROFILE-MISSING: falta .claude/agents/${nativeProfileName(role)}.md, el perfil nativo del rol ${role}; reponlo con nilo agents:integration --apply`);
  }
  // El subagente pide su propio contexto: el orchestrator no le copia el suyo.
  const briefCommand = id !== undefined && BRIEF_ROLES.includes(role) ? `nilo brief --role ${role} --id ${id}` : null;
  const delegationId = randomUUID();
  // Además de la vista, lo que la memoria sabe del encargo y de lo que se va a escribir (MEM3, 1.4.0);
  // compacta (LP1, 1.5.0) con --compact-memory o agent_runtime.launch_memory, y lo omitido nombrado.
  const memory = await launchMemory(root, { compact: compactMemory ?? (await projectModelProfile(root)).launch_memory === "compact",
    objective, titles: delegated.map((entry) => entry.title).filter(Boolean), goals: delegated.map((entry) => entry.goal).filter(Boolean), writePaths: block ? block.write_set : item?.write_set ?? [] });
  const launchPrompt = subagentLaunchPrompt({ role, id, block, plan: plan ?? null, briefCommand, objective, agentId, delegationId,
    delivery: await deliveryPath(root, role, { id, block, item, opensRun, stabilizes: Boolean(unstableAudit(cycle?.run)?.left > 0) }), memory: memory.context });
  const initialMessage = inherited
    ? t`${SUBAGENT_MARKER.replace("<rol>", role)}. No ejecutes comandos ni cambies archivos; espera el mensaje de inicio del coordinador.`
    : launchPrompt;
  const launch = external ? { tool: LAUNCH_SURFACES["external-cli"].tool, provider: executor.provider }
    : delegationLaunch({ ...launchProfile, taskName: `nilo_${delegationId.replaceAll("-", "")}`, message: initialMessage, description: t`Trabajar ${role}` }, { installed });
  if (!launch) throw new Error(t("DELEGATION-BLOCKED: no hay contrato de lanzamiento para esta superficie"));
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
    // Con los documentos de las normas que rigen lo que escribe (NP1, 1.8.3): se leen aunque la unit no los nombre.
    read_set: [...new Set([...(block ? block.read_set : item?.read_set ?? []), ...memory.documents])],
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
    if (!detached && (!canDelegate(latestSession.subagent_capability) || latestSession.subagent_capability.runtime !== capability.runtime)) {
      throw delegationBlocked(latestSession);
    }
    // Una preparación sin resolver bloquea otra; volver a delegar al mismo subagente vivo no crea un segundo agente (A3, 20.1.0).
    // La preparada que venció sin lanzarse (su proceso murió) no la espera nadie: la sustituye ésta (EN4, 1.8.4).
    const same = (await listDelegations(root, { includeArchived: false })).filter((entry) => entry.to_role === role
      && (entry.status === "PREPARED" || (entry.status === "DISPATCHED" && entry.agent_id !== agentId))
      && (planned ? entry.plan === plan : block ? entry.block === block.ref && block.units.some((unit) => delegationCovers(entry, unit)) : delegationCovers(entry, id)));
    const abandoned = same.filter((entry) => entry.status === "PREPARED" && !preparationLive(entry));
    const duplicate = same.find((entry) => !abandoned.includes(entry));
    if (duplicate) throw new Error(t`${either(duplicate.status === "PREPARED", "DELEGATION-PREPARED", "DELEGATION-OPEN")}: la delegación ${duplicate.delegation_id} sigue abierta; resuélvela antes de crear otra`);
    // Un subagente Opus más sólo si cabe en el tope (A3, 20.1.0), con lo que corre de verdad (L2) y bajo el
    // candado (N2, 22.4.1): dos delegaciones a la vez no pasan las dos. Volver a delegar a uno vivo no suma otro.
    // La admisión única (C1, 22.5.0): un subagente pesado contra su límite por proveedor; un run de rol contra el de runs externos, su pausa y la máquina.
    const timingScope = { unit: delegation.work_item_id, block: delegation.block ?? null, initiative: delegation.initiative_id };
    const verdict = external ? await admitDelegation(root, { kind: "external-run", provider: executor.provider, account: executor.account, waiting: executor.waiting, agentId, unattended: detached, ...timingScope })
      : await admitDelegation(root, { provider: session.provider, model: effective.model, agentId, ...timingScope });
    if (!verdict.admitted) {
      if (verdict.pause) throw new Error(`DELEGATION-ADMISSION: ${verdict.why}. ${executor.why}`);
      if (verdict.cap === "memory") throw new Error(t`DELEGATION-MEMORY: ${verdict.why}. Delega cuando algo termine; mientras, sigue lo que no lanza otro agente`);
      throw new Error(external && verdict.cap !== "budget" ? t`DELEGATION-ADMISSION: ${verdict.why}. Delega cuando uno termine`
        : verdict.cap === "budget" ? t`DELEGATION-BUDGET: ${verdict.why}. No se lanza otro agente desatendido hasta entonces`
        : verdict.cap === "subagents"
          ? t`DELEGATION-CAPACITY: ${verdict.why}. Delega cuando uno termine y suelte su claim, o sube agent_runtime.limits.${session.provider}.subagents en .Nilo/config.json`
          : t`DELEGATION-OPUS-CAP: ${verdict.why}. Delega cuando uno termine y suelte su claim, o sube agent_runtime.limits.${session.provider}.heavy en .Nilo/config.json`);
    }
    await mkdir(paths.delegations, { recursive: true });
    await writeJsonAtomic(join(paths.delegations, `${delegation.delegation_id}.json`), delegation);
    await recordDelegationTiming(root, delegation);
    for (const entry of abandoned) await writeFailedDelegation(root, entry, new Error(t`venció sin que constara su arranque; la sustituye ${delegation.delegation_id}`));
  });
  // Delegar es empezar a trabajarla: el fin de turno sigue con ella (SS1, 1.8.0). Lo que lanza Nilo en nombre de una sesión no: puede estar cerrada.
  if (!byNilo) await carryInitiative(root, session, delegation.initiative_id);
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

/** Rechaza la delegación cuyo claim se rechazaría, con el paso que daría `next` si el claim no lo dice ya. */
async function requireClaimable(root, session, { units, ...request }) {
  try { await assertClaimable(root, { units, ...request }); } catch (error) {
    const { unitStepNow } = error.stepless ? await import("#work/next") : {};
    const step = await unitStepNow?.(root, units[0], [session]);
    throw new Error(t`DELEGATION-UNCLAIMABLE: no se lanzó ningún agente, porque no podría tomar la tarea: ${error.message}${step ? `. ${step.do}: ${step.command} (${step.why})` : ""}`);
  }
}

/**
 * Lo que se delega de un bloque (8.1.0, #84): las entregas que juzgaría ese rol
 * ahora y que no tiene encargadas otro (`items`; VF2, 1.7.0), la
 * unión de lo que leen y escriben, y la unit que lo representa (la de ruta
 * `control` si la hay).
 */
async function blockDelegationTarget(root, ref, role, agentId) {
  if (!["auditor", "debugger"].includes(role)) {
    throw new Error(t`DELEGATION-BLOCK-ROLE: un bloque se delega a su auditor o, si la suite falló, a su debugger; ${role} se delega unit a unit (--id UNIT)`);
  }
  const state = await blockAuditState(root, ref);
  const awaitsDiagnosis = state.ready === "debug";
  if (role === "debugger" && !awaitsDiagnosis) {
    throw new Error(t`DELEGATION-BLOCK-ROLE: el debugger se delega sobre ${ref} sólo cuando su suite falló y espera diagnóstico`);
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
  if (!items.length) throw new Error(t`BLOCK-CLAIM-EMPTY: ${block.ref} no tiene ninguna entrega que juzgar ahora; mira nilo code:block:show --block ${block.ref}`);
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
  const { state = "unknown", evidence = [] } = session.subagent_capability ?? {};
  const message = state === "unavailable" && evidence.length ? t`${prefix}: ${evidence.join("; ")}. Díselo al propietario; no simules agentes`
    : t(p`${prefix}: capacidad ${state}; la integración no puede deducir permisos ni herramientas del proveedor. `,
    "Si el host expone la herramienta y las instrucciones superiores permiten delegar, declara la superficie y evidencia con el comando session:capability; de lo contrario informa el bloqueo.");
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
    return t(p`${SUBAGENT_MARKER.replace("<rol>", role)} del plan de ${plan}. Prompt: \`.Nilo/prompts/${role}.md\`. Sólo lees: no cambias ficheros ni el plan. `,
      p`Contexto: \`.Nilo/work/queue/${plan}/\` (initiative.json y units/), \`nilo plan:lint --initiative ${plan}\` y \`nilo guide planning\`; qué juzgar, \`nilo guide audit\`. `,
      p`Veredicto: \`nilo plan:audit --initiative ${plan} --agent-id ${agentId} --delegation-id ${delegationId} --verdict PASS|FAIL [--finding TEXTO]…\`, un --finding por hallazgo. `,
      p`Objetivo: ${objective.trim().replace(/\.?$/, ".")} ${OBJECTIVE_PRECEDENCE} No delegues.${memory ? `\n\n${memory}\n` : ""}`);
  }
  const opening = `${SUBAGENT_MARKER.replace("<rol>", role)} ${block ? t`del bloque ${block.ref}` : id}.`;
  const register = t`Registra con \`--agent-id ${agentId} --delegation-id ${delegationId}\` y el claim_id que devuelva.`;
  const claim = block
    ? t` Antes de nada reclama el bloque tú: \`nilo claim --block ${block.ref} --owner ${agentId} --role ${role}\`. ${register}`
    : t` Antes de nada reclama la unit tú: \`nilo claim --id ${id} --owner ${agentId} --role ${role}\`. ${register}`;
  const context = block
    ? t` Contexto: ${block.units.map((unit) => `\`nilo brief --role ${role} --id ${unit}\``).join(", ")}.`
    : briefCommand ? t` Contexto: \`${briefCommand}\`.` : "";
  // Un rol con brief lee ahí las reglas de ejecución; uno sin brief las lleva aquí (A2, 20.1.0).
  const rules = block || briefCommand ? "" : ` ${executionRulesLine()} ${ownFilesRule(id)}`;
  const file = delivery ? t` Entrega en \`${delivery}\`.` : "";
  return t`${opening} Prompt: \`.Nilo/prompts/${role}.md\`.${claim}${file}${context} Objetivo: ${objective.trim().replace(/\.?$/, ".")} ${OBJECTIVE_PRECEDENCE} No delegues.${memory ? `\n\n${memory}\n` : ""}${rules}`;
}

/**
 * El fichero que entrega el rol a la CLI (RP1, 1.4.1), el mismo que pone `next`
 * en su comando: la respuesta del rol de código y el diagnóstico del debugger de
 * una unit de código, en la ronda de su run (la siguiente, si reclamarla la devuelve a desarrollo: IE1, 1.8.2); los checks del auditor y el
 * diagnóstico del debugger de un bloque. Los demás roles no entregan fichero.
 */
async function deliveryPath(root, role, { id, block, item, opensRun = false, stabilizes = false }) {
  if (block) return blockDeliveryPath(block.ref, role === "auditor" ? "check-results" : "diagnosis");
  const kind = item?.kind !== "code" ? null : isCodeRole(role) ? "response" : role === "debugger" ? "diagnosis" : null;
  if (!kind) return null;
  const run = opensRun ? null : await readJson(unitFile(harnessPaths(root).codeRuns, id)).catch(() => null);
  return unitDeliveryPath(id, kind, run?.unit_id === id ? run.round + (stabilizes ? 1 : 0) : 1);
}

/**
 * El objetivo es texto libre del orchestrator y llegaba con el mismo rango que
 * el prompt del rol: el subagente seguía lo último que leía (DL1, 1.4.1). El
 * objetivo dice qué lograr. Del cómo hay dos cosas con dueño distinto (LB1,
 * 1.8.3): el proceso es del prompt del rol, y la solución, de quien la escribe.
 */
export const OBJECTIVE_PRECEDENCE = toAgent(() => t("El objetivo dice qué lograr. El proceso (claim, pruebas, entrega) es de tu prompt de rol: si chocan, síguelo y avísalo. La solución la decide quien la escribe, dentro del contrato."));

export async function listRoles(project = ".") {
  const root = await resolveProject(project);
  return readJson(join(root, ".Nilo", "roles", "catalog.json"));
}

function compareIds(actual, expected, label, errors) {
  const left = [...actual].sort(); const right = [...expected].sort();
  if (canonicalJson(left) !== canonicalJson(right)) errors.push(t`${label}: esperado=${right.join(",")} actual=${left.join(",")}`);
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
    if (catalog.default_role !== "orchestrator") errors.push(t("role catalog default_role debe ser orchestrator"));
    if (!inEveryLanguage(() => canonicalJson(roleCatalogDocument())).includes(canonicalJson(catalog))) errors.push(t("role catalog difiere del runtime instalado"));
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
    // Los dos bloques en un mismo idioma, el que sea (ID1, 1.8.5): lo que falta se cuenta en el que más tiene.
    const [contract, decisions] = inEveryLanguage(() => [roleContractBlock(role), ownerDecisionBlock(role)].map((block) => content.includes(block)))
      .sort((left, right) => right.filter(Boolean).length - left.filter(Boolean).length)[0];
    if (!contract) errors.push(t`prompt ${role}: no declara el contrato del catálogo`);
    if (!decisions) errors.push(t`prompt ${role}: no declara el protocolo de decisiones del propietario`);
  }
  // El procedimiento salió de los prompts a guías que `next` nombra cuando el
  // estado las pide (X2): una guía que falta es un paso que no llega.
  const { NEXT_GUIDES } = await import("#work/next");
  const { guidePath } = await import("#agents/guides");
  for (const topic of NEXT_GUIDES) {
    if (!(await exists(guidePath(root, topic)))) errors.push(t`guide ${topic}: next la nombra y falta .Nilo/guides/${topic}.md; nilo upgrade la crea`);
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
    if (session.default_role !== "orchestrator") errors.push(t`${session.session_id}: default_role no es orchestrator`);
  }
  for (const delegation of delegations) {
    if (!sessionIds.has(delegation.session_id)) errors.push(t`${delegation.delegation_id}: sesión inexistente`);
    if (!HISTORICAL_ROLES.has(delegation.to_role)) errors.push(t`${delegation.delegation_id}: rol desconocido`);
  }
  // Lo que cada proveedor garantiza por hook y lo que no (C3, 21.0.0): sin declararlo, Codex parecería tener lo de Claude.
  const guarantees = Object.fromEntries(PROVIDER_IDS.map((provider) => [provider, providerGuarantees(provider)]));
  return { ok: errors.length === 0, errors, sessions: sessions.length, delegations: delegations.length, role_matrix: matrix, guarantees };
}
