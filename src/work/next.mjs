import { readdir } from "node:fs/promises";
import { either, p, t } from "#core/texts";
import { subagentModelWarnings } from "#runtime/subagent-metrics";
import { settleStaleBlockRuns } from "#work/block-run-settle";
import { blockRunsToSettle } from "#work/block-runs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { recordStage } from "#runtime/timing-ledger";
import { readJson } from "#core/json";
import { projectTree } from "#core/project-boundary";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { unitKey } from "#work/unit-ref";
import { getWorkItem, listWorkItems, outsideWriteRetention, unitWriteOutsideProblem } from "#work/work-items";
import { gatePhase, listHumanGates, readHumanGate, unitHolds } from "#work/human-gate";
import { protectionNotice } from "#governance/host-protection";
import { liveReservations, writeDecision } from "#work/reservations";
import { measureUnownedChanges, readUnownedMeasure, recordUnownedMeasure, unownedPayload } from "#work/unowned-changes";
import { SUMMARIZED_SECTIONS, refInitiative, sessionScope } from "#work/next-relevance";
import { launchBatch } from "#work/launch";
import { admissionCause, externalCause, waitCause, waitStep } from "#work/wait-cause";
import { ownerStep } from "#work/owner-words";
import { recoverClaims } from "#work/claims";
import { finishClosings } from "#work/control";
import { closingDue, openClosings } from "#work/closings";
import { expiredClaimNotice, readClaimState } from "#work/claim-liveness";
import { readHistory } from "#work/history-store";
import { blockDecided, isOpenStatus } from "#work/unit-states";
import { dependencyResolver } from "#work/dependency-graph";
import { dependencyRefs } from "#work/dependency-refs";
import { requiredRoleStatus } from "#agents/role-requirements";
import { readCodeRun } from "#execution/code-run-store";
import { CONTRACT_AMEND_EVENT, ESCALATE_PLANNER_EVENT } from "#execution/run-events";
import { openBlockFollowUps, preexistingCitations } from "#work/block-follow-ups";
import { planAuditGate, planAuditMinUnits } from "#work/plan-audit";
import { admission, admissionCapacity, preparationLive } from "#agents/admission";
import { canDelegate } from "#agents/session-capability";
import { decidesContract, decisionRecorded } from "#execution/failure-taxonomy";
import { listFindings } from "#governance/findings";
import { resolveExecutionRoute } from "#work/execution-profile";
import { readInitiativeTree, unitPosition } from "#work/unit-placement";
import { liveInitiativeIds, liveStreams, phaseGate, readStreams, restructurePending, workTreeOrder } from "#work/work-plan";
import { acknowledgeStreamNotice } from "#work/stream-registry";
import { sessionPurpose, sessionSummary } from "#agents/session-purpose";
import { acknowledgeImportReview, importReviewNotice } from "#knowledge/note-import";
import { acknowledgeMemoryImport, memoryImportNotice } from "#knowledge/memory-import";
import { pausedInitiatives, pausedStreams } from "#work/stream-paused";
import { driftRemedy, storeDrift } from "#work/store-journal";
import { RESTRUCTURE_MARK, RESTRUCTURE_REMEDY } from "#work/phase-kinds";
import { installationRepositories, scmFor } from "#core/scm";
import { scopedList, withReadScope } from "#core/read-scope";
import { deployStep } from "#execution/deploy";
import { liveStep } from "#execution/live-step";
import { closingHelp, liveClosing } from "#work/live-closing";
import { memoryCuration } from "#knowledge/memory";
import { memoryMaintenanceStatus } from "#knowledge/memory-maintenance-status";
import { notesReviewStatus } from "#knowledge/notes";
import { memoryTransactionPending } from "#knowledge/memory-transaction";
import { explorationGate } from "#knowledge/exploration-gate";
import { explorationOfferPayload, explorationOfferReason, recordExplorationOffered } from "#knowledge/exploration-offer";
import { appsWithoutNorm, normOfferPayload, recordNormOffered } from "#work/norm-offer";
import { effectiveLaunch } from "#agents/launch-settings";
import { detachedExecutor, roleExecutor } from "#agents/role-executor";
import { listDelegations, readAgentSession, sessionInitiative } from "#agents/delegation-store";
import { delegationCovers } from "#agents/delegation-scope";
import { blockContaining } from "#work/blocks";
import { auditorRuns } from "#work/auditor-runs";
import { blockAuditState } from "#work/block-state";
import { unitLocations } from "#work/unit-storage";
import { DELEGATE_ROLE_IDS, ROLE_AGENT_ENV } from "#agents/roles";
import { modelNotices } from "#agents/model-profile";
import { highestRisk } from "#work/unit-definition";
import { isOwnerAlias, isOwnerName, loadOwnerProfile, ownerProfileBlockers } from "#governance/owner-profile";
import { gitIdentityBlockers } from "#install/git-identity";
import { contextVerdict, measureSessionContext } from "#agents/session-context";
import { agentIntegrationStatus, readAgentIntegration } from "#agents/hooks";
import { reachableRemedy } from "#governance/project-guards";
import { relocationNotice } from "#agents/relocation";
import { openView } from "#runtime/view-registry";
import { externalInput, externalNeedStep, recordProceedingWithout, unitRunsStep } from "#agents/external-need";
import { externalRunSummary, listExternalRuns, markRunsAnnounced, markStaleRuns, staleRuns, unannouncedFinishedRuns, undelivered } from "#agents/external-runs";
import { activePauses, describePause, freeAccounts } from "#agents/external-providers";
import { markUnattendedAnnounced, unannouncedFinishedUnattended, unattendedSummary } from "#autonomy/report";
import { projectAutonomy, unattendedAuthority } from "#autonomy/activation";
import { initiativesHeldByOthers } from "#agents/relay-state";
import { SUMMARY_FILE, inspectionSummary } from "#knowledge/inspection-summary";
import { UNATTENDED_ENV } from "#autonomy/machine";
import { autonomyOffer } from "#autonomy/offer";
import { updateNotice } from "#runtime/update-record";
import { RECEIVER } from "#core/improve-ledger";
import { architectureQuestionDue } from "#work/architecture-question";
import { suggestionDue } from "#work/suggestions";
import { EXTERNAL_AGENTS } from "#agents/external-catalog";
import { blockDeliveryCommand } from "#execution/delivery-input";
import { amendStep, claimActor, claimOf, codeRoleOf, codeRunStep, contractAmended, cycleClaim, decisionStep, latestOrchestratorSession, OPEN_SESSION, releaseFor, sessionRoute, stabilizeStep } from "#work/code-run-step";

/**
 * La única respuesta a "¿qué toca ahora?", en un payload que cabe en un turno.
 *
 * El preflight pedía nueve comandos y seis documentos, y de ahí el agente tenía
 * que **inferir** el siguiente paso leyendo prosa. Esa inferencia es lo primero
 * que se degrada cuando la sesión crece o se compacta: el agente no olvida las
 * reglas, olvida en qué punto del flujo está. Aquí el siguiente paso se calcula
 * del estado persistido y se entrega literal, así que reanclarlo cuesta un
 * comando y no depende de lo que recuerde.
 *
 * Su tamaño es parte del contrato: se reinyecta en cada turno.
 */

const TERMINAL_RUN_STATES = new Set(["COMPLETED", "FAILED"]);

function claimFor(claims, unitId) {
  const claim = claims.find((entry) => entry.work_item_id === unitId);
  if (!claim) return null;
  const remaining = Math.floor((Date.parse(claim.expires_at) - Date.now()) / 1000);
  return { claim_id: claim.claim_id, owner: claim.owner, role: claim.role, ...(claim.block ? { block: claim.block } : {}), expires_in_seconds: remaining,
    expired: !claim.holder_alive && (!Number.isFinite(remaining) || remaining <= 0) };
}

/**
 * Lo mínimo del enrutamiento que cabe en cada turno: la ruta de la unit, la
 * clase de su último fallo y hacia dónde lo lleva la política. El detalle y la
 * evidencia viven en `code:run:show` (`routing_trace`).
 */
function routingBrief(run, item) {
  const audit = run.debug_rounds?.findLast?.((round) => round.audit)?.audit ?? run.rounds?.findLast?.((round) => round.audit)?.audit ?? null;
  return {
    route: resolveExecutionRoute(item)?.route ?? null,
    failure_class: audit?.classification?.class ?? null,
    recovery: audit?.recovery?.route ?? null,
  };
}

/**
 * Lo que hace falta para llevar una decisión al contrato de la unit (#70): si
 * ya se cambió para este run (la entrada de `changes[]` con campos del contrato
 * nombra el run que cerró o que encontró terminado), qué limitaciones aceptó el
 * propietario mientras corría y con qué la cambia la sesión del orchestrator
 * (P1, 20.0.0; hasta 19.x, el planner de su initiative).
 */
async function amendmentContext(root, item, run, sessions) {
  if (item.kind !== "code" || !["ESCALATED", "FAILED"].includes(run?.state)) return null;
  const since = Date.parse(run.created_at);
  const accepted = (await listFindings(root, item.id)).map(({ finding }) => finding)
    .filter((finding) => finding.body?.classification === "DIRECT-CANDIDATE" && finding.lifecycle?.status === "ACCEPTED_LIMITATION"
      && Date.parse(finding.lifecycle.acceptance?.accepted_at) >= since)
    .map((finding) => finding.body.finding_id);
  return { amended: contractAmended(item, run), accepted, route: sessionRoute(sessions) };
}

/**
 * Paso de un run FAILED (#70; N1, 9.0.0). El run terminó sin arreglo: el
 * developer agotó sus FAIL y el debugger sus sesiones, o el debugger concluyó
 * que no lo tiene. Decide la sesión con el dossier (`code:run:show`): si
 * enmienda el contrato, el ciclo nuevo congela el enmendado; si lo mantiene,
 * registra su decisión y el ciclo se reabre con él. Hasta 8.1.0 el orchestrator
 * reabría el ciclo sin nadie que decidiera, y el developer repetía lo mismo.
 */
function failedRunStep(item, run, amendment, sessions = []) {
  const recovery = run.escalation?.recovery;
  if (amendment?.amended) {
    const how = run.transitions?.at(-1)?.event === CONTRACT_AMEND_EVENT ? t("terminó al enmendarse el contrato") : t("terminó FAILED y el contrato ya se enmendó");
    return { do: t("Abrir el ciclo nuevo con el contrato enmendado"), ...cycleClaim(item),
      why: t`el run ${run.run_id} ${how}; al delegarla se abre un ciclo nuevo con el contrato enmendado, que hereda la base del anterior` };
  }
  const last = run.transitions?.at(-1);
  // El developer escaló (P2, 9.0.0): su motivo es lo que hay que decidir.
  const escalated = last?.event === ESCALATE_PLANNER_EVENT ? t`el developer ${last.actor} lo escaló: ${last.reason}` : null;
  const cause = run.debug_rounds?.at(-1)?.diagnosis?.cause;
  const because = t`el run ${run.run_id} terminó FAILED${recovery ? t` tras escalar por ${recovery.class} (${recovery.route})` : ""}`
    + (escalated ? `; ${escalated}` : cause ? t`; el debugger concluyó: ${cause}` : "");
  if (decisionRecorded(item, run.transitions?.at(-1)?.at ?? run.updated_at)) {
    return { do: t("Abrir el ciclo nuevo con el contrato que se mantuvo"), ...cycleClaim(item),
      why: t`${because}; la decisión registrada después mantiene el contrato: al delegarla se abre otro ciclo con él, que hereda la base` };
  }
  const { identity } = sessionRoute(sessions);
  const keep = t`Si lo mantienes, registra la decisión (nilo decision:record --id ${item.id} ${identity} --decision TEXT) y al volver a delegarla se abre otro ciclo`;
  if (amendment && (decidesContract(recovery) || amendment.accepted.length)) return amendStep(item.id, amendment, because, keep);
  return decisionStep(item.id, sessions, { subject: t("la unit sin arreglo"), since: last?.at ?? run.updated_at, run: run.run_id, failure_class: recovery?.class ?? null,
    because: `${because}; ${escalated ? t("el developer no puede seguir sin esa decisión") : t("el developer agotó sus intentos y el debugger no lo resolvió")}`,
    then: t(p`Con el dossier (nilo code:run:show --id ${item.id}): si cambia el contrato, enmiéndalo con nilo work:update --id ${item.id} `,
      p`--from PATH --reason TEXT ${identity}; si lo mantienes, registra la decisión y al volver a delegarla se abre otro ciclo; si sólo lo decide el `,
      "propietario, pregúntalo reteniendo sólo esta unit (human-gate:add)") });
}

/**
 * Lo que ninguna regla reconoce se publica como bloqueo, con el comando que
 * guarda el informe de feedback listo. Un paso genérico escondía el callejón hasta que
 * fallaba más adelante; así se ve y se reporta en el acto.
 */
function noPathToDone(item, run, claim) {
  const live = claim && !claim.expired;
  const state = { status: item.status, kind: item.kind ?? null, risk: item.risk, run_state: run?.state ?? null,
    terminal_event: run?.transitions?.at(-1)?.event ?? null, recovery_class: run?.escalation?.recovery?.class ?? null,
    claim_role: live ? claim.role : null };
  const summary = Object.entries(state).map(([key, value]) => `${key}=${value}`).join(" ");
  const command = t(p`nilo harness:feedback --kind bug --unit ${item.id} --title "NO-PATH-TO-DONE en ${item.id}" `,
    p`--detail "next no reconoce el estado ${summary}"`);
  return {
    blocker: { code: "NO-PATH-TO-DONE", unit_id: item.id, state, command, cause: waitCause("no-path"),
      detail: t`Ninguna regla de next lleva ${item.id} a DONE desde este estado.` },
    step: { do: t("Reportar el callejón: ningún paso conocido lleva esta unit a DONE"), command,
      cause: waitCause("no-path", { unit: item.id, state }),
      why: t`next no tiene regla para ${summary}; reportarlo ahora evita descubrirlo más adelante` },
  };
}

/**
 * Units de código entregadas que no se pueden juzgar todavía (8.1.0, #84; por
 * entrega desde VF2, 1.7.0): les falta una hermana del bloque de la que dependen
 * o con la que comparten ficheros. Como las del Human-Gate, no se eligen: `next`
 * sigue con la que falta. Devuelve también el estado de cada bloque, que es su
 * paso, y las que ya juzga un run (`running`): no piden nada a nadie, así que
 * van detrás de lo que sí se puede hacer.
 */
async function blockAuditHolds(root, items, initiativeOf) {
  const states = new Map();
  const blockOfUnit = new Map();
  const holds = new Map();
  const running = new Set();
  for (const item of items.filter((entry) => entry.kind === "code")) {
    const block = await blockContaining(root, initiativeOf.get(item.id), item.id);
    if (!block) continue;
    if (!states.has(block.ref)) {
      const read = await blockAuditState(root, block.ref);
      // Los auditores que lanzó Nilo como run de una CLI (VF5, 1.7.0): se les espera como a un run del bloque.
      const auditors = read.judgeable.auditor.length ? await auditorRuns(root, block.ref) : [];
      const state = auditors.length ? { ...read, auditors } : read;
      // Un bloque BLOCKED por la suite puede citar un preexisting abierto de otro (S2, 20.1.0).
      states.set(block.ref, state.ready === "debug" ? { ...state, citations: await preexistingCitations(root, block.ref) } : state);
    }
    const state = states.get(block.ref);
    blockOfUnit.set(item.id, state);
    const entry = state.units.find((candidate) => candidate.unit === item.id);
    if (entry?.phase === "awaiting" && entry.waits_for && state.ready !== "debug") holds.set(item.id, state);
    else if (entry && (judgingRun(state, entry) || auditingRun(state, entry)?.status === "RUNNING")) running.add(item.id);
  }
  return { holds, blockOfUnit, running };
}

/** Por qué espera lo entregado de un bloque: lo que falló junto, el run que lo juzga, la hermana que falta o la aceptación inestable. */
function blockCause(state, own = null) {
  if (state.ready === "debug") return waitCause("suite-failed", { block: state.block, failures: (state.suite_failures ?? []).map((entry) => entry.id) });
  const at = { unit: own.unit, block: state.block };
  if (own.waits_for) return waitCause("block-audit", { ...at, on: own.waits_for });
  const run = judgingRun(state, own);
  if (run) return waitCause("block-audit", { ...at, run: run.run_id, kind: run.kind, since: run.started_at });
  const auditing = auditingRun(state, own);
  if (auditing?.status === "RUNNING") return waitCause("external-running", { ...at, run: auditing.run_id, agent: auditing.agent_id, since: auditing.dispatched_at });
  return waitCause("acceptance-unstable", { ...at, units: state.instability?.map((entry) => entry.unit) });
}

/** El run vivo que juzga la entrega o que, al cerrarse, lanzará su aceptación; o null. */
function judgingRun(state, entry) {
  if (entry.phase !== "awaiting" || state.ready === "debug") return null;
  const runs = state.runs ?? [];
  return runs.find((run) => run.units.includes(entry.unit)) ?? (entry.closer === "acceptance" ? runs[0] : null) ?? null;
}

/** El run del auditor que lanzó Nilo para la entrega (VF5, 1.7.0), vivo o ya terminado sin veredicto; o null. */
function auditingRun(state, entry) {
  if (entry.phase !== "awaiting" || state.ready === "debug") return null;
  const mine = (state.auditors ?? []).filter((run) => run.units.includes(entry.unit));
  return mine.find((run) => run.status === "RUNNING") ?? mine.at(-1) ?? null;
}

/**
 * El paso de una unit de código entregada, o `null` si es el de siempre (la
 * unit está trabajando). La juzga su aceptación o, si es de riesgo alto, un
 * auditor: se le delega lo que el bloque tiene de riesgo alto por juzgar, lo
 * reclama (`claim --block`) y ejecuta `code:block:audit`.
 */
function blockStep(item, claim, state, { delegations = [], sessions = [], initiative = null, expired = null, unattended = false } = {}) {
  const own = state.units.find((entry) => entry.unit === item.id);
  if (own?.phase !== "awaiting") return null;
  if (state.ready === "debug") return blockDebugStep(item, claim, state, { delegations, sessions, initiative });
  // Lo instalado no es lo del lockfile: instalar es del orchestrator, no de un subagente,
  // porque reinstala bajo los pies de quien esté probando en el árbol (H3, 9.0.0).
  if (state.ready === "install") {
    const [first] = state.dependency_drift;
    return { do: t`Instalar las dependencias antes de volver a auditar el bloque ${state.block}`, command: first.command,
      cause: waitCause("dependencies-drift", { unit: item.id, block: state.block }),
      why: t(p`${state.dependency_drift.map((entry) => entry.detail).join("; ")}. La última auditoría paró sin juzgar: ninguna unit gastó ronda. `,
        "Con lo instalado igual al lockfile lo entregado se puede volver a juzgar") };
  }
  // La prueba sólo pasa con algo que el proyecto tiene sin guardar (JU1, 1.8.4): guardarlo o quitarlo lo decide la sesión.
  if (state.ready === "save") {
    const { command, why, paths } = state.unsaved;
    return { do: t`Guardar lo que falta para juzgar el bloque ${state.block}`, command: `nilo code:block:show --block ${state.block}`, cause: waitCause("unsaved-files", { unit: item.id, block: state.block, files: paths.slice(0, 10) }),
      why: t`${why} La orden: ${command}. Ninguna unit gastó ronda; en cuanto cambie alguno, el bloque se vuelve a juzgar. Si no sabes si van en el proyecto, pregúntale al propietario` };
  }
  if (own.waits_for) {
    return { do: t`Esperar a ${own.waits_for.join(", ")}: ${item.id} se juzga después`,
      command: `nilo code:block:show --block ${state.block}`, cause: blockCause(state, own),
      why: t`${item.id} ya entregó, pero depende de ${own.waits_for.join(", ")} o comparte sus ficheros; se juzga cuando se cierren` };
  }
  // Lo juzga un run desacoplado (BL2, 1.3.0): se lee su veredicto, que sigue aunque quien lo lanzó ya no esté.
  const run = judgingRun(state, own);
  if (run) {
    const mine = run.units.includes(item.id);
    return { do: mine ? t`Esperar el veredicto de ${item.id}: lo está juzgando el run ${run.run_id}`
      : t`Esperar al run ${run.run_id} del bloque ${state.block}: al cerrarse lanza el juicio de ${item.id}`,
      command: `nilo code:block:status --run ${run.run_id} --wait`, cause: blockCause(state, own),
      why: t(p`la ${either(run.kind === "audit", "auditoría", "aceptación")} de ${run.units.join(", ") || state.block} corre desacoplada desde ${run.started_at} con su claim, y las de un bloque van `,
        "de una en una; relanzarla devolvería el mismo run. Con --wait el comando espera hasta 9 minutos; si sigue corriendo, vuelve a pedirlo") };
  }
  const live = claim && !claim.expired;
  const auditing = auditingRun(state, own);
  // Al propio auditor, si pregunta, le toca su paso y no esperarse a sí mismo.
  if (auditing?.status === "RUNNING" && process.env[ROLE_AGENT_ENV] !== auditing.agent_id) {
    return { do: t`Esperar el veredicto de ${item.id}: lo juzga el auditor ${auditing.agent_id}, que lanzó Nilo`,
      command: `nilo external:status --run ${auditing.run_id} --wait`, cause: blockCause(state, own),
      why: t`es de riesgo alto y su auditor corre en su propio proceso desde ${auditing.dispatched_at}, sin la sesión: reclama, juzga y cierra él; no delegues otro` };
  }
  const unstable = state.instability?.find((entry) => entry.unit === item.id);
  if (unstable) {
    const step = stabilizeStep(item, state.block, { left: unstable.stabilizations_left, results: unstable.results }, own.closer);
    return { ...(step.claim ? delegatedClaim(step, { delegations, sessions, initiative }, item.id, item.risk) : step), cause: blockCause(state, own) };
  }
  const last = state.units.every((entry) => state.judgeable[own.closer].includes(entry.unit));
  const together = last ? t(" Con esta entrega el bloque queda completo: también corren la aceptación de las ya cerradas y las validaciones del proyecto.") : "";
  // Sin riesgo alto la cierra su aceptación con la sesión (A1, 20.0.0), salvo que un auditor ya la haya tomado: no se lanza auditor.
  if (own.closer === "acceptance" && !(live && claim.role === "auditor" && claim.block === state.block)) {
    if (live && claim.role !== "orchestrator") {
      return releaseFor(item.id, claim, t`la sesión que cierra lo entregado de ${state.block}`, t`toca juzgar la entrega y el claim vivo de ${claim.role} lo bloquea`);
    }
    const { identity, prerequisites } = sessionRoute(sessions);
    if (own.interfaces_changed) {
      return { do: t`Devolver ${item.id} a desarrollo: cambió lo que se pasa con otra unit`,
        command: `nilo code:block:accept --block ${state.block} ${identity}`,
        ...(prerequisites.length ? { prerequisites } : {}),
        why: t(p`${item.id} entregó contra los campos de antes de ${own.interfaces_changed.join(", ")}; Nilo rechaza esa entrega sin correr su aceptación ni gastarle `,
          "una ronda, y su developer recibe los de ahora en el brief") };
    }
    return { do: t`Cerrar lo entregado del bloque ${state.block} con su aceptación`,
      command: `nilo code:block:accept --block ${state.block} ${identity}`,
      ...(prerequisites.length ? { prerequisites } : {}),
      why: t(p`${state.judgeable.acceptance.join(", ")} ya entregó y no es de riesgo alto: Nilo corre su aceptación, sin auditor; un FAIL la devuelve a su `,
        p`developer y un PASS la commitea y la cierra; la aceptación corre en el host.${together}`) };
  }
  const ended = auditing && auditing.status !== "RUNNING" ? auditing : null;
  // Un auditor cuyo run terminó sin veredicto ya no va a darlo: su delegación no se espera, se encarga otra vez.
  const audits = (entry) => entry.block === state.block && entry.to_role === "auditor" && delegationCovers(entry, item.id)
    && !(ended && entry.external_run === ended.run_id);
  const pending = preparedDelegationStep(delegations, sessions, audits);
  if (pending) return pending;
  if (live && (claim.role !== "auditor" || claim.block !== state.block)) {
    return releaseFor(item.id, claim, t`el auditor de ${state.block}`, t`toca auditar la entrega y el claim vivo de ${claim.role} lo bloquea`);
  }
  if (live && ended && claim.owner === ended.agent_id) {
    return releaseFor(item.id, claim, t`otro auditor de ${state.block}`, t`el run ${ended.run_id} de su auditor terminó ${ended.status} sin veredicto`);
  }
  const delegation = delegations.filter((entry) => entry.status === "DISPATCHED" && audits(entry))
    .sort((left, right) => Date.parse(left.dispatched_at ?? 0) - Date.parse(right.dispatched_at ?? 0)).at(-1) ?? null;
  const units = state.judgeable.auditor.join(", ");
  // La aceptación corre por el carril de la unit, sin propuesta ni aprobación (9.0.0): el host.
  const where = t("la aceptación corre en el host");
  if (live) {
    return { do: t`Auditar lo entregado de riesgo alto del bloque ${state.block}: ${where}`,
      command: blockDeliveryCommand(state.block, "auditor", `--agent-id ${claim.owner} --claim-id ${claim.claim_id} --delegation-id ${delegation?.delegation_id ?? "UUID"}`), ...claimActor(claim),
      why: t(p`el auditor juzga las que tomó, con los checks de cada una etiquetados con su unit; `,
        p`un FAIL devuelve sólo la culpable y cada PASS se commitea y se cierra; ${where}.${together}`) };
  }
  if (delegation) {
    return { do: t`Reclamar lo entregado del bloque ${state.block} como su auditor`, command: `nilo claim --block ${state.block} --owner ${delegation.agent_id} --role auditor`,
      actor: { role: "auditor", agent_id: delegation.agent_id, delegation_id: delegation.delegation_id },
      why: t`para auditar ${(delegation.work_item_ids ?? []).join(", ") || units}; lo ejecuta el subagente ${delegation.agent_id}, no el orchestrator; si no está en marcha, relánzalo con su launch_prompt` };
  }
  const session = orchestratorSession(sessions, item.id, initiative);
  // Sin el propietario delante el auditor es un proceso aparte (RA1, 1.8.0): no hace falta que la sesión pueda crear subagentes.
  const capability = unattended ? null : capabilityStep(session);
  if (capability) return capability;
  // Un claim vencido y uno que nunca existió piden lo mismo, pero no dicen lo
  // mismo: el vencido nombra al auditor que lo tenía, y se le vuelve a delegar.
  const vencido = ended?.agent_id ?? (expired?.role === "auditor" ? expired.owner : null);
  return { do: t`Delegar a un auditor lo entregado de riesgo alto del bloque ${state.block}`, delegation: delegationIntent(session, "auditor", { block: state.block, risk: blockRisk(state) }),
    command: `nilo delegation:add --session-id ${session?.session_id ?? "SESSION"} --block ${state.block} --role auditor --agent-id ${vencido ?? "ID"} `
      + "--objective TEXT",
    why: ended ? t`el run ${ended.run_id} del auditor ${vencido} terminó ${ended.status} sin veredicto: se le vuelve a delegar (${units})`
      : vencido
      ? t`el claim del auditor ${vencido} venció: se le vuelve a delegar (${units}) y lo reclama con su launch_prompt`
      : t`${units} ya entregó y es de riesgo alto: la juzga un auditor que no entregó ninguna parte; sus hermanas siguen su camino.${together}` };
}

/**
 * La comprobación conjunta del bloque falló (H2, 9.0.0): ninguna unit ha
 * fallado todavía. El debugger toma el bloque y nombra al culpable; el
 * veredicto lo aplica la siguiente auditoría.
 */
function blockDebugStep(item, claim, state, { delegations = [], sessions = [], initiative = null } = {}) {
  const pending = preparedDelegationStep(delegations, sessions, (entry) => entry.block === state.block && entry.to_role === "debugger");
  if (pending) return pending;
  const failures = (state.suite_failures ?? []).map((entry) => `${entry.id} (exit ${entry.exit_code})`).join(", ");
  const live = claim && !claim.expired;
  if (live && (claim.role !== "debugger" || claim.block !== state.block)) {
    return releaseFor(item.id, claim, t`el debugger del bloque ${state.block}`, t`la suite del bloque falló (${failures}) y el claim vivo de ${claim.role} lo bloquea`);
  }
  const delegation = delegations.filter((entry) => entry.status === "DISPATCHED" && entry.block === state.block && entry.to_role === "debugger")
    .sort((left, right) => Date.parse(left.dispatched_at ?? 0) - Date.parse(right.dispatched_at ?? 0)).at(-1) ?? null;
  if (live) {
    return { do: t`Diagnosticar la suite del bloque ${state.block} y nombrar al culpable`,
      command: blockDeliveryCommand(state.block, "debugger", `--agent-id ${claim.owner} --claim-id ${claim.claim_id} --delegation-id ${delegation?.delegation_id ?? "UUID"}`, state.awaiting), ...claimActor(claim),
      why: t(p`la comprobación conjunta del bloque falló (${failures}); ninguna unit gastó ronda: el culpable recibe el FAIL en la `,
        "siguiente auditoría, y preexisting lo pasa a seguimiento si ya fallaba sin el bloque") };
  }
  if (delegation) {
    return { do: t`Reclamar el bloque ${state.block} como su debugger`, command: `nilo claim --block ${state.block} --owner ${delegation.agent_id} --role debugger`,
      actor: { role: "debugger", agent_id: delegation.agent_id, delegation_id: delegation.delegation_id },
      why: t`para diagnosticar la suite del bloque; lo ejecuta el subagente ${delegation.agent_id}, no el orchestrator; si no está en marcha, relánzalo con su launch_prompt` };
  }
  const session = orchestratorSession(sessions, item.id, initiative);
  const delegate = `nilo delegation:add --session-id ${session?.session_id ?? "SESSION"} --block ${state.block} --role debugger --agent-id ID --objective TEXT`;
  // Un preexisting con su seguimiento abierto vale para el proyecto (S2, 20.1.0): se
  // cita en vez de pagar otro debugger, si la sesión ve que es la misma falla.
  const [citable] = state.citations?.candidates ?? [];
  if (citable) {
    const outputs = (failures) => failures.map((entry) => `${entry.id}: ${entry.output || t("(sin salida)")}`).join(" | ");
    return { do: t`Citar el diagnóstico preexisting de ${citable.block} si la suite de ${state.block} falla por lo mismo`,
      cause: blockCause(state),
      command: `nilo code:block:diagnose --block ${state.block} --cite ${citable.block} --session-id ${session?.session_id ?? "SESSION"}`,
      why: t(p`la comprobación conjunta del bloque falló (${failures}). ${citable.block} la diagnosticó preexisting `,
        p`(${citable.diagnosis?.cause ?? t("sin causa")}) y su seguimiento ${citable.follow_ups.join(", ")} sigue abierto. `,
        p`Ahora: ${outputs(state.citations.failures)}. Entonces: ${outputs(citable.failures)}. Si es la misma falla, cítala: no se lanza `,
        p`otro debugger ni se abre otro seguimiento; si no, el debugger la diagnostica: ${delegate}`) };
  }
  const capability = capabilityStep(session);
  if (capability) return capability;
  return { do: t`Delegar al debugger la suite del bloque ${state.block}`, cause: blockCause(state), delegation: delegationIntent(session, "debugger", { block: state.block, risk: blockRisk(state) }),
    command: `nilo delegation:add --session-id ${session?.session_id ?? "SESSION"} --block ${state.block} --role debugger --agent-id ID `
      + "--objective TEXT",
    why: t`la comprobación conjunta del bloque falló (${failures}) y no se sabe de qué unit es: el debugger lo diagnostica antes de otra auditoría` };
}

/**
 * Una unit BLOCKED sin ciclo de código que la gobierne (P2, 9.0.0): quien la
 * trabajaba no pudo decidir algo y la devolvió. Lo decide la sesión (P1, 20.0.0),
 * con motivo o preguntándolo al propietario reteniendo sólo esta unit; con su decisión
 * registrada después del bloqueo, la retoma quien la ejecuta (`blockDecided`, la
 * misma condición con que la tabla le admite el claim). Hasta 8.1.0 el paso
 * era leer el historial, y el rol podía preguntar él mismo al propietario.
 */
function blockedStep(item, run, { history = null, sessions = [] } = {}) {
  const blocked = [...(history?.events ?? [])].reverse().find((event) => event.to === "BLOCKED") ?? null;
  const because = blocked ? t`el ${blocked.role} ${blocked.agent_id} devolvió ${item.id} BLOCKED${blocked.reason ? `: ${blocked.reason}` : ""}`
    : t`${item.id} está BLOCKED`;
  if (blockDecided(item, history, run)) {
    return { do: t("Devolver la unit a su rol con la decisión registrada"), ...claimOf(item.id, item.assigned_role),
      why: t`${because}; la decisión ya está registrada (decisions de la unit), y con ella el rol la retoma` };
  }
  return decisionStep(item.id, sessions, { subject: t("el bloqueo"), because, since: blocked?.recorded_at ?? null, by: blocked?.agent_id ?? null,
    then: t(p`Si sólo lo decide el propietario, pregúntalo con nilo human-gate:add reteniendo sólo ${item.id} (affects); `,
      "con la decisión registrada, el rol la retoma") });
}

/** Una unit devuelta sin poder seguir, mientras nadie decida; con la decisión registrada la retoma su rol. */
async function blockedCause(root, item) {
  if (item.status !== "BLOCKED") return null;
  const history = await readHistory(root, item.id);
  if (blockDecided(item, history, await readCodeRun(root, item.id).catch(() => null))) return null;
  const blocked = [...(history?.events ?? [])].reverse().find((event) => event.to === "BLOCKED");
  return waitCause("unit-blocked", { since: blocked?.recorded_at, by: blocked?.agent_id });
}

function unitStep(item, roles, run, claim, context = {}) {
  if (context.block) {
    const step = blockStep(item, claim, context.block, { delegations: context.delegations, sessions: context.sessions, initiative: context.initiative,
      expired: context.expired, unattended: context.unattended });
    if (step) return step;
  }
  if (run && !TERMINAL_RUN_STATES.has(run.state)) return codeRunStep(run, item.id, claim, item, context);
  const live = claim && !claim.expired;
  if (run?.state === "FAILED" && ["BLOCKED", "READY", "IN_PROGRESS"].includes(item.status)) return failedRunStep(item, run, context.amendment, context.sessions);
  if (item.status === "BLOCKED") return blockedStep(item, run, context);
  if (item.status === "AWAITING_AUDIT") {
    const pending = roles.find((entry) => entry.status === "REQUIRED");
    if (item.kind === "code") {
      return { do: t`Delegar ${pending?.role ?? "auditor"} para auditar el candidato`,
        command: `nilo code:run:start --id ${item.id}`,
        why: pending?.reason ?? t("la unit espera auditoría independiente") };
    }
    // Una unit general de riesgo alto: el auditor juzga la entrega y su PASS la cierra.
    if (live && claim.role === "auditor") {
      return { do: t("Registrar el veredicto del auditor sobre la entrega"),
        command: `nilo history:record --id ${item.id} --role auditor --outcome PASS|FAIL|BLOCKED --agent-id ${claim.owner}`, ...claimActor(claim),
        why: t("la unit espera auditoría independiente; el PASS la lleva a DONE") };
    }
    if (live) return releaseFor(item.id, claim, t("el auditor"), t("la unit espera auditoría independiente y el claim vivo la bloquea"));
    return { do: t("Reclamar la unit como auditor"), ...claimOf(item.id, "auditor"),
      why: pending?.reason ?? t("la unit espera auditoría independiente de un agente distinto del que entregó") };
  }
  if (item.status === "AWAITING_SECURITY_RETEST") {
    if (live && claim.role === "hack") {
      return { do: t("Registrar el retest de seguridad"),
        command: `nilo history:record --id ${item.id} --role hack --outcome COMPLETED|BLOCKED --agent-id ${claim.owner}`, ...claimActor(claim),
        why: t("la unit espera el retest de la mitigación") };
    }
    if (live) return releaseFor(item.id, claim, "hack", t("la unit espera el retest de seguridad"));
    return { do: t("Reclamar la unit como hack para el retest"), ...claimOf(item.id, "hack"), why: t("la unit espera el retest de la mitigación") };
  }
  if (item.kind === "code" && (item.status === "READY" || item.status === "IN_PROGRESS")) {
    return { do: t`Delegar la unit a ${codeRoleOf(item)}, que abre su ciclo`, ...cycleClaim(item), why: t`unit kind=code en ${item.status} sin ciclo abierto: delegarla lo abre` };
  }
  if (item.status === "READY" || item.status === "IN_PROGRESS") {
    if (live) {
      return { do: t`Registrar la entrega de ${claim.role} cuando termine`,
        command: `nilo history:record --id ${item.id} --role ${claim.role} --outcome COMPLETED|BLOCKED --agent-id ${claim.owner}`, ...claimActor(claim),
        why: t`${claim.owner} tiene el claim de ${claim.role}; la entrega se registra con su agent_id` };
    }
    return { do: t("Reclamar la unit con el rol que va a trabajarla"), ...claimOf(item.id, item.assigned_role), why: t`unit en ${item.status} sin claim activo` };
  }
  return null;
}

/** El paso de una unit parada, para quien iba a delegarla (EN3, 1.8.4): el mismo que le daría una decisión entera. */
export async function unitStepNow(root, id, sessions) {
  const { item } = await getWorkItem(root, id);
  const run = await readCodeRun(root, id).catch(() => null);
  const history = await readHistory(root, id);
  return unitStep(item, requiredRoleStatus(item, history, run), run, null, { amendment: await amendmentContext(root, item, run, sessions), sessions, history });
}

/**
 * Sin units abiertas, lo que sigue es escribir las del pedido con la sesión
 * (F1, 15.0.0; desde 20.0.0, también un pedido de varias units: no hay planner).
 */
function firstUnitStep(sessions, elsewhere = 0) {
  const { identity, prerequisites } = sessionRoute(sessions);
  // W1: la unit en un fichero, validada entera de una vez.
  return { do: t("Planificar el pedido: escribir sus units"),
    command: `nilo work:add --from PATH ${identity}`,
    ...(prerequisites.length ? { prerequisites } : {}),
    alternatives: [`nilo work:quick ${identity} --goal TEXT --file FILE --test COMMAND`], cause: waitCause("no-work"),
    why: t(p`${elsewhere ? t`las units abiertas (${elsewhere}) las trabaja otra sesión; ésta puede empezar otro pedido` : t("no hay units abiertas")}. Un pedido pequeño (hasta 3 ficheros con nombre, sin riesgo alto) se crea y se lanza con work:quick, en una orden. Las units de los demás las escribes tú con tu sesión, una por work:add: PATH es un JSON (goal, kind, `,
      "placement y, con kind=code, code_unit y execution_profile; el resto se deriva), en una initiative existente o nueva ",
      "(placement.initiative, un slug; una nueva declara el frente de su pedido, placement.stream { id, title }). --dry-run valida sin escribir y work:add devuelve todos los errores juntos; Nilo asigna la ",
      "referencia de la unit (<initiative>/U-000)") };
}

/**
 * Lo que trabajan otras sesiones vivas (AU4, 1.3.0), con qué y con cuántas units
 * abiertas (EI3, 1.8.0): quien sólo mira lo lee para saber que hay trabajo en marcha.
 */
async function elsewherePayload(root, held, { items, initiativeOf, claims, sessionId }) {
  return Promise.all(Object.entries(held).map(async ([initiative, lease]) => {
    const open = items.filter((item) => isOpenStatus(item.status) && initiativeOf.get(item.id) === initiative);
    const working = open.filter((item) => claimFor(claims, item.id));
    return { initiative, holder: lease.holder,
      ...(lease.unattended ? { unattended: lease.unattended, takeover: `nilo autonomy:takeover --session-id ${sessionId ?? "ID"}` } : {}), until: lease.expires_at,
      title: (await readInitiativeTree(root, initiative))?.tree.title ?? initiative, provider: (await readAgentSession(root, lease.holder))?.provider ?? null,
      open_units: open.length, working: working.map((item) => ({ unit: item.id, goal: item.goal, role: claimFor(claims, item.id).role })) };
  }));
}

/** Lo que ve quien mira sin sesión cuando todo lo abierto es de otras: se dice quién lo lleva, no que haya que planificar. */
function elsewhereStep(busy) {
  const titles = busy.map((entry) => entry.title).join(", ");
  return waitStep(waitCause("other-session", { initiatives: busy.map((entry) => entry.initiative), holders: [...new Set(busy.map((entry) => entry.holder))] }), {
    do: t`Esperar a la sesión que trabaja ${titles}`,
    why: t(p`todo lo abierto lo trabaja otra sesión viva (${busy.map((entry) => t`${entry.initiative}: ${entry.holder}, hasta ${entry.until}`).join("; ")}). `,
      "Para empezar otro pedido, pide next con el id de tu sesión (--session-id)") });
}

/**
 * Una unit que escribe fuera de la instalación no se abre (G1, 11.0.0): la
 * sesión la replanifica dentro, o la retira. Sale cuando no queda otro trabajo
 * que abrir; antes es un bloqueo.
 */
function outsideWriteStep(sessions, unitId, problem) {
  const { identity, prerequisites } = sessionRoute(sessions);
  return { do: t`Replanificar ${unitId}: escribe fuera de la instalación`,
    command: `nilo work:update --id ${unitId} --from PATH --reason TEXT ${identity}`,
    alternatives: [`nilo work:remove --id ${unitId} --reason TEXT ${identity}`],
    ...(prerequisites.length ? { prerequisites } : {}), cause: waitCause("outside-writes", { unit: unitId }),
    why: t`${outsideWriteRetention(unitId, problem)}. PATH trae el write_set (y el code_unit) dentro de la instalación` };
}

/**
 * Un árbol anterior al estándar vigente no admite units nuevas: antes de
 * planificar más en él, la sesión lo reescribe declarado (fases tipadas y,
 * desde 19.0.0, el propósito y la publicación de la initiative). Sus units ya creadas se
 * siguen eligiendo; esto sólo sale cuando no queda trabajo elegible.
 */
function restructureStep(sessions, pending) {
  const { prerequisites, identity } = sessionRoute(sessions);
  return { do: t`Reestructurar ${pending.initiative_id} con el estándar vigente`,
    command: `nilo work:plan:write --plan PATH ${identity}`,
    ...(prerequisites.length ? { prerequisites } : {}), cause: waitCause("legacy-tree", { initiative: pending.initiative_id, missing: pending.errors.length }),
    why: t(p`${pending.initiative_id} es un árbol anterior al estándar vigente${pending.reason ? ` (${pending.reason})` : ""}: sus units se siguen trabajando, `,
      p`pero no admite units nuevas hasta que work:plan:write lo reescriba con ${RESTRUCTURE_REMEDY} y sin ${RESTRUCTURE_MARK}. `,
      p`Le falta: ${pending.errors.join("; ")}. Una unit sin kind o sin rol no cabe en ninguna fase tipada: termínala en este árbol `,
      "o abre el trabajo nuevo en otra initiative") };
}

/**
 * El almacén de trabajo cambió por fuera de sus comandos (I1, 10.0.0): lo que
 * `next` deduciría de él vendría de una edición a mano, así que va antes que
 * todo. Lo resuelve el orchestrator, que es quien tiene el árbol de trabajo.
 */
const driftCause = (code, drift) => waitCause(code, { files: drift.slice(0, 5).map((entry) => entry.path), total: drift.length });

function outOfBandStep(drift) {
  // Otro comando está escribiendo y no soltó el almacén a tiempo (AL2, 1.8.0): no hay nada que restaurar.
  if (drift.every((entry) => entry.problem === "unverified")) {
    return { do: t("Volver a pedir el siguiente paso: otro comando de Nilo está escribiendo"), command: "nilo next", cause: driftCause("store-busy", drift),
      why: drift.map((entry) => driftRemedy(entry)).join("; ") };
  }
  return { do: t("Restaurar el almacén de trabajo cambiado por fuera de sus comandos"),
    command: "nilo work:verify", cause: driftCause("store-drift", drift),
    why: t(p`${drift.length} fichero(s) de .Nilo/work no son lo que escribió su último comando según el diario: ${drift.map(driftRemedy).join("; ")}. `,
      "work:verify los lista con su remedio; una unit o un árbol sólo cambian con work:add, work:update, work:remove o work:plan:write") };
}

/**
 * Las initiatives con un plan grande que espera su auditoría: el momento de
 * recordar que el proyecto no se ha explorado (EI1, 1.8.0).
 */
async function largePlans(root, planGate, open, initiativeOf) {
  if (!planGate.size) return [];
  const min = await planAuditMinUnits(root);
  return [...planGate.keys()].filter((initiative) => open.filter((item) => initiativeOf.get(item.id) === initiative).length > min);
}

/** ¿Se ha terminado ya algún trabajo en este proyecto? Lo cerrado, o su historial si ya se archivó. */
async function workFinished(root, items) {
  return items.some((item) => item.status === "DONE")
    || (await scopedList(join(harnessPaths(root).work, "history"))).some((entry) => entry.isDirectory() && entry.name !== "events");
}

/** Lo que `next` dice de la exploración: el informe, la limpieza por planificar y los pedidos aprobados. */
function explorationPayload(exploration) {
  const value = pruneEmpty({ report: exploration.report.exists ? { file: "EXPLORACION.md", stale: exploration.report.stale || null } : null,
    apply: exploration.apply ? { unit: exploration.apply, command: "nilo explore:apply --session-id SESSION",
      why: t`el propietario respondió el lote: con ${exploration.apply} reclamada, planificas la limpieza autorizada` } : null,
    requests: exploration.requests });
  return Object.keys(value).length ? { exploration: { ...value, guide: "explore" } } : {};
}

/** El último claim de la unit, si lo último que le pasó fue vencer (y no soltarse). */
async function lastExpiredClaim(root, unitId) {
  const recovery = harnessPaths(root).recovery;
  if (!(await exists(recovery))) return null;
  const suffix = `-${unitKey(unitId)}.json`;
  const released = `-${unitKey(unitId)}-released.json`;
  const latest = (await readdir(recovery))
    .filter((name) => /^\d+-/.test(name) && (name.endsWith(suffix) || name.endsWith(released)))
    .sort((left, right) => Number(right.split("-")[0]) - Number(left.split("-")[0]))[0];
  if (!latest || latest.endsWith(released)) return null;
  return readJson(join(recovery, latest)).catch(() => null);
}

/** El rol cuya delegación ejecuta el comando: la ronda de código es del rol de la unit. */
const delegatedRole = (subcommand, item) => ({ "code:run:develop": codeRoleOf(item), "code:run:debug": "debugger" })[subcommand];

/** La delegación DISPATCHED más reciente del rol en la unit, de ese agente si se nombra. */
function openDelegation(delegations, unitId, role, agentId = null) {
  return delegations.filter((entry) => delegationCovers(entry, unitId) && entry.to_role === role && entry.status === "DISPATCHED"
    && (agentId === null || entry.agent_id === agentId))
    .sort((left, right) => Date.parse(left.dispatched_at ?? 0) - Date.parse(right.dispatched_at ?? 0)).at(-1) ?? null;
}

/**
 * Con quién está la unit ahora: el rol de su delegación abierta más reciente
 * (un subagente trabajándola), si no el del claim y, sin ninguno de los dos, el
 * orchestrator, que es quien tiene la sesión.
 */
function actorRole(delegations, unitId, claim) {
  return latestDelegation(delegations, (entry) => delegationCovers(entry, unitId))?.to_role ?? (claim && !claim.expired ? claim.role : null) ?? "orchestrator";
}

/** La delegación DISPATCHED más reciente de las que cumplen `matches`. */
function latestDelegation(delegations, matches) {
  return delegations.filter((entry) => entry.status === "DISPATCHED" && matches(entry))
    .sort((left, right) => Date.parse(left.dispatched_at ?? 0) - Date.parse(right.dispatched_at ?? 0)).at(-1) ?? null;
}

/** La initiative de la sesión indicada, o null si no trabaja ninguna. */
async function sessionFocus(root, sessions) {
  const latest = latestOrchestratorSession(sessions);
  const initiative = await sessionInitiative(root, latest);
  return initiative ? { initiative_id: initiative, session_id: latest.session_id } : null;
}

/**
 * Lo que una decisión sabe de los agentes: las delegaciones abiertas y la sesión
 * que pregunta. Sólo las abiertas y sólo esa sesión: un proyecto con historia
 * acumula miles de delegaciones cerradas y cientos de sesiones (N1, 1.0.25).
 */
async function knownAgents(root, sessionId) {
  const session = sessionId ? await readAgentSession(root, sessionId) : null;
  return { delegations: await listDelegations(root, { includeArchived: false }), sessions: session ? [session] : [] };
}

/**
 * El claim de un rol delegado lo toma el subagente con su agent_id (#61): el
 * claim_id es la credencial de quien trabaja y un segundo claim del mismo rol
 * choca, así que el orchestrator no puede tomarlo en su nombre. Con la
 * delegación abierta, el paso nombra al subagente y el claim de su
 * launch_prompt; sin ella, lo que toca es delegar.
 */
/** La sesión del orchestrator que puede delegar la unit: una de su initiative la puede delegar (#79). */
function orchestratorSession(sessions, unitId, initiative = null) {
  const orchestrators = sessions.filter((session) => session.default_role === "orchestrator");
  return orchestrators.find((entry) => entry.work_item_id === unitId)
    ?? orchestrators.find((entry) => initiative && entry.initiative_id === initiative)
    ?? orchestrators.find((entry) => !entry.work_item_id && entry.planning_context === undefined) ?? null;
}

function preparedDelegationStep(delegations, sessions, matches) {
  const ids = new Set(sessions.filter((session) => session.default_role === "orchestrator").map((session) => session.session_id));
  const pending = delegations.find((entry) => entry.status === "PREPARED" && matches(entry));
  if (!pending) return null;
  return { do: t("Resolver la delegación preparada"), command: "nilo delegation:list",
    why: !preparationLive(pending)
      ? t`la preparación de ${pending.delegation_id} venció sin confirmarse y ya no retiene el tope de subagentes Opus; confirma la respuesta del host si el subagente arrancó; si no, delega otra vez y la nueva la cierra`
      : ids.has(pending.session_id)
      ? t`la delegación ${pending.delegation_id} está preparada y no consta que su agente arrancara: lánzalo con la llamada de su launch (en Claude Code el arranque se anota solo; en otro host, delegation:started) o ciérrala como bloqueada`
      : t`la delegación ${pending.delegation_id} de otra sesión sigue preparada; no crees otra hasta resolverla` };
}

function capabilityStep(session) {
  if (!session) return OPEN_SESSION;
  const capability = session.subagent_capability;
  if (canDelegate(capability)) return null;
  if (capability?.state === "unavailable") return { do: t("Informar el bloqueo de delegación"), command: "nilo session:list",
    cause: waitCause("delegation-unavailable", { session: session.session_id, since: capability.reported_at }),
    why: capability.evidence?.length ? t`DELEGATION-BLOCKED: ${capability.evidence.join("; ")}; no simules agentes`
      : t("DELEGATION-BLOCKED: el llamador reportó que el host no permite delegar; no simules agentes") };
  return { do: t("Comprobar la capacidad de delegar"), command: `nilo session:capability --session-id ${session.session_id} --state STATE --runtime RUNTIME --evidence TEXT`,
    why: t("la capacidad es desconocida; comprueba herramienta, superficie e instrucciones superiores antes de declararla; omite runtime si no está disponible") };
}

/**
 * Lo que un paso que delega va a delegar (N1, 22.4.1), puesto donde se crea el
 * paso: el rol, la unit o el bloque, el riesgo que fija su perfil y la sesión
 * que delega con su proveedor. El tope, el lote y la vista lo leen de aquí;
 * hasta 22.4.0 volvían a sacar el rol y si era bloque del texto del comando, y
 * el proveedor de la primera sesión de la lista.
 */
function delegationIntent(session, role, { unit = null, block = null, risk = null }) {
  return { role, ...(block ? { block } : { unit }), risk, session_id: session.session_id, provider: session.provider ?? null };
}

/** El riesgo de un bloque: el más alto de sus units, el mismo con el que `delegation:add` fija el perfil. */
const blockRisk = (state) => highestRisk(state.units.map((entry) => entry.risk));

function delegatedClaim(fullStep, { delegations, sessions, initiative = null }, unitId, risk = null) {
  const { claim: { role, owner, opens } = {}, ...step } = fullStep;
  if (!DELEGATE_ROLE_IDS.includes(role)) return step;
  const named = owner === "OWNER" ? null : owner;
  const pending = preparedDelegationStep(delegations, sessions, (entry) => delegationCovers(entry, unitId) && entry.to_role === role && (!named || entry.agent_id === named));
  if (pending) return pending;
  const delegation = openDelegation(delegations, unitId, role, named);
  // Ya la tiene delegada, pero su ciclo no está abierto: sólo falta abrirlo.
  if (delegation && opens) return { do: t("Abrir el ciclo de la unit para quien ya la tiene delegada"), command: opens, why: t`${step.why}; la tiene ${delegation.agent_id}` };
  if (delegation) {
    return { ...step, command: step.command.replace(`--owner ${owner}`, `--owner ${delegation.agent_id}`),
      actor: { role, agent_id: delegation.agent_id, delegation_id: delegation.delegation_id },
      why: t`${step.why}; lo ejecuta el subagente ${delegation.agent_id}, no el orchestrator; ${delegation.agent_ended_at ? t`la delegación está parada desde ${delegation.agent_ended_at}: ` : t("si no está en marcha, ")}relánzalo con su launch_prompt` };
  }
  const session = orchestratorSession(sessions, unitId, initiative);
  const capability = capabilityStep(session);
  if (capability) return capability;
  return { do: t`Delegar la unit al ${role}, que la reclama con su agent_id`, delegation: delegationIntent(session, role, { unit: unitId, risk }),
    command: `nilo delegation:add --session-id ${session?.session_id ?? "SESSION"} --id ${unitId} --role ${role} --agent-id ${named ?? "ID"} `
      + "--objective TEXT",
    why: t`${step.why}; el claim lo toma el subagente con su launch_prompt, no el orchestrator` };
}

/**
 * La admisión de lo que delega el paso (N2, 22.4.1), en lectura: la misma
 * decisión que `delegation:add` toma bajo el candado, con el modelo que
 * correría de verdad y descontando lo que `next` ya propone (`reserved`).
 */
async function intentAdmission(root, intent, sessions, capacity, reserved = 0) {
  if (!intent) return null;
  // Un rol que ejecuta la otra CLI es un run externo (E1, C1, 22.5.0): cuenta contra los runs de su proveedor, su pausa y la máquina.
  if (intent.executor?.surface === "external-cli") return admission(await capacity(), { kind: "external-run", provider: intent.executor.provider, account: intent.executor.account, waiting: intent.executor.waiting, reserved });
  const surface = sessions.find((session) => session.session_id === intent.session_id)?.subagent_capability?.runtime ?? null;
  const { settings } = await effectiveLaunch(root, { provider: intent.provider, surface, role: intent.role, risk: intent.risk });
  return admission(await capacity(), { provider: intent.provider, model: settings.model, reserved });
}

/**
 * Con el tope de subagentes Opus lleno (A3, 20.1.0), `next` no propone otra
 * delegación Opus: el paso espera, nombra a las vivas y deja pasar lo que no
 * espera a un Opus. `delegation:add` la rechazaría igual.
 */
/**
 * Quién ejecuta lo que el paso delega (E1, 22.5.0): la decisión única de
 * `roleExecutor`, que sólo lee lo observado. Va en la intención del paso.
 * `capacity` y `reserved` son lo que el lote ya midió y propone: con eso se
 * reparte entre cuentas también dentro de un mismo `next` (CU2, 1.7.4).
 */
async function withExecutor(root, step, initiative = null, { capacity = null, reserved = null } = {}) {
  if (!step?.delegation) return step;
  const executor = await roleExecutor(root, { role: step.delegation.role, principal: step.delegation.provider, initiative, risk: step.delegation.risk ?? null,
    unit: step.delegation.unit ?? null, block: step.delegation.block ?? null, capacity, reserved });
  const unlaunched = step.delegation.role === "auditor" && step.delegation.block ? (await detachedAuditor(root, step.delegation, initiative)).refused : null;
  return { ...step, ...(unlaunched ? { why: t`${step.why} Nilo no lo lanza solo: ${unlaunched}.` } : {}),
    delegation: { ...step.delegation, executor: { provider: executor.provider, ...(executor.account ? { account: executor.account } : {}), surface: executor.surface, why: executor.why,
      ...(executor.waiting ? { waiting: executor.waiting } : {}) } } };
}

/** Quién juzgaría sin la sesión (VF5, 1.7.0) y, si ahora no se puede lanzar, por qué: la misma decisión que `launchAuditor`, en lectura. */
async function detachedAuditor(root, { role, provider, risk = null, block = null }, initiative) {
  const executor = await detachedExecutor(root, { role, principal: provider, initiative, risk, block });
  if (!executor.provider) return { executor, refused: executor.why };
  const verdict = admission(await admissionCapacity(root, Date.now(), { unattended: true }), { kind: "external-run", provider: executor.provider, account: executor.account, waiting: executor.waiting });
  return { executor, refused: verdict.admitted ? null : verdict.why, until: verdict.until ?? null };
}

/**
 * El auditor de lo de riesgo alto cuando el propietario no está (RA1, 1.8.0):
 * siempre en su propio proceso. Si ahora no se puede lanzar, la entrega espera y
 * lo demás sigue; no se juzga dentro de la sesión que la encargó. `wake` lo
 * vuelve a intentar en cada tick.
 */
async function unattendedAuditorStep(root, step, item, initiative) {
  const { block } = step.delegation;
  const { executor, refused, until } = await detachedAuditor(root, step.delegation, initiative);
  if (refused) {
    return { do: t`Esperar a que se pueda lanzar el auditor de ${block}`, command: "nilo status", capped: true,
      cause: waitCause("auditor-unavailable", { unit: item.id, block, reason: refused, until }), ...(until ? { until } : {}),
      why: t(p`${item.id} es de riesgo alto y el propietario no está: lo juzga un auditor en su propio proceso, nunca un subagente de esta sesión. Ahora no se puede lanzar: ${refused}. `,
        "Sigue con lo que no espera a esto; Nilo lo vuelve a intentar en cada despertar") };
  }
  return { ...step, why: t`${step.why} Sin el propietario delante, el comando lo lanza en su propio proceso.`,
    delegation: { ...step.delegation, executor: { provider: executor.provider, ...(executor.account ? { account: executor.account } : {}), surface: executor.surface, why: executor.why } } };
}

async function cappedDelegation(root, step, item, sessions, capacity, initiative = null, unattended = false) {
  if (unattended && step?.delegation?.role === "auditor" && step.delegation.block) return unattendedAuditorStep(root, step, item, initiative);
  step = await withExecutor(root, step, initiative, { capacity });
  const verdict = await intentAdmission(root, step?.delegation, sessions, capacity);
  if (!verdict || verdict.admitted) return step;
  const cause = { ...admissionCause(verdict, step.delegation), unit: item.id };
  if (verdict.cap === "budget") {
    return { do: t`Esperar a que el presupuesto de ${verdict.budget.provider} deje sitio antes de delegar ${item.id} al ${step.delegation.role}`, command: "nilo status", capped: true, cause,
      ...(verdict.until ? { until: verdict.until } : {}),
      why: t`${verdict.why}. Mientras, sigue lo que no lanza otro agente (agent_runtime.budget lo cambia)` };
  }
  if (verdict.cap === "memory") {
    return { do: t`Esperar a que la máquina tenga memoria antes de delegar ${item.id} al ${step.delegation.role}`, command: "nilo status", capped: true, cause,
      why: t`${verdict.why}. Mientras, sigue lo que no lanza otro agente` };
  }
  if (verdict.pause) {
    return { do: t`Esperar a que vuelva ${step.delegation.executor.provider}:${step.delegation.executor.account} antes de delegar ${item.id} al ${step.delegation.role}`, command: "nilo status", capped: true, cause,
      ...(verdict.until ? { until: verdict.until } : {}),
      why: t`${verdict.why}. ${step.delegation.executor.why}. Mientras, sigue lo que no espera a esto` };
  }
  const what = verdict.kind === "external-run" ? t`un run de ${step.delegation.executor.provider}` : verdict.cap === "heavy" ? t("un subagente pesado") : t("un subagente");
  return { do: t`Esperar a que termine ${what} antes de delegar ${item.id} al ${step.delegation.role}`, command: "nilo status", capped: true, cause,
    ...(verdict.until ? { until: verdict.until } : {}),
    why: t`la admisión está llena: ${verdict.why}. Cuando haya sitio, ${step.command}; mientras, sigue lo que no espera a esto (agent_runtime.limits lo cambia)` };
}

/**
 * El lote lanzable con el comando de cada unit (L4, 9.0.0): el mismo que daría
 * su paso (`delegation:add`, o el claim del subagente ya delegado), para que el
 * orchestrator las delegue a la vez. Lo que espera va con su motivo; también lo
 * que pasaría de un tope de la admisión: todos los subagentes vivos, los
 * pesados (A3, 20.1.0) y los runs externos, descontando lo que el propio lote ya
 * propone. En una sesión desatendida, además, el lote no pasa de
 * `agent_runtime.limits.unattended_batch` units nuevas (CO1, 1.5.0): el resto
 * espera con motivo `capacity`, en orden del árbol.
 */
async function launchPayload(root, { agents, capacity, unattended = false, reserved = { subagents: 0, heavy: 0, external: 0, accounts: {} }, ...context }) {
  const batch = await launchBatch(root, context);
  if (!batch || (!batch.units.length && !batch.waiting.length)) return null;
  const waiting = [...batch.waiting];
  const batchLimit = unattended ? (await capacity()).unattended_batch : 0;
  let launched = 0;
  const units = [];
  for (const { write_set: _writeSet, opens, ...entry } of batch.units) {
    const step = await withExecutor(root, delegatedClaim({ do: t`Lanzar ${entry.unit}`, ...(opens ? cycleClaim({ id: entry.unit, assigned_role: entry.role }) : claimOf(entry.unit, entry.role)),
      why: t`lista en la fase ${batch.phase}, sin dependencias abiertas y con su write-set libre` }, { ...agents, initiative: batch.initiative }, entry.unit,
      entry.risk ?? (await getWorkItem(root, entry.unit)).item.risk), batch.initiative, { capacity, reserved });
    if (!step.actor && batchLimit > 0 && launched >= batchLimit) {
      waiting.push({ unit: entry.unit, reason: "capacity", detail: t`la sesión desatendida lanza ${batchLimit} units a la vez (agent_runtime.limits.unattended_batch)`,
        cause: waitCause("capacity", { cap: "unattended-batch", limit: batchLimit }) });
      continue;
    }
    const verdict = await intentAdmission(root, step.delegation, agents.sessions, capacity, reserved);
    if (verdict && !verdict.admitted) {
      waiting.push({ unit: entry.unit, reason: ["budget", "memory"].includes(verdict.cap) ? verdict.cap : verdict.kind === "external-run" ? "admission" : verdict.cap === "heavy" ? "opus-cap" : "capacity",
        detail: verdict.why, ...(verdict.until ? { until: verdict.until } : {}), cause: admissionCause(verdict, step.delegation) });
      continue;
    }
    reserve(reserved, verdict);
    if (!step.actor) launched += 1;
    units.push({ ...entry, command: step.command, ...(step.actor ? { actor: step.actor } : {}), ...(step.delegation ? { delegation: step.delegation } : {}) });
  }
  return { initiative: batch.initiative, phase: batch.phase, units, ...(waiting.length ? { waiting } : {}) };
}

/** El subagente que tiene la unit: desde cuándo, según su delegación o su claim. */
function actorCause({ item, claim, step: { actor } }, delegations) {
  const delegation = openDelegation(delegations, item.id, actor.role, actor.agent_id);
  return waitCause("agent-working", { unit: item.id, role: actor.role, agent: actor.agent_id, since: delegation?.dispatched_at ?? claim?.acquired_at });
}

/** Descuenta de cada tope lo que un agente admitido ya va a ocupar. */
function reserve(reserved, verdict) {
  if (verdict?.kind === "external-run") {
    const key = `${verdict.provider}:${verdict.account}`;
    reserved.external += 1;
    reserved.accounts[key] = (reserved.accounts[key] ?? 0) + 1;
  }
  else if (verdict) { reserved.subagents += 1; if (verdict.heavy) reserved.heavy += 1; }
}

/**
 * Lo que puede ir a la vez de otras initiatives (VF6, 1.7.0).
 *
 * El lote es de una initiative, así que con su última unit en marcha la sesión
 * esperaba aunque hubiera otra lista que no se pisaba con ella. Aquí van las de
 * las demás que la sesión puede trabajar (`candidates`: sin pausar, sin otra
 * sesión y dentro de lo que se le fijó), con las comprobaciones del lote —las
 * reservas, la escritura y la aceptación, también contra lo que `next` ya
 * propone— y hasta llenar la admisión, que no sube. Es una oferta: ni es el paso
 * ni hace seguir el turno.
 */
async function parallelPayload(root, { candidates, chosen, launch, agents, capacity, unattended, items, initiativeOf, ...context }) {
  // Primero lo de su initiative: mientras quede algo que lanzar, no se ofrece lo de otra.
  if ((launch?.units ?? []).some((entry) => !entry.actor)) return null;
  const current = launch?.initiative ?? context.initiative;
  const byId = new Map(items.map((item) => [item.id, item]));
  const taken = (id) => ({ unit: id, item: byId.get(id), write_set: byId.get(id)?.write_set ?? [] });
  const beside = (launch?.units ?? []).map((entry) => taken(entry.unit));
  const reserved = { subagents: 0, heavy: 0, external: 0, accounts: {} };
  if (chosen?.step?.delegation) {
    if (!beside.some((entry) => entry.unit === chosen.item.id)) beside.push(taken(chosen.item.id));
    reserve(reserved, await intentAdmission(root, chosen.step.delegation, agents.sessions, capacity));
  }
  // El tope de lanzamientos de una desatendida (CO1, 1.5.0) cuenta también el paso que ya se propone.
  const limit = unattended ? ((await capacity()).unattended_batch || Infinity) - (chosen?.step?.delegation ? 1 : 0) : Infinity;
  if (limit <= 0) return null;
  const units = [];
  for (const initiative of new Set(candidates.map((item) => initiativeOf.get(item.id)))) {
    if (!initiative || initiative === current) continue;
    const batch = await launchPayload(root, { ...context, initiative, items, initiativeOf, agents, capacity, unattended: false, reserved, beside });
    for (const { delegation, ...entry } of batch?.units ?? []) {
      beside.push(taken(entry.unit));
      // La que ya tiene a quien la trabaje no se ofrece; la que no se puede delegar desde esta sesión, tampoco.
      if (!delegation || units.length >= limit) continue;
      units.push({ initiative, ...entry, executor: delegation.executor?.surface });
    }
    if (units.length >= limit || (batch?.waiting ?? []).some((entry) => ADMISSION_WAITS.has(entry.reason))) break;
  }
  return units.length ? { units, why: t("listas en otras initiatives y sin escritura ni aceptación en común con lo que está en marcha: puedes lanzarlas a la vez, cada una con su command; no son tu paso ni alargan el turno") } : null;
}

/** Los motivos de espera del lote que dicen que no cabe otro agente. */
const ADMISSION_WAITS = new Set(["budget", "memory", "admission", "opus-cap", "capacity"]);

/**
 * Sustituye los marcadores por lo que el estado ya sabe: el claim vivo cuando
 * el comando actúa con él, y la delegación DISPATCHED del rol que lo ejecuta.
 * El `--owner` de un claim es quien va a reclamar: el de un rol delegado lo
 * resuelve `delegatedClaim`.
 */
/** Comandos que firma la sesión (planificar y cerrar un bloque por su aceptación): su identidad la escribe `sessionRoute`, no el claim de la unit. */
const PLANNING_COMMANDS = new Set(["work:add", "work:update", "work:remove", "work:plan:write", "decision:record", "human-gate:add", "code:block:accept"]);

function withKnownValues(step, claim, agents, unitId, item = null) {
  if (!step?.command || PLANNING_COMMANDS.has(step.command.split(" ")[1])) return step;
  if (step.claim) return delegatedClaim(step, agents, unitId, item?.risk ?? null);
  const role = delegatedRole(step.command.split(" ")[1], item);
  const delegation = role && openDelegation(agents.delegations, unitId, role);
  const acting = claim && !claim.expired && step.command.includes("--claim-id UUID");
  // Lo que se sabe va también en campos (F0, 1.8.0): quien lo necesite no lo saca del texto del comando.
  const values = { ...(acting ? { claim_id: claim.claim_id, owner: claim.owner } : {}),
    ...(delegation ? { agent_id: delegation.agent_id, delegation_id: delegation.delegation_id } : {}) };
  let command = step.command;
  const used = {};
  for (const [key, marker] of Object.entries(VALUE_MARKERS)) {
    if (!values[key] || !marker.test(command)) continue;
    command = command.replace(marker, `$1 ${values[key]}`);
    used[key] = values[key];
  }
  return Object.keys(used).length ? { ...step, command, values: used } : step;
}

/** El marcador que cada valor sustituye en un comando. */
const VALUE_MARKERS = Object.freeze({ claim_id: /(--claim-id) UUID(?= |$)/, owner: /(--owner) OWNER(?= |$)/, agent_id: /(--agent-id) ID(?= |$)/, delegation_id: /(--delegation-id) UUID(?= |$)/ });

/** Bloqueos que ya existen y van a aparecer más adelante si nadie los mira. `repositories`: la topología de la decisión. */
async function blockersFor(root, { repositories }) {
  const blockers = [];
  if (!(await exists(harnessPaths(root).config))) {
    blockers.push({ code: "NILO-NOT-INSTALLED", detail: t("no hay .Nilo/config.json en esta raíz"), command: "nilo init", cause: waitCause("installation") });
  }
  // Los seguimientos que abrieron las auditorías (H2, 9.0.0): no detienen nada, los encauza la sesión (P1, 20.0.0).
  for (const followUp of await openBlockFollowUps(root)) {
    if (followUp.kind === "repeated-failures") {
      blockers.push({ code: "REPEATED-FAILURES", block: followUp.block, follow_up: followUp.id, detail: followUp.detail, command: "nilo failures:list", cause: waitCause("follow-up", { since: followUp.opened_at }),
        why: t("míralos juntos: el que se repite se convierte en una comprobación con nilo failures:check, que la prueba contra lo que reprobó, y los demás se descartan con nilo failures:dismiss") });
      continue;
    }
    blockers.push({ code: "BLOCK-FOLLOW-UP", block: followUp.block, follow_up: followUp.id, detail: followUp.detail,
      command: "nilo work:add --from PATH --session-id SESSION", cause: waitCause("follow-up", { since: followUp.opened_at }),
      why: t(p`encauza ${followUp.id}: registra la validación o crea la unit de seguimiento y enlázala `,
        p`(nilo finding:add --finding-id ${followUp.id} --classification RELATED-FOLLOW-UP --target-id UNIT)`) });
  }
  blockers.push(...(await ownerProfileBlockers(root)).map((blocker) => ({ ...blocker, cause: waitCause("owner-profile") })));
  const identity = await gitIdentityBlockers(root, { repositories });
  // Lo que impediría entregar se dice antes del primer encargo (PC1, 1.8.0); con un ciclo ya abierto lo comprueba quien abre el
  // siguiente, y la decisión no lanza procesos (RD3, 1.6.0). Con cuentas en el perfil, la identidad ya la dice su bloqueo.
  const started = (await scopedList(harnessPaths(root).codeRuns)).length > 0;
  const ready = started ? { ok: true } : await scmFor(root, { repositories }).readiness(["."]);
  if (!ready.ok && !(identity.length && ready.code === "SCM-IDENTITY-MISSING")) {
    // La orden es de git, no de Nilo: va en el texto, y `command` sigue siendo siempre un comando suyo.
    blockers.push({ code: ready.code, detail: t`${ready.detail}. La orden: ${ready.command}`, ...(ready.owner_decision ? { owner_decision: true } : {}), cause: waitCause("repository", { command: ready.command }) });
  }
  blockers.push(...identity.map((blocker) => ({ ...blocker, cause: waitCause("git-identity") })));
  // Sin la integración, el agente no se reancla ni se mide el contexto: se dice con el comando que la instala.
  if (await exists(harnessPaths(root).config)) {
    const integration = await agentIntegrationStatus(root);
    if (integration.status !== "current") {
      blockers.push({ code: integration.code ?? "AGENT-INTEGRATION-STALE", detail: integration.detail, command: integration.command, cause: waitCause("agent-integration") });
    }
  }
  return { blockers: blockers.map((blocker) => reachableRemedy(blocker)) };
}

/**
 * Units retenidas por el Human-Gate: `id → ids de las preguntas que las
 * retienen`. Una unit lo está si una pregunta pendiente de su initiative la
 * afecta en su fase, o si depende de otra retenida: su prerequisito no avanza
 * hasta que el propietario responda. Esperar no retiene claims ni para el resto.
 * `asked` dice desde cuándo espera cada pregunta.
 */
async function humanGateHolds(root, items, initiativeOf, refs, base = new Map()) {
  const gates = new Map();
  for (const initiative of new Set(items.map((item) => initiativeOf.get(item.id)).filter(Boolean))) {
    gates.set(initiative, await readHumanGate(root, initiative));
  }
  const holds = new Map();
  const asked = new Map([...gates.values()].flatMap((gate) => gate.questions.map((question) => [question.id, question.opened_at])));
  for (const item of items) {
    const questions = [...unitHolds(gates.get(initiativeOf.get(item.id)), item.id, gatePhase(item)).map((question) => question.id), ...(base.get(item.id) ?? [])];
    if (questions.length) holds.set(item.id, [...new Set(questions)]);
  }
  for (let changed = true; changed;) {
    changed = false;
    for (const item of items) {
      if (holds.has(item.id)) continue;
      const blocking = refs(item).flatMap((dependency) => holds.get(dependency) ?? []);
      if (blocking.length) { holds.set(item.id, [...new Set(blocking)]); changed = true; }
    }
  }
  return { holds, asked };
}

/**
 * La guía que el paso necesita (X2). El procedimiento ya no viaja en el prompt
 * de cada rol: llega cuando el estado lo pide. Un bloqueo manda sobre el
 * comando, porque el mismo comando significa otra cosa cuando lo pide un
 * bloqueo.
 */
const BLOCKER_GUIDES = Object.freeze({ "NO-PATH-TO-DONE": "harness-feedback" });
const COMMAND_GUIDES = Object.freeze([
  [/^nilo code:run:debug\b/, "debugging"],
  [/^nilo code:block:(?:audit|show)\b/, "audit"],
  [/^nilo failures:/, "repeated-failures"],
  [/^nilo human-gate:/, "human-gate"],
  // Planificar es de la sesión desde 20.0.0 (I1): lo que sabía el prompt del planner llega cuando toca.
  [/^nilo (?:work:(?:add|update|remove|plan:write)|decision:record)\b/, "planning"],
  [/^nilo deploy\b/, "deploy"],
  [/^nilo verify:/, "live"],
  [/^nilo explore\b/, "explore"],
  [/^nilo memory:/, "knowledge-placement"],
  [/^nilo delegation:add\b/, "delegation-launch"],
  [/^nilo (?:delegation:list|session:capability)\b/, "delegation-launch"],
  [/^nilo external:/, "external-agents"],
  [/^nilo (?:claim|release) /, "claim-handoff"],
  [/^nilo history:record\b/, "closing"],
  [/^nilo harness:feedback\b/, "harness-feedback"],
  [/^nilo architecture:/, "architecture"],
  [/^nilo suggest:/, "suggestions"],
]);

/** Toda guía que `next` puede nombrar: `roles:doctor` comprueba que exista. */
export const NEXT_GUIDES = Object.freeze([...new Set([...Object.values(BLOCKER_GUIDES), ...COMMAND_GUIDES.map(([, guide]) => guide)])].sort());

function guideFor(command) {
  return COMMAND_GUIDES.find(([pattern]) => pattern.test(command ?? ""))?.[1] ?? null;
}

/**
 * Las partes de otras máquinas que esperan units de aquí (S3, 22.0.0): en qué
 * está cada una, según lo que publicó en el hub (trabajando, en pausa hasta X,
 * esperando al propietario o sin despertar), con las units que esperan.
 */
function sharedParts(waitingParts) {
  const byRef = new Map();
  for (const [unit, parts] of waitingParts) {
    for (const part of parts) {
      const entry = byRef.get(part.ref) ?? { ref: part.ref, ...(part.part ?? {}), state: part.status, why: part.why, units: [] };
      entry.units.push(unit);
      byRef.set(part.ref, entry);
    }
  }
  return [...byRef.values()];
}

function withGuides(step, blockers) {
  const guided = blockers.map((blocker) => {
    const guide = BLOCKER_GUIDES[blocker.code] ?? guideFor(blocker.command);
    return guide ? { ...blocker, guide } : blocker;
  });
  const source = guided.find((blocker) => blocker.guide && blocker.command === step?.command);
  const guide = source?.guide ?? guideFor(step?.command);
  return { step: step && guide ? { ...step, guide } : step, blockers: guided };
}

const NEXT_AUTHORITY = t("Este payload es el estado real del proyecto. Si tu contexto dice otra cosa, manda este payload.");

/** Quita lo que no aporta nada al agente: nulos, listas vacías y objetos vacíos. */
function pruneEmpty(value) {
  if (Array.isArray(value)) return value.map(pruneEmpty);
  if (!value || typeof value !== "object") return value;
  const entries = Object.entries(value).map(([key, entry]) => [key, pruneEmpty(entry)])
    .filter(([, entry]) => entry !== null && entry !== undefined
      && !(Array.isArray(entry) && entry.length === 0)
      && !(typeof entry === "object" && !Array.isArray(entry) && Object.keys(entry).length === 0));
  return Object.fromEntries(entries);
}

/**
 * `next` para un agente que ya sabe quién es y qué manda.
 *
 * El hook lo reinyectaba en cada turno con la ruta absoluta del proyecto, la
 * precedencia y la política de sesión: texto fijo que el agente ya tenía desde
 * el primer turno. Aquí queda sólo el estado; la precedencia y la política las
 * entrega el hook una vez, al abrir sesión y al compactar. De la medida de
 * contexto queda el número y de dónde sale. De cada árbol por reestructurar
 * queda cuántas declaraciones le faltan, no cuáles: las nombra el paso que lo
 * reestructura, y el `next` completo; repetirlas en cada turno crecía con cada
 * nivel que declara algo (19.0.0).
 *
 * Lo de otras initiatives va como contadores (NX1, 1.5.0): un bloqueo, una unit
 * en curso, un bloque o una dependencia de una initiative que no es la de la
 * unit activa se cuenta en `elsewhere` (los bloqueos por código), con el
 * comando que da la lista. Así el tamaño lo marca la initiative de la sesión, no
 * el proyecto: un seguimiento abierto de cada initiative ajena entraba entero en
 * cada turno. Lo que no es de ninguna (la instalación, la identidad) va entero.
 */
export function compactNext(payload) {
  const { generated_at: _generated, project: _project, authority: _authority, waits: _waits, session = {}, restructure, next, held_elsewhere: held, ...state } = payload;
  const verdict = session.measured
    ? { measured: true, used_pct: session.used_pct, window: session.window, source: session.source, window_source: session.window_source }
    : { measured: false };
  const pending = restructure?.map(({ errors = [], ...entry }) => ({ ...entry, missing: errors.length }));
  // La frase para el propietario y el detalle de lo ajeno son de quien mira: el agente ya tiene `do` y la initiative (EI3, 1.8.0).
  const step = next ? (({ for_owner: _owner, ...rest }) => rest)(next) : next;
  const others = held?.map(({ initiative, holder, unattended, takeover, until }) => ({ initiative, holder, unattended, takeover, until }));
  return pruneEmpty({ ...state, next: step, ...(others ? { held_elsewhere: others } : {}), ...ownInitiative(payload), ...(pending ? { restructure: pending } : {}), session: verdict });
}


/** Las secciones que `nilo next --detail SECCION` da enteras; `unowned` se mide en vivo al pedirla (RD2, 1.6.0). */
export const NEXT_DETAIL_SECTIONS = Object.freeze([...Object.keys(SUMMARIZED_SECTIONS), "blocked_dependencies", "unowned", "waits"]);

/**
 * De cada sección resumida, lo de la initiative de la unit activa (y la de su
 * frente) y lo que no es de ninguna; lo demás, contado en `elsewhere`. Sin unit
 * activa, toda initiative es ajena.
 */
function ownInitiative(payload) {
  // La misma regla con la que el hook decide qué toca a la sesión (RD4, 1.6.0).
  const inScope = sessionScope(payload);
  const own = (ref) => inScope(refInitiative(ref));
  const kept = {};
  const counts = {};
  for (const [section, refOf] of Object.entries(SUMMARIZED_SECTIONS)) {
    const list = payload[section];
    if (!Array.isArray(list)) continue;
    kept[section] = list.filter((entry) => own(refOf(entry)));
    const others = list.filter((entry) => !own(refOf(entry)));
    if (!others.length) continue;
    counts[section] = section === "blockers"
      ? others.reduce((byCode, entry) => ({ ...byCode, [entry.code]: (byCode[entry.code] ?? 0) + 1 }), {}) : others.length;
  }
  const dependencies = Object.entries(payload.blocked_dependencies ?? {});
  if (dependencies.length) {
    kept.blocked_dependencies = Object.fromEntries(dependencies.filter(([unit]) => own(unit)));
    const others = dependencies.length - Object.keys(kept.blocked_dependencies).length;
    if (others) counts.blocked_dependencies = others;
  }
  const sections = Object.keys(counts);
  return { ...kept, ...(sections.length ? { elsewhere: { ...counts, detail: `nilo next --detail ${sections.join("|")}` } } : {}) };
}

/** `nilo next --detail SECCION`: la sección entera del payload, sin resumir. */
export function nextDetail(payload, section) {
  if (!NEXT_DETAIL_SECTIONS.includes(section)) {
    throw Object.assign(new Error(t`NEXT-DETAIL-UNKNOWN: --detail es una de ${NEXT_DETAIL_SECTIONS.join(", ")} (no ${section})`), { code: "NEXT-DETAIL-UNKNOWN" });
  }
  const empty = { blocked_dependencies: {}, unowned: null };
  return { detail: section, [section]: payload[section] ?? (section in empty ? empty[section] : []) };
}

/** El payload de `next`: 2.0.0 trae lo que está en curso (`in_flight`, `blocks`, `unowned`) y el lote (S1, 9.0.0). */
const NEXT_SCHEMA_VERSION = "2.0.0";

/**
 * El paso de una unit del lote es lanzar el lote entero (S1, 9.0.0): el
 * orchestrator delega a la vez todas las que no tienen subagente, cada una con
 * su comando de `launch.units`, en vez de una por turno.
 */
function launchStep(step, unitId, launch) {
  const pending = (launch?.units ?? []).filter((entry) => !entry.actor);
  if (step.actor || pending.length < 2 || !pending.some((entry) => entry.unit === unitId)) return step;
  return { ...step, do: t`Lanzar el lote de ${pending.length} units en paralelo: ${pending.map((entry) => entry.unit).join(", ")}`,
    why: t`${step.why}; con ella, el resto del lote: cada una con su command de launch.units, todas a la vez` };
}

/**
 * El paso de la auditoría del plan de `initiative` (AU1, 1.5.0): delegar un
 * auditor con ámbito `plan`, esperarlo si ya lo tiene, o, tras un FAIL, corregir
 * el plan con sus hallazgos y pedir otra.
 */
function planAuditStep(agents, orchestrator, initiative, gate) {
  const open = latestDelegation(agents.delegations, (entry) => entry.plan === initiative && ["PREPARED", "DISPATCHED"].includes(entry.status));
  if (open) {
    return waitStep(waitCause("plan-audit", { initiative, agent: open.agent_id, since: open.dispatched_at ?? open.prepared_at }), {
      do: t`Esperar la auditoría del plan de ${initiative}`, actor: { role: "auditor", agent_id: open.agent_id, delegation_id: open.delegation_id },
      why: t`su auditor deja el veredicto con nilo plan:audit; hasta un PASS no se lanza ninguna unit de ${initiative} que no haya empezado` });
  }
  const command = t(p`nilo delegation:add --session-id ${orchestrator?.session_id ?? "SESSION"} --plan ${initiative} --role auditor --agent-id auditor-plan-${initiative} `,
    p`--objective "Auditar el plan de ${initiative} contra la guía de planificación antes de lanzar sus units"`);
  if (gate.state === "failed") {
    return { do: t`Corregir el plan de ${initiative} con los hallazgos de su auditoría y pedir otra`, command, findings: gate.findings,
      cause: waitCause("plan-audit", { initiative, state: gate.state }),
      why: t`su auditor dejó FAIL: corrige las units con work:update o work:add (nilo guide planning) y vuelve a delegar la auditoría; hasta un PASS no se lanza ninguna` };
  }
  return { do: t`Delegar la auditoría del plan de ${initiative} antes de lanzar sus units`, command,
    why: t`${gate.reasons.join("; ")}: un auditor distinto de quien lo planificó revisa el plan contra la guía${either(gate.state === "stale", " (el PASS anterior no cubre una unit de riesgo alto nueva)", "")}` };
}

/** Quién tiene el bloque: el claim vivo de su auditor o su debugger o, sin él, su delegación abierta. */
function blockHolder(claims, delegations, ref) {
  const claim = claims.find((entry) => entry.block === ref);
  if (claim) return { role: claim.role, agent: claim.owner };
  const delegation = latestDelegation(delegations, (entry) => entry.block === ref);
  return delegation ? { role: delegation.to_role, agent: delegation.agent_id } : null;
}

/**
 * Lo que está en curso (S1, 9.0.0). Con varios subagentes, `next` describía
 * la unit que elegía y lo que avanzaban las demás no aparecía. Aquí está cada
 * unit abierta que alguien tiene o que pasó de READY, con su estado, quién la
 * tiene (claim vivo o delegación abierta), su bloque y su run; y cada bloque
 * con alguna de código en curso, con lo entregado, lo que trabaja, cuántas se
 * cerraron, si tiene algo que juzgar (`ready`) y quién lo tiene. Las READY sin nadie no están en curso:
 * salen en el lote, así que el tamaño lo marca el paralelo y no el árbol.
 */
async function inFlight(root, open, { claims, agents, initiativeOf, blockStates }) {
  const units = [];
  const refs = new Set();
  for (const item of open) {
    const claim = claimFor(claims, item.id);
    const live = claim && !claim.expired ? claim : null;
    const delegation = live ? null : latestDelegation(agents.delegations, (entry) => delegationCovers(entry, item.id));
    if (item.status === "READY" && !live && !delegation) continue;
    const block = await blockContaining(root, initiativeOf.get(item.id), item.id);
    const run = item.kind === "code" ? await readCodeRun(root, item.id).catch(() => null) : null;
    units.push(pruneEmpty({ unit: item.id, status: item.status, role: live?.role ?? delegation?.to_role, agent: live?.owner ?? delegation?.agent_id,
      block: block?.ref, run: run?.state, ...(delegation?.agent_ended_at ? { stopped_at: delegation.agent_ended_at, state: "parada" } : {}) }));
    if (block && item.kind === "code") refs.add(block.ref);
  }
  const known = new Map([...blockStates.values()].map((state) => [state.block, state]));
  const blocks = [];
  for (const ref of refs) {
    const state = known.get(ref) ?? await blockAuditState(root, ref);
    blocks.push(pruneEmpty({ block: ref, delivered: state.awaiting, working: state.working, closed: state.judged.length || null, ready: state.ready,
      holder: blockHolder(claims, agents.delegations, ref) }));
  }
  return pruneEmpty({ in_flight: units, blocks, external_runs: await externalRunsInFlight(root) });
}

/**
 * Los runs externos en curso o sin entregar (N1, 21.5.0), con unit o sólo con
 * initiative, leídos del registro: los vivos con su latido y cómo esperarlos,
 * y los terminados cuyo informe no llegó a la sesión con cómo leerlo.
 */
async function externalRunsInFlight(root) {
  const runs = (await listExternalRuns(root, {}, { includeArchived: false })).filter((run) => run.status === "RUNNING" || undelivered(run));
  return Promise.all(runs.map(async (run) => {
    const { run: id, unit, initiative, provider, status, heartbeat_age_s, elapsed_s, timeout_minutes, produced } = await externalRunSummary(root, run);
    return pruneEmpty({ run: id, unit, initiative, provider, status, heartbeat_age_s, elapsed_s, timeout_minutes, produced,
      command: status === "RUNNING" ? `nilo external:status --run ${id} --wait` : `nilo external:status --run ${id}` });
  }));
}

/**
 * `next` separa la decisión de sus efectos (V1, 22.4.1). La decisión sólo lee:
 * deriva el corte de un run sin latido, trata «seguir sin el insumo» como
 * estado y lista los avisos pendientes sin marcarlos. Los efectos —persistir el
 * corte, registrar la decisión, marcar los avisos entregados— los aplica
 * `applyNextEffects` y sólo quien entrega al orchestrator: `nilo next` (el que
 * corre el hook de contexto). Hasta 22.4.0 cualquier lector de `next` escribía:
 * la vista, `wake` o el relevo podían quedarse con un aviso que debía llegar a
 * la sesión del propietario.
 */
/** Los efectos de una decisión que no dejó nada que aplicar: el punto de partida de cada una. */
export const noNextEffects = () => ({ stale: false, closings: false, staleBlocks: false, proceeding: [], runs: [], unattended: [], streamNotice: false, notesImport: false, memoryImport: false, explorationOffer: null, normOffer: [], unowned: null });

export async function nextDecision(options = {}, { onStage = null } = {}) {
  const effects = noNextEffects();
  const stages = [];
  const measurement = onStage ? randomUUID() : null;
  let started = onStage ? new Date() : null;
  let cpu = onStage ? process.cpuUsage() : null;
  const checkpoint = (stage) => {
    if (!onStage) return;
    const ended = new Date();
    const used = process.cpuUsage(cpu);
    stages.push({ id: `next:${measurement}:${stage}`, kind: "coordination", source: "next", stage,
      started_at: started.toISOString(), ended_at: ended.toISOString(), cpu_ms: (used.user + used.system) / 1000 });
    started = ended;
    cpu = process.cpuUsage();
  };
  // La decisión lee cada árbol, cada run y la raíz una vez (N2, 1.0.24); sus efectos se aplican fuera.
  const payload = await withReadScope(() => decideNext(options, effects, checkpoint));
  checkpoint("respuesta");
  // El observador registra después: medir no escribe durante la decisión ni altera sus lecturas.
  if (onStage) for (const stage of stages) await onStage(stage);
  return { payload, effects };
}

/** Sólo la decisión: lo que leen la vista, `wake`, el relevo y el parte. No escribe nada. */
export async function nextAction(options = {}) {
  return (await nextDecision(options)).payload;
}

/**
 * Los efectos de una decisión ya entregada: se aplican después de entregarla,
 * y cada uno es idempotente, así que repetirlos no duplica nada y un fallo
 * entre leer y marcar sólo vuelve a entregar el aviso. Lo desatendido sólo se
 * da por nombrado a una sesión que no es desatendida.
 */
/**
 * Una llamada a `next` en el registro de tiempos (ME1, 1.5.0): lo que tardó y
 * los bytes que devolvió a quien la pidió. Se escribe después de responder;
 * `nilo metrics:flow` lo lee como el coste de `next` por turno.
 */
export async function recordNextTurn(project, { startedAt, endedAt, bytes, sessionId = null }) {
  const root = await resolveProject(project);
  return recordStage(root, { id: `next:${randomUUID()}`, kind: "coordination", source: "next", stage: "turno",
    started_at: startedAt.toISOString(), ended_at: endedAt.toISOString(), bytes, session_id: sessionId });
}

export async function applyNextEffects(project, effects, { unattended = false } = {}) {
  const root = await resolveProject(project);
  // Un cierre que encontró a Nilo ocupado se termina aquí si nadie lo hizo antes (CA1, 1.8.5).
  if (effects.closings) await finishClosings(root);
  if (effects.claims) await recoverClaims(root);
  if (effects.stale) await markStaleRuns(root, { detectedBy: "next" });
  // Un run de bloque cuyo supervisor murió suelta el claim del bloque (BL2, 1.3.0), y el terminado queda marcado (VL1, 1.8.4).
  if (effects.staleBlocks) await settleStaleBlockRuns(root);
  for (const { unit, record } of effects.proceeding) await recordProceedingWithout(root, unit, record);
  if (effects.runs.length) await markRunsAnnounced(root, effects.runs, { detectedBy: "next" });
  if (effects.unattended.length && !unattended) await markUnattendedAnnounced(root, effects.unattended);
  if (effects.streamNotice && !unattended) await acknowledgeStreamNotice(root);
  if (effects.notesImport && !unattended) await acknowledgeImportReview(root);
  if (effects.memoryImport && !unattended) await acknowledgeMemoryImport(root);
  if (effects.explorationOffer && !unattended) await recordExplorationOffered(root, effects.explorationOffer);
  if (effects.normOffer.length && !unattended) await recordNormOffered(root, effects.normOffer);
  if (effects.unowned) await recordUnownedMeasure(root, effects.unowned);
}

/**
 * La medida de lo sin dueño que usa una decisión (RD2, 1.6.0): la que trae quien
 * ya la tomó (`unowned`, el cierre del turno), una en vivo si se pide
 * (`liveUnowned`, `next --detail unowned`, que se guarda como efecto) o la última
 * guardada. Decidir no recorre el árbol salvo que se pida.
 */
async function unownedMeasure(root, { liveUnowned, unowned, repositories, reservations, effects }) {
  if (unowned !== undefined) return unowned;
  if (!liveUnowned) return readUnownedMeasure(root);
  effects.unowned = await measureUnownedChanges(root, { repositories, reservations });
  return effects.unowned;
}

/**
 * La medida del contexto de la sesión que usa una decisión: la de quien pasa
 * tokens explícitos, o la de los datos reales de la sesión del proveedor
 * (statusline o transcript). Sólo alimenta la sección `session`: quien
 * reutiliza una decisión (RD3, 1.6.0) la toma aparte en cada turno.
 */
export async function measureNextSession(root, { contextTokens, contextLimit, sessionId, transcriptPath } = {}) {
  const measured = Number.isFinite(contextTokens) || !(sessionId || transcriptPath) ? null
    : await measureSessionContext({ root, sessionId, transcriptPath });
  return measured
    ? { contextTokens: measured.tokens, contextLimit: measured.window, source: measured.source, windowSource: measured.window_source }
    : { contextTokens, contextLimit };
}

async function decideNext({ project = ".", contextTokens, contextLimit, sessionId, transcriptPath, writePath, agentId = null, maintenanceNow = Date.now(), scope = null,
  liveUnowned = false, unowned = undefined, sessionContext = undefined, observer = false,
  unattended = Boolean(process.env[UNATTENDED_ENV]) } = {}, effects, checkpoint) {
  const root = await resolveProject(project);
  if (scope === null && process.env[UNATTENDED_ENV]) scope = (await unattendedAuthority(root))?.scope ?? [];
  // La medida ya tomada por quien reutiliza decisiones, o la de ahora.
  const context = sessionContext ?? await measureNextSession(root, { contextTokens, contextLimit, sessionId, transcriptPath });
  const owner = await loadOwnerProfile(root);
  const candidateAlias = owner.project.state === "confirmed" ? owner.project.frontmatter.owner ?? owner.effective.id : owner.effective.id;
  const alias = isOwnerAlias(candidateAlias) ? candidateAlias : null;
  const modelWarnings = await subagentModelWarnings(root);
  const notices = await modelNotices(root, { launched: true });
  const protection = await protectionNotice(root);
  const header = { schema_version: NEXT_SCHEMA_VERSION, generated_at: new Date().toISOString(), project: root, authority: NEXT_AUTHORITY,
    owner: { name: isOwnerName(owner.effective.name) ? owner.effective.name : null, alias },
    ...(modelWarnings.length ? { model_warnings: modelWarnings } : {}), ...(notices.length ? { model_notices: notices } : {}), ...(protection ? { protection_notice: protection } : {}) };
  // El veredicto del gate sin registrar nada (L1, 9.0.0): sin agent_id es el del orchestrator.
  const write = async () => (writePath === undefined ? {} : { write: { path: writePath, ...await writeDecision(root, writePath, { agentId, sessionId }) } });
  // Una sesión atendida que no trabaja la cola recibe un resumen, no un paso (SES1, 1.4.0); la de trabajo con frente, sólo su frente.
  const own = sessionId && !agentId ? await sessionPurpose(root, sessionId) : null;
  if (own && own.purpose !== "work") {
    // Lo que el propietario tiene que saber no depende de trabajar la cola: la versión nueva y lo que hicieron las desatendidas.
    return { ...header, active: null, next: null, blockers: [], ...await sessionSummary(root, { sessionId, purpose: own.purpose }),
      ...await unattendedFinishedPayload(root, effects), ...await updateAvailablePayload(), session: contextVerdict(context), ...await write() };
  }
  if (own?.stream && scope === null) scope = (await liveStreams(root)).find((stream) => stream.id === own.stream)?.initiatives.map((initiative) => initiative.id) ?? [];
  // La lista de la sesión (SC1, 1.5.0): sólo las que siguen vivas; vacía, la sesión no tiene trabajo autorizado.
  if (own?.initiatives && scope === null) { const live = await liveInitiativeIds(root); scope = own.initiatives.filter((id) => live.includes(id)); }
  // El almacén cambiado por fuera de sus comandos va antes que todo (I1, 10.0.0):
  // lo demás se deduciría de una edición a mano, o ni se leería. Se comprueba lo
  // vivo, que es lo que esta decisión lee (N1, 1.0.25): lo archivado entero no
  // entra en ninguna decisión, la puerta de escritura lo niega a Edit y Write, y
  // lo comprueban enteros la validación del plan y cada escritor de su initiative.
  checkpoint("contexto");
  const drift = await storeDrift(root, { initiatives: await liveInitiativeIds(root) });
  if (drift.length) {
    const step = outOfBandStep(drift);
    return { ...header, active: null, next: { ...step, for_owner: ownerStep(step) }, blockers: [], work_store: { out_of_band: drift },
      session: contextVerdict(context), ...await write() };
  }
  checkpoint("integridad");
  const claimState = await readClaimState(root);
  const claims = claimState.active;
  effects.claims = claimState.expired.length > 0;
  const expiredByUnit = new Map(claimState.expired.flatMap((claim) => (claim.work_item_ids ?? [claim.work_item_id]).map((id) => [id, claim])));
  const items = (await listWorkItems(root)).map((item) => item.status === "IN_PROGRESS" && expiredByUnit.has(item.id)
    ? { ...item, status: expiredByUnit.get(item.id).previous_status ?? "READY" } : item);
  // Un run externo que perdió a quien lo lanzó se lee cortado (K2, 21.3.0); persistirlo es un efecto (V1, 22.4.1).
  const interruptedRuns = await staleRuns(root);
  effects.stale = interruptedRuns.length > 0;
  effects.staleBlocks = await blockRunsToSettle(root);
  effects.closings = (await openClosings(root)).some((closing) => closingDue(closing));
  // En orden del árbol: fase, bloque y unit por su número (7.0.0). Una
  // unit fuera de todo árbol va detrás, por su id.
  const order = await workTreeOrder(root);
  const rank = (item) => order.get(item.id) ?? Infinity;
  const initiativeOf = new Map([...(await unitLocations(root)).values()].map((entry) => [entry.item.id, entry.initiative_id]));
  // Lo que trabaja otra sesión viva no es de esta (AU4, 1.3.0): el chat y la desatendida no se pisan una initiative.
  // Quien sólo mira (la página, `top`, el parte) ve también el paso de esas: no va a tomarlo (SS1, 1.8.0).
  const heldElsewhere = await initiativesHeldByOthers(root, sessionId ?? null, { now: new Date(maintenanceNow) });
  // Lo que el propietario pausó no es de ninguna sesión (FRE2, 1.4.0): ni del chat, ni de la desatendida, ni de wake.
  const paused = await pausedInitiatives(root);
  const open = items.filter((item) => isOpenStatus(item.status) && (!scope || scope.includes(initiativeOf.get(item.id)))
    && (observer || !heldElsewhere[initiativeOf.get(item.id)]) && !paused.has(initiativeOf.get(item.id))).sort((left, right) => (rank(left) - rank(right)) || left.id.localeCompare(right.id));
  const restructure = await restructurePending(root);
  const dependency = dependencyResolver(root, { units: items });
  const refs = await dependencyRefs(root, { initiatives: [...new Set(open.map((item) => initiativeOf.get(item.id)))] });
  // No adelantar una unit cuyo prerequisito sigue bloqueado: `claim` la va a
  // rechazar igual, pero `next` debe ahorrar esa ronda y ofrecer trabajo viable.
  const blockedDependencies = new Map();
  // Lo que espera a la parte de otra máquina (S3, 22.0.0): no se elige, y no es un bloqueo que resolver aquí.
  const waitingParts = new Map();
  // Lo que depende de algo que aún se trabaja: no es un bloqueo, pero tampoco puede empezar.
  const openDependencies = new Map();
  for (const item of open) {
    const blocked = [], parts = [], unfinished = [];
    for (const ref of refs(item)) {
      const verdict = await dependency(ref, item);
      if (verdict.kind === "part") { if (!verdict.satisfied) parts.push(verdict); } else if (verdict.blocking) blocked.push(ref);
      else if (!verdict.satisfied) unfinished.push(ref);
    }
    if (unfinished.length) openDependencies.set(item.id, unfinished);
    if (blocked.length) blockedDependencies.set(item.id, blocked);
    if (parts.length) waitingParts.set(item.id, parts);
  }
  // Ni una que escribe fuera de la instalación (G1, 11.0.0): no se abre, la replanifica la sesión.
  const outsideWrites = new Map();
  for (const item of open) {
    const problem = await unitWriteOutsideProblem(root, item);
    if (problem) outsideWrites.set(item.id, problem);
  }
  const eligible = open.filter((item) => !blockedDependencies.has(item.id) && !waitingParts.has(item.id) && !outsideWrites.has(item.id));
  // Una fase no se abre hasta cerrar la anterior (A2, 9.0.0): sus units READY
  // esperan, y lo que se elige o se lanza sale de las que se pueden abrir.
  const phases = await phaseGate(root, items);
  // La exploración se propone y no retiene nada (EI1, 1.8.0): abierta, es trabajo como cualquier otro.
  const exploration = await explorationGate(root);
  let startable = eligible.filter((item) => !phases.has(item.id));

  // El foco es la initiative que trabaja la sesión indicada del orchestrator (#79):
  // sin él, `next` ordenaba todo el proyecto y ofrecía una unit de backlog
  // mientras la sesión trabajaba otra initiative. Dentro del foco, y después
  // fuera de él, la unit activa es la que alguien reclamó: es el único estado que
  // dice en qué se está trabajando, y sobrevive a cualquier compactación.
  checkpoint("trabajo");
  const agents = await knownAgents(root, sessionId);
  const focus = await sessionFocus(root, agents.sessions);
  const inFocus = (item) => Boolean(focus) && initiativeOf.get(item.id) === focus.initiative_id;
  // Human-Gate (H4, 8.0.0): una pregunta sin responder retiene sólo las units
  // que afecta, en su fase, y a las que dependen de ellas. Hasta 7.1.2 una unit
  // esperando al propietario se elegía primero y su paso era esperar: el relevo
  // paraba la sesión entera aunque hubiera otro trabajo.
  // Lo que una unit necesita de otro proveedor (W2, 21.3.0): el run antes de delegar su rol; su permiso
  // pendiente la retiene como una pregunta del gate, y sin quien se lo dé, sólo ella espera.
  const orchestrator = latestOrchestratorSession(agents.sessions);
  checkpoint("agentes");
  const external = new Map();
  for (const item of startable) {
    // Primero lo que dice el registro de runs (N1, 21.5.0), con o sin needs_external; después, el run que falta.
    const need = await unitRunsStep(root, { item }) ?? await externalNeedStep(root, { item, initiative: initiativeOf.get(item.id), sessionProvider: orchestrator?.provider ?? null,
      sessionId: orchestrator?.session_id ?? null });
    // Sin nadie que dé un insumo que no es required (K4): el rol sigue sin él y la decisión queda en la unit.
    if (need?.state === "without") effects.proceeding.push({ unit: item.id, record: need.record });
    if (need) external.set(item.id, need);
  }
  checkpoint("insumos");
  const consentHolds = new Map([...external].filter(([, need]) => need.state === "consent").map(([id, need]) => [id, need.questions]));
  const { holds, asked } = await humanGateHolds(root, startable, initiativeOf, refs, consentHolds);
  // La auditoría del plan (AU1, 1.5.0): una initiative grande o de riesgo alto sin PASS no lanza lo que no empezó.
  const planGate = await planAuditGate(root, open, initiativeOf);
  const planHeld = new Set(startable.filter((item) => planGate.has(initiativeOf.get(item.id)) && item.status === "READY"
    && !claims.some((claim) => claim.work_item_id === item.id)).map((item) => item.id));
  // Lo listo que la sesión puede trabajar, antes de ceñirse a una initiative: de ahí sale lo que puede ir a la vez (VF6, 1.7.0).
  const ready = startable.filter((item) => item.status === "READY" && !holds.has(item.id) && !planHeld.has(item.id)
    && !claims.some((claim) => claim.work_item_id === item.id));
  if (scope) {
    // La primera de la lista con algo ejecutable (WK1, 1.5.0): una unit que puede empezar y que el gate no retiene.
    // Mirar las abiertas no basta: las de una fase posterior o que esperan dependencias no pueden empezar, y la
    // initiative se elegía para esperar al propietario mientras la siguiente tenía trabajo. Sin ninguna, nada se
    // elige y el paso es esperar: al propietario, si lo que podría empezar está retenido.
    const selected = scope.find((id) => startable.some((item) => initiativeOf.get(item.id) === id && !holds.has(item.id)));
    startable = startable.filter((item) => initiativeOf.get(item.id) === selected);
  }
  // Una unit de código entregada a la que le falta una hermana la espera; la que ya juzga un run va al final (VF2, 1.7.0).
  checkpoint("preguntas");
  const blocks = await blockAuditHolds(root, startable, initiativeOf);
  checkpoint("bloques");
  /** Por qué no se puede empezar una unit abierta (F0, 1.8.0): la misma causa en el paso, en el lote y en `waits`. */
  const heldCause = (id) => {
    if (blockedDependencies.has(id)) return waitCause("dependency-blocked", { on: blockedDependencies.get(id) });
    if (waitingParts.has(id)) { const [part] = waitingParts.get(id); return waitCause("shared-part", { ref: part.ref, state: part.status }); }
    if (outsideWrites.has(id)) return waitCause("outside-writes");
    if (phases.has(id)) { const { phase, open: current, pending } = phases.get(id); return waitCause("phase-order", { phase, open: current, pending: pending.length }); }
    if (holds.has(id)) return waitCause("human-gate", { questions: holds.get(id), since: holds.get(id).map((question) => asked.get(question)).filter(Boolean).sort()[0] });
    if (planHeld.has(id)) return waitCause("plan-audit", { initiative: initiativeOf.get(id), state: planGate.get(initiativeOf.get(id)).state });
    if (EXTERNAL_WAITING.has(external.get(id)?.state)) return externalCause(external.get(id));
    if (blocks.holds.has(id) || blocks.running.has(id)) {
      const state = blocks.blockOfUnit.get(id);
      return blockCause(state, state.units.find((entry) => entry.unit === id));
    }
    return null;
  };
  const workable = startable.filter((item) => !holds.has(item.id) && !planHeld.has(item.id) && !blocks.holds.has(item.id) && !EXTERNAL_WAITING.has(external.get(item.id)?.state));
  // Las reclamadas primero, después las que no están bloqueadas y al final las bloqueadas, cada grupo en orden del árbol.
  const claimed = (item) => claims.some((claim) => claim.work_item_id === item.id);
  const judging = (item) => blocks.running.has(item.id);
  const ordered = (pool) => [...pool.filter((item) => claimed(item) && !judging(item)), ...pool.filter((item) => !claimed(item) && !judging(item) && item.status !== "BLOCKED"),
    ...pool.filter((item) => !claimed(item) && !judging(item) && item.status === "BLOCKED"), ...pool.filter(judging)];
  // Fuera del foco sólo se busca si el foco no tiene nada elegible (#79).
  const candidates = ordered(workable.some(inFocus) ? workable.filter(inFocus) : workable);

  // Los repos de la instalación, una vez por decisión (R1, 1.0.24): los leen los bloqueos de identidad y lo sin dueño.
  const repositories = installationRepositories(root);
  // Las reservas vivas, una vez por decisión y con las units ya leídas: las leen el lote y lo sin dueño (1.0.24).
  let live = null;
  const reservations = () => (live ??= liveReservations(root, items));
  checkpoint(t("admisión"));
  const { blockers } = await blockersFor(root, { repositories });
  for (const [unit, problem] of outsideWrites) {
    blockers.push({ code: "UNIT-WRITES-OUTSIDE-PROJECT", unit, detail: outsideWriteRetention(unit, problem),
      command: `nilo work:show --id ${unit}`, cause: waitCause("outside-writes") });
  }

  // El tope de subagentes Opus (A3, 20.1.0) se mide una vez y sólo si algún paso delega a uno.
  let measuredCapacity = null;
  const capacity = async () => (measuredCapacity ??= await admissionCapacity(root, Date.now(), { unattended }));
  /** El paso de una unit y lo que hace falta para describirla. */
  const plan = async (item) => {
    const run = await readCodeRun(root, item.id).catch(() => null);
    const history = await readHistory(root, item.id);
    const roles = requiredRoleStatus(item, history, run);
    const claim = claimFor(claims, item.id);
    const initiative = initiativeOf.get(item.id) ?? (await getWorkItem(root, item.id)).initiative_id;
    // Un claim no se renueva (L3, 9.0.0): vive mientras su subagente, y uno
    // vencido se vuelve a reclamar, que es donde `unitStep` termina.
    let step = holds.has(item.id)
      // Sólo se llega aquí si todo el trabajo elegible está retenido: lo único
      // que queda es preguntar el gate, una vez y en lote.
      ? { do: t("Preguntar al propietario el Human-Gate que retiene el trabajo"),
        command: "nilo human-gate:list",
        why: t(p`todo el trabajo elegible espera respuestas del Human-Gate (${[...new Set([...holds.values()].flat())].join(", ")}); `,
          "pregúntalas en lote con la herramienta de opción múltiple y registra lo que responda"), owner_decision: true, cause: { ...heldCause(item.id), unit: item.id } }
      : externalStepOf(external.get(item.id)) ?? unitStep(item, roles, run, claim, {
          expired: claim ? null : expiredByUnit.get(item.id) ?? await lastExpiredClaim(root, item.id),
          amendment: await amendmentContext(root, item, run, agents.sessions), delegations: agents.delegations, unattended,
          block: blocks.blockOfUnit.get(item.id) ?? null, sessions: agents.sessions, initiative, history });
    const unknown = step ? null : noPathToDone(item, run, claim);
    step = await cappedDelegation(root, withKnownValues(step ?? unknown.step, claim, { ...agents, initiative }, item.id, item), item, agents.sessions, capacity, initiative, unattended);
    // El insumo que otro proveedor ya produjo viaja con el paso que delega el rol (W2, 21.3.0).
    if (item.needs_external && /^nilo (?:claim|delegation:add|code:run:start) /.test(step?.command ?? "")) {
      const input = await externalInput(root, item.id);
      if (input.length) step = { ...step, external_input: input };
    }
    // Lo que rechazaría su cierre se dice antes, no al registrarlo (CT3, 1.8.0).
    if (step && (item.status === "AWAITING_AUDIT" || /^nilo history:record /.test(step.command ?? ""))) {
      const live = await liveClosing(root, item);
      if (live?.missing) step = { ...step, before_close: closingHelp(item.id, live) };
    }
    return { item, run, roles, claim, initiative, step, unknown };
  };

  checkpoint("bloqueos");
  // El lote es de la initiative de la primera candidata (L4): la del foco si lo hay.
  const head = candidates[0] ?? startable.find(inFocus) ?? startable[0] ?? null;
  const launch = head ? await launchPayload(root, { initiative: initiativeOf.get(head.id) ?? (await getWorkItem(root, head.id)).initiative_id,
    items, order, initiativeOf, claims, holds, planHeld, phases, outside: outsideWrites, external, agents, capacity, reservations: await reservations(),
    unattended, heldCause }) : null;
  // El paso del orchestrator (S1, 9.0.0): el primero sin `actor` de las candidatas.
  // Lo que el lote deja esperando no da paso (su claim fallaría), y lo que está
  // con un subagente sólo es el paso si no queda nada del orchestrator: entonces
  // dice a quién se espera.
  // El run externo de una unit sí es paso del orchestrator: espera en el lote, no en la elección (W2, 21.3.0).
  const waiting = new Set((launch?.waiting ?? []).filter((entry) => !(entry.reason === "external-input" && EXTERNAL_ACTIONS.has(entry.state))).map((entry) => entry.unit));
  let chosen = null;
  let delegated = null;
  for (const item of candidates.filter((entry) => !waiting.has(entry.id))) {
    const planned = await plan(item);
    // Una delegación Opus con el tope lleno (A3, 20.1.0) espera como la de un subagente: sigue lo que no espera.
    if (!planned.step.actor && !planned.step.capped) { chosen = planned; break; }
    delegated ??= planned;
  }
  const fallback = candidates.find((entry) => waiting.has(entry.id)) ?? head;
  chosen ??= delegated ?? (fallback ? await plan(fallback) : null);
  // Lo único que queda lo tiene un subagente: se dice a quién se espera.
  if (chosen?.step.actor && !chosen.step.cause) chosen = { ...chosen, step: { ...chosen.step, cause: actorCause(chosen, agents.delegations) } };
  // El plan se audita antes que nada de su initiative: la del foco aunque haya trabajo fuera, y sin trabajo, la primera (AU1, 1.5.0).
  // Lo que se eligió de reserva (`head`) puede ser una unit que espera la auditoría: no es trabajo hasta el PASS.
  if (chosen && planHeld.has(chosen.item.id)) chosen = null;
  const gated = [...new Set(startable.filter((item) => planHeld.has(item.id)).map((item) => initiativeOf.get(item.id)))];
  const focusGated = gated.find((initiative) => initiative === focus?.initiative_id);
  const auditing = focusGated && (!chosen || !inFocus(chosen.item)) ? focusGated : !chosen ? gated[0] ?? null : null;
  if (auditing) chosen = null;

  // Sólo a la sesión que coordina, y no a la que se ligó a una initiative: no podría delegar lo de otra.
  const parallel = chosen && head && !focus && !agentId && orchestrator ? await parallelPayload(root, { candidates: ready, chosen, launch,
    initiative: initiativeOf.get(head.id), items, order, initiativeOf, claims, holds, planHeld, phases, outside: outsideWrites, external, agents, capacity,
    reservations: await reservations(), unattended, heldCause }) : null;

  // Todo lo abierto que espera, con su causa (F0, 1.8.0): entero en `next` y en --detail waits; la compacta lleva la de su paso y la de su lote.
  const inLot = new Map((launch?.waiting ?? []).map((entry) => [entry.unit, entry.cause]));
  const waits = [];
  for (const item of open) {
    const cause = heldCause(item.id) ?? inLot.get(item.id) ?? (claimed(item) ? null
      : openDependencies.has(item.id) ? waitCause("dependency-open", { on: openDependencies.get(item.id) }) : await blockedCause(root, item));
    if (cause) waits.push({ unit: item.id, cause });
  }

  const elsewhere = await elsewherePayload(root, heldElsewhere, { items, initiativeOf, claims, sessionId });
  const busy = open.length ? [] : elsewhere.filter((entry) => entry.open_units);

  checkpoint(t("elección"));
  let active = null;
  let step = null;
  if (chosen) {
    const { item: target, run, roles, claim, initiative } = chosen;
    const position = await unitPosition(root, initiative, target.id);
    const tree = (await readInitiativeTree(root, initiative))?.tree;
    const streamId = tree?.stream ?? initiative;
    const registered = (await readStreams(root)).streams.find((entry) => entry.id === streamId);
    const stream = { id: streamId, title: registered?.title ?? tree?.title ?? initiative };
    active = { unit_id: target.id, initiative_id: initiative, status: target.status, risk: target.risk, kind: target.kind ?? null,
      stream,
      goal: target.goal, write_set: target.write_set ?? [], claim,
      // Dónde está, cuánto mide su initiative y quién la tiene ahora: lo que
      // pinta la statusline sin recalcular next.
      placement: position.placement, initiative_size: position.initiative_size, actor_role: actorRole(agents.delegations, target.id, claim),
      ...(focus ? { focus: { ...focus, outside: !inFocus(target) } } : {}),
      ...(holds.has(target.id) ? { human_gate_holds: holds.get(target.id) } : {}),
      required_roles: roles.filter((entry) => entry.status === "REQUIRED").map((entry) => entry.role),
      code_run: run ? { state: run.state, round: run.round, max_rounds: run.max_rounds, ...routingBrief(run, target) } : null };
    if (chosen.unknown) blockers.push(chosen.unknown.blocker);
    step = launchStep(chosen.step, target.id, launch);
  } else if (auditing) {
    step = planAuditStep(agents, orchestrator, auditing, planGate.get(auditing));
  } else if (scope) {
    const waitingOwner = holds.size > 0;
    step = waitStep(waitingOwner ? waitCause("human-gate", { questions: [...new Set([...holds.values()].flat())] }) : waitCause("no-work", { initiatives: scope }), {
      do: t("Esperar trabajo autorizado"), ...(waitingOwner ? { owner_decision: true } : {}),
      why: waitingOwner ? t("Las initiatives autorizadas esperan al propietario") : t("La lista autorizada no tiene una unit ejecutable en este momento") });
  } else if (blockedDependencies.size) {
    const [dependent, dependencies] = blockedDependencies.entries().next().value;
    step = { do: t`Resolver el bloqueo de ${dependencies.join(", ")} antes de abrir ${dependent}`,
      command: `nilo history --id ${dependencies[0]}`, cause: { ...heldCause(dependent), unit: dependent },
      why: t`${dependent} depende de ${dependencies.join(", ")} en estado BLOCKED; no hay otra unit elegible` };
  } else if (waitingParts.size) {
    // Sin comando: esperar a otra máquina no es trabajo de esta sesión, ni lo es de un wake.
    const [dependent, [part]] = waitingParts.entries().next().value;
    step = waitStep({ ...heldCause(dependent), unit: dependent }, { do: t`Esperar la parte de ${part.part?.project ?? part.ref} antes de abrir ${dependent}`,
      why: t`${dependent} depende de ${part.ref}: ${part.why}. La trabaja su máquina con su cuenta; esta no hace nada por ella. Si el encargo no sirve, se corrige con otro (nilo initiative:share)` });
  } else if (outsideWrites.size) {
    const [unit, problem] = outsideWrites.entries().next().value;
    step = outsideWriteStep(agents.sessions, unit, problem);
  } else if (busy.length && !sessionId) {
    step = elsewhereStep(busy);
  } else if (restructure.length) {
    // Antes de planificar más: el árbol legado no admite units nuevas.
    step = restructureStep(agents.sessions, restructure[0]);
  } else if (paused.size && !open.length) {
    // Lo que queda está en pausa: retomarlo o empezar otro pedido lo decide el propietario.
    const plan = firstUnitStep(agents.sessions);
    step = { do: t("Retomar un frente en pausa o planificar un pedido nuevo"), command: plan.command, owner_decision: true,
      cause: waitCause("stream-paused", { streams: [...new Set([...paused.values()].map((stream) => stream.id))] }),
      alternatives: [...new Set([...paused.values()].map((stream) => `nilo stream:resume --stream ${stream.id}`))],
      why: t`todo lo abierto está en frentes en pausa (${[...new Set([...paused.values()].map((stream) => stream.title))].join(", ")}): retomarlos es del propietario` };
  } else {
    step = firstUnitStep(agents.sessions, busy.reduce((sum, entry) => sum + entry.open_units, 0));
    if (!exploration.open && !exploration.report.exists && exploration.offer.answer?.choice !== "declined") {
      step = { ...step, alternatives: [...(step.alternatives ?? []), `nilo explore ${sessionRoute(agents.sessions).identity}`] };
    }
  }
  const idle = !chosen && !auditing && !blockedDependencies.size && !waitingParts.size && !outsideWrites.size && !restructure.length && !(paused.size && !open.length) && !(busy.length && !sessionId);

  // Lo aprobado y commiteado se despliega antes de seguir (F3, 15.0.0): es un paso
  // del orchestrator, corto, y lo que espera la autorización o falló es un bloqueo.
  const deploy = await deployStep(root);
  if (deploy?.blocker) blockers.push({ ...deploy.blocker, cause: deploy.blocker.code === "DEPLOY-FAILED" ? waitCause("deploy-failed") : waitCause("human-gate", { questions: ["deploy"] }) });
  // Lo publicado se prueba como un usuario antes de seguir (PP2, 1.8.0), y antes de publicar otra cosa encima no hace falta.
  const walk = deploy?.step ? null : await liveStep(root);
  const liveCause = { "LIVE-FAILED": () => waitCause("live-failed"), "LIVE-LEFTOVERS": () => waitCause("live-leftovers"), "LIVE-AUTHORIZATION-PENDING": () => waitCause("human-gate", { questions: ["live"] }) };
  blockers.push(...(walk?.blockers ?? []).map((blocker) => ({ ...blocker, cause: liveCause[blocker.code]() })));
  const delivery = deploy?.step ?? walk?.step ?? null;
  if (delivery) step = delivery;
  // La memoria obsoleta, duplicada o que no cabe (M3, 17.0.0): se propone siempre y,
  // sin otro trabajo, es el paso. Nunca bloquea lo que está en curso.
  let memory = null;
  let memoryMaintenance = null;
  try {
    if (await memoryTransactionPending(root)) {
      if (idle && !delivery) memoryMaintenance = { due: true, reason: "interrupted", step: { do: t("Recuperar la memoria"), maintenance: "memory",
        command: "nilo memory:recover", why: t("hay una transacción de memoria sin terminar") } };
    } else {
      memory = await memoryCuration(root, { scanChanged: false, readOnly: true });
      if (idle && !delivery) memoryMaintenance = await memoryMaintenanceStatus(root, { readOnly: true, now: maintenanceNow });
    }
  } catch (error) {
    if (error.code !== "MEMORY-TRANSACTION-PENDING") throw error;
    if (idle && !delivery) memoryMaintenance = { due: true, reason: "interrupted", step: { do: t("Recuperar la memoria"), maintenance: "memory",
      command: "nilo memory:recover", why: t("la memoria cambió durante la consulta") } };
  }
  if (memory && idle && !delivery) step = memory.step;
  if (memoryMaintenance && idle && !delivery) step = memoryMaintenance.step;
  // Después de la memoria, las notas por comprobar, con su cadencia (NT3, 1.4.0).
  const notesMaintenance = idle && !delivery && !memory && !memoryMaintenance ? await notesReviewStatus(root, { now: maintenanceNow }) : null;
  if (notesMaintenance) step = notesMaintenance.step;
  // Un informe que ya no dice lo que prueba el registro se regenera cuando no hay otra cosa.
  if (exploration.report.stale && idle && !delivery && !memory && !memoryMaintenance && !notesMaintenance) {
    step = { do: t("Regenerar el informe de la exploración"), command: "nilo explore:report",
      why: t("EXPLORACION.md ya no dice lo que prueba el registro de hallazgos (cambió un hallazgo, una respuesta o se editó a mano)") };
  }

  checkpoint("mantenimiento");
  const guided = withGuides(step, blockers);
  // Lo que el propietario tiene que decidir, por adelantado: el orchestrator lo
  // pregunta en lote en cuanto esté presente (H3), sin parar el resto.
  const gates = await listHumanGates({ project: root });
  const streamNotice = orchestrator && !orchestrator.unattended && !agentId && (await readStreams(root)).legacy_notice_pending;
  if (streamNotice) effects.streamNotice = true;
  // Lo escrito antes de las notas se revisa una vez tras actualizar (NT5, 1.4.0), con la sesión del propietario.
  const notesImport = orchestrator && !orchestrator.unattended && !agentId ? await importReviewNotice(root) : null;
  if (notesImport) effects.notesImport = true;
  const memoryImport = orchestrator && !orchestrator.unattended && !agentId ? await memoryImportNotice(root) : null;
  if (memoryImport) effects.memoryImport = true;
  // Mientras nadie abra una sesión con los hooks de aquí, la que llega por AGENTS.md no los tiene (ME4, 1.8.2).
  const moved = !agentId ? (await readAgentIntegration(root).catch(() => null))?.moved ?? null : null;
  // Explorar se le propone al propietario una vez, al acabar lo que pidió, o antes de un plan grande (EI1, 1.8.0).
  const offerReason = orchestrator && !orchestrator.unattended && !agentId ? explorationOfferReason(exploration,
    { finished: !open.length && await workFinished(root, items), largePlans: await largePlans(root, planGate, open, initiativeOf) }) : null;
  if (offerReason) effects.explorationOffer = offerReason;
  // Lo recorren la pregunta de arquitectura, las normas y las sugerencias: una vez, y sólo si alguna lo pide.
  let seenTree = null;
  const tree = () => (seenTree ??= projectTree(root));
  // La norma de una app con pantallas por hacer se ofrece una vez (NP1, 1.8.3), sin retener nada.
  if (orchestrator && !orchestrator.unattended && !agentId) effects.normOffer = await appsWithoutNorm(root, { open, tree });
  return { ...header,
    // La frase para el propietario se pone aquí, donde se decide el paso (EI3, 1.8.0): quien la enseña no la deduce.
    active, next: guided.step ? { ...guided.step, for_owner: ownerStep(guided.step, active) } : guided.step, blockers: guided.blockers,
    ...(notesImport ? { notes_import: notesImport } : {}),
    ...(memoryImport ? { memory_import: memoryImport } : {}), ...(moved ? { moved: relocationNotice(moved) } : {}),
    ...(offerReason ? { exploration_offer: explorationOfferPayload(offerReason, orchestrator.session_id) } : {}),
    ...(effects.normOffer.length ? { norm_offer: normOfferPayload(effects.normOffer) } : {}),
    ...(streamNotice ? { stream_grouping: { message: t("Propón cómo agrupar las initiatives anteriores por pedido y pide confirmación al propietario antes de usar stream:assign."), command: "nilo stream:list" } } : {}),
    open_units: open.length, blocked_dependencies: Object.fromEntries(blockedDependencies),
    ...(planGate.size ? { plan_audit: [...planGate].map(([initiative, gate]) => ({ initiative, ...gate })) } : {}),
    ...(waitingParts.size ? { shared_parts: sharedParts(waitingParts) } : {}),
    ...await inFlight(root, open, { claims, agents, initiativeOf, blockStates: blocks.blockOfUnit }),
    ...(claimState.expired.length ? { expired_claims: claimState.expired.map((claim) => ({ ...expiredClaimNotice(claim), why: t("el claim venció sin titular vivo; se suelta y la unit vuelve a su estado anterior") })) } : {}),
    // Lo sin dueño es la última medida, con su hora (RD2, 1.6.0): se mide al cerrar el turno y con --detail unowned, no al decidir.
    ...unownedPayload(await unownedMeasure(root, { liveUnowned, unowned, repositories, reservations, effects })),
    ...(gates.pending ? { human_gate: { pending: gates.pending, initiatives: gates.initiatives.map((entry) => entry.initiative_id),
      command: "nilo human-gate:list", guide: "human-gate" } } : {}),
    ...(restructure.length ? { restructure } : {}),
    ...(external.size ? { external_needs: [...external].map(([unit, need]) => pruneEmpty({ unit, state: need.state, provider: need.provider, run: need.run,
      questions: need.questions, why: need.why ?? need.step?.why, command: need.step?.command, guide: "external-agents" })) } : {}),
    ...await externalPausesPayload(root),
    // El final de un run llega a la sesión del orchestrator una vez (T1, 21.5.0): el hook de contexto inyecta este next.
    ...(orchestrator ? await externalFinishedPayload(root, effects) : {}),
    // Lo que hizo lo desatendido llega una vez a la sesión del propietario (A1, 21.6.0), no a otra desatendida.
    ...(orchestrator && !orchestrator.unattended ? await unattendedFinishedPayload(root, effects) : {}),
    ...(orchestrator && !orchestrator.unattended ? await inspectionPendingPayload(root) : {}),
    ...(paused.size ? { paused_streams: await pausedPayload(root, paused, claims, initiativeOf) } : {}),
    ...(elsewhere.length ? { held_elsewhere: elsewhere } : {}),
    // La autonomía se propone una vez a la sesión del propietario (P1, 22.7.0): ni a una desatendida ni a un subagente; leerla no la consume.
    ...(orchestrator && !orchestrator.unattended && !agentId ? await autonomyOfferPayload(root, open.length, orchestrator.provider ?? null) : {}),
    // La arquitectura de cada app se le pregunta al propietario (A2, 22.8.0): sin contrato la app trabaja como hoy, y nada se retiene.
    ...(orchestrator && !orchestrator.unattended && !agentId ? await architectureQuestionPayload(root, orchestrator, tree()) : {}),
    // Lo que el proyecto va a necesitar se le sugiere al propietario (SG1, 1.8.0): una pieza, y nunca con alguien trabajando o algo esperándole.
    ...(orchestrator && !orchestrator.unattended && !agentId ? await suggestionPayload(root, orchestrator, { quiet: !claims.length && !blockers.length && !gates.pending, tree }) : {}),
    // Una versión nueva de Nilo se avisa a la sesión del propietario (U3, 1.0.22): next sólo lee lo que guardó update --save, nunca la red.
    // Al abrir ya se lo dice Nilo a él (AV1, 1.8.0); esto sigue para donde su programa no enseñe ese mensaje.
    ...(orchestrator && !orchestrator.unattended && !agentId ? await updateAvailablePayload() : {}),
    // Ayudar a mejorar Nilo se le propone cuando algo ya ha fallado (TL1, 1.8.0), y no retiene nada.
    ...(orchestrator && !orchestrator.unattended && !agentId ? await improveOfferPayload() : {}),
    ...(interruptedRuns.length ? { external_interrupted: interruptedRuns.map((run) => pruneEmpty({ run: run.run_id, provider: run.provider,
      unit: run.work_item_id, orphan_pid: run.interrupted.orphan_pid })) } : {}),
    ...explorationPayload(exploration),
    ...(memory ? { memory: (({ step: _step, ...proposal }) => proposal)(memory) } : {}),
    ...(memoryMaintenance ? { memory_maintenance: (({ step: _step, ...proposal }) => proposal)(memoryMaintenance) } : {}),
    ...(notesMaintenance ? { notes_maintenance: (({ step: _step, ...proposal }) => proposal)(notesMaintenance) } : {}),
    ...(launch ? { launch } : {}),
    ...(waits.length ? { waits: pruneEmpty(waits) } : {}),
    ...(parallel ? { parallel } : {}),
    ...await openViewUrl(root),
    session: contextVerdict(context),
    ...await write() };
}

/**
 * Los frentes en pausa (FRE2, 1.4.0), con su avance, desde cuándo y por qué, y
 * los claims vivos de sus units, que terminan su paso y sueltan sin abrir nada
 * nuevo. Nada de otro frente espera a uno en pausa: una unit no depende de otra
 * sin terminar de otra initiative, y la parte compartida publica `paused`.
 */
async function pausedPayload(root, paused, claims, initiativeOf) {
  return (await pausedStreams(root)).map((stream) => {
    const initiatives = new Set([...paused].filter(([, entry]) => entry.id === stream.id).map(([initiative]) => initiative));
    const live = claims.filter((claim) => initiatives.has(initiativeOf.get(claim.work_item_id)));
    return { ...stream, ...(live.length ? { live_claims: live.map((claim) => ({ unit: claim.work_item_id, owner: claim.owner, role: claim.role })),
      claims_why: t("terminan el paso en curso, entregan y sueltan; no se abre nada nuevo del frente") } : {}),
      resume: `nilo stream:resume --stream ${stream.id}` };
  });
}

/**
 * Los runs que terminaron sin que su informe llegara a la sesión y que aún no
 * se le nombraron (T1, 21.5.0): se nombran una vez, con su estado y el comando
 * que entrega su informe. Mientras no se lea, sigue en `external_runs`.
 */
async function externalFinishedPayload(root, effects) {
  const runs = await unannouncedFinishedRuns(root);
  if (!runs.length) return {};
  effects.runs = runs.map((run) => run.run_id);
  return { external_finished: runs.map((run) => pruneEmpty({ run: run.run_id, unit: run.work_item_id, initiative: run.initiative_id, provider: run.provider,
    status: run.status, command: `nilo external:status --run ${run.run_id}`,
    why: t`el run de ${EXTERNAL_AGENTS[run.provider]?.name ?? run.provider} terminó ${run.status} y su informe no llegó a la sesión: léelo con command antes de seguir con lo que dependa de él` })) };
}

/**
 * Las sesiones desatendidas que terminaron sin que el propietario lo supiera
 * (A1, 21.6.0): se nombran una vez, con lo que hicieron, la rama donde quedó y
 * el estado del periodo de activación. El parte entero está en `nilo report`.
 */
/** Lo que la inspección encontró y espera al propietario (AU2, 1.3.0): la sesión se lo plantea; nada se trabaja sin su decisión. */
async function inspectionPendingPayload(root) {
  const summary = await inspectionSummary(root);
  if (!summary.pending.length) return {};
  return { inspection_pending: { findings: summary.pending.map(({ id, severity, title }) => ({ id, severity, title })), summary: `.Nilo/exploration/${SUMMARY_FILE}`,
    command: summary.command, guide: "autonomy",
    why: t("la inspección dejó hallazgos que sólo el propietario decide: cuéntaselos en pocas palabras y aplica lo que diga, uno por uno") } };
}

async function unattendedFinishedPayload(root, effects) {
  const sessions = await unannouncedFinishedUnattended(root);
  if (!sessions.length) return {};
  effects.unattended = sessions.map((session) => session.session_id);
  const autonomy = await projectAutonomy(root);
  return { unattended_finished: { sessions: sessions.map(unattendedSummary), autonomy, command: "nilo report", guide: "autonomy",
    why: t("mientras no estabas, wake abrió estas sesiones desatendidas: lo que hicieron quedó en su rama; cuéntaselo al propietario y revisa su trabajo antes de integrarlo") } };
}

/** Las apps sin arquitectura elegida ni pregunta pendiente, con el comando que compone su pregunta. */
async function architectureQuestionPayload(root, orchestrator, tree) {
  const due = await architectureQuestionDue(root, tree);
  return due ? { architecture_question: { apps: due.apps, command: `nilo architecture:propose --session-id ${orchestrator.session_id}`, guide: "architecture",
    why: t("estas apps no tienen una arquitectura elegida por el propietario: compón su pregunta y házsela en el lote del Human-Gate; mientras no responda, trabajan como hoy") } } : {};
}

/** Una pieza que sugerirle al propietario, o que ya contestó y falta atender: qué hacer con ella en cada caso. */
async function suggestionPayload(root, orchestrator, options) {
  const due = await suggestionDue(root, options);
  if (!due) return {};
  const { status, ...suggestion } = due;
  const apply = `nilo suggest:apply --id ${due.id} --session-id ${orchestrator.session_id}`;
  const [command, why] = {
    due: [`nilo suggest:propose --session-id ${orchestrator.session_id}`, t`si ya te lo pidió, anótalo en vez de preguntar: ${apply} --initiative ID; si no, compón su pregunta y házsela en el lote del Human-Gate`],
    accepted: [`${apply} --initiative ID`, t("el propietario la aceptó y aún no la construye nadie: planifícala con su guía y anota qué initiative la lleva")],
    said: [`${apply} --initiative ID | --already | --decline`, t("el propietario contestó con sus palabras: haz lo que dijo y anótalo")],
  }[status];
  return { suggestion: { ...suggestion, command, guide: "suggestions", why } };
}

/** La versión nueva que guardó `nilo update --check --save`, si la hay; instalarla es del propietario. */
async function updateAvailablePayload() {
  const notice = await updateNotice();
  return notice ? { update_available: notice } : {};
}

/** La propuesta de ayudar a mejorar Nilo (TL1, 1.8.0), si toca. Sin quien la reciba ni se carga. */
async function improveOfferPayload() {
  const offer = RECEIVER ? await (await import("#runtime/improve")).improveOffer().catch(() => null) : null;
  return offer ? { improve_offer: offer } : {};
}

/** La propuesta de autonomía, si toca: `autonomyOffer` decide sin efectos. */
async function autonomyOfferPayload(root, openUnits, provider) {
  const offer = await autonomyOffer(root, { openUnits, provider }).catch(() => null);
  return offer ? { autonomy_offer: offer } : {};
}

/**
 * Los proveedores externos en pausa (K3, 21.3.0), en palabras corrientes: nadie
 * los lanza mientras dura, y si es la sesión cerrada, lo que hace el propietario.
 * Con una cuenta sin cupo, las que quedan (MC3, 1.7.3).
 */
async function externalPausesPayload(root) {
  const pauses = await activePauses(root);
  if (!pauses.length) return {};
  return { external_paused: pauses.map((pause) => ({ provider: pause.provider, account: pause.account, reason: pause.reason, until: pause.until,
    why: describePause(EXTERNAL_AGENTS[pause.provider], pause) })),
  ...(pauses.some((pause) => pause.reason === "EXHAUSTED") ? { accounts_free: await freeAccounts(root) } : {}) };
}

/**
 * Los estados de `externalNeedStep` (K4, 21.3.0) según lo que hacen con la
 * unit: los que son un paso del orchestrator (lanzar, reanudar, otro
 * proveedor), los que la dejan esperando sola (un run vivo, nadie que dé un
 * insumo required) y `without`, que no la retiene.
 */
const EXTERNAL_ACTIONS = new Set(["run", "resume", "alternative", "review"]);
const EXTERNAL_WAITING = new Set(["running", "wait"]);
const externalStepOf = (need) => (need && need.state !== "without" ? need.step ?? null : null);

/** La vista abierta del proyecto (F1, 18.1.0): su URL, para dársela al propietario. */
async function openViewUrl(root) {
  const view = await openView(root);
  return view ? { view: { url: view.url } } : {};
}
