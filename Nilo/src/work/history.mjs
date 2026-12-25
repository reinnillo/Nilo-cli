import { claimError, usageError } from "#core/error-class";
import { p, t } from "#core/texts";
import { isClaimLive } from "#work/claim-liveness";
import { mkdir, readFile, readdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { assertString, readJson, sha256, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { withLock } from "#core/lock";
import { getWorkItem, newRunId, updateWorkItem } from "#work/work-items";
import { runtimeTiming } from "#runtime/telemetry";
import { ROLE_IDS, isCodeRole, retiredRoleError } from "#agents/roles";
import { runContradiction } from "#execution/code-run-status";
import { archiveDoneWork } from "#work/work-plan";
import { unitFile } from "#work/unit-ref";
import { isAssignedGeneralAuditor, isClosed, isCompleted, recordRule, requiresAudit } from "#work/unit-states";
import { handOffDoneClaim } from "#work/claim-files";
import { completeUnitDelegations } from "#agents/delegation-store";
import { generateCurrent } from "#work/handoff";
import { openDirectFindings } from "#governance/findings";
import { requiredRoleStatus } from "#agents/role-requirements";
import { blockOf } from "#work/blocks";
import { blockDeliveryPath } from "#execution/delivery-input";
import { historyLocations, readHistoryAt } from "#work/history-store";
import { closingHelp, liveClosing } from "#work/live-closing";

const ROLES = new Set(ROLE_IDS);
const OUTCOMES = new Set(["COMPLETED", "PASS", "FAIL", "BLOCKED"]);

function destination(item, role, outcome, counters) {
  if (isCodeRole(role)) {
    if (outcome === "BLOCKED") return "BLOCKED";
    if (outcome !== "COMPLETED") throw new Error(t`${role} solo puede devolver COMPLETED o BLOCKED`);
    // Una code unit produce un candidato auditable aunque llegue por la ruta
    // genérica `history:record` y no por `code:run`: pasa por el auditor.
    return requiresAudit(item) ? "AWAITING_AUDIT" : "DONE";
  }
  if (role === "auditor") {
    // En una unit general el auditor puede ser el ejecutor asignado, no el juez
    // de un candidato. `next` le prescribe COMPLETED como a los demás roles
    // asignados; exigir PASS aquí no dejaba salida desde IN_PROGRESS.
    if (outcome === "COMPLETED" && isAssignedGeneralAuditor(item)) return "DONE";
    // El PASS cierra la unit, salvo la L5 mitigation-retest, que antes espera su retest.
    if (outcome === "PASS") return item.risk === "l5" && item.security?.phase === "mitigation-retest" ? "AWAITING_SECURITY_RETEST" : "DONE";
    if (outcome === "BLOCKED") return "BLOCKED";
    if (outcome === "FAIL") return counters.cycles >= 2 ? "BLOCKED" : "READY";
    throw new Error(t("auditor solo puede devolver PASS, FAIL o BLOCKED"));
  }
  if (role === "debugger") {
    if (outcome !== "COMPLETED" && outcome !== "BLOCKED") throw new Error(t("debugger solo diagnostica COMPLETED o BLOCKED"));
    return outcome === "COMPLETED" ? "READY" : "BLOCKED";
  }
  // El hack prueba sin write_set: no entrega candidato, así que no
  // hay nada que auditar tras él, ni en discovery ni en el retest (#62). Sólo
  // un rol de CANDIDATE_ROLES lleva la unit a AWAITING_AUDIT.
  // El explorer entrega hallazgos de sólo lectura (E1, 20.0.0): no hay candidato que auditar.
  if (role === "explorer") {
    if (outcome === "BLOCKED") return "BLOCKED";
    if (outcome !== "COMPLETED") throw new Error(t("explorer sólo puede devolver COMPLETED o BLOCKED"));
    return "DONE";
  }
  if (role === "hack") {
    if (outcome === "BLOCKED") return "BLOCKED";
    if (outcome !== "COMPLETED") throw new Error(t("hack sólo puede devolver COMPLETED o BLOCKED"));
    return "DONE";
  }
  // Una propuesta, un plan o un informe del orchestrator no son un candidato: no hay nada que auditar (P3, 20.0.0).
  // La aceptación de un bloque sin riesgo alto la cierra la sesión (A1, 20.0.0): su FAIL lo lleva el run.
  if (role === "orchestrator") {
    if (outcome === "PASS" || outcome === "COMPLETED") return "DONE";
    if (outcome === "BLOCKED") return "BLOCKED";
    if (outcome === "FAIL") return "READY";
    throw new Error(t("orchestrator sólo registra COMPLETED, PASS, FAIL o BLOCKED"));
  }
  return outcome === "BLOCKED" ? "BLOCKED" : "AWAITING_AUDIT";
}

/** Comando que registra el resultado de cada rol que el run gobierna; el auditor juzga lo entregado del bloque (U1, 9.0.0). */
const RUN_COMMAND = Object.freeze({ developer: (id) => `nilo code:run:develop --id ${id}`,
  auditor: (id, block) => `nilo code:block:audit --block ${block?.ref ?? "INITIATIVE/B-000"}`,
  debugger: (id) => `nilo code:run:debug --id ${id}` });

async function unitCodeRun(root, id) {
  const run = await readJson(unitFile(harnessPaths(root).codeRuns, id)).catch(() => null);
  return run?.unit_id === id ? run : null;
}

function counterAfter(counters, role, outcome) {
  return { ...counters, cycles: counters.cycles + (role === "auditor" && outcome === "FAIL" ? 1 : 0) };
}

/**
 * Con el run abierto, la fase de la unit la mueve el run (`runContradiction`,
 * #68, #69). Un resultado registrado por fuera la dejaba donde el run no está,
 * y el claim siguiente la devolvía: el resultado quedaba en el historial y la
 * unit, en la fase anterior.
 */
async function runOwnedTransition(root, run, item, role, outcome, to) {
  const dictated = run ? runContradiction(run.state, item.status, to) : null;
  if (!dictated) return null;
  const command = RUN_COMMAND[role];
  const block = role === "auditor" ? await blockOf(root, item.id) : null;
  return new Error(t(p`RUN-OWNS-UNIT-TRANSITION: ${item.id} tiene abierto el run ${run.run_id} en ${run.state}, y mientras siga `,
    p`abierto la fase de la unit la decide él. ${role} ${outcome} la llevaría de ${item.status} a ${to} y el run la devolvería `,
    p`a ${dictated}. No se escribió nada. ${command ? t`Registra el resultado con ${command(item.id, block)}.` : t("Consulta nilo next.")}`));
}

/**
 * Lo que impide que una unit llegue a DONE: cada bloqueo con su código, lo que
 * lo causa (`findings` o `roles`) y su mensaje. Hasta
 * 8.1.0 lo comprobaba `close`, sólo en su vía; ahora vale para toda vía a DONE
 * porque la comprueba quien escribe la transición:
 *
 *   - un hallazgo DIRECT-CANDIDATE abierto: el defecto sigue en la entrega;
 *   - un rol obligatorio que no participó (el hack de una l5),
 *     contando el evento que se va a registrar (`role`);
 *   - una entrega publicada que nadie probó en el sistema real (CT3, 1.8.0).
 */
export async function finishBlockers(root, item, history, role, { resolving = [] } = {}) {
  const blockers = [];
  // Lo que el auditor verificó corregido en esta auditoría se resuelve con su PASS (U3, 9.0.0).
  const open = (await openDirectFindings(root, item.id)).filter((findingId) => !resolving.includes(findingId));
  if (open.length) {
    const how = item.kind === "code" ? t("el auditor lo verifica corregido en la auditoría del bloque, con un check {\"unit\", \"finding\"}")
      : t`resuélvelo con nilo finding:resolve --id ${item.id} --finding-id ID`;
    blockers.push({ code: "DONE-OPEN-FINDING", findings: open,
      message: t`DONE-OPEN-FINDING: ${item.id} tiene abierto ${open.join(", ")} (DIRECT-CANDIDATE): ${how} antes de cerrar la unit.` });
  }
  const roles = requiredRoleStatus(item, { ...history, events: [...(history?.events ?? []), { role }] }, await unitCodeRun(root, item.id));
  const missing = roles.filter((entry) => entry.status === "REQUIRED");
  if (missing.length) {
    blockers.push({ code: "DONE-REQUIRED-ROLE-MISSING", roles: missing.map((entry) => entry.role),
      message: t`DONE-REQUIRED-ROLE-MISSING: ${item.id} no llega a DONE sin ${missing.map((entry) => `${entry.role} (${entry.reason})`).join(", ")}.` });
  }
  const live = await liveClosing(root, item);
  if (live?.missing) {
    const { why, command, alternatives = [] } = closingHelp(item.id, live);
    blockers.push({ code: "DONE-LIVE-VERIFICATION-MISSING", command,
      message: t`DONE-LIVE-VERIFICATION-MISSING: ${why}. Corre ${command}${alternatives.length ? t`, o pide al propietario cerrarla sin probarlo con ${alternatives[0]}` : ""}.` });
  }
  return blockers;
}

function ownClaim(agentId, role) {
  return (claim) => {
    if (claim.owner !== agentId || claim.role !== role) throw claimError(t`El resultado no pertenece al claim activo de ${claim.owner}/${claim.role}`);
  };
}

/**
 * `history:record` con la regla del ciclo de código delante (C3, 5.12.0).
 *
 * Un PASS del auditor registrado a mano sobre una unit de código la cerraría sin
 * que nadie ejecutara su aceptación. Se rechaza antes de escribir y se remite a
 * `code:block:audit`, que la ejecuta y registra el mismo PASS. En una unit general
 * de riesgo alto, el PASS del auditor se registra aquí y la cierra.
 */
export async function recordRoleOutcome(options) {
  if (options.role === "auditor" && options.outcome === "PASS") {
    const root = await resolveProject(options.project ?? ".");
    const { item } = await getWorkItem(root, options.id);
    if (item.kind === "code") {
      const block = await blockOf(root, options.id);
      throw new Error(t(p`HISTORY-AUDITOR-PASS-REQUIRES-CODE-RUN: ${options.id} es kind=code y su PASS lo da la auditoría de su bloque, que `,
        p`ejecuta su aceptación. No se escribió nada: nilo code:block:audit --block ${block?.ref ?? "INITIATIVE/B-000"} `,
        p`--agent-id ${options.agentId ?? "AGENT_ID"} --claim-id UUID --delegation-id UUID --check-results ${block ? blockDeliveryPath(block.ref, "check-results") : "PATH"}`));
    }
  }
  return recordHistory(options);
}

/** El escritor genérico (`history:record`): no mueve una unit que su run abierto gobierna. */
export async function recordHistory({ project = ".", id, role, outcome, runId = newRunId(), agentId, reason = "", evidence = [], tokens = null, cost = null }) {
  return appendHistoryEvent({ project, id, role, outcome, runId, agentId, reason, evidence, tokens, cost,
    authorize: ownClaim(agentId, role), outsideRun: true });
}

/**
 * El evento que escribe el propio run al transicionar: el run ya decidió y
 * después sincroniza la unit con `synchronizeUnitToRun`.
 */
export async function recordRunHistory({ project = ".", id, role, outcome, runId, agentId, evidence = [], returned = false }) {
  return appendHistoryEvent({ project, id, role, outcome, runId, agentId, evidence, returned, authorize: ownClaim(agentId, role) });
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
      if (claim.claim_id !== claimId || claim.role !== claimRole) throw claimError(t`El resultado no pertenece al claim activo ${claim.claim_id}/${claim.role}`);
    } });
}

async function appendHistoryEvent({ project, id, role, outcome, runId, agentId, reason = "", evidence = [], tokens = null, cost = null, authorize,
  outsideRun = false, returned = false }) {
  assertString(role, "role");
  assertString(outcome, "outcome");
  assertString(runId, "run-id");
  assertString(agentId, "agent-id");
  if (!ROLES.has(role)) throw retiredRoleError(role) ?? new Error(t`Rol desconocido: ${role}`);
  if (!OUTCOMES.has(outcome)) throw new Error(t`Outcome desconocido: ${outcome}`);
  if (!Array.isArray(evidence) || evidence.some((entry) => typeof entry !== "string")) throw usageError(t("evidence debe ser una lista de textos"));
  const root = await resolveProject(project);
  const paths = harnessPaths(root);
  const recorded = await withLock(paths.locks, "control", async () => {
    const { item } = await getWorkItem(root, id);
    const historyPath = historyLocations(paths, id).current;
    const history = (await readHistoryAt(paths, id)) ?? {
      schema_version: "1.0.0", work_item_id: id, events: [], counters: { cycles: 0, escalations: 0 },
    };
    const duplicate = history.events.find((event) => event.run_id === runId && event.role === role && event.outcome === outcome);
    if (duplicate) return { duplicate: true, event: duplicate, history };
    if (!recordRule(item, role, { returned: returned && outcome === "FAIL" })) throw new Error(t`${role} no puede reportar desde ${item.status}`);
    const claimPath = unitFile(paths.claims, id);
    if (!(await exists(claimPath))) throw claimError(t`${id} no tiene claim activo`);
    const claim = await readJson(claimPath);
    authorize(claim);
    if (!await isClaimLive(root, claim)) throw new Error(t("El claim expiro antes de registrar el resultado"));
    const counters = counterAfter(history.counters, role, outcome);
    if (role === "debugger") {
      if (counters.escalations >= 1) throw new Error(t("Sólo se permite una escalación al Debugger por work-item"));
      counters.escalations += 1;
    }
    const to = destination(item, role, outcome, counters);
    const owned = outsideRun ? await runOwnedTransition(root, await unitCodeRun(root, id), item, role, outcome, to) : null;
    if (owned) throw owned;
    if (isCompleted(to)) {
      const blockers = await finishBlockers(root, item, history, role);
      if (blockers.length) throw new Error(t`${blockers.map((entry) => entry.message).join(" ")} No se escribió nada.`);
    }
    // Con qué se dio por probado lo publicado, o quién dijo cerrarla sin probarlo.
    const live = isCompleted(to) ? await liveClosing(root, item) : null;
    await mkdir(paths.workHistoryEvents, { recursive: true });
    const timing = runtimeTiming(claim.acquired_at);
    const operationType = role === "auditor" ? "auditor_analysis"
      : role === "orchestrator" ? "orchestration"
        : role === "hack" ? "security"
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
      ...(live ? { live } : {}),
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
    await updateWorkItem(root, id, { status: to }, null, { event: "history", actor: agentId });
    // Llegar a DONE termina el trabajo de la unit por cualquier vía: el claim de
    // quien la cerró deja de tener objeto. Antes lo hacía `close`, aparte.
    if (isClosed(to)) await handOffDoneClaim(paths, id);
    const archive = isClosed(to) ? await archiveDoneWork({ project: root }) : null;
    return { duplicate: false, event, history: next, archive };
  });
  if (isClosed(recorded.event?.to) && !recorded.duplicate) {
    await completeUnitDelegations({ project: root, id, evidence: [`history ${recorded.event.event_id}`] });
    await generateCurrent(root);
  }
  return recorded;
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
