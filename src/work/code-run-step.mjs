import { DEFAULT_CODE_ROLE, DELEGATE_ROLE_IDS, isCodeRole } from "#agents/roles";
import { p, t } from "#core/texts";
import { debugOpening, debugOutcomes, unstableAudit } from "#execution/code-run-status";
import { decidesContract, decisionPolicy, decisionRecorded } from "#execution/failure-taxonomy";
import { placementFile } from "#work/unit-placement";
import { fieldClass } from "#work/unit-fields";
import { unitDeliveryCommand } from "#execution/delivery-input";
import { waitCause } from "#work/wait-cause";
import { auditedByAgent } from "#work/unit-states";

/**
 * El paso exacto de un ciclo de código abierto: quién lo continúa y con qué
 * comando, leído del run y del claim. Lo calcula `next` para anunciarlo, y
 * `claim` para explicar su negativa con la misma decisión (CL1, 1.4.1): por eso
 * vive aparte, sin depender de `next` ni de `claims`.
 */

/**
 * Rol que trabaja cada estado del ciclo y reclama la unit en él. DEVELOPING es
 * del rol de código de la unit: el developer o el agente UI/UX (R1, 14.0.0).
 */
const ROLE_OF_STATE = { AUDITING: "auditor", DEBUGGING: "debugger" };

export const codeRoleOf = (item) => (isCodeRole(item?.assigned_role) ? item.assigned_role : DEFAULT_CODE_ROLE);

const roleOfState = (state, item) => (state === "DEVELOPING" ? codeRoleOf(item) : ROLE_OF_STATE[state]);

/**
 * Quién ejecuta un paso que corre con el claim vivo de un rol delegado: su
 * subagente, no el orchestrator (S1, 9.0.0). Un paso sin `actor` es del
 * orchestrator; así `next` sabe cuál es el suyo sin deducirlo del comando.
 */
export function claimActor(claim) {
  return DELEGATE_ROLE_IDS.includes(claim?.role) ? { actor: { role: claim.role, agent_id: claim.owner } } : {};
}

/**
 * El claim de una unit es único: el rol que sigue no puede reclamar mientras el
 * anterior lo conserve, y el error ("Conflicto con claim activo") no dice qué
 * hacer. Se anuncia el traspaso antes de que el agente choque con él.
 */
function handoffStep(run, unitId, claim, item) {
  const expected = roleOfState(run.state, item);
  if (!expected || !claim || claim.expired || claim.role === expected) return null;
  return { do: t`Soltar el claim de ${claim.owner} (${claim.role}) para que ${expected} reclame la unit`,
    command: `nilo release --id ${unitId} --claim-id UUID --owner ${claim.owner}`,
    why: t(p`code:run está en ${run.state}, que es trabajo del ${expected}, y el claim vivo de ${claim.role} lo bloquea; `,
      p`después: nilo claim --id ${unitId} --owner OWNER --role ${expected}`) };
}

function debuggerAlternative(unitId) {
  return t`Si la decisión mantiene el contrato, sigue la vía del debugger: nilo claim --id ${unitId} --owner OWNER --role debugger`;
}

/** ¿Se enmendó el contrato de la unit con este run? */
export const contractAmended = (item, run) => (item.changes ?? []).some((entry) => entry.run?.run_id === run.run_id && entry.fields.some((name) => fieldClass(name) === "contract"));

/**
 * ¿Toca abrir un ciclo de código de la unit? Sin ninguno, o con el anterior
 * terminado sin arreglo y resuelto: su contrato enmendado o su decisión
 * registrada. Es la única fuente de la regla: `next` lo propone y
 * `delegation:add` lo abre con ella (VF3, 1.7.0).
 */
export function opensCycle(item, run) {
  if (run?.state === "FAILED") {
    return ["BLOCKED", "READY", "IN_PROGRESS"].includes(item.status)
      && (contractAmended(item, run) || decisionRecorded(item, run.transitions?.at(-1)?.at ?? run.updated_at));
  }
  return (!run || run.state === "COMPLETED") && ["READY", "IN_PROGRESS"].includes(item.status);
}

/** Lo que hay que hacer con una entrega cuya aceptación cambia de resultado (IE1, 1.8.2): `next` lo delega y `claim` lo explica. */
export function stabilizeStep(item, block, { left, results }, closer) {
  const again = `nilo code:block:${closer === "auditor" ? "audit" : "accept"} --block ${block}`;
  const seen = t`INESTABLE: el mismo candidato de ${item.id} dio ${results.map((code) => `exit ${code}`).join(", ")}`;
  if (left < 1) {
    return { do: t`Decidir qué hacer con la aceptación de ${item.id}, que sigue inestable`, command: `nilo code:run:debug:open --id ${item.id} --reason TEXT`,
      why: t(p`${seen}, y ya volvió a su agente todas las veces que se admite. Ábrele el debugger, cambia su aceptación con nilo work:update --id ${item.id} `,
        p`o, si era el entorno y ya está arreglado, repite ${again}`) };
  }
  return { do: t`Corregir la prueba inestable de ${item.id}`, ...claimOf(item.id, codeRoleOf(item)),
    why: t(p`${seen}. Al reclamarla, su ${codeRoleOf(item)} la devuelve a desarrollo sin gastar intento (puede hacerlo ${left} veces más). `,
      p`Si lo inestable era el entorno, arréglalo y repite ${again} sin delegar nada`) };
}

/**
 * El claim del rol de código cuando su ciclo aún no está abierto: lo abre la
 * delegación, y `opens` es el comando que lo abre para quien ya la tiene.
 */
export function cycleClaim(item) {
  const step = claimOf(item.id, codeRoleOf(item));
  return { ...step, claim: { ...step.claim, opens: `nilo code:run:start --id ${item.id}` } };
}

/** La sesión aplica la decisión al contrato; el run abierto se cierra con el cambio y el ciclo vuelve a empezar. */
export function amendStep(unitId, amendment, because, otherwise) {
  const accepted = amendment.accepted.length
    ? t`; el propietario aceptó la limitación ${amendment.accepted.join(", ")} durante este run y el contrato la sigue exigiendo` : "";
  return { do: t("Aplicar la decisión al contrato: cambias la unit"),
    command: `nilo work:update --id ${unitId} --from PATH --reason TEXT ${amendment.route.identity}`,
    ...(amendment.route.prerequisites.length ? { prerequisites: amendment.route.prerequisites } : {}),
    why: t(p`${because}${accepted}. El run audita el contrato con que se abrió y otra vuelta lo repetiría: work:update lo sustituye `,
      `(PATH trae {"code_unit": ...}). Si sólo amplía el alcance, el run sigue con su ronda y la entrega reprobada por el alcance `,
      `vuelve a juzgarse con su bloque; cualquier otro cambio cierra el run y, al volver a delegarla, se abre el ciclo con el contrato `,
      p`enmendado. ${otherwise}`) };
}

/**
 * La decisión sobre la unit que no es del propietario (F1, 8.0.0): la toma la
 * sesión del orchestrator con motivo y la registra con `decision:record`, sin
 * claim de la unit (P1, 20.0.0; hasta 19.x se delegaba al planner). La piden
 * una escalación con gate de decisión, un run que terminó sin arreglo (N1,
 * 9.0.0) y una unit BLOCKED.
 */
export function decisionStep(unitId, sessions, { subject, because, then, ...evidence }) {
  const { identity, prerequisites } = sessionRoute(sessions);
  return { do: t`Decidir ${subject} y registrarlo`,
    command: `nilo decision:record --id ${unitId} ${identity} --decision TEXT`,
    ...(prerequisites.length ? { prerequisites } : {}),
    why: t`${because}; lo decides tú, con motivo. ${then}`, cause: waitCause("unit-blocked", { unit: unitId, ...evidence }) };
}

/**
 * Paso que anuncia la política de recuperación de una escalación clasificada.
 *
 * El gate se dice antes de que el agente choque con él: `code:run:debug:open`
 * rechaza una escalación que exige decisión, y enterarse por el rechazo cuesta
 * un viaje de ida y vuelta. Devuelve null cuando la ruta es la del debugger de
 * siempre y no hay nada previo que anunciar.
 */
function recoveryStep(run, unitId, claim, item, amendment = null, sessions = []) {
  const recovery = run.escalation?.recovery;
  if (!recovery) return null;
  const policy = decisionPolicy(recovery);
  const because = `${recovery.class} (${policy?.route ?? recovery.route}): ${recovery.reason}`;
  const live = claim && !claim.expired;
  const decided = decisionRecorded(item, run.escalation.created_at);
  // La decisión ya existe y cambia lo que la unit entrega (#70): se aplica al contrato, no la reaudita el debugger.
  if (decidesContract(recovery) && decided && amendment && !amendment.amended && !(live && claim.role === "debugger")) {
    return amendStep(unitId, amendment, t`${because}; la decisión ya está registrada`, debuggerAlternative(unitId));
  }
  // La decisión no es del propietario (F1, 8.0.0): la toma la sesión sin claim de la unit.
  if (policy && !decided) {
    const after = decidesContract(recovery) ? t("la aplicas al contrato con work:update o, si lo mantienes, ") : "";
    return decisionStep(unitId, sessions, { subject: t("la escalación"), because, since: run.escalation.created_at, run: run.run_id, failure_class: recovery.class,
      then: t(p`No es trabajo del debugger: code:run:debug:open rechaza la escalación (CODE-RUN-DECISION-REQUIRED) hasta que esté `,
        p`registrada. Con la decisión, ${after}el debugger abre la depuración`) });
  }
  // El diagnóstico ya sabe qué instalar (H3, 9.0.0). Sin un comando concreto no
  // hay configuración que anunciar: sigue el debugger, que diagnostica.
  if (recovery.gate === "configuration" && recovery.commands?.length && !(live && claim.role === "debugger")) {
    return { do: t("Resolver la configuración o la autoridad de ejecución antes de volver a auditar"),
      command: recovery.commands[0],
      why: t`${because}; el arnés no puede juzgar el candidato hasta entonces. Después: nilo claim --id ${unitId} --owner OWNER --role debugger` };
  }
  return null;
}

/** Comando exacto para el estado del ciclo code:run, sin inventar pasos. */
export function codeRunStep(run, unitId, claim, item = null, { amendment = null, sessions = [], block = null } = {}) {
  const identity = "--agent-id ID --claim-id UUID --delegation-id UUID";
  const handoff = handoffStep(run, unitId, claim, item);
  if (handoff) return handoff;
  const live = claim && !claim.expired;
  if (run.state === "DEVELOPING") {
    if (!live) {
      return { do: t`Reclamar la unit como ${codeRoleOf(item)} para la ronda abierta`, ...claimOf(unitId, codeRoleOf(item)),
        why: t`code:run está en DEVELOPING, ronda ${run.round}/${run.max_rounds}, y no hay claim vivo de ${codeRoleOf(item)}` };
    }
    return { do: t`Delegar la ronda de ${codeRoleOf(item)} y registrarla`,
      command: unitDeliveryCommand({ unit_id: unitId, round: run.round }, "response", identity), ...claimActor(claim),
      why: t`code:run está en DEVELOPING, ronda ${run.round}/${run.max_rounds}` };
  }
  // Una entrega se audita con su bloque (U1, 9.0.0): su paso entero lo da `blockStep`, y quien pregunta por la unit
  // sola (`claim`) recibe su bloque (IE1, 1.8.2). A una que no está en ninguno lo que le falta es el bloque.
  if (run.state === "AUDITING" && block) {
    const unstable = unstableAudit(run);
    if (unstable) {
      const results = unstable.audit.commands.filter((command) => command.against !== "base").map((command) => command.exit_code);
      return stabilizeStep(item, block, { left: unstable.left, results }, auditedByAgent(item) ? "auditor" : "acceptance");
    }
    return { do: t`Juzgar la entrega con su bloque`, command: `nilo code:block:show --block ${block}`,
      why: t`ya entregó la ronda ${run.round}/${run.max_rounds} y se juzga con ${block}` };
  }
  if (run.state === "AUDITING") {
    return { do: t("Ubicar la unit en un bloque: una unit de código se audita con el suyo"),
      command: `nilo work:update --id ${unitId} --from PATH --reason TEXT ${sessionRoute(sessions).identity}`,
      why: t(p`code:run está en AUDITING, ronda ${run.round}/${run.max_rounds}, y ${unitId} no está en ningún bloque que la audite; `,
        p`PATH trae ${placementFile({ initiative: "SLUG", phase: "P-000", block: "B-000" })}`) };
  }
  if (run.state === "ESCALATED" || run.state === "DEBUGGING") {
    const recovered = run.state === "ESCALATED" && item ? recoveryStep(run, unitId, claim, item, amendment, sessions) : null;
    if (recovered) return recovered;
    const recovery = run.escalation?.recovery;
    // Una limitación que el propietario aceptó durante el run es su decisión sobre lo que la unit entrega (#70):
    // el debugger reauditaría el contrato que la sigue exigiendo.
    if (run.state === "ESCALATED" && amendment?.accepted.length && !amendment.amended && !(claim && !claim.expired && claim.role === "debugger")) {
      return amendStep(unitId, amendment, t`code:run está en ESCALATED por ${recovery?.class ?? t("un fallo")}`, debuggerAlternative(unitId));
    }
    // Una sesión pedida a demanda (N2, 9.0.0) dice quién la pidió y por qué; una escalación, su política.
    const opening = run.state === "DEBUGGING" ? debugOpening(run) : null;
    const motivo = opening && opening.from !== "ESCALATED" ? t`; la pidió ${opening.requested_by ?? opening.actor} desde ${opening.from}: ${opening.reason}`
      : recovery ? t`; motivo: ${recovery.class} (${recovery.route}): ${recovery.reason}` : "";
    // El debugger trabaja con su propio claim: el del auditor no le sirve, y
    // decir "abre la depuración" sin decir eso deja al orquestador delegando
    // una tarea que el siguiente comando va a rechazar por binding.
    if (live && claim.role !== "debugger") {
      return releaseFor(unitId, claim, t("el debugger"), t`code:run está en ${run.state} y sólo el debugger continúa el ciclo${motivo}`);
    }
    // Abrir va antes de reclamar: deja la unit en BLOCKED, donde el debugger la toma.
    if (run.state === "ESCALATED") {
      return { do: t("Abrir la tarea de depuración"),
        command: `nilo code:run:debug:open --id ${unitId}`,
        why: t`code:run está en ESCALATED: abrirla pasa la unit al debugger, que la reclama después${motivo}` };
    }
    if (!live) {
      return { do: t("Reclamar la unit como debugger antes de delegar el diagnóstico"), ...claimOf(unitId, "debugger"),
        why: t`code:run está en DEBUGGING con la tarea abierta: sólo el debugger continúa el ciclo${motivo}` };
    }
    const outcomes = debugOutcomes(run);
    return { do: t("Delegar el diagnóstico y registrarlo"),
      command: unitDeliveryCommand({ unit_id: unitId, round: run.round }, "diagnosis", identity, outcomes), ...claimActor(claim),
      why: outcomes[0] === "DEVELOPING"
        ? t("code:run está en DEBUGGING, pedido desde el desarrollo; el diagnóstico vuelve al developer en la misma ronda (DEVELOPING)")
        : t("code:run está en DEBUGGING con la tarea abierta; lo que corrija vuelve al auditor (AUDITING)") };
  }
  return null;
}

export function releaseFor(unitId, claim, next, why) {
  return { do: t`Soltar el claim de ${claim.owner} (${claim.role}) para que ${next} continúe`,
    command: `nilo release --id ${unitId} --claim-id UUID --owner ${claim.owner}`, why };
}

/** Abrir la sesión del orchestrator: la abre el hook de SessionStart de la integración. */
export const OPEN_SESSION = Object.freeze({ do: t("Identificar la sesión del orchestrator"), command: "nilo next --session-id SESSION",
  why: t("usa el id que entregó SessionStart; si no llegó, verifica integración y confianza de hooks y abre una sesión nueva") });

/**
 * Lo que un comando de planificación exige: la sesión del orchestrator, que es
 * su autoridad (P1, 20.0.0). Devuelve su identidad y, sin sesión, el paso que la
 * abre. Hasta 19.x eran tres pasos (delegar al planner, que reclamara el
 * contexto y escribiera) y la identidad del planner.
 */
export function sessionRoute(sessions) {
  const session = latestOrchestratorSession(sessions);
  return { session, identity: `--session-id ${session?.session_id ?? "SESSION"}`, prerequisites: session ? [] : [OPEN_SESSION] };
}

/** De las sesiones filtradas por la identidad explícita, la del orchestrator. */
export function latestOrchestratorSession(sessions) {
  return sessions.filter((session) => session.default_role === "orchestrator")
    .sort((left, right) => String(right.started_at ?? "").localeCompare(String(left.started_at ?? "")))[0] ?? null;
}

/**
 * El paso de reclamar una unit, con quién y en qué rol la reclama (N1, 22.4.1):
 * `delegatedClaim` lo lee de aquí y no del texto del comando. `owner` es
 * `OWNER` mientras no se sabe quién.
 */
export function claimOf(unitId, role, owner = "OWNER") {
  return { command: `nilo claim --id ${unitId} --owner ${owner} --role ${role ?? "ROLE"}`, claim: { role: role ?? null, owner } };
}
