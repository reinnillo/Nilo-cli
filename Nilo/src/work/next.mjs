import { readFile, readdir, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import { readJson, sha256 } from "#core/json";
import { exists, harnessPaths, isDerivedView, resolveProject } from "#core/paths";
import { getWorkItem, listWorkItems } from "#work/work-items";
import { gatePhase, listHumanGates, readHumanGate, unitHolds } from "#work/human-gate";
import { flashStep, flashWritable, openFlashes } from "#work/flash";
import { listClaims } from "#work/claims";
import { passReceiptFor, readHistory } from "#work/history";
import { CERTIFYING_STATUSES } from "#work/unit-states";
import { automaticCertification, infrastructureDebugCompleted, pendingCertification, producedCandidate } from "#work/certification";
import { requiredRoleStatus, requiresCertification } from "#agents/role-requirements";
import { CONTRACT_AMEND_EVENT, completionLeavesNoCertification, harnessFaultRounds, readCodeRun, uncertifiableCompletion } from "#execution/code-run";
import { configuredQualityRunner, executionPaths } from "#execution/execution";
import { declaredHostLane, pathMatchesPattern } from "#execution/code-unit";
import { decidesContract, decisionPolicy, decisionRecorded } from "#execution/failure-taxonomy";
import { listFindings } from "#governance/findings";
import { resolveExecutionRoute } from "#work/execution-profile";
import { unitKey } from "#work/unit-ref";
import { NEW_NODE_FLAGS, unitPosition } from "#work/unit-placement";
import { restructurePending, workTreeOrder } from "#work/work-plan";
import { RESTRUCTURE_MARK } from "#work/phase-kinds";
import { externalMountDiagnostics, mountFlagFor } from "#execution/mount-scope";
import { candidate } from "#core/git";
import { listAgentSessions, listDelegations, sessionInitiative } from "#agents/agents";
import { delegationCovers } from "#agents/delegation-scope";
import { blockContaining } from "#work/blocks";
import { blockAuditState } from "#execution/block-audit";
import { unitLocations } from "#work/unit-storage";
import { DELEGATE_ROLE_IDS } from "#agents/roles";
import { isValidationProposal } from "#quality/quality";
import { planMatchesHead, readUnitPlan } from "#quality/plan-identity";
import { isOwnerAuthorityPath, ownerProfileBlockers } from "#governance/owner-profile";
import { gitIdentityBlockers } from "#install/git-identity";
import { CONTEXT_BUDGET, measureSessionContext } from "#agents/session-context";
import { pendingFailure } from "#agents/relay-state";
import { agentIntegrationStatus } from "#agents/hooks";
import { remediationSteps } from "#core/errors";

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

/** Margen para renovar un claim vivo antes de que venza a mitad de una operación. */
const CLAIM_RENEWAL_SECONDS = 120;


function claimFor(claims, unitId) {
  const claim = claims.find((entry) => entry.work_item_id === unitId);
  if (!claim) return null;
  const remaining = Math.floor((Date.parse(claim.expires_at) - Date.now()) / 1000);
  return { claim_id: claim.claim_id, owner: claim.owner, role: claim.role, ...(claim.block ? { block: claim.block } : {}), expires_in_seconds: remaining,
    expired: !Number.isFinite(remaining) || remaining <= 0 };
}

/**
 * Ventana de ejecución vigente de la unit: proposal y approval.
 *
 * `code:run:audit` ejecuta la aceptación por el gate, así que sin una
 * aprobación viva no hay auditoría posible. Eso se descubría al chocar: el
 * claim y la proposal caducaban mientras el propietario decidía, y el primer
 * aviso era el error al auditar. Una aprobación no puede renovarse sola -una
 * aprobación que se extiende deja de serlo- pero sí puede verse venir.
 *
 * Nada con más de un día no puede estar vivo: el TTL máximo de una proposal
 * es 86400s. Filtrar por fecha de fichero evita releer el histórico entero en
 * cada turno, porque esto se recalcula en cada turno.
 */
const EXECUTION_WINDOW_MS = 86_400_000;

async function recentDocuments(directory) {
  if (!(await exists(directory))) return [];
  const documents = [];
  for (const name of (await readdir(directory)).filter((entry) => entry.endsWith(".json"))) {
    const path = join(directory, name);
    const info = await stat(path).catch(() => null);
    if (!info || Date.now() - info.mtimeMs > EXECUTION_WINDOW_MS) continue;
    const document = await readJson(path).catch(() => null);
    if (document) documents.push({ path, document });
  }
  return documents;
}

function windowOf(document, path, root) {
  const remaining = Math.floor((Date.parse(document.expires_at) - Date.now()) / 1000);
  return { path: relative(root, path).replaceAll("\\", "/"), expires_in_seconds: remaining,
    expired: !Number.isFinite(remaining) || remaining <= 0 };
}

async function executionWindow(root, unitId) {
  const paths = executionPaths(root);
  const proposals = (await recentDocuments(paths.proposals))
    .filter((entry) => entry.document.work_item_id === unitId)
    .sort((left, right) => Date.parse(right.document.created_at) - Date.parse(left.document.created_at));
  const ids = new Set(proposals.map((entry) => entry.document.proposal_id));
  const approvals = (await recentDocuments(paths.approvals))
    .filter((entry) => entry.document.status === "APPROVED" && !entry.document.used_at)
    .filter((entry) => entry.document.work_item_id === unitId || ids.has(entry.document.proposal_id))
    .sort((left, right) => Date.parse(right.document.approved_at) - Date.parse(left.document.approved_at));
  const proposal = proposals[0] ? windowOf(proposals[0].document, proposals[0].path, root) : null;
  const approval = approvals[0] ? windowOf(approvals[0].document, approvals[0].path, root) : null;
  return { proposal, approval, binding: proposals[0]?.document
    ? { claim_id: proposals[0].document.claim_id, owner: proposals[0].document.owner, role: proposals[0].document.claim_role ?? null }
    : null, ready: Boolean(proposal && !proposal.expired && approval && !approval.expired) };
}
/**
 * La propuesta y la aprobación de ejecución quedan atadas al `claim_id` del
 * auditor, y el claim (900 s por defecto) caduca antes que la ventana
 * (`--expires-in`, hasta 24 h). Si el claim vence esperando la aprobación, hay
 * que replanificar y reaprobar con otro claim. Un heartbeat conserva el
 * claim_id, así que basta con renovarlo mientras se espera: se avisa antes de
 * que ocurra, no después.
 */
function claimOutlivedByWindow(claim, execution) {
  if (!claim || claim.expired) return null;
  const window = execution?.approval && !execution.approval.expired ? execution.approval
    : execution?.proposal && !execution.proposal.expired ? execution.proposal : null;
  if (!window || claim.expires_in_seconds >= window.expires_in_seconds) return null;
  return `al claim le quedan ${claim.expires_in_seconds}s y a la ${execution.approval && window === execution.approval ? "aprobación" : "propuesta"} `
    + `${window.expires_in_seconds}s: si el claim vence antes, la aprobación queda atada a un claim muerto y hay que replanificar y reaprobar. `
    + "Renuévalo mientras esperas (nilo heartbeat)";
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

/** Rol que trabaja cada estado del ciclo y reclama la unit en él. */
const ROLE_OF_STATE = { DEVELOPING: "developer", AUDITING: "auditor", DEBUGGING: "debugger" };

/**
 * El claim de una unit es único: el rol que sigue no puede reclamar mientras el
 * anterior lo conserve, y el error ("Conflicto con claim activo") no dice qué
 * hacer. Se anuncia el traspaso antes de que el agente choque con él.
 */
function handoffStep(run, unitId, claim) {
  const expected = ROLE_OF_STATE[run.state];
  if (!expected || !claim || claim.expired || claim.role === expected) return null;
  return { do: `Soltar el claim de ${claim.owner} (${claim.role}) para que ${expected} reclame la unit`,
    command: `nilo release --id ${unitId} --claim-id UUID --owner ${claim.owner}`,
    why: `code:run está en ${run.state}, que es trabajo del ${expected}, y el claim vivo de ${claim.role} lo bloquea; `
      + `después: nilo claim --id ${unitId} --owner OWNER --role ${expected}` };
}

/**
 * Lo que hace falta para llevar una decisión al contrato de la unit (#70): si
 * ya se enmendó para este run (la enmienda nombra el run que cerró o que
 * encontró terminado), qué limitaciones aceptó el propietario mientras corría y
 * la ruta del planner en la initiative de la unit.
 */
async function amendmentContext(root, item, run, claims) {
  if (item.kind !== "code" || !["ESCALATED", "FAILED"].includes(run?.state)) return null;
  const since = Date.parse(run.created_at);
  const accepted = (await listFindings(root, item.id)).map(({ finding }) => finding)
    .filter((finding) => finding.body?.classification === "DIRECT-CANDIDATE" && finding.lifecycle?.status === "ACCEPTED_LIMITATION"
      && Date.parse(finding.lifecycle.acceptance?.accepted_at) >= since)
    .map((finding) => finding.body.finding_id);
  const { initiative_id: context } = await getWorkItem(root, item.id);
  return { amended: (item.contract_amendments ?? []).some((entry) => entry.run?.run_id === run.run_id), accepted,
    route: await plannerRoute(root, claims, { context }) };
}

function debuggerAlternative(unitId) {
  return `Si la decisión mantiene el contrato, sigue la vía del debugger: nilo claim --id ${unitId} --owner OWNER --role debugger`;
}

/** El planner aplica la decisión al contrato; el run abierto se cierra con la enmienda y el ciclo vuelve a empezar. */
function amendStep(unitId, amendment, because, otherwise) {
  const accepted = amendment.accepted.length
    ? `; el propietario aceptó la limitación ${amendment.accepted.join(", ")} durante este run y el contrato la sigue exigiendo` : "";
  return { do: "Aplicar la decisión al contrato: el planner enmienda la unit",
    command: `nilo work:amend --id ${unitId} --from PATH --reason TEXT ${amendment.route.identity}`,
    prerequisites: amendment.route.prerequisites,
    why: `${because}${accepted}. El run audita el contrato con que se abrió y otra vuelta lo repetiría: work:amend lo sustituye `
      + `(PATH trae {"code_unit": ...}) y cierra el run si sigue abierto; después, nilo code:run:start abre el ciclo con el contrato `
      + `enmendado. ${otherwise}` };
}

/**
 * Paso de un run FAILED (#70). Antes caía en el paso genérico de BLOCKED; la
 * salida existe y se nombra: el ciclo nuevo, y antes la enmienda si la decisión
 * que lo detuvo cambia el contrato.
 */
function failedRunStep(item, run, amendment) {
  const recovery = run.escalation?.recovery;
  const start = `nilo code:run:start --id ${item.id}`;
  if (amendment?.amended) {
    const how = run.transitions?.at(-1)?.event === CONTRACT_AMEND_EVENT ? "terminó al enmendarse el contrato" : "terminó FAILED y el contrato ya se enmendó";
    return { do: "Abrir el ciclo nuevo con el contrato enmendado", command: start,
      why: `el run ${run.run_id} ${how}; code:run:start congela el contrato enmendado y hereda la base del run anterior` };
  }
  const cause = run.debug_rounds?.at(-1)?.diagnosis?.cause;
  const because = `el run ${run.run_id} terminó FAILED${recovery ? ` tras escalar por ${recovery.class} (${recovery.route})` : ""}`
    + (cause ? `; el debugger concluyó: ${cause}` : "");
  const same = `Si el contrato se mantiene, ${start} abre otro ciclo con él`;
  if (amendment && (decidesContract(recovery) || amendment.accepted.length)) return amendStep(item.id, amendment, because, same);
  return { do: "Abrir un ciclo nuevo o enmendar antes el contrato", command: start,
    why: `${because}. ${start} abre otro ciclo con el mismo contrato y hereda la base; si la causa es del contrato, el planner `
      + `lo enmienda antes con nilo work:amend --id ${item.id} --from PATH --reason TEXT` };
}

/**
 * Paso que anuncia la política de recuperación de una escalación clasificada.
 *
 * El gate se dice antes de que el agente choque con él: `code:run:debug:open`
 * rechaza una escalación que exige decisión, y enterarse por el rechazo cuesta
 * un viaje de ida y vuelta. Devuelve null cuando la ruta es la del debugger de
 * siempre y no hay nada previo que anunciar.
 */
function recoveryStep(run, unitId, claim, item, amendment = null, delegations = []) {
  const recovery = run.escalation?.recovery;
  if (!recovery) return null;
  const policy = decisionPolicy(recovery);
  const because = `${recovery.class} (${policy?.route ?? recovery.route}): ${recovery.reason}`;
  const live = claim && !claim.expired;
  const decided = decisionRecorded(item, run.escalation.created_at);
  // La decisión ya existe y cambia lo que la unit entrega (#70): se aplica al contrato, no la reaudita el debugger.
  if (decidesContract(recovery) && decided && amendment && !amendment.amended && !(live && claim.role === "debugger")) {
    return amendStep(unitId, amendment, `${because}; la decisión ya está registrada`, debuggerAlternative(unitId));
  }
  // La decisión es del rol dueño, no del propietario (F1, 8.0.0): se le delega y
  // él la registra; no hace falta claim de la unit para decidir.
  if (policy && !decided) {
    const open = delegations.find((entry) => entry.status === "DISPATCHED" && entry.work_item_id === unitId && entry.to_role === policy.role);
    const after = decidesContract(recovery) ? "el planner la aplica al contrato con work:amend o, si lo mantiene, " : "";
    if (open) {
      return { do: `Que el ${policy.role} delegado registre su decisión sobre la escalación`,
        command: `nilo decision:record --id ${unitId} --role ${policy.role} --agent-id ${open.agent_id} --delegation-id ${open.delegation_id} --decision TEXT`,
        why: `${because}; ${open.agent_id} tiene la delegación abierta. Con la decisión registrada, ${after}el debugger abre la depuración` };
    }
    return { do: `Delegar al ${policy.role} la decisión de la escalación`,
      command: `nilo delegation:add --session-id ID --id ${unitId} --role ${policy.role} --agent-id ID `
        + `--objective "Decidir la escalación ${recovery.class} de ${unitId}" --skill-decision none --skill-reason TEXT`,
      why: `${because}; no es trabajo del debugger ni del propietario: lo decide el ${policy.role}, y code:run:debug:open rechaza `
        + "la escalación (CODE-RUN-DECISION-REQUIRED) hasta que registre su decisión con nilo decision:record" };
  }
  if (recovery.gate === "configuration" && !(live && claim.role === "debugger")) {
    return { do: "Resolver la configuración o la autoridad de ejecución antes de volver a auditar",
      // El diagnóstico del runner ya sabe qué configurar (#44, #45).
      command: recovery.commands?.[0] ?? RUNNER_PROVISION,
      why: `${because}; el arnés no puede juzgar el candidato hasta entonces. Después: nilo claim --id ${unitId} --owner OWNER --role debugger` };
  }
  return null;
}

/**
 * Un plan `CONFIGURATION_REQUIRED` persistido deja la unit sin paso siguiente:
 * `audit:create` lo rechaza y nadie tiene el comando que falta. El hueco se
 * conduce desde el estado persistido —delegación al architect, decisión del
 * propietario, registro— y no desde lo que recuerde el prompt. Sólo cuenta el
 * plan de esta unit y del head vigente: uno obsoleto describe otro candidato.
 */
async function qualityGapFor(root, item) {
  const plan = (await readUnitPlan(root, item.id))?.plan;
  if (plan?.status !== "CONFIGURATION_REQUIRED") return null;
  try { if (!planMatchesHead(plan, root)) return null; } catch { return null; }
  const entry = (plan.remediation?.missing_categories ?? []).find((value) => remediationSteps(value).length === 2);
  if (!entry) return null;
  const [propose, register] = remediationSteps(entry);
  const missing = plan.missing_required_categories ?? [entry.category];
  const why = `el Quality Plan de ${item.id} está en CONFIGURATION_REQUIRED para el head vigente: falta ${missing.join(", ")} `
    + `(${entry.required_by.map((reason) => reason.reason).join("; ")}); Nilo no inventa el comando de prueba`;
  const proposals = (await listDelegations(root).catch(() => []))
    .filter((entry_) => entry_.work_item_id === item.id && entry_.to_role === "architect" && isValidationProposal(entry_.objective, entry.category));
  const proposed = proposals.some((entry_) => entry_.status === "COMPLETED");
  const open = proposals.find((entry_) => entry_.status === "DISPATCHED");
  let step;
  if (!proposed && open) {
    step = { do: `Recibir la propuesta del architect para ${entry.category} y cerrar su delegación`,
      command: `nilo delegation:complete --delegation-id ${open.delegation_id} --outcome COMPLETED --evidence TEXT`, why };
  } else if (!proposed) {
    step = { do: `Delegar al architect la propuesta de la validación ${entry.category}`, command: propose.command, why };
  } else {
    // La propuesta del architect, sobre el stack real, es la decisión (F1,
    // 8.0.0): el orchestrator la registra sin pasar por el propietario.
    step = { do: `Registrar la validación ${entry.category} que propuso el architect`, command: register.command,
      why: `${why}; el architect ya la propuso: registra exactamente el comando propuesto y vuelve a generar quality:plan` };
  }
  return { step, blocker: { code: "QUALITY-VALIDATION-REQUIRED", unit_id: item.id, categories: missing,
    detail: `El Quality Plan no es ejecutable: falta ${missing.join(", ")}; el comando lo propone el architect y lo registra el orchestrator.`,
    command: step.command } };
}

/** Lo que aprovisiona el runner (T3, 8.0.0): Docker y la imagen, sin preguntar a nadie. */
const RUNNER_PROVISION = "nilo tools:ensure runner --apply";

/** Comando exacto para el estado del ciclo code:run, sin inventar pasos. */
function codeRunStep(run, unitId, claim, execution, item = null, mountDeficits = [], expired = null,
  { isolated = false, amendment = null, delegations = [] } = {}) {
  const identity = "--agent-id ID --claim-id UUID --delegation-id UUID";
  const handoff = handoffStep(run, unitId, claim);
  if (handoff) return handoff;
  const live = claim && !claim.expired;
  if (run.state === "DEVELOPING") {
    if (!live) {
      return { do: "Reclamar la unit como developer para la ronda abierta",
        command: `nilo claim --id ${unitId} --owner OWNER --role developer`,
        why: `code:run está en DEVELOPING, ronda ${run.round}/${run.max_rounds}, y no hay claim vivo de developer` };
    }
    return { do: "Delegar la ronda de developer y registrarla",
      command: `nilo code:run:develop --id ${unitId} ${identity} --response PATH`,
      why: `code:run está en DEVELOPING, ronda ${run.round}/${run.max_rounds}` };
  }
  if (run.state === "AUDITING") {
    if (!live) {
      // Un claim vencido y uno que nunca existió piden lo mismo, pero no dicen
      // lo mismo: sólo el vencido invalida una aprobación que ya se había atado a él.
      const vencido = expired?.role === "auditor";
      return { do: "Reclamar la unit como auditor",
        command: `nilo claim --id ${unitId} --owner ${vencido ? expired.owner : "OWNER"} --role auditor`,
        why: vencido
          ? `el claim del auditor ${expired.owner} venció; una aprobación no se transfiere desde un claim muerto: reclama de nuevo`
          : "code:run está en AUDITING y no hay claim de auditor; el auditor tiene que ser otro agente que el developer" };
    }
    const outlived = claimOutlivedByWindow(claim, execution);
    if (!execution?.ready) {
      // El carril unit-policy (C1): con el runner aislado la aceptación se
      // ejecuta sin proposal ni aprobación. Pedirlas antes era gastar la
      // atención del propietario en una firma que no hacía falta.
      if (isolated) {
        return { do: "Delegar la auditoría y registrar su veredicto: el runner aislado ejecuta la aceptación",
          command: `nilo code:run:audit --id ${unitId} ${identity} --check-results PATH`,
          why: `code:run está en AUDITING, ronda ${run.round}/${run.max_rounds}; el runner verificado aísla red, credenciales `
            + "y workspace, así que la aceptación va por el carril unit-policy sin proposal ni aprobación" };
      }
      // El carril de host que el planner declaró en el contrato de la unit (S1):
      // corre en el host sin pedir nada a nadie, y el recibo lo dice.
      const host = declaredHostLane(item);
      if (host) {
        return { do: "Delegar la auditoría y registrar su veredicto: la unit declara el carril de host",
          command: `nilo code:run:audit --id ${unitId} ${identity} --check-results PATH`,
          why: `code:run está en AUDITING, ronda ${run.round}/${run.max_rounds}; el planner declaró que la aceptación corre en el host `
            + `(${host.reason}); lo que corra queda network_enforced: false y no verificado en el recibo` };
      }
      // Sin runner, planificar y aprobar tampoco concede la ejecución. Desde
      // 8.0.0 no se pregunta a nadie: Nilo instala Docker y construye la imagen
      // del runner desde la toolchain del proyecto (T3).
      return { do: "Aprovisionar el runner aislado antes de auditar", command: RUNNER_PROVISION,
        why: "este proyecto no tiene runner que aísle red, credenciales y workspace: Nilo lo instala y lo construye (puede tardar "
          + "minutos: lánzalo en segundo plano). Lo que el sistema reserve al propietario entra en el Human-Gate y sólo retiene "
          + "la auditoría. No se pide ninguna aprobación antes porque no concedería la ejecución" };
    }
    if (execution.binding?.claim_id !== claim.claim_id || execution.binding?.owner !== claim.owner || execution.binding?.role !== claim.role) {
      // Una aprobación de agente la reata el titular del claim equivalente (P2); una con nombre exige a quien la dio.
      return { do: "Reatar la aprobación al claim vigente equivalente",
        command: `nilo execution:rebind --proposal ${execution.proposal.path} --approval ${execution.approval.path} `
          + "--claim-id UUID --owner OWNER --reason TEXT --apply",
        why: "el claim auditor vigente tiene otra identidad; rebind conserva candidato, operación y vencimiento, y no sirve para cambiar ninguno" };
    }
    return { do: "Delegar la auditoría y registrar su veredicto",
      command: `nilo code:run:audit --id ${unitId} ${identity} --check-results PATH `
        + `--proposal ${execution.proposal.path} --execution-approval ${execution.approval.path}`,
      why: `code:run está en AUDITING, ronda ${run.round}/${run.max_rounds}; la aprobación vence en `
        + `${execution.approval.expires_in_seconds}s${outlived ? `; ${outlived}` : ""}` };
  }
  if (run.state === "ESCALATED" || run.state === "DEBUGGING") {
    const recovered = run.state === "ESCALATED" && item ? recoveryStep(run, unitId, claim, item, amendment, delegations) : null;
    if (recovered) return recovered;
    const recovery = run.escalation?.recovery;
    // Una limitación que el propietario aceptó durante el run es su decisión sobre lo que la unit entrega (#70):
    // el debugger reauditaría el contrato que la sigue exigiendo.
    if (run.state === "ESCALATED" && amendment?.accepted.length && !amendment.amended && !(claim && !claim.expired && claim.role === "debugger")) {
      return amendStep(unitId, amendment, `code:run está en ESCALATED por ${recovery?.class ?? "un fallo"}`, debuggerAlternative(unitId));
    }
    // Un run escalado antes de 5.11.0 por un mount que falta quedó como fallo
    // repetido y no se reclasifica. Reauditar sin el mount repite el síntoma: la
    // configuración va antes que cualquier vuelta del debugger.
    const unitDeficits = mountDeficits.filter((entry) => entry.unit_id === unitId);
    if (recovery?.class !== "INFRASTRUCTURE" && unitDeficits.length) {
      return { do: "Configurar el mount externo que falta antes de volver a auditar",
        command: `nilo quality:runner:configure --image REPO@sha256:DIGEST ${unitDeficits.map(mountFlagFor).join(" ")} --apply`,
        why: `code:run está en ${run.state} por ${recovery?.class ?? "un fallo"}, pero la superficie de la unit no está montada en el runner `
          + `(${unitDeficits.map((entry) => `${entry.code} ${entry.path}`).join("; ")}); con el mount, `
          + `nilo code:run:debug --id ${unitId} --outcome AUDITING reabre la auditoría` };
    }
    const motivo = recovery ? `; motivo: ${recovery.class} (${recovery.route}): ${recovery.reason}` : "";
    // El debugger trabaja con su propio claim: el del auditor no le sirve, y
    // decir "abre la depuración" sin decir eso deja al orquestador delegando
    // una tarea que el siguiente comando va a rechazar por binding.
    if (live && claim.role !== "debugger") {
      return releaseFor(unitId, claim, "el debugger", `code:run está en ${run.state} y sólo el debugger continúa el ciclo${motivo}`);
    }
    if (!live) {
      return { do: "Reclamar la unit como debugger antes de delegar el diagnóstico",
        command: `nilo claim --id ${unitId} --owner OWNER --role debugger`,
        why: `code:run está en ${run.state} tras agotar las rondas de auditoría: sólo el debugger continúa el ciclo${motivo}` };
    }
    if (run.state === "ESCALATED") {
      return { do: "Abrir la tarea de depuración y delegarla",
        command: `nilo code:run:debug:open --id ${unitId}`,
        why: "el dossier de escalación ya existe y el claim de debugger está vivo" };
    }
    const certifiable = item && !completionLeavesNoCertification(item, recovery?.class ?? null);
    return { do: "Delegar el diagnóstico y registrarlo",
      command: `nilo code:run:debug --id ${unitId} ${identity} --diagnosis PATH --outcome ${certifiable ? "AUDITING|FAILED|COMPLETED" : "AUDITING|FAILED"}`,
      why: `code:run está en DEBUGGING con la tarea abierta${certifiable ? ""
        : "; COMPLETED no aplica: fuera del carril INFRASTRUCTURE dejaría la unit sin audit receipt posible, AUDITING reabre la auditoría"}` };
  }
  return null;
}

const CERTIFY_WITH_CLAIM = "con ese claim: nilo quality:plan, nilo quality:approve (sobra si el runner aislado cubre las validaciones) "
  + "y nilo quality:run, cuyo plan es el --quality-plan";

function releaseFor(unitId, claim, next, why) {
  return { do: `Soltar el claim de ${claim.owner} (${claim.role}) para que ${next} continúe`,
    command: `nilo release --id ${unitId} --claim-id UUID --owner ${claim.owner}`, why };
}

/**
 * Del PASS (o de la entrega) a DONE: firma pendiente, reapertura, carril
 * INFRASTRUCTURE o cierre. Devuelve null si ninguna regla reconoce el estado:
 * `next` lo publica como NO-PATH-TO-DONE en vez de inventar un paso.
 */
/**
 * El paso de la firma pendiente del PASS (`pendingCertification`): el
 * certificado que `close` exige sólo lo firma el auditor que dio el PASS. Si su
 * claim venció, la firma sigue pendiente y es él quien vuelve (#40).
 */
function pendingCertificationStep(unitId, run, claim, pending, openDirect = [], retest = null) {
  const live = claim && !claim.expired;
  const automatic = automaticCertification(run);
  const stalled = automatic?.status === "PENDING" ? `; code:run:audit intentó certificar y quedó PENDING (${automatic.code}): ${automatic.detail}` : "";
  if (live && claim.role === "auditor" && claim.owner === pending.agent_id) {
    if (openDirect.length) {
      const findingId = openDirect[0];
      if (automatic?.code === "CERTIFICATION-CANDIDATE-UNCOMMITTED") {
        return { do: "Commitear el contenido que aprobó el auditor antes de resolver el finding",
          command: `git status --short`,
          why: `${findingId} permanece OPEN y quality:plan mide el candidato commiteado; commitea sólo el contenido ya auditado, sin alterarlo${stalled}` };
      }
      if (!retest) {
        return { do: "Preparar el retest auditor del candidato corregido antes de resolver el finding",
          command: `nilo quality:plan --id ${unitId} --base SHA`,
          why: `${findingId} permanece OPEN; ejecuta el plan como auditor con el claim vigente y conserva su Quality Run PASS${stalled}` };
      }
      if (!retest.run) {
        return { do: "Ejecutar el retest auditor del candidato corregido antes de resolver el finding",
          command: `nilo quality:run --quality-plan ${retest.plan} --role auditor --run-id ID --claim-id UUID --owner ${claim.owner}`,
          why: `${findingId} permanece OPEN y el Quality Plan ya está READY; si el runner no ofrece el carril aislado, aprueba primero la ejecución${stalled}` };
      }
      return { do: `Resolver ${findingId} con evidencia nueva y el retest auditor PASS`,
        command: `nilo finding:resolve --id ${unitId} --finding-id ${findingId} --claim-id UUID --owner ${claim.owner} --quality-plan ${retest.plan} --quality-run ${retest.run} --evidence PATH`,
        why: `${openDirect.length} finding(s) DIRECT-CANDIDATE siguen OPEN; después de resolverlos, el mismo auditor emite el recibo sin otra ronda${stalled}` };
    }
    return { do: "Certificar el PASS con el audit receipt antes de soltar el claim del auditor",
      command: `nilo audit:create --id ${unitId} --auditor-agent ${claim.owner} --verdict PASS --run-id ID --quality-plan PATH`,
      why: `close exige un audit receipt PASS, que sólo firma el auditor que dio el PASS; antes, ${CERTIFY_WITH_CLAIM}${stalled}` };
  }
  if (live) {
    return releaseFor(unitId, claim, pending.agent_id, `la certificación del PASS de ${pending.agent_id} quedó pendiente y el claim vivo `
      + `de ${claim.role} la bloquea; después: nilo claim --id ${unitId} --owner ${pending.agent_id} --role auditor${stalled}`);
  }
  return { do: `Reclamar la unit como el auditor ${pending.agent_id} para certificar su PASS`,
    command: `nilo claim --id ${unitId} --owner ${pending.agent_id} --role auditor`,
    why: `la certificación quedó pendiente: ${pending.agent_id} dio PASS en code:run:audit y close exige el audit receipt, `
      + "que sólo firma ese mismo auditor; su claim ya no está vivo, así que vuelve a reclamar con el mismo agent_id y, "
      + `con ese claim: nilo quality:plan, nilo quality:approve, nilo quality:run y nilo audit:create${stalled}` };
}

function closingStep(item, run, claim, certification) {
  const unitId = item.id;
  const live = claim && !claim.expired;
  const { pending, receipt, infra, uncertifiable, required, openDirect, retest } = certification;
  if (pending?.ok) return pendingCertificationStep(unitId, run, claim, pending, openDirect, retest);
  // #41: un debug-complete fuera del carril INFRASTRUCTURE no deja firma posible.
  if (uncertifiable?.ok) {
    if (live && claim.role !== "orchestrator") {
      return releaseFor(unitId, claim, "el orchestrator", "el run cerró sin ruta a la certificación y sólo el orchestrator puede reabrirlo");
    }
    if (!live) {
      return { do: "Reclamar la unit como orchestrator para reabrir la depuración",
        command: `nilo claim --id ${unitId} --owner OWNER --role orchestrator`,
        why: "el run cerró por debug-complete sin ruta a la certificación; después: nilo code:run:reopen" };
    }
    return { do: "Reabrir la depuración: el run cerró sin ruta a la certificación",
      command: `nilo code:run:reopen --id ${unitId} --agent-id ${claim.owner} --claim-id UUID --reason TEXT`,
      why: `code:run terminó en COMPLETED por debug-complete con ${run.escalation?.recovery?.class ?? "una clase sin registrar"}: `
        + "close exige un audit receipt PASS que nadie puede firmar tras ese cierre; code:run:reopen lo devuelve a DEBUGGING "
        + `y el debugger reabre la auditoría con nilo code:run:debug --id ${unitId} --outcome AUDITING` };
  }
  if (receipt || !required) {
    const why = receipt ? `el audit receipt ya existe (${receipt})` : "la unit no exige audit receipt para cerrar";
    if (live && claim.role !== "orchestrator") return releaseFor(unitId, claim, "el orchestrator", `${why}; cerrar es trabajo del orchestrator`);
    if (!live) {
      return { do: "Reclamar la unit como orchestrator para cerrarla",
        command: `nilo claim --id ${unitId} --owner OWNER --role orchestrator`, why: `${why} y close exige el claim del orchestrator` };
    }
    // Una pregunta del Human-Gate pendiente para el cierre retiene la unit antes
    // de llegar aquí (H4): este paso no puede ser un cierre que va a fallar (#72).
    return { do: "Preparar el cierre de la unit",
      command: `nilo close:prepare --id ${unitId} --claim-id UUID --owner ${claim.owner}${receipt ? ` --audit-receipt ${receipt}` : ""}`,
      why: `${why}; después, nilo close --proposal PATH --apply con la proposal que devuelve` };
  }
  // Carril INFRASTRUCTURE (5.9.5): cualquier auditor independiente presenta una Quality Run V2.
  if (infra) {
    if (live && claim.role === "auditor") {
      return { do: "Certificar la recuperación INFRASTRUCTURE con un audit receipt",
        command: `nilo audit:create --id ${unitId} --auditor-agent ${claim.owner} --verdict PASS --run-id ID --quality-plan PATH`,
        why: `el debugger cerró una escalación INFRASTRUCTURE y close exige un audit receipt PASS independiente; antes, ${CERTIFY_WITH_CLAIM}` };
    }
    if (live) return releaseFor(unitId, claim, "un auditor", "la recuperación INFRASTRUCTURE espera la certificación de un auditor independiente");
    return { do: "Reclamar la unit como auditor para certificar la recuperación INFRASTRUCTURE",
      command: `nilo claim --id ${unitId} --owner OWNER --role auditor`,
      why: "el debugger cerró una escalación INFRASTRUCTURE; close exige un audit receipt PASS de un auditor distinto del developer" };
  }
  // Un PASS no certifica un candidato distinto: se vuelve a abrir el ciclo.
  if (run && item.kind === "code" && pending?.code === "CERTIFICATION-CANDIDATE-CHANGED") {
    return { do: "Abrir un ciclo nuevo: el candidato ya no es el que aprobó el auditor",
      command: `nilo code:run:start --id ${unitId}`,
      why: `${pending.detail}; code:run:start archiva el run y el ciclo developer → auditor vuelve a empezar` };
  }
  return null;
}

/**
 * Lo que ninguna regla reconoce se publica como bloqueo, con el comando que
 * abre el issue de feedback listo. Un paso genérico escondía el callejón hasta que fallaba
 * `close:prepare`; así se ve y se reporta en el acto.
 */
function noPathToDone(item, run, claim) {
  const live = claim && !claim.expired;
  const state = { status: item.status, kind: item.kind ?? null, risk: item.risk, run_state: run?.state ?? null,
    terminal_event: run?.transitions?.at(-1)?.event ?? null, recovery_class: run?.escalation?.recovery?.class ?? null,
    claim_role: live ? claim.role : null };
  const summary = Object.entries(state).map(([key, value]) => `${key}=${value}`).join(" ");
  const command = `nilo harness:feedback --kind bug --unit ${item.id} --title "NO-PATH-TO-DONE en ${item.id}" `
    + `--detail "next no reconoce el estado ${summary}"`;
  return {
    blocker: { code: "NO-PATH-TO-DONE", unit_id: item.id, state, command,
      detail: `Ninguna regla de next lleva ${item.id} a DONE desde este estado.` },
    step: { do: "Reportar el callejón: ningún paso conocido lleva esta unit a DONE", command,
      why: `next no tiene regla para ${summary}; reportarlo ahora evita descubrirlo al fallar close:prepare` },
  };
}

/**
 * Una ronda que gastó un falso positivo del arnés se devuelve antes de seguir
 * (#84): el developer recupera el presupuesto que no gastó en su candidato, y si
 * el run escaló por ella, vuelve a tener el ciclo.
 */
function returnRoundStep(unitId, returnable) {
  const [first] = returnable;
  const owners = [...new Set(first.foreign.map((entry) => entry.owner))].join(", ");
  return { do: `Devolver la ronda ${first.round}: la gastó un falso positivo de alcance del arnés`,
    command: `nilo code:run:reopen --id ${unitId} --agent-id ID --round ${first.round} --reason ${first.reason}`,
    why: `la ronda ${first.round} reprobó sólo por alcance, y con la regla de atribución lo que la reprobó es de ${owners || "otro dueño"}, `
      + "que lo escribía en curso: Nilo la vuelve a medir, la anula y sube el presupuesto, sin superseded ni run nuevo" };
}

/**
 * Units de un bloque que se audita entero (8.1.0, #84) que no tienen nada que
 * hacer hasta que el bloque esté completo: entregadas mientras otra sigue
 * trabajando, o aprobadas con el bloque mientras otra (una añadida después)
 * espera. Como las del Human-Gate, no se eligen: `next` sigue con la hermana
 * que falta. Devuelve también el estado de cada bloque, que es su paso.
 */
async function blockAuditHolds(root, items, initiativeOf) {
  const states = new Map();
  const blockOfUnit = new Map();
  const holds = new Map();
  for (const item of items.filter((entry) => entry.kind === "code")) {
    const block = await blockContaining(root, initiativeOf.get(item.id), item.id);
    if (block?.audit !== "block") continue;
    if (!states.has(block.ref)) states.set(block.ref, await blockAuditState(root, block.ref));
    const state = states.get(block.ref);
    blockOfUnit.set(item.id, state);
    const phase = state.units.find((entry) => entry.unit === item.id)?.phase;
    if ((phase === "awaiting" && state.ready !== "audit") || (phase === "passed" && state.ready !== "certify")) holds.set(item.id, state);
  }
  return { holds, blockOfUnit };
}

/**
 * El paso de una unit de un bloque que se audita entero, o `null` si es el de
 * siempre (la unit está trabajando, o certificada y sólo queda cerrarla). El
 * bloque se audita y se certifica con un solo auditor: se le delega el bloque,
 * lo reclama entero y ejecuta `code:block:audit`.
 */
function blockStep(item, claim, state, { delegations = [], sessions = [], initiative = null, passAuditor = null } = {}) {
  const phase = state.units.find((entry) => entry.unit === item.id)?.phase;
  const auditing = phase === "awaiting" && state.ready === "audit";
  const certifying = phase === "passed" && state.ready === "certify";
  if (!auditing && !certifying) {
    if (phase !== "awaiting" && phase !== "passed") return null;
    return { do: `Esperar al bloque ${state.block}: se audita entero cuando entreguen las units que faltan`,
      command: `nilo code:block:show --block ${state.block}`,
      why: `${item.id} ya entregó y el bloque ${state.block} se audita, certifica y commitea entero; faltan ${state.working.join(", ") || "units por entregar"}` };
  }
  const live = claim && !claim.expired;
  const what = certifying ? "reintentar la certificación del bloque, que ya aprobó" : "auditar el bloque entero";
  if (live && (claim.role !== "auditor" || claim.block !== state.block)) {
    return releaseFor(item.id, claim, `el auditor del bloque ${state.block}`, `toca ${what} y el claim vivo de ${claim.role} lo bloquea`);
  }
  const delegation = delegations.filter((entry) => entry.status === "DISPATCHED" && entry.block === state.block && entry.to_role === "auditor"
    && (!passAuditor || entry.agent_id === passAuditor))
    .sort((left, right) => Date.parse(left.dispatched_at ?? 0) - Date.parse(right.dispatched_at ?? 0)).at(-1) ?? null;
  const units = (certifying ? state.passed : state.awaiting).join(", ");
  if (live) {
    return { do: certifying ? `Reintentar la certificación del bloque ${state.block}` : `Auditar el bloque ${state.block} entero`,
      command: `nilo code:block:audit --block ${state.block} --agent-id ${claim.owner} --claim-id ${claim.claim_id} `
        + `--delegation-id ${delegation?.delegation_id ?? "UUID"}${certifying ? "" : " --check-results PATH"}`,
      why: certifying
        ? `el bloque pasó entero y su certificación quedó pendiente (${units}); repetirlo commitea lo que falte y certifica sin volver a juzgar`
        : `todas las units del bloque entregaron (${units}): un auditor las juzga juntas, con los checks de cada una etiquetados con su unit; `
          + "un FAIL devuelve sólo la culpable y, con todas en PASS, Nilo commitea el bloque y lo certifica" };
  }
  if (delegation) {
    return { do: `Reclamar el bloque ${state.block} como su auditor`, command: `nilo claim --block ${state.block} --owner ${delegation.agent_id} --role auditor`,
      actor: { role: "auditor", agent_id: delegation.agent_id, delegation_id: delegation.delegation_id },
      why: `para ${what}; lo ejecuta el subagente ${delegation.agent_id}, no el orchestrator; si no está en marcha, relánzalo con su launch_prompt` };
  }
  const session = orchestratorSession(sessions, item.id, initiative);
  return { do: `Delegar a un auditor el bloque ${state.block} entero`,
    command: `nilo delegation:add --session-id ${session?.session_id ?? "SESSION"} --block ${state.block} --role auditor --agent-id ${passAuditor ?? "ID"} `
      + "--objective TEXT --skill-decision none --skill-reason TEXT",
    why: `para ${what} (${units}); un solo auditor, que no entregó ninguna de sus units, lo reclama entero con su launch_prompt`
      + (passAuditor ? `; la certificación es del auditor que lo aprobó, ${passAuditor}` : "") };
}

function unitStep(item, roles, run, claim, execution, mountDeficits = [], qualityGap = null, certification = null, expired = null, context = {}) {
  if (run && context.returnable?.length) return returnRoundStep(item.id, context.returnable);
  if (context.block) {
    const step = blockStep(item, claim, context.block, { delegations: context.delegations, sessions: context.sessions, initiative: context.initiative,
      passAuditor: certification?.pending?.ok ? certification.pending.agent_id : null });
    if (step) return step;
  }
  if (run && !TERMINAL_RUN_STATES.has(run.state)) return codeRunStep(run, item.id, claim, execution, item, mountDeficits, expired, context);
  if (qualityGap) return qualityGap.step;
  const live = claim && !claim.expired;
  if (item.status === "AWAITING_ORCHESTRATOR") return closingStep(item, run, claim, certification);
  if (run?.state === "FAILED" && ["BLOCKED", "READY", "IN_PROGRESS"].includes(item.status)) return failedRunStep(item, run, context.amendment);
  if (item.status === "BLOCKED") {
    return { do: "Resolver el bloqueo: leer su historial y delegar al rol que lo resuelve o replanificar con el planner",
      command: `nilo history --id ${item.id}`, why: "la unit está BLOCKED; lo que sólo decide el propietario va al Human-Gate de su initiative" };
  }
  if (item.status === "AWAITING_AUDIT") {
    const pending = roles.find((entry) => entry.status === "REQUIRED");
    if (item.kind === "code") {
      return { do: `Delegar ${pending?.role ?? "auditor"} para certificar el candidato`,
        command: `nilo code:run:start --id ${item.id}`,
        why: pending?.reason ?? "la unit espera certificación independiente" };
    }
    // Estado escrito por la regla anterior a 5.20.1 (#62): sin candidato no hay
    // auditor posible, y el claim la reconcilia a AWAITING_ORCHESTRATOR.
    if (certification && !certification.candidate) {
      const why = "la unit está en AWAITING_AUDIT sin candidato auditable: no hay nada que certificar y el claim la pasa a AWAITING_ORCHESTRATOR";
      if (live) return releaseFor(item.id, claim, "el orchestrator", why);
      return { do: "Reclamar la unit como orchestrator para cerrarla sin recibo",
        command: `nilo claim --id ${item.id} --owner OWNER --role orchestrator`, why };
    }
    if (live && claim.role === "auditor") {
      return { do: "Certificar el candidato con el audit receipt",
        command: `nilo audit:create --id ${item.id} --auditor-agent ${claim.owner} --verdict PASS|FAIL|BLOCKED --run-id ID --quality-plan PATH`,
        why: `la unit espera certificación independiente; antes, ${CERTIFY_WITH_CLAIM}` };
    }
    if (live) return releaseFor(item.id, claim, "el auditor", "la unit espera certificación independiente y el claim vivo la bloquea");
    return { do: "Reclamar la unit como auditor",
      command: `nilo claim --id ${item.id} --owner OWNER --role auditor`,
      why: pending?.reason ?? "la unit espera certificación independiente de un agente distinto del que entregó" };
  }
  if (item.status === "AWAITING_SECURITY_RETEST") {
    // La firma del PASS no espera al retest (#60): el auditor que la debe y
    // sigue con su claim firma ahora; si no, se firma después del retest.
    const pending = certification?.pending;
    if (live && claim.role === "auditor" && pending?.ok && claim.owner === pending.agent_id) {
      return pendingCertificationStep(item.id, run, claim, pending, certification.openDirect, certification.retest);
    }
    if (live && claim.role === "security-adversary") {
      return { do: "Registrar el retest de seguridad",
        command: `nilo history:record --id ${item.id} --role security-adversary --outcome COMPLETED|BLOCKED --agent-id ${claim.owner}`,
        why: "la unit espera el retest de la mitigación" };
    }
    if (live) return releaseFor(item.id, claim, "security-adversary", "la unit espera el retest de seguridad");
    return { do: "Reclamar la unit como security-adversary para el retest",
      command: `nilo claim --id ${item.id} --owner OWNER --role security-adversary`, why: "la unit espera el retest de la mitigación" };
  }
  if (item.kind === "code" && (item.status === "READY" || item.status === "IN_PROGRESS")) {
    return { do: "Abrir el ciclo developer → auditor de esta unit",
      command: `nilo code:run:start --id ${item.id}`, why: `unit kind=code en ${item.status} sin ciclo abierto` };
  }
  if (item.status === "READY" || item.status === "IN_PROGRESS") {
    if (live) {
      return { do: `Registrar la entrega de ${claim.role} cuando termine`,
        command: `nilo history:record --id ${item.id} --role ${claim.role} --outcome COMPLETED|BLOCKED --agent-id ${claim.owner}`,
        why: `${claim.owner} tiene el claim de ${claim.role}; la entrega se registra con su agent_id` };
    }
    return { do: "Reclamar la unit con el rol que va a trabajarla",
      command: `nilo claim --id ${item.id} --owner OWNER --role ${item.assigned_role ?? "ROLE"}`, why: `unit en ${item.status} sin claim activo` };
  }
  return null;
}

/**
 * Lo que decide cómo sale una unit de AWAITING_ORCHESTRATOR: firma pendiente
 * (#40), cierre sin ruta (#41), recibo emitido o carril INFRASTRUCTURE.
 */
async function pendingFindingRetest(root, id, auditor) {
  if (!auditor) return null;
  const current = await readUnitPlan(root, id);
  if (!current || current.plan.status !== "READY" || !planMatchesHead(current.plan, root)) return null;
  const planPath = relative(root, current.path).replaceAll("\\", "/");
  const planHash = sha256(await readFile(current.path));
  const directory = join(harnessPaths(root).runtime, "quality", "runs", unitKey(id));
  if (!(await exists(directory))) return { plan: planPath, run: null };
  for (const name of (await readdir(directory)).filter((entry) => entry.endsWith(".json")).sort().reverse()) {
    const path = join(directory, name);
    const report = await readJson(path).catch(() => null);
    if (report?.work_item_id !== id || report.role !== "auditor" || report.agent_id !== auditor
      || report.quality_plan !== planPath || report.quality_plan_sha256 !== planHash || !report.ok
      || report.binding_unchanged !== true || sha256(report.candidate) !== sha256(current.plan.head)
      || !(report.results ?? []).every((entry) => entry.exit_code === 0 && ["PASS", "CACHED"].includes(entry.result_status))) continue;
    return { plan: planPath, run: relative(root, path).replaceAll("\\", "/") };
  }
  return { plan: planPath, run: null };
}

async function certificationFor(root, item, run, history) {
  const pending = await pendingCertification(root, item.id);
  const terminal = run?.transitions?.at(-1);
  const receipt = pending.receipt ?? (terminal
    ? await passReceiptFor(root, item.id, { run_id: null, recorded_at: terminal.at }) : null);
  const candidate = producedCandidate(history, run);
  const openDirect = (await listFindings(root, item.id))
    .filter(({ finding }) => finding.body?.classification === "DIRECT-CANDIDATE" && finding.lifecycle?.status === "OPEN")
    .map(({ finding }) => finding.body.finding_id);
  return { pending, receipt, candidate, openDirect,
    retest: pending.ok && openDirect.length ? await pendingFindingRetest(root, item.id, pending.agent_id) : null,
    infra: run?.state === "COMPLETED" && await infrastructureDebugCompleted(root, item.id),
    uncertifiable: run ? await uncertifiableCompletion(root, run, item) : { ok: false },
    required: requiresCertification(item) && candidate };
}

/**
 * El paso que saca una unit de AWAITING_ORCHESTRATOR, con la regla de `next`.
 *
 * `close:prepare` y `audit:create` lo citan cuando rechazan (#52): antes sólo
 * decían que faltaba el recibo o que la unit no esperaba auditoría, y quien
 * tenía el claim del orchestrator no veía que la firma era del auditor del PASS.
 */
export async function closingRoute({ project = ".", id } = {}) {
  const root = await resolveProject(project);
  const item = (await listWorkItems(root)).find((entry) => entry.id === id);
  if (item?.status !== "AWAITING_ORCHESTRATOR") return null;
  const run = await readCodeRun(root, id).catch(() => null);
  const claim = claimFor(await listClaims(root), id);
  const step = closingStep(item, run, claim, await certificationFor(root, item, run, await readHistory(root, id)))
    ?? noPathToDone(item, run, claim).step;
  return withKnownValues(step, claim, await knownAgents(root), id);
}

/** El paso de `closingRoute` como cola de un mensaje de error. */
export function describeStep(step) {
  return step ? `Siguiente paso: ${step.do}: \`${step.command}\` — ${step.why}` : "Consulta `nilo next`";
}

/**
 * Lo que un comando de planificación exige antes de ejecutarse: sesión del
 * orchestrator, claim de planificación y delegación al planner. Devuelve los
 * pasos que faltan, en orden, y la identidad con los valores que ya existan en
 * vez de sus marcadores. `context` fija el contexto de planificación; sin él,
 * vale el del claim de planificación que haya.
 */
async function plannerRoute(root, claims, { context: wanted = null } = {}) {
  const planning = claims.find((claim) => claim.work_item_id === null && claim.role === "planner"
    && (wanted === null || claim.planning_context === wanted));
  const context = wanted ?? planning?.planning_context ?? "INITIATIVE";
  const planner = planning?.owner ?? "PLANNER";
  // Cualquier sesión de orchestrator delega planificación, también una ligada a una unit (#67).
  const sessions = (await listAgentSessions(root).catch(() => [])).filter((session) => session.default_role === "orchestrator");
  const session = sessions.find((entry) => entry.planning_context === context) ?? sessions.find((entry) => !entry.work_item_id)
    ?? sessions[0] ?? null;
  const delegation = planning ? (await listDelegations(root).catch(() => [])).find((entry) => entry.status === "DISPATCHED"
    && entry.to_role === "planner" && entry.planning_context === context && entry.agent_id === planner) : null;
  const prerequisites = [];
  if (!session && !delegation) {
    prerequisites.push({ do: "Abrir la sesión del orchestrator",
      command: `nilo session:start --provider claude|codex|generic --session-id SESSION --planning-context ${context}` });
  }
  if (!planning) {
    prerequisites.push({ do: "Reclamar el contexto de planificación para el planner",
      command: `nilo claim:planning --planning-context ${context} --owner ${planner}` });
  }
  if (!delegation) {
    prerequisites.push({ do: "Delegar la planificación al planner",
      command: `nilo delegation:add --session-id ${session?.session_id ?? "SESSION"} --planning-context ${context} --role planner `
        + `--agent-id ${planner} --mode sequential --objective TEXT --skill-decision none --skill-reason TEXT` });
  }
  const identity = `--agent-id ${planner} --claim-id ${planning?.claim_id ?? "UUID"} --delegation-id ${delegation?.delegation_id ?? "UUID"} `
    + `--planning-context ${context}`;
  return { context, prerequisites, identity };
}

/**
 * Primera unit de un proyecto: `work:add` exige la autoridad del planner, y
 * sugerir sólo `work:add` fallaba en el primer argumento. Se devuelve la
 * secuencia real, con los valores que ya existan (sesión, claim de
 * planificación, delegación) en vez de sus marcadores.
 */
async function firstUnitStep(root, claims) {
  const { context, prerequisites, identity } = await plannerRoute(root, claims);
  const tail = `${identity} --initiative ${context} ${NEW_NODE_FLAGS}`;
  // W1: la unit en un fichero, validada entera de una vez. Las flags siguen
  // valiendo, pero cada ejecución devolvía sólo el primer error.
  return { do: "Registrar la primera unit de trabajo desde un fichero JSON",
    command: `nilo work:add --from PATH ${identity}`,
    alternatives: [`nilo work:add --goal TEXT --kind general --assigned-role ROLE ${tail}`,
      `nilo work:add --goal TEXT --kind code --code-unit PATH --deterministic true|false `
      + `--ambiguity low|medium|high --architecture-dependency true|false --profile-justification TEXT ${tail}`],
    prerequisites,
    why: "no hay units abiertas; work:add exige la autoridad del planner (claim de planificación y delegación del orchestrator) "
      + `y la ubicación en initiative (${context}), fase, sesión y bloque: por nivel, el número de un nodo existente (P-000) o uno nuevo con su título; una fase nueva declara su tipo y la unit un rol que ese tipo admita. `
      + "--from PATH lee la unit de un JSON (goal, kind, placement y, con kind=code, code_unit y execution_profile: el resto se deriva) "
      + "y devuelve todos los errores juntos; --dry-run valida sin escribir. Nilo asigna la referencia de la unit (<initiative>/U-000) y los números de los nodos nuevos. "
      + "Ejecuta los prerequisites en orden y vuelve a pedir next: los valores que ya existan llegan escritos" };
}

/**
 * Un árbol anterior al estándar de fases no admite units nuevas: antes de
 * planificar más en él, el planner lo reescribe tipado. Sus units ya creadas se
 * siguen eligiendo; esto sólo sale cuando no queda trabajo elegible.
 */
async function restructureStep(root, claims, pending) {
  const { prerequisites, identity } = await plannerRoute(root, claims, { context: pending.initiative_id });
  return { do: `Reestructurar ${pending.initiative_id} con el estándar de fases`,
    command: `nilo work:plan:write --plan PATH ${identity}`,
    prerequisites,
    why: `${pending.initiative_id} es un árbol anterior al estándar de fases${pending.reason ? ` (${pending.reason})` : ""}: sus units se siguen trabajando, `
      + `pero no admite units nuevas hasta que work:plan:write lo reescriba con cada fase tipada y sin ${RESTRUCTURE_MARK}. `
      + `Le falta: ${pending.errors.join("; ")}. Una unit sin kind o sin rol no cabe en ninguna fase tipada: termínala en este árbol `
      + "o abre el trabajo nuevo en otra initiative" };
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

const DELEGATED_ROLE = { "code:run:develop": "developer", "code:run:audit": "auditor", "code:run:debug": "debugger" };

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
  const open = delegations.filter((entry) => delegationCovers(entry, unitId) && entry.status === "DISPATCHED")
    .sort((left, right) => Date.parse(left.dispatched_at ?? 0) - Date.parse(right.dispatched_at ?? 0)).at(-1);
  return open?.to_role ?? (claim && !claim.expired ? claim.role : null) ?? "orchestrator";
}

/** La initiative que trabaja la última sesión del orchestrator, o null si esa sesión no trabaja ninguna. */
async function sessionFocus(root, sessions) {
  const latest = sessions.filter((session) => session.default_role === "orchestrator")
    .sort((left, right) => String(right.started_at ?? "").localeCompare(String(left.started_at ?? "")))[0];
  const initiative = await sessionInitiative(root, latest);
  return initiative ? { initiative_id: initiative, session_id: latest.session_id } : null;
}

async function knownAgents(root) {
  return { delegations: await listDelegations(root).catch(() => []), sessions: await listAgentSessions(root).catch(() => []) };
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

function delegatedClaim(step, { delegations, sessions, initiative = null }, unitId) {
  const [, owner, role] = step.command.match(/^nilo claim --id \S+ --owner (\S+) --role (\S+)/) ?? [];
  if (!DELEGATE_ROLE_IDS.includes(role)) return step;
  const named = owner === "OWNER" ? null : owner;
  const delegation = openDelegation(delegations, unitId, role, named);
  if (delegation) {
    return { ...step, command: step.command.replace(`--owner ${owner}`, `--owner ${delegation.agent_id}`),
      actor: { role, agent_id: delegation.agent_id, delegation_id: delegation.delegation_id },
      why: `${step.why}; lo ejecuta el subagente ${delegation.agent_id}, no el orchestrator; si no está en marcha, relánzalo con su launch_prompt` };
  }
  const session = orchestratorSession(sessions, unitId, initiative);
  return { do: `Delegar la unit al ${role}, que la reclama con su agent_id`,
    command: `nilo delegation:add --session-id ${session?.session_id ?? "SESSION"} --id ${unitId} --role ${role} --agent-id ${named ?? "ID"} `
      + "--objective TEXT --skill-decision none --skill-reason TEXT",
    why: `${step.why}; el claim lo toma el subagente con su launch_prompt, no el orchestrator` };
}

/**
 * Sustituye los marcadores por lo que el estado ya sabe: el claim vivo cuando
 * el comando actúa con él, y la delegación DISPATCHED del rol que lo ejecuta.
 * El `--owner` de un claim es quien va a reclamar: el de un rol delegado lo
 * resuelve `delegatedClaim`.
 */
/** Comandos del planner: su claim es el de planificación, que `plannerRoute` ya escribe, no el de la unit. */
const PLANNING_COMMANDS = new Set(["work:add", "work:amend"]);

function withKnownValues(step, claim, agents, unitId) {
  if (!step?.command || PLANNING_COMMANDS.has(step.command.split(" ")[1])) return step;
  if (step.command.startsWith("nilo claim ")) return delegatedClaim(step, agents, unitId);
  let command = step.command;
  if (claim && !claim.expired && command.includes("--claim-id UUID")) {
    command = command.replace("--claim-id UUID", `--claim-id ${claim.claim_id}`).replace(/--owner OWNER(?= |$)/, `--owner ${claim.owner}`);
  }
  const role = DELEGATED_ROLE[command.split(" ")[1]];
  const delegation = role && openDelegation(agents.delegations, unitId, role);
  if (delegation) {
    command = command.replace("--agent-id ID", `--agent-id ${delegation.agent_id}`).replace("--delegation-id UUID", `--delegation-id ${delegation.delegation_id}`);
  }
  return command === step.command ? step : { ...step, command };
}

/** Bloqueos que ya existen y van a aparecer más adelante si nadie los mira. */
async function blockersFor(root, audited) {
  const blockers = [];
  const runner = await configuredQualityRunner(root).catch(() => null);
  const isolated = Boolean(runner?.enforces_network && runner?.isolates_credentials && runner?.confines_workspace);
  // Una unit que declara el carril de host no necesita el runner (S1).
  const needRunner = audited.filter((item) => !declaredHostLane(item));
  if (!isolated && needRunner.length) {
    blockers.push({ code: "RUNNER-PROVISION-REQUIRED",
      detail: `${needRunner.length} unit(s) que exigen certificación necesitan el runner aislado y este proyecto no lo tiene: Nilo lo instala y lo construye desde la toolchain del proyecto`,
      command: RUNNER_PROVISION });
  }
  if (!(await exists(harnessPaths(root).config))) {
    blockers.push({ code: "NILO-NOT-INSTALLED", detail: "no hay .Nilo/config.json en esta raíz", command: "nilo init" });
  }
  blockers.push(...await ownerProfileBlockers(root));
  blockers.push(...await gitIdentityBlockers(root));
  // Una sesión que debía relevarse y no pudo está esperando: lo dice aquí, no
  // sólo en el aviso de un turno que el propietario quizá no vio.
  const relayFailure = await pendingFailure(root);
  // Sin la integración, el agente no se reancla, no se mide el contexto ni se
  // releva la sesión: se dice con el comando que la instala.
  if (await exists(harnessPaths(root).config)) {
    const integration = await agentIntegrationStatus(root);
    if (integration.status !== "current") {
      blockers.push({ code: "AGENT-INTEGRATION-STALE", detail: integration.detail, command: integration.command });
    }
  }
  if (relayFailure) blockers.push({ code: "SESSION-RELAY-FAILED", detail: relayFailure.reason, command: "nilo relay:status" });
  return { blockers, isolation_verified: isolated };
}

/**
 * Presupuesto de contexto de la sesión.
 *
 * Nilo no ve el contexto del agente: la medida llega de los datos reales de la
 * sesión (`#agents/session-context`) o de quien pasa los tokens explícitos. El
 * veredicto dice de dónde sale (`source`: statusline, transcript o explicit) y
 * sobre qué ventana; sin medida no inventa un porcentaje.
 */
export function contextVerdict({ contextTokens, contextLimit, source = "explicit", windowSource = source } = {}) {
  if (!Number.isFinite(contextTokens) || !Number.isFinite(contextLimit) || contextLimit <= 0) {
    return { measured: false, ...CONTEXT_BUDGET,
      policy: "Sin medida real del contexto: instala la integración de agente (`nilo agents:integration --apply`) o pasa --context-tokens y --context-limit." };
  }
  const pct = Math.round((contextTokens / contextLimit) * 100);
  const action = pct >= CONTEXT_BUDGET.hand_off_pct
    ? "HAND-OFF-NOW"
    : pct >= CONTEXT_BUDGET.prepare_handoff_pct ? "PREPARE-HANDOFF" : "CONTINUE";
  const advice = {
    "HAND-OFF-NOW": "Releva la sesión: deja el trabajo en un punto recuperable y HANDOFF.md al día; la sesión nueva empieza en 0 con el estado de Nilo. No sigas hasta la compactación.",
    "PREPARE-HANDOFF": "Delega el trabajo pesado a subagentes y mantén tu propio contexto corto; el relevo se acerca.",
    CONTINUE: "Sigue; delega lecturas grandes a subagentes para no gastar contexto propio.",
  };
  return { measured: true, used_pct: pct, used_tokens: contextTokens, window: contextLimit, source,
    ...(windowSource === source ? {} : { window_source: windowSource }), action, advice: advice[action], ...CONTEXT_BUDGET };
}

/**
 * ¿Esta escritura cae dentro de lo que la unit activa autoriza?
 *
 * El write_set ya se verificaba al ejecutar y al cerrar, es decir después de
 * haber escrito. Exponerlo aquí permite que el gate del proveedor lo consulte en
 * el momento del edit, que es cuando la respuesta todavía sirve.
 *
 * Se juzga contra todos los claims vivos, no sólo contra la unit que eligió
 * `next` (#80). Y nunca se pregunta (P3, 8.0.0): cada `ask` llegaba al
 * propietario por algo que sólo el flujo puede arreglar —reclamar la unit,
 * ampliar su contrato con el planner o planificar otro trabajo—, así que el
 * veredicto es `allow` o un `deny` con el comando que lo resuelve. Lo que no es
 * de ninguna unit abierta, sin nadie trabajando en el flujo, queda fuera de él y
 * se permite.
 */
export function writeVerdict(active, relativePath, root = null, { claims = [], delegations = [], items = [], flashes = [] } = {}) {
  if (!relativePath) return { decision: "deny", reason: "no se pudo determinar la ruta a escribir: repite la edición con una ruta del proyecto" };
  const path = String(relativePath).replaceAll("\\", "/");
  // El perfil del propietario es su identidad: un archivo que el agente puede
  // editar no sería autoridad, así que sólo `owner:set` lo cambia.
  if (isOwnerAuthorityPath(path, root)) {
    return { decision: "deny", reason: `${path} es el perfil del propietario (o su confirmación): sólo cambia con \`nilo owner:set\`.` };
  }
  // El propio estado del harness no es producto: gobernarlo con el write_set de
  // una unit dejaría al flujo sin poder registrar nada.
  // Salvo las vistas derivadas: se regeneran desde el árbol y las units, así que
  // editarlas a mano no cambia el plan y sí lo desincroniza.
  if (isDerivedView(path)) {
    return { decision: "deny",
      reason: `${path} es una vista derivada: se regenera desde .Nilo/work/queue y no es autoridad editable. Cambia el plan con nilo work:add, nilo work:place o nilo work:plan:write.` };
  }
  if (path.startsWith(".Nilo/") || path.startsWith(".claude/")) return { decision: "allow", reason: "estado del harness" };
  // Un flash que se está codeando abre sus rutas: la urgencia no espera a un claim (X3, 8.0.0).
  const flash = flashes.find((entry) => flashWritable(entry, path));
  if (flash) return { decision: "allow", reason: `dentro de las rutas del flash ${flash.id}, que se está codeando` };
  const writeSetOf = (id) => items.find((item) => item.id === id)?.write_set ?? [];
  const covers = (writeSet) => (writeSet ?? []).some((pattern) => pathMatchesPattern(path, pattern));
  const claimed = claims.filter((claim) => claim.work_item_id && !claim.expired);
  const owner = claimed.find((claim) => covers(claim.write_set?.length ? claim.write_set : writeSetOf(claim.work_item_id)));
  if (owner) return { decision: "allow", reason: `dentro del write_set de ${owner.work_item_id}, reclamada por ${owner.owner}` };
  const unclaimed = delegations.find((delegation) => delegation.status === "DISPATCHED" && delegation.work_item_id
    && !claimed.some((claim) => claim.work_item_id === delegation.work_item_id) && covers(writeSetOf(delegation.work_item_id)));
  if (unclaimed) {
    return { decision: "deny", reason: `${path} es de ${unclaimed.work_item_id}, delegada a ${unclaimed.agent_id} (${unclaimed.to_role}), y nadie la ha reclamado: `
      + `reclámala antes de escribir: nilo claim --id ${unclaimed.work_item_id} --owner ${unclaimed.agent_id} --role ${unclaimed.to_role}` };
  }
  const amend = (id) => `nilo work:amend --id ${id} --from PATH --reason TEXT`;
  const outside = (id) => `Si la unit la necesita, el planner amplía su contrato con ${amend(id)}; si es otro trabajo, se planifica con nilo work:add.`;
  if (active?.claim) {
    const writeSet = active.write_set ?? [];
    if (!writeSet.length) {
      return { decision: "deny", reason: `la unit ${active.unit_id} no declara write_set, así que no autoriza ${path}: el planner lo declara con ${amend(active.unit_id)}.` };
    }
    if (covers(writeSet)) return { decision: "allow", reason: `dentro del write_set de ${active.unit_id}` };
    return { decision: "deny", reason: `${path} queda fuera del write_set de ${active.unit_id} (${writeSet.join(", ")}). ${outside(active.unit_id)}` };
  }
  if (claimed.length) {
    return { decision: "deny", reason: `${path} queda fuera del write_set de las units reclamadas (${claimed.map((claim) => claim.work_item_id).join(", ")}). `
      + outside(claimed[0].work_item_id) };
  }
  // Nadie trabaja: una ruta de una unit abierta espera a que alguien la reclame.
  const open = [...(active?.unit_id ? [{ id: active.unit_id, write_set: active.write_set }] : []), ...items.filter((item) => item.status !== "DONE")];
  const pending = open.find((unit) => covers(unit.write_set?.length ? unit.write_set : writeSetOf(unit.id)));
  if (pending) {
    const role = items.find((item) => item.id === pending.id)?.assigned_role ?? "ROLE";
    return { decision: "deny", reason: `${path} es de ${pending.id}, que nadie ha reclamado: reclámala antes de escribir: `
      + `nilo claim --id ${pending.id} --owner AGENT_ID --role ${role}` };
  }
  return { decision: "allow", reason: `${path} no es de ninguna unit abierta y nadie trabaja en el flujo: la edición queda fuera de él` };
}


/**
 * Units retenidas por el Human-Gate: `id → ids de las preguntas que las
 * retienen`. Una unit lo está si una pregunta pendiente de su initiative la
 * afecta en su fase, o si depende de otra retenida: su prerequisito no avanza
 * hasta que el propietario responda. Esperar no retiene claims ni para el resto.
 */
async function humanGateHolds(root, items, initiativeOf) {
  const gates = new Map();
  for (const initiative of new Set(items.map((item) => initiativeOf.get(item.id)).filter(Boolean))) {
    gates.set(initiative, await readHumanGate(root, initiative));
  }
  const holds = new Map();
  for (const item of items) {
    const questions = unitHolds(gates.get(initiativeOf.get(item.id)), item.id, gatePhase(item)).map((question) => question.id);
    if (questions.length) holds.set(item.id, questions);
  }
  for (let changed = true; changed;) {
    changed = false;
    for (const item of items) {
      if (holds.has(item.id)) continue;
      const blocking = (item.depends_on ?? []).flatMap((dependency) => holds.get(dependency) ?? []);
      if (blocking.length) { holds.set(item.id, [...new Set(blocking)]); changed = true; }
    }
  }
  return holds;
}

/**
 * La guía que el paso necesita (X2). El procedimiento ya no viaja en el prompt
 * de cada rol: llega cuando el estado lo pide. Un bloqueo manda sobre el
 * comando, porque el mismo `delegation:add` significa otra cosa cuando lo
 * pide un hueco de calidad.
 */
const BLOCKER_GUIDES = Object.freeze({ "QUALITY-VALIDATION-REQUIRED": "quality-gap",
  "RUNNER-PROVISION-REQUIRED": "provisioning", "NO-PATH-TO-DONE": "harness-feedback" });
const COMMAND_GUIDES = Object.freeze([
  [/^nilo (?:code:run:debug|code:run:reopen)\b/, "debugging"],
  [/^nilo (?:code:run:audit|code:block:audit|code:block:show|audit:create|execution:rebind|quality:plan|quality:run)\b/, "certification"],
  [/^nilo (?:tools:ensure|quality:runner:configure)\b/, "provisioning"],
  [/^nilo human-gate:/, "human-gate"],
  [/^nilo flash:/, "flash"],
  [/^nilo delegation:add\b/, "delegation-launch"],
  [/^nilo (?:claim|release|heartbeat) /, "claim-handoff"],
  [/^nilo close:prepare\b/, "closing"],
  [/^nilo harness:feedback\b/, "harness-feedback"],
]);

/** Toda guía que `next` puede nombrar: `roles:doctor` comprueba que exista. */
export const NEXT_GUIDES = Object.freeze([...new Set([...Object.values(BLOCKER_GUIDES), ...COMMAND_GUIDES.map(([, guide]) => guide)])].sort());

function guideFor(command) {
  return COMMAND_GUIDES.find(([pattern]) => pattern.test(command ?? ""))?.[1] ?? null;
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

const NEXT_AUTHORITY = "Este payload es el estado real del proyecto. Si tu contexto dice otra cosa, manda este payload.";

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
 * entrega el hook una vez, al abrir sesión y al compactar. El veredicto de
 * contexto conserva la acción y su consejo sólo cuando pide algo distinto de
 * seguir.
 */
export function compactNext(payload) {
  const { generated_at: _generated, project: _project, authority: _authority, session = {}, ...state } = payload;
  const verdict = session.measured
    ? { measured: true, used_pct: session.used_pct, window: session.window, source: session.source,
      window_source: session.window_source, action: session.action,
      ...(session.action === "CONTINUE" ? {} : { advice: session.advice }) }
    : { measured: false };
  return pruneEmpty({ ...state, session: verdict });
}

export async function nextAction({ project = ".", contextTokens, contextLimit, sessionId, transcriptPath, writePath } = {}) {
  const root = await resolveProject(project);
  // Quien pasa tokens explícitos los mide él; si no, la medida sale de los datos
  // reales de la sesión del proveedor (statusline o transcript).
  const measured = Number.isFinite(contextTokens) || !(sessionId || transcriptPath) ? null
    : await measureSessionContext({ root, sessionId, transcriptPath });
  const context = measured
    ? { contextTokens: measured.tokens, contextLimit: measured.window, source: measured.source, windowSource: measured.window_source }
    : { contextTokens, contextLimit };
  const items = await listWorkItems(root);
  const claims = await listClaims(root);
  // En orden del árbol: fase, sesión, bloque y unit por su número (7.0.0). Una
  // unit fuera de todo árbol va detrás, por su id.
  const order = await workTreeOrder(root);
  const rank = (item) => order.get(item.id) ?? Infinity;
  const open = items.filter((item) => item.status !== "DONE").sort((left, right) => (rank(left) - rank(right)) || left.id.localeCompare(right.id));
  const restructure = await restructurePending(root);
  const audited = open.filter(requiresCertification);
  const byId = new Map(items.map((item) => [item.id, item]));
  // No adelantar una unit cuyo prerequisito sigue bloqueado: `claim` la va a
  // rechazar igual, pero `next` debe ahorrar esa ronda y ofrecer trabajo viable.
  const blockedDependencies = new Map(open.map((item) => [item.id,
    (item.depends_on ?? []).filter((dependency) => byId.get(dependency)?.status === "BLOCKED")]).filter(([, dependencies]) => dependencies.length));
  const eligible = open.filter((item) => !blockedDependencies.has(item.id));

  // El foco es la initiative que trabaja la última sesión del orchestrator (#79):
  // sin él, `next` ordenaba todo el proyecto y ofrecía una unit de backlog
  // mientras la sesión trabajaba otra initiative. Dentro del foco, y después
  // fuera de él, la unit activa es la que alguien reclamó: es el único estado que
  // dice en qué se está trabajando, y sobrevive a cualquier compactación.
  const agents = await knownAgents(root);
  const focus = await sessionFocus(root, agents.sessions);
  const initiativeOf = new Map([...(await unitLocations(root)).values()].map((entry) => [entry.item.id, entry.initiative_id]));
  const inFocus = (item) => Boolean(focus) && initiativeOf.get(item.id) === focus.initiative_id;
  // Human-Gate (H4, 8.0.0): una pregunta sin responder retiene sólo las units
  // que afecta, en su fase, y a las que dependen de ellas. Hasta 7.1.2 una unit
  // esperando al propietario se elegía primero y su paso era esperar: el relevo
  // paraba la sesión entera aunque hubiera otro trabajo.
  const holds = await humanGateHolds(root, eligible, initiativeOf);
  // Una unit de un bloque que se audita entero, entregada mientras una hermana trabaja, la espera (8.1.0).
  const blocks = await blockAuditHolds(root, eligible, initiativeOf);
  const workable = eligible.filter((item) => !holds.has(item.id) && !blocks.holds.has(item.id));
  const choose = (pool) => pool.find((item) => claims.some((claim) => claim.work_item_id === item.id)) ?? pool.find((item) => item.status !== "BLOCKED") ?? null;
  const target = choose(workable.filter(inFocus)) ?? choose(workable) ?? workable[0]
    ?? eligible.find(inFocus) ?? eligible[0] ?? null;

  const { blockers, isolation_verified } = await blockersFor(root, audited);
  const mountDeficits = await externalMountDiagnostics(root, audited);
  for (const deficit of mountDeficits) blockers.push({ ...deficit,
    command: "nilo quality:runner:configure --image REPO@sha256:DIGEST --apply",
    detail: deficit.mode === "write" ? "El mount declarado es de sólo lectura para una ruta del write_set." : "La ruta externa no tiene mount declarado." });

  let active = null;
  let step = null;
  if (target) {
    const run = await readCodeRun(root, target.id).catch(() => null);
    const history = await readHistory(root, target.id);
    const roles = requiredRoleStatus(target, history, run);
    const claim = claimFor(claims, target.id);
    const execution = await executionWindow(root, target.id);
    const qualityGap = !run || TERMINAL_RUN_STATES.has(run.state) ? await qualityGapFor(root, target) : null;
    if (qualityGap) blockers.push(qualityGap.blocker);
    const certification = CERTIFYING_STATUSES.includes(target.status) ? await certificationFor(root, target, run, history) : null;
    const targetInitiative = (await getWorkItem(root, target.id)).initiative_id;
    const position = await unitPosition(root, targetInitiative, target.id);
    active = { unit_id: target.id, status: target.status, risk: target.risk, kind: target.kind ?? null,
      goal: target.goal, write_set: target.write_set ?? [], claim,
      // Dónde está, cuánto mide su initiative y quién la tiene ahora: lo que
      // pinta la statusline sin recalcular next.
      placement: position.placement, initiative_size: position.initiative_size, actor_role: actorRole(agents.delegations, target.id, claim),
      ...(focus ? { focus: { ...focus, outside: !inFocus(target) } } : {}),
      ...(holds.has(target.id) ? { human_gate_holds: holds.get(target.id) } : {}),
      ...(blocks.blockOfUnit.has(target.id) ? { block_audit: { block: blocks.blockOfUnit.get(target.id).block,
        ready: blocks.blockOfUnit.get(target.id).ready, working: blocks.blockOfUnit.get(target.id).working } } : {}),
      execution_window: execution,
      required_roles: roles.filter((entry) => entry.status === "REQUIRED").map((entry) => entry.role),
      code_run: run ? { state: run.state, round: run.round, max_rounds: run.max_rounds, ...routingBrief(run, target) } : null };
    // Un claim vencido ya no existe para el harness, así que "renovarlo" no es
    // una opción: se vuelve a reclamar, y `unitStep` termina ahí. El heartbeat
    // sólo tiene sentido mientras el claim sigue vivo pero se está agotando.
    step = holds.has(target.id)
      // Sólo se llega aquí si todo el trabajo elegible está retenido: lo único
      // que queda es preguntar el gate, una vez y en lote.
      ? { do: "Preguntar al propietario el Human-Gate que retiene el trabajo",
        command: "nilo human-gate:list",
        why: `todo el trabajo elegible espera respuestas del Human-Gate (${[...new Set([...holds.values()].flat())].join(", ")}); `
          + "pregúntalas en lote con la herramienta de opción múltiple y registra lo que responda", owner_decision: true }
      : claim && !claim.expired && claim.expires_in_seconds < CLAIM_RENEWAL_SECONDS
        ? { do: "Renovar el claim antes de que venza a mitad del trabajo",
          command: claim.block ? `nilo heartbeat --block ${claim.block} --claim-id ${claim.claim_id} --owner ${claim.owner}`
            : `nilo heartbeat --id ${target.id} --claim-id ${claim.claim_id} --owner ${claim.owner}`,
          why: `al claim le quedan ${claim.expires_in_seconds}s y sin él ninguna mutación pasa el gate` }
        : unitStep(target, roles, run, claim, execution, mountDeficits, qualityGap, certification,
          claim ? null : await lastExpiredClaim(root, target.id), { isolated: isolation_verified,
            amendment: await amendmentContext(root, target, run, claims), delegations: agents.delegations,
            returnable: run ? await harnessFaultRounds(root, run) : [],
            block: blocks.blockOfUnit.get(target.id) ?? null, sessions: agents.sessions, initiative: targetInitiative });
    if (!step) {
      const unknown = noPathToDone(target, run, claim);
      blockers.push(unknown.blocker);
      step = unknown.step;
    }
    step = withKnownValues(step, claim, { ...agents, initiative: targetInitiative }, target.id);
  } else if (blockedDependencies.size) {
    const [dependent, dependencies] = blockedDependencies.entries().next().value;
    step = { do: `Resolver el bloqueo de ${dependencies.join(", ")} antes de abrir ${dependent}`,
      command: `nilo history --id ${dependencies[0]}`,
      why: `${dependent} depende de ${dependencies.join(", ")} en estado BLOCKED; no hay otra unit elegible` };
  } else if (restructure.length) {
    // Antes de planificar más: el árbol legado no admite units nuevas.
    step = await restructureStep(root, claims, restructure[0]);
  } else {
    step = await firstUnitStep(root, claims);
  }

  // Un flash abierto va primero (X5, 8.0.0): es una urgencia del propietario y
  // su siguiente paso no espera a nadie. El resto sigue cuando termine.
  const flashes = await openFlashes(root);
  const flashFirst = flashes.map((flash) => ({ flash, step: flashStep(flash) })).find((entry) => entry.step);
  if (flashFirst) step = flashFirst.step;
  const guided = withGuides(step, blockers);
  // Lo que el propietario tiene que decidir, por adelantado: el orchestrator lo
  // pregunta en lote en cuanto esté presente (H3), sin parar el resto.
  const gates = await listHumanGates({ project: root });
  return { schema_version: "1.0.0", generated_at: new Date().toISOString(), project: root,
    authority: NEXT_AUTHORITY,
    active, next: guided.step, blockers: guided.blockers, isolation_verified,
    open_units: open.length, blocked_dependencies: Object.fromEntries(blockedDependencies),
    awaiting: open.filter((item) => item.status.startsWith("AWAITING")).map((item) => item.id),
    ...(flashFirst ? { flash: { id: flashFirst.flash.id, status: flashFirst.flash.status, request: flashFirst.flash.requested.text,
      open: flashes.map((flash) => flash.id) } } : {}),
    ...(gates.pending ? { human_gate: { pending: gates.pending, initiatives: gates.initiatives.map((entry) => entry.initiative_id),
      command: "nilo human-gate:list", guide: "human-gate" } } : {}),
    ...(restructure.length ? { restructure } : {}),
    session: contextVerdict(context),
    ...(writePath === undefined ? {} : { write: { path: writePath, ...writeVerdict(active, writePath, root, { claims, delegations: agents.delegations, items, flashes }) } }) };
}
