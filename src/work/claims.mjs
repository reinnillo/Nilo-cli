import { mkdir, readdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { claimError } from "#core/error-class";
import { assertString, readJson, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { withControl } from "#work/control";
import { forgetClosing, noteClosing, openClosings, updateClosing } from "#work/closings";
import { either, p, t } from "#core/texts";
import { getWorkItem, outsideWriteRetention, unitWriteOutsideProblem, updateWorkItem } from "#work/work-items";
import { CLAIM_STARTS, blockDecided, claimRule, isClosed } from "#work/unit-states";
import { readHistoryAt } from "#work/history-store";
import { dependencyResolver } from "#work/dependency-graph";
import { dependencyRefs } from "#work/dependency-refs";
import { unitFile, unitKey } from "#work/unit-ref";
import { auditorIndependence, readUnitCodeRun, runAwaitsAudit } from "#work/candidate";
import { activeTestAuthorization, verifySecurityRetestPrerequisite } from "#governance/security";
import { CLOSED_RUN_STATES, unitStatusForRunState, unstableAudit } from "#execution/code-run-status";
import { applyTransition, mutateRun, withRunLock } from "#execution/code-run-transitions";
import { STABILIZE_EVENT } from "#execution/run-events";
import { codeRoleOf, codeRunStep } from "#work/code-run-step";
import { ROLE_IDS, retiredRoleError } from "#agents/roles";
import { claimWrites, readExtensions, restoreExtensions, retainingReservation, settleReservation } from "#work/reservations";
import { forgetPaused, keepPaused, readPaused } from "#work/claim-files";
import { blockOf, readBlock } from "#work/blocks";
import { placeCommand } from "#work/unit-placement";
import { blockAuditState, blockAwaitsDiagnosis, separableUnits, unitsJudgedBy } from "#work/block-state";
import { hookAgentId } from "#agents/roles";
import { phaseGate, phaseNotOpenError } from "#work/work-plan";
import { recordStage } from "#runtime/timing-ledger";
import { confirmFromClaim, holderDelegations, listDelegations, markHolderDelegationsEnded, readAgentSession } from "#agents/delegation-store";
import { carryInitiative } from "#agents/session-carry";
import { delegationCovers } from "#agents/delegation-scope";
import { expiredClaimNotice, isClaimLive, readClaimState, readLiveClaims } from "#work/claim-liveness";
import { liveBlockRunClaims } from "#work/block-runs";

async function recordClaimTiming(root, claim, endedAt = null, outcome = "ACTIVE") {
  if (!claim.timing_started_at) return;
  await recordStage(root, { id: `claim:${claim.claim_id}:${claim.work_item_id}`, kind: "claim", source: "claim",
    unit: claim.work_item_id, agent_id: claim.owner, role: claim.role,
    started_at: claim.timing_started_at, ended_at: endedAt, outcome });
}

/** Quién toma lo entregado de un bloque: su auditor, la sesión que lo acepta y, cuando la suite falló, su debugger (H2, 9.0.0). */
const BLOCK_ROLES = new Set(["auditor", "debugger", "orchestrator"]);

const KNOWN_ROLES = new Set(ROLE_IDS);

/**
 * La vida por defecto de un claim (L3, 9.0.0). Es una red, no un latido: el
 * claim vive mientras el subagente que lo tomó (SubagentStop lo suelta) o hasta
 * que su fase lo entrega. Con 15 min, un developer que trabajaba más perdía la
 * reserva si no la renovaba, y `next` le pedía renovarla a mitad del trabajo.
 */
export const DEFAULT_CLAIM_TTL_SECONDS = 4 * 60 * 60;

/** Retira los claims vencidos, con el candado `control` tomado, y dice cuáles: `active` son los que quedan y `released` lo soltado (AL3, 1.8.0). */
async function settleExpired(paths, at = Date.now()) {
  const { active, expired, expiredFiles } = await readClaimState(paths.root, at);
  if (expiredFiles.length) await mkdir(paths.recovery, { recursive: true });
  for (const { name, claim } of expiredFiles) {
    await rename(join(paths.claims, name), join(paths.recovery, `${Date.now()}-${name}`));
    await recordClaimTiming(paths.root, claim, claim.expires_at, "EXPIRED");
    for (const id of claim.work_item_ids ?? (claim.work_item_id ? [claim.work_item_id] : [])) {
      const { item } = await getWorkItem(paths.root, id);
      if (item.status === "IN_PROGRESS") {
        await updateWorkItem(paths.root, id, { status: claim.previous_status ?? "READY" }, null, { event: "claim-expire" });
      }
      await settleReservation(paths.root, item);
    }
  }
  return { active, released: expired.map(expiredClaimNotice) };
}

/** Lo soltado, en la salida de la orden que lo soltó; sin nada que contar, no aparece. */
const withReleased = (result, released) => (released.length ? { ...result, released_claims: released } : result);

/** El run de la unit, o null si falta o no se lee. */
const runOf = (root, id) => readUnitCodeRun(root, id).catch(() => null);

/**
 * La fase en que se reclamaría la unit, según su run. `opensRun`: con el ciclo que
 * abrirá quien pregunta antes de lanzar a nadie.
 *
 * El run manda sobre el estado de la unit mientras el ciclo esté abierto.
 *
 * Un run ESCALATED con la unit en READY no es una unit lista: es un ciclo que
 * agotó su presupuesto y sólo el debugger puede continuar, y reclamarla como
 * developer volvería a gastar rondas sobre el mismo fallo. La reconciliación se
 * hace aquí, y no sólo al escribir el run, porque un proyecto instalado con una
 * versión anterior ya tiene units paradas en esa contradicción y ningún rol
 * podría desbloquearlas sin editar el estado a mano. Por lo mismo, un run en
 * AUDITING con una entrega es evidencia de que hay algo que auditar, no una
 * autorización genérica basada en required_roles.
 */
async function claimPhase(root, item, role, opensRun) {
  const state = opensRun ? "DEVELOPING" : (await runOf(root, item.id))?.state;
  const status = (state && unitStatusForRunState(state, item.status)) ?? item.status;
  const awaits = role === "auditor" && ["READY", "IN_PROGRESS"].includes(status) && await runAwaitsAudit(root, { ...item, status });
  return awaits ? "AWAITING_AUDIT" : status;
}

/** ¿Decidió el planner el bloqueo de la unit? Sólo se lee de una unit BLOCKED, la única fase donde cambia quién la reclama. */
async function decidedBlock(root, item) {
  if (item.status !== "BLOCKED") return false;
  return blockDecided(item, await readHistoryAt(harnessPaths(root), item.id), await runOf(root, item.id));
}

async function allowedRole(root, item, role, owner) {
  const rule = claimRule(item, role, { decided: await decidedBlock(root, item) });
  return rule === "independent-auditor" ? (await auditorIndependence(root, item, owner)).ok : rule;
}

function assertClaimRequest({ owner, role, ttlSeconds }) {
  assertString(owner, "owner");
  assertString(role, "role");
  if (!KNOWN_ROLES.has(role)) throw retiredRoleError(role) ?? new Error(t`Rol desconocido: ${role}`);
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 30 || ttlSeconds > 86400) throw new Error(t("ttl debe estar entre 30 y 86400 segundos"));
}

/** El documento de un claim. Un claim de bloque (8.1.0) comparte `claim_id` con las demás units del bloque y lo nombra. */
function claimDocument({ claimId, id, owner, role, security, item, writeSet, ttlSeconds, block = null, testing = false }) {
  const acquired = new Date();
  return {
    schema_version: "1.2.0",
    claim_id: claimId,
    work_item_id: id,
    owner,
    role,
    security,
    previous_status: item.status,
    write_set: writeSet,
    ...(block ? { block } : {}),
    // Sólo para correr su prueba antes de llamar al auditor (JU2, 1.8.4): da permiso para eso y para nada más.
    ...(testing ? { testing } : {}),
    acquired_at: acquired.toISOString(),
    timing_started_at: acquired.toISOString(),
    expires_at: new Date(acquired.getTime() + ttlSeconds * 1000).toISOString(),
  };
}

async function writeClaim(root, paths, claim, item, event = "claim") {
  await mkdir(paths.claims, { recursive: true });
  await writeJsonAtomic(unitFile(paths.claims, claim.work_item_id), claim);
  // El retest de seguridad sigue en su estado con el claim vivo, como la
  // auditoría y el cierre: en IN_PROGRESS y con el run COMPLETED, la
  // reconciliación y `next` lo leían como un ciclo de código sin retest.
  if (CLAIM_STARTS.includes(item.status)) await updateWorkItem(root, claim.work_item_id, { status: "IN_PROGRESS" }, null, { event, actor: claim.owner });
  await forgetPaused(paths, claim.work_item_id);
  await recordClaimTiming(root, claim);
}

export async function claimWorkItem({ project = ".", id, owner, role, ttlSeconds = DEFAULT_CLAIM_TTL_SECONDS }) {
  assertClaimRequest({ owner, role, ttlSeconds });
  const root = await resolveProject(project);
  const paths = harnessPaths(root);
  // La prueba activa del hack la autoriza el Human-Gate (R3, 14.0.0). Se pregunta
  // antes del lock: si falta, Nilo añade la pregunta, y eso escribe con su propio lock.
  const activeTest = role === "hack" && (await getWorkItem(root, id)).item.security?.mode === "active"
    ? await activeTestAuthorization(root, id) : null;
  const claiming = (stabilizing) => withControl(paths.root, async () => {
    if (role === "auditor") await assertAuditedByBlock(root, id, owner);
    const { active, released } = await settleExpired(paths);
    const admitted = await admitClaim(root, paths, active, { id, owner, role, activeTest, returning: stabilizing });
    if (stabilizing) admitted.item = await stabilize(root, id, owner);
    const claim = claimDocument({ claimId: randomUUID(), id, owner, role, ttlSeconds, ...admitted });
    // El mismo agente que la soltó al parar y la vuelve a pedir conserva las rutas que había sumado (DG2, 1.8.2).
    const paused = (await readPaused(paths)).find((entry) => entry.claim.work_item_id === id && entry.claim.owner === owner && entry.claim.role === role);
    await writeClaim(root, paths, claim, admitted.item);
    if (paused && !await takenExtension(root, admitted.item, paused)) await restoreExtensions(root, id, paused.extensions);
    await confirmFromClaim(root, { owner, role, units: [id] });
    return withReleased(claim, released);
  });
  // El turno del run va siempre antes que `control`.
  return await awaitsStabilizing(root, id, role) ? withRunLock(root, id, async () => claiming(await awaitsStabilizing(root, id, role))) : claiming(false);
}

/** ¿Vuelve a desarrollo la unit al reclamarla su rol? Su entrega no se pudo juzgar por una aceptación inestable y le quedan vueltas (IE1, 1.8.2). */
async function awaitsStabilizing(root, id, role) {
  const { item } = await getWorkItem(root, id);
  return item.kind === "code" && item.status === "AWAITING_AUDIT" && role === codeRoleOf(item)
    && unstableAudit(await readUnitCodeRun(root, id))?.left > 0;
}

/**
 * Devuelve a desarrollo una entrega cuya aceptación cambia de resultado, para que el rol de la unit la estabilice (IE1, 1.8.2).
 * Nadie hizo nada mal: la vuelta no gasta intento, y tiene su propio tope (`MAX_STABILIZATIONS`). Corre con el turno del run y
 * el candado `control` de quien reclama. Devuelve la unit, lista para su claim.
 */
async function stabilize(root, id, owner) {
  await mutateRun(root, id, ({ document, log }) => {
    document.max_rounds += 1;
    applyTransition(document, STABILIZE_EVENT, { actor: owner, reason: t("su aceptación dio resultados distintos con el mismo candidato") });
    document.round += 1;
    log({ event: STABILIZE_EVENT, agentId: owner, result: document.state });
  }, { held: true });
  await updateWorkItem(root, id, { status: "READY" }, null, { event: STABILIZE_EVENT, actor: owner });
  return (await getWorkItem(root, id)).item;
}

/** La reserva viva de otra unit que ya tiene alguna de las rutas que un agente había sumado antes de su pausa, o null. */
const takenExtension = (root, item, paused) => (paused.extensions.length ? retainingReservation(root, item, paused.extensions.map((entry) => entry.path)) : null);

/**
 * Devuelve su claim al agente que hizo una pausa y vuelve a actuar (DG2, 1.8.2): el mismo claim, con las rutas que había
 * sumado, si nadie tomó la unit después y su reserva no choca con otra. Sólo lo que soltó el fin de su turno, y sólo a él: por
 * el id que le da el anfitrión (`agentId`) o por la credencial de su claim (`claimId` y `owner`). `unit` o `block` dicen de cuál
 * se trata; sin ellos, sólo si tiene uno. Devuelve las units recuperadas y, si no se pudo, `refused` con el motivo.
 */
export async function resumeClaim({ project = ".", agentId = null, claimId = null, owner = null, unit = null, block = null } = {}) {
  const root = await resolveProject(project);
  const paths = harnessPaths(root);
  await keepWorking(root, { agentId, claimId });
  const mine = ({ claim }) => (claimId ? claim.claim_id === claimId && claim.owner === owner : Boolean(agentId) && claim.agent_id === agentId);
  const named = (entries) => new Set(entries.filter(({ claim }) => (!unit || claim.work_item_id === unit) && (!block || claim.block === block)).map(({ claim }) => claim.claim_id));
  // Sin candado, lo normal: nadie está en pausa.
  if (named((await readPaused(paths)).filter(mine)).size !== 1) return { resumed: [], refused: null };
  return withControl(paths.root, async () => {
    const entries = (await readPaused(paths)).filter(mine);
    const [id] = named(entries);
    const own = entries.filter(({ claim }) => claim.claim_id === id);
    const { active } = await settleExpired(paths);
    const admitted = [];
    try {
      for (const { claim, extensions } of own) {
        const admission = await admitClaim(root, paths, active, { id: claim.work_item_id, owner: claim.owner, role: claim.role, blockDiagnosis: claim.role === "debugger" && Boolean(claim.block) });
        const taken = await takenExtension(root, admission.item, { extensions });
        if (taken) throw new Error(t`RESERVATION-CONFLICT: ${taken.unit_id} tiene ahora una ruta que ${claim.work_item_id} había sumado; espera a que se cierre`);
        admitted.push(admission);
      }
    } catch (error) { return { resumed: [], refused: error }; }
    const at = Date.now();
    for (const [index, { claim, extensions }] of own.entries()) {
      const { released_at: _at, released_via: _via, ...held } = claim;
      await writeClaim(root, paths, { ...held, resumed_at: new Date(at).toISOString(), expires_at: new Date(at + Date.parse(claim.expires_at) - Date.parse(claim.acquired_at)).toISOString() }, admitted[index].item, "claim-resume");
      await restoreExtensions(root, claim.work_item_id, extensions);
    }
    const [{ claim }] = own;
    const units = own.map((entry) => entry.claim.work_item_id);
    await confirmFromClaim(root, { owner: claim.owner, role: claim.role, units, block: claim.block ?? null, runtimeAgentId: claim.agent_id ?? null });
    return { resumed: units, refused: null };
  });
}

/** El agente que paró y sigue no pierde lo suyo por un fin de turno que se quedó apuntado (CA1, 1.8.5): deja de estarlo. */
export async function keepWorking(root, { agentId = null, claimId = null }) {
  if (!agentId && !claimId) return;
  for (const closing of await openClosings(root)) {
    if (closing.release?.via === PAUSE && closing.release.claims.some((claim) => (agentId && claim.agent_id === agentId) || (claimId && claim.claim_id === claimId))) await forgetClosing(root, closing);
  }
}

/** Antes de decidir sobre lo que hace un agente: si no tiene ninguna unit y dejó una en pausa, la recupera. */
export async function resumeIdleAgent(root, agentId) {
  await keepWorking(root, { agentId });
  if (!agentId || !(await readPaused(harnessPaths(root))).some(({ claim }) => claim.agent_id === agentId)) return;
  if (!(await readLiveClaims(root)).some((claim) => claim.agent_id === agentId)) await resumeClaim({ project: root, agentId });
}

/**
 * Una unit de código se audita desde su bloque (U1, 9.0.0): su auditor toma lo
 * entregado con `claim --block`, no la unit sola.
 */
async function assertAuditedByBlock(root, id, owner) {
  if ((await getWorkItem(root, id)).item.kind !== "code") return;
  const block = await blockOf(root, id);
  throw new Error(t`CLAIM-AUDIT-BY-BLOCK: ${id} es de código y se audita con su bloque${block
    ? `: nilo claim --block ${block.ref} --owner ${owner} --role auditor`
    : t`, y no está en ninguno: ubícala con ${placeCommand(id)}`}`);
}

/** Si `owner` tiene encargadas en el bloque sólo algunas units (sus delegaciones abiertas), cuáles; o null si nada las limita. */
async function delegatedUnits(root, ref, owner, role) {
  const open = (await listDelegations(root, { includeArchived: false })).filter((entry) => entry.block === ref && entry.agent_id === owner && entry.to_role === role
    && ["PREPARED", "DISPATCHED"].includes(entry.status));
  return open.length ? (unit) => open.some((entry) => delegationCovers(entry, unit)) : null;
}

/**
 * Quien juzga un bloque toma las entregas que se pueden juzgar ya (8.1.0, #84;
 * VF2, 1.7.0): un claim en cada una, con el mismo `claim_id`, o ninguno. Son las
 * de su rol (`unitsJudgedBy`), menos las que ya juzga otro y, si tiene una
 * delegación del bloque, sólo las que nombra. Cada una pasa la misma admisión
 * que `claim --id`, incluida la independencia: quien entregó parte de una no la
 * audita.
 */
export async function claimBlock({ project = ".", block: ref, owner, role = "auditor", ttlSeconds = DEFAULT_CLAIM_TTL_SECONDS, testing = false }) {
  assertClaimRequest({ owner, role, ttlSeconds });
  if (!BLOCK_ROLES.has(role)) {
    throw new Error(t`BLOCK-CLAIM-ROLE: lo entregado de un bloque lo toman su auditor, la sesión que lo cierra por su aceptación o, si la suite falló, su debugger; ${role} reclama unit a unit (nilo claim --id UNIT --owner ${owner} --role ${role})`);
  }
  const root = await resolveProject(project);
  const paths = harnessPaths(root);
  return withControl(paths.root, async () => {
    const block = await readBlock(root, ref);
    const state = await blockAuditState(root, block.ref);
    // El debugger entra al bloque sólo cuando su suite falló y espera diagnóstico (H2, 9.0.0).
    const debugging = role === "debugger";
    const awaitsDiagnosis = state.ready === "debug";
    if (debugging && !awaitsDiagnosis) {
      throw new Error(t`BLOCK-CLAIM-ROLE: el debugger toma ${block.ref} sólo cuando su comprobación conjunta falló y espera diagnóstico`);
    }
    if (!debugging && awaitsDiagnosis) throw blockAwaitsDiagnosis(block.ref);
    const { active, released } = await settleExpired(paths);
    // `testing`: lo que espera auditor, tomado sólo para correr su prueba antes de llamarlo (JU2, 1.8.4).
    const candidates = testing ? state.judgeable.auditor : unitsJudgedBy(state, role);
    const judging = new Set(active.filter((claim) => claim.block === block.ref).map((claim) => claim.work_item_id));
    const delegated = debugging ? null : await delegatedUnits(root, block.ref, owner, role);
    const free = candidates.filter((unit) => !judging.has(unit) && (!delegated || delegated(unit)));
    // Si todas las tiene ya otro, la admisión dice quién.
    const units = free.length ? separableUnits(state, free) : candidates.filter((unit) => judging.has(unit));
    if (!units.length) {
      throw new Error(t`BLOCK-CLAIM-EMPTY: ${block.ref} no tiene ninguna entrega que ${owner} (${role}) pueda juzgar ahora${await missingWork(root, paths, active, state)}`);
    }
    const admitted = [];
    const refused = [];
    for (const id of units) {
      try { admitted.push({ id, ...await admitClaim(root, paths, active, { id, owner, role, blockDiagnosis: debugging,
        returning: testing || role === "orchestrator" && Boolean(state.units.find((entry) => entry.unit === id)?.interfaces_changed) }) }); }
      catch (error) { refused.push(`${id}: ${error.message}`); }
    }
    if (refused.length) {
      throw new Error(t`BLOCK-CLAIM-REFUSED: ${owner} no puede tomar lo entregado de ${block.ref}; no se reclamó ninguna unit:\n${refused.map((entry) => `  - ${entry}`).join("\n")}`);
    }
    const claimId = randomUUID();
    const claims = admitted.map(({ id, ...entry }) => claimDocument({ claimId, id, owner, role, ttlSeconds, block: block.ref, testing, ...entry }));
    for (const [index, claim] of claims.entries()) await writeClaim(root, paths, claim, admitted[index].item);
    await confirmFromClaim(root, { owner, role, units, block: block.ref });
    return withReleased({ schema_version: "1.0.0", block: block.ref, claim_id: claimId, owner, role, work_item_ids: units, expires_at: claims[0].expires_at }, released);
  });
}

/** Qué le falta a cada unit abierta del bloque para poder juzgarla, y quién la continúa. */
async function missingWork(root, paths, active, state) {
  const lines = [];
  for (const entry of state.units) {
    if (entry.phase === "working") {
      const { item } = await getWorkItem(root, entry.unit);
      lines.push(t`${entry.unit}: sin entregar${await openCycleStep(paths, item, active) ?? ` (${entry.run_state ?? t("sin run")})`}`);
    } else {
      lines.push(t`${entry.unit}: entregada; ${entry.waits_for ? t`espera a ${entry.waits_for.join(", ")}` : t`la juzga ${either(entry.closer === "auditor", "un auditor", "su aceptación")}`}`);
    }
  }
  return lines.length ? `:\n${lines.map((line) => `  - ${line}`).join("\n")}` : "";
}

/**
 * Por qué no se puede reclamar una unit con su ciclo de código abierto (CL1,
 * 1.4.1): manda el run, y quien choca necesita la misma decisión que da `next`
 * (`codeRunStep`), no sólo el estado de la unit: en qué estado está el run, quién
 * lo continúa y con qué comando. Sin run abierto, nada que añadir.
 */
async function openCycleStep(paths, item, active) {
  const run = await runOf(paths.root, item.id);
  if (!run || CLOSED_RUN_STATES.has(run.state)) return null;
  const live = active.find((claim) => claim.work_item_id === item.id) ?? null;
  const step = codeRunStep(run, item.id, live && { ...live, expired: false }, item, { block: (await blockOf(paths.root, item.id))?.ref ?? null });
  const who = step.claim?.role ?? step.actor?.role ?? "orchestrator";
  return t(p`; su ciclo de código está en ${run.state} (ronda ${run.round}/${run.max_rounds}) y lo continúa el ${who}: `,
    p`${step.do}: ${step.command} (${step.why})`);
}

/**
 * Si `owner` puede tomar `id` con `role` ahora: la fase de la unit reconciliada
 * con su run, sus dependencias, el rol, la seguridad L5 y los choques con los
 * claims vivos. Devuelve la unit y lo que llevará el claim; sólo escribe la
 * reconciliación de la fase. Con `asking` no escribe nada: es la pregunta de
 * quien va a lanzar al agente (`assertClaimable`).
 */
async function admitClaim(root, paths, active, { id, owner, role, activeTest = null, blockDiagnosis = false, returning = false, asking = null }) {
  let { item } = await getWorkItem(root, id);
  // Un claim vencido devuelve la unit a su fase anterior antes de que nadie la reclame (`settleExpired`).
  if (asking?.returns_to && item.status === "IN_PROGRESS") item = { ...item, status: asking.returns_to };
  const phase = await claimPhase(root, item, role, asking?.opensRun);
  if (phase !== item.status) {
    if (!asking) await updateWorkItem(root, id, { status: phase }, null, { event: "claim-reconcile" });
    item = asking ? { ...item, status: phase } : (await getWorkItem(root, id)).item;
  }
  if (isClosed(item.status)) throw new Error(t`${id} no puede reclamarse desde ${item.status}`);
  // Una unit anterior a 11.0.0 que escribe en otro repo no se abre (G1): se lee, y la replanifica el planner.
  const outside = await unitWriteOutsideProblem(root, item);
  if (outside) throw new Error(outsideWriteRetention(id, outside));
  if (new Set(["READY", "IN_PROGRESS"]).has(item.status) && item.assigned_role && item.assigned_role !== role) {
    throw new Error(t`${id} requiere rol ${item.assigned_role}; recibió ${role}${await openCycleStep(paths, item, active) ?? ""}`);
  }
  const dependency = dependencyResolver(root);
  for (const ref of (await dependencyRefs(root))(item)) {
    const { kind, status, satisfied } = await dependency(ref, item);
    if (status === null) throw new Error(kind === "request" ? t`Petición inexistente: ${ref}` : t`Work-item inexistente: ${ref}`);
    if (!satisfied) throw new Error(t`${id} depende de ${ref} en estado ${status}`);
  }
  // Las fases anteriores son una dependencia de toda unit que se abre (A2, 9.0.0).
  const gate = (await phaseGate(root)).get(id);
  if (gate) throw phaseNotOpenError(id, gate);
  // El debugger de un bloque que espera diagnóstico entra en sus units que esperan auditoría.
  // Y quien la recibe sin juzgar: la sesión, porque cambió una interfaz suya (CT1, 1.8.0), sea cual sea su riesgo, o su rol, para estabilizarla (IE1).
  const entering = (blockDiagnosis || returning) && item.status === "AWAITING_AUDIT";
  if (!entering && !(await allowedRole(root, item, role, owner))) {
    // Por qué un auditor no puede juzgar: el código dice qué condición falló.
    const refusal = role === "auditor" && item.status === "AWAITING_AUDIT"
      ? await auditorIndependence(root, item, owner) : null;
    const cycle = refusal ? null : await openCycleStep(paths, item, active);
    throw Object.assign(new Error(t`${refusal ? `${refusal.code}: ` : ""}Rol ${role} no puede reclamar ${id} desde ${item.status}${refusal ? `; ${refusal.detail}` : ""}${cycle ?? ""}`),
      { stepless: !refusal && !cycle });
  }
  let security = null;
  if (role === "hack") {
    if (item.security.phase === "discovery" && item.write_set.length) {
      throw new Error(t("hack discovery no admite write_set de producto; opera read-only"));
    }
    if (item.status === "AWAITING_SECURITY_RETEST") {
      const prerequisite = await verifySecurityRetestPrerequisite(root, id);
      if (!prerequisite.ok) throw new Error(prerequisite.errors.join("; "));
    }
    if (item.security.mode === "active") {
      // La autorizó el propietario en el Human-Gate (R3, 14.0.0): `claimWorkItem` lo comprobó antes del lock.
      if (!activeTest) throw new Error(t`${id} es una prueba activa: la reclama el hack con nilo claim --role hack, que exige su autorización en el Human-Gate`);
      security = { mode: "active", safe_test: item.security.safe_test, authorization: { human_gate: activeTest } };
    } else {
      security = { mode: "passive", safe_test: item.security.safe_test, authorization: null };
    }
  }
  const effectiveWriteSet = role === "hack" ? [] : item.write_set;
  // Encargarle otra ronda a quien ya la tiene no es un choque: sigue con su claim.
  const conflict = active.find((claim) => claim.work_item_id === id && !(asking && claim.owner === owner && claim.role === role));
  // Sin el claim_id: es la credencial del titular y este mensaje lo lee quien choca con él.
  if (conflict) {
    throw claimError(t(p`Conflicto con claim activo de ${conflict.work_item_id} por ${conflict.owner} (${conflict.role}); `,
      p`su titular debe soltarlo antes: nilo release --id ${conflict.work_item_id ?? conflict.planning_context} --claim-id UUID --owner ${conflict.owner}`));
  }
  // Quien va a escribir no puede pisar la reserva viva de otra unit (L1, 9.0.0):
  // su write-set y sus extensiones, también la de una unit que ya entregó y
  // espera su juicio sin claim (`retainingReservation`). El debugger de un bloque sólo diagnostica su suite.
  if (!blockDiagnosis && claimWrites({ role, write_set: effectiveWriteSet }, item)) {
    const reserved = await retainingReservation(root, item, effectiveWriteSet);
    if (reserved) {
      throw new Error(t(p`RESERVATION-CONFLICT: el write-set de ${id} pisa la reserva viva de ${reserved.unit_id} `,
        p`(${reserved.holder ? `${reserved.holder.owner}, ${reserved.holder.role}` : t`${reserved.status}, con su entrega en el árbol`}); `,
        p`${id} espera a que ${reserved.unit_id} se cierre`));
    }
  }
  return { item, security, writeSet: effectiveWriteSet };
}

/**
 * Lanza el mismo rechazo que daría el claim de `owner` sobre `units` si se pidiera
 * ahora, sin escribir nada (EN3, 1.8.4): lo pregunta quien delega antes de gastar
 * un agente en algo que no va a poder empezar. `opensRun`: delegarla abre su ciclo.
 */
export async function assertClaimable(root, { units, owner, role, opensRun = false, blockDiagnosis = false }) {
  const { active, expired } = await readClaimState(root);
  for (const id of units) {
    const left = expired.find((claim) => (claim.work_item_ids ?? [claim.work_item_id]).includes(id));
    const activeTest = role === "hack" && (await getWorkItem(root, id)).item.security?.mode === "active" ? await activeTestAuthorization(root, id) : null;
    await admitClaim(root, harnessPaths(root), active, { id, owner, role, activeTest, blockDiagnosis, returning: await awaitsStabilizing(root, id, role),
      asking: { opensRun, returns_to: left ? left.previous_status ?? "READY" : null } });
  }
}

async function mutateOwnedClaim({ project, id, claimId, owner, holderEnded = false }, operation) {
  const root = await resolveProject(project);
  const paths = harnessPaths(root);
  return withControl(paths.root, async () => {
    const found = await claimFile(paths, id, claimId);
    if (!found) throw new Error(t`No hay claim activo para ${id}`);
    await ownsClaim(root, found.claim, { claimId, owner, holderEnded, strict: true });
    return operation({ root, paths, ...found });
  });
}

/** El claim que hay en `id`, sea de quien sea, con su fichero; o null. */
async function claimFile(paths, id, claimId) {
  let claimPath = unitFile(paths.claims, id);
  let claim = (await exists(claimPath)) ? await readJson(claimPath) : null;
  // Los claims de planificación no tienen work-item id. Aceptar su contexto
  // evita obligar al operador a conocer el nombre interno planning-<uuid>.
  if (!claim && await exists(paths.claims)) {
    for (const name of (await readdir(paths.claims)).filter((entry) => entry.endsWith(".json"))) {
      const candidatePath = join(paths.claims, name);
      const candidateClaim = await readJson(candidatePath);
      if (candidateClaim.work_item_id === null && candidateClaim.planning_context === id && candidateClaim.claim_id === claimId) {
        claimPath = candidatePath; claim = candidateClaim; break;
      }
    }
  }
  return claim && { claimPath, claim, claimKey: claim.work_item_id ? unitKey(claim.work_item_id) : `planning-${claim.claim_id}` };
}

/** ¿Es de quien lo pide y sigue vivo? Con `strict`, por qué no. */
async function ownsClaim(root, claim, { claimId, owner, holderEnded, strict = false }) {
  const why = claim.claim_id !== claimId || claim.owner !== owner ? t("El claim no pertenece al solicitante")
    : !holderEnded && !await isClaimLive(root, claim) ? t("El claim expiro y requiere recovery") : null;
  if (why && strict) throw new Error(why);
  return why === null;
}

/** Los claims del bloque con esa credencial: los que tomó `claim --block`. */
async function blockClaims(root, ref, claimId) {
  const paths = harnessPaths(root);
  const block = await readBlock(root, ref);
  const claims = [];
  for (const id of block.units) {
    const path = unitFile(paths.claims, id);
    const claim = (await exists(path)) ? await readJson(path) : null;
    if (claim?.block === block.ref && claim.claim_id === claimId) claims.push(claim);
  }
  if (!claims.length) throw new Error(t`No hay claim de bloque activo para ${block.ref} con ese claim_id`);
  return { block, claims };
}

/** Las units del bloque que juzga ahora mismo un claim vivo de ese rol: el de `claimId` o, sin él, cualquiera. */
export async function blockClaimUnits(root, ref, { claimId = null, role }) {
  const held = new Set((await readLiveClaims(root)).filter((claim) => claim.block === ref && claim.role === role && (!claimId || claim.claim_id === claimId)).map((claim) => claim.work_item_id));
  return (await readBlock(root, ref)).units.filter((unit) => held.has(unit));
}

/** Suelta el claim de cada unit del bloque. */
export async function releaseBlockClaim({ project = ".", block: ref, claimId, owner, via = null }) {
  const root = await resolveProject(project);
  const { block, claims } = await blockClaims(root, ref, claimId);
  const released = [];
  for (const claim of claims) released.push(await releaseClaim({ project: root, id: claim.work_item_id, claimId, owner, via }));
  return { schema_version: "1.0.0", block: block.ref, claim_id: claimId, owner, released: true, work_item_ids: released.map((claim) => claim.work_item_id) };
}

/**
 * Vías que sueltan un claim por su titular al terminar su fase (H1), al pedir el
 * debugger o al registrar su sesión (N2, 9.0.0), o al cerrar la unit.
 */
/** El fin de un turno del agente: puede ser su final o una pausa (DG2, 1.8.2). */
const PAUSE = "subagent-stop";
const HANDOFF_RELEASES = new Set(["code:run:develop", "code:run:debug:open", "code:run:debug", "done"]);

/**
 * Un claim que el arnés ya soltó al registrar la fase de su titular. Los
 * prompts instalados antes de 5.11.1 siguen pidiendo `release` después, y ese
 * `release` tiene que salir en verde: el titular hizo lo que se le pedía.
 */
async function handedOffClaim(project, id, claimId, owner) {
  const paths = harnessPaths(await resolveProject(project));
  if (!(await exists(paths.recovery))) return null;
  for (const name of (await readdir(paths.recovery)).filter((entry) => entry.endsWith(`-${unitKey(id)}-released.json`))) {
    const claim = await readJson(join(paths.recovery, name)).catch(() => null);
    if (claim?.claim_id === claimId && claim.owner === owner && HANDOFF_RELEASES.has(claim.released_via)) return claim;
  }
  return null;
}

/** Suelta un claim, con `control` tomado: lo aparta y su unit vuelve a su estado. */
async function putDown({ paths, claimPath, claim, claimKey }, via) {
  // Un claim de planificación no representa un work-item y por eso su id
  // (`planning-<uuid>`) no satisface el patrón de unidades. Para los demás,
  // resolvemos y validamos la unidad antes de mover el claim: un error no
  // puede revocar una autoridad por accidente.
  if (claim.work_item_id !== null) await getWorkItem(paths.root, claim.work_item_id);
  await mkdir(paths.recovery, { recursive: true });
  const releasedPath = join(paths.recovery, `${Date.now()}-${claimKey}-released.json`);
  const released = { ...claim, released_at: new Date().toISOString(), ...(via ? { released_via: via } : {}) };
  await rename(claimPath, releasedPath);
  if (via) await writeJsonAtomic(releasedPath, released);
  return afterPutDown(paths, released, releasedPath, via);
}

/** Lo que sigue a apartar el claim. Repetirlo no cambia nada: un corte entre lo uno y lo otro se termina así. */
async function afterPutDown(paths, released, releasedPath, via) {
  const item = released.work_item_id === null ? null : (await getWorkItem(paths.root, released.work_item_id)).item;
  await recordClaimTiming(paths.root, released, released.released_at, "RELEASED");
  if (item?.status === "IN_PROGRESS") await updateWorkItem(paths.root, item.id, { status: released.previous_status ?? "READY" }, null, { event: "release", actor: released.owner });
  if (item && via === PAUSE) await keepPaused(paths, released, await readExtensions(paths.root, item.id));
  if (item) await settleReservation(paths.root, item);
  return { ...released, released: true, released_path: releasedPath };
}

/**
 * Hace una suelta apuntada (CA1, 1.8.5), con `control` tomado; la llama quien lo toma (`#work/control`). De cada claim, sólo si
 * sigue siendo ése: si la unit la tomó otro, no se hace nada. Devuelve lo soltado, o `error` si no se pudo por otra causa, que
 * queda en el apunte.
 */
export async function settleRelease(root, closing) {
  const paths = harnessPaths(root);
  const { claims, agent_ids: agentIds = [], owners = [], via } = closing.release;
  const released = [];
  try {
    for (const { id, claim_id: claimId } of claims) {
      const found = await claimFile(paths, id, claimId);
      if (found) { if (found.claim.claim_id === claimId) released.push(await putDown({ paths, ...found }, via)); continue; }
      const half = await releasedClaim(paths, claimId, id);
      if (half) released.push(await afterPutDown(paths, half.claim, half.path, via));
    }
    if (agentIds.length || owners.length) await markHolderDelegationsEnded(root, { agentIds, owners }, closing.at);
  } catch (error) {
    await updateClosing(root, { ...closing, error: error.message });
    return { released, error };
  }
  await forgetClosing(root, closing);
  return { released };
}

/** El claim `claimId` de `id` que ya se apartó, con su fichero, o null. */
async function releasedClaim(paths, claimId, id) {
  if (!(await exists(paths.recovery))) return null;
  for (const name of (await readdir(paths.recovery)).filter((entry) => entry.endsWith(`-${unitKey(id)}-released.json`) || entry.endsWith(`-planning-${claimId}-released.json`))) {
    const path = join(paths.recovery, name);
    const claim = await readJson(path).catch(() => null);
    if (claim?.claim_id === claimId && (claim.work_item_id ?? claim.planning_context) === id) return { path, claim: { released_at: new Date().toISOString(), ...claim } };
  }
  return null;
}

/** Apunta la suelta y la hace. Con Nilo ocupado queda apuntada, y la hace quien lo tiene ocupado: `pending`. */
async function closeRelease(root, release) {
  const closing = await noteClosing(root, { release });
  try {
    const outcome = await withControl(root, (outcomes) => outcomes.get(closing.closing_id));
    if (outcome?.error) throw outcome.error;
    return { pending: false, released: outcome?.released ?? null };
  } catch (error) {
    if (error.code !== "LOCK-BUSY") throw error;
    return { pending: true, released: null };
  }
}

export async function releaseClaim({ project = ".", id, claimId, owner, via = null, holderEnded = false }) {
  try {
    // El fin de una fase (`via`) no tiene quien lo repita: se apunta antes (CA1, 1.8.5). Quien lo pide a mano, sí.
    if (via) {
      const root = await resolveProject(project);
      const found = await claimFile(harnessPaths(root), id, claimId);
      if (found && await ownsClaim(root, found.claim, { claimId, owner, holderEnded })) {
        const { pending, released } = await closeRelease(root, { claims: [{ id, claim_id: claimId, agent_id: found.claim.agent_id ?? null }], via });
        return released?.[0] ?? { ...found.claim, released: !pending, ...(pending ? { pending: true } : {}) };
      }
    }
    return await mutateOwnedClaim({ project, id, claimId, owner, holderEnded }, (held) => putDown(held, via));
  } catch (error) {
    const handedOff = await handedOffClaim(project, id, claimId, owner);
    if (handedOff) return { ...handedOff, released: true, already: true };
    throw error;
  }
}

/**
 * SubagentStop (L3, 9.0.0): suelta los claims ligados al subagente que termina.
 * Lo que entregó ya los soltó al registrarse (`code:run:develop`, el veredicto
 * del auditor): lo que queda es de quien termina sin entregar, y su unit vuelve
 * a su estado anterior. La reserva sigue la regla de siempre: viva si la unit
 * entregó, apagada si no. Hasta 8.1.0 un subagente que moría dejaba su claim
 * vivo hasta que vencía.
 */
export async function releaseAgentClaims({ project = ".", agentId } = {}) {
  if (!agentId) return { agent_id: null, released: [] };
  return { agent_id: agentId, released: await releaseHolderClaims({ project, agentIds: [agentId], via: PAUSE }) };
}

/**
 * Suelta los claims vivos de unos titulares: los ligados a `agentIds` (el id del
 * host) o tomados con `owners` (el nombre que les dio el orchestrator). Una sola
 * vía para el subagente que termina (SubagentStop) y para la sesión desatendida
 * que muere con sus subagentes dentro (AU3, 1.3.0): su unit vuelve a su estado
 * anterior y la siguiente sesión la retoma. El fin suelta también el claim que
 * superó su TTL mientras el titular vivía. Devuelve las units soltadas: ninguna si Nilo
 * estaba ocupado, que las suelta quien lo tiene ocupado (CA1, 1.8.5).
 * `claimIds` suelta claims por su id (el de un run de bloque muerto, BL2).
 * El claim del bloque que juzga un run vivo es del run (BL2, 1.3.0): lo suelta
 * su cierre, no el fin del agente que lo lanzó ni el de su sesión.
 */
export async function releaseHolderClaims({ project = ".", agentIds = [], owners = [], claimIds = [], via }) {
  const root = await resolveProject(project);
  const paths = harnessPaths(root);
  const except = await liveBlockRunClaims(root);
  const agents = new Set(agentIds.filter(Boolean));
  const names = new Set(owners.filter(Boolean));
  const ids = new Set(claimIds.filter(Boolean));
  if (!agents.size && !names.size && !ids.size) return [];
  const held = (await exists(paths.claims))
    ? (await Promise.all((await readdir(paths.claims)).filter((name) => name.endsWith(".json"))
      .map((name) => readJson(join(paths.claims, name)).catch(() => null))))
      .filter((claim) => claim && (agents.has(claim.agent_id) || names.has(claim.owner) || ids.has(claim.claim_id)) && !except.has(claim.claim_id))
    : [];
  const holders = { agentIds: [...agents], owners: [...names] };
  if (!held.length && !(await holderDelegations(root, holders)).length) return [];
  const claims = held.map((claim) => ({ id: claim.work_item_id ?? claim.planning_context, claim_id: claim.claim_id, agent_id: claim.agent_id ?? null }));
  const { pending } = await closeRelease(root, { claims, agent_ids: holders.agentIds, owners: holders.owners, via });
  return pending ? [] : claims.map((claim) => claim.id);
}

/**
 * Liga los claims `claimId` (uno, o los de un bloque) al subagente `agentId`
 * que los tomó (L1, 9.0.0). El `owner` de un claim es el nombre que le dio el
 * orchestrator; el `agent_id` es el que Claude Code pone en los hooks de ese
 * subagente, y es lo único que el gate de escritura recibe para saber quién
 * escribe. Un claim ya ligado a otro agente no se reata.
 */
export async function bindClaim({ project = ".", claimId, agentId }) {
  assertString(claimId, "claim-id"); assertString(agentId, "agent-id");
  const root = await resolveProject(project);
  const paths = harnessPaths(root);
  return withControl(paths.root, async () => {
    const bound = [];
    let held = null;
    for (const name of (await exists(paths.claims)) ? (await readdir(paths.claims)).filter((entry) => entry.endsWith(".json")) : []) {
      const path = join(paths.claims, name);
      const claim = await readJson(path).catch(() => null);
      if (claim?.claim_id !== claimId || (claim.agent_id && claim.agent_id !== agentId)) continue;
      if (!claim.agent_id) await writeJsonAtomic(path, { ...claim, agent_id: agentId, bound_at: new Date().toISOString() });
      bound.push(claim.work_item_id ?? claim.planning_context);
      held = claim;
    }
    // Ya se sabe qué agente del host es: su delegación también (DG1, 1.8.2).
    if (held?.work_item_id) await confirmFromClaim(root, { owner: held.owner, role: held.role, units: bound, block: held.block ?? null, runtimeAgentId: agentId });
    return { claim_id: claimId, agent_id: agentId, bound };
  });
}

/**
 * `nilo claim` en una línea de Bash: el binario, la ruta a `nilo.mjs` o el
 * comando del paquete.
 */
const CLAIM_COMMAND = /(?:^|[\s"'/\\])nilo(?:\.mjs)?["']?\s+claim(?:\s|$)/;

/**
 * La salida del comando de shell en la entrada de un PostToolUse, en la forma
 * de cada host (RS1, 1.3.0): Claude la da como `{ stdout, stderr }`; Codex, como
 * texto (con su cabecera de exit code) o como objeto con `output`. La única
 * lectura de esa forma: lo que se busca en ella es el JSON que imprime `nilo claim`.
 */
function shellOutput(response) {
  if (typeof response === "string") return response;
  if (!response || typeof response !== "object") return "";
  return ["stdout", "output", "aggregated_output", "formatted_output"].map((field) => response[field]).filter((value) => typeof value === "string").join("\n");
}

/** La initiative del claim recién tomado: quien lo tomó empezó a trabajarla (SS1, 1.8.0). */
async function claimedInitiative(root, claimId) {
  const directory = harnessPaths(root).claims;
  for (const name of await readdir(directory)) {
    const claim = name.endsWith(".json") ? await readJson(join(directory, name)).catch(() => null) : null;
    if (claim?.claim_id === claimId) return claim.work_item_id ? (await getWorkItem(root, claim.work_item_id)).initiative_id : claim.planning_context ?? null;
  }
  return null;
}

/**
 * El hook PostToolUse de Bash (L1, 9.0.0): tras un `nilo claim` que salió bien,
 * liga el claim al `agent_id` del subagente que lo tomó, y su sesión empieza a
 * llevar esa initiative (SS1, 1.8.0). El orchestrator no trae `agent_id`: sólo lo
 * segundo. Un claim que falló no dejó `claim_id`, y una sesión que Nilo no abrió
 * (la de un run externo) no lleva nada: la lleva la que lo lanzó.
 */
export async function claimHook({ project = ".", input = {}, env = process.env } = {}) {
  const command = String(input.tool_input?.command ?? "");
  if (input.hook_event_name !== "PostToolUse" || !CLAIM_COMMAND.test(command)) return { bound: [] };
  const claimId = shellOutput(input.tool_response).match(/"claim_id"\s*:\s*"([^"]+)"/)?.[1];
  if (!claimId) return { bound: [] };
  const root = await resolveProject(project);
  const agentId = hookAgentId(input, env);
  const bound = agentId ? await bindClaim({ project: root, claimId, agentId }) : { bound: [] };
  const session = await readAgentSession(root, input.session_id);
  if (session) await carryInitiative(root, session, await claimedInitiative(root, claimId));
  return bound;
}


/** Los claims en disco, sin tocar nada: consultar no suelta (AL3, 1.8.0). Los vencidos salen con `expired: true`. */
export async function listClaims(project = ".") {
  const { active, expired } = await readClaimState(await resolveProject(project));
  return [...active, ...expired.map((claim) => ({ ...claim, expired: true }))].map((claim) => ({ ...claim, release_id: claim.work_item_id ?? claim.planning_context }));
}

/** Suelta los claims vencidos y dice cuáles eran. */
export async function recoverClaims(project = ".") {
  const root = await resolveProject(project);
  return withControl(root, async () => (await settleExpired(harnessPaths(root))).released);
}

export async function requireExecutionClaim(project, id, { claimId, owner, role } = {}) {
  const root = await resolveProject(project);
  const { item } = await getWorkItem(root, id);
  const claim = await readJson(unitFile(harnessPaths(root).claims, item.id)).catch(() => null);
  if (!await isClaimLive(root, claim)) throw new Error("EXECUTION-CLAIM-REQUIRED");
  if (!claimId || !owner || claim.claim_id !== claimId || claim.owner !== owner || (role && claim.role !== role)) throw new Error("EXECUTION-CLAIM-IDENTITY-MISMATCH");
  const testing = claim.testing === true && item.status === "AWAITING_AUDIT";
  if (claim.work_item_id !== item.id || !(testing || await allowedRole(root, item, claim.role, claim.owner))) throw new Error("EXECUTION-CLAIM-ROLE-INVALID");
  if (JSON.stringify(claim.write_set) !== JSON.stringify(item.write_set) && claim.write_set.length) throw new Error("EXECUTION-WRITE-SET-DRIFT");
  return { item, claim };
}
