import { containingProject } from "#core/paths";
import { withLock } from "#core/lock";
import { inspectionOf, machineEnvironment, machinePaths, parseAccount, readMachine, sameRoot, usableAccount, wakeSwitch } from "#autonomy/machine";
import { INSPECT_MOTIVE, inspectionDue } from "#autonomy/inspection-schedule";
import { completeIfFinished, projectAutonomy } from "#autonomy/activation";
import { probeMachine } from "#autonomy/probe";
import { newWakeId, wakeReason, writeWakeRecord } from "#autonomy/wake-records";
import { projectIncidents, raiseIncidents, systemGh } from "#autonomy/incidents";
import { describePause, providerPause } from "#agents/external-providers";
import { EXTERNAL_AGENTS } from "#agents/external-catalog";
import { executableStep } from "#agents/relay";
import { admissionCapacity } from "#agents/admission";
import { either, p, t } from "#core/texts";
import { describeBudget } from "#runtime/usage-budget";
import { launchWaitingAuditors } from "#execution/auditor-launch";
import { nextAction } from "#work/next";
import { initiativePriority } from "#work/work-plan";
import { comparePriority } from "#work/priority";
import { closeLostAgents } from "#core/lost-agents";
import { closeLostUnattended } from "#autonomy/unattended";
import { liveUnattended } from "#autonomy/unattended-store";
import { wakeHub } from "#hub/commands";
import { takeMailbox } from "#hub/shares";
import { checkMemorySources, markMemoryReviewDispatch, prepareMemoryReview, recoverMemory } from "#knowledge/memory-maintenance";
import { memoryTransactionPending } from "#knowledge/memory-transaction";

/**
 * `nilo wake` (W1, 21.6.0): el tick que corre el timer del sistema. No llama a
 * ningún modelo: decide con el estado de Nilo si hay trabajo que una sesión
 * desatendida pueda hacer y, si lo hay, la lanza. Termina en cada tick.
 *
 * Por qué no lanza se pregunta en orden, del más barato al más caro: el apagado
 * de administrador, la activación por proyecto, en una PC la inactividad y la
 * corriente, y por proyecto quién tiene el mando, la presencia del propietario,
 * la pausa de su cuenta y lo ejecutable de `next`; sin nada ejecutable, la
 * inspección diaria si el propietario la encendió y venció (I3, 21.7.0). Cada tick deja un registro en
 * `NILO_HOME/wake/` con su resultado (`skipped`, `launched`, `failed`) y el
 * motivo, también cuando no hace nada: así se sabe qué pasó mientras nadie
 * miraba.
 *
 * Un candado de máquina impide que dos ticks a la vez lancen dos sesiones.
 */

const outcomeOf = (projects) => (projects.some((entry) => entry.outcome === "launched") ? "launched"
  : projects.some((entry) => entry.outcome === "failed") ? "failed" : "skipped");

/** La pausa de la cuenta de un proyecto, que `providerPause` lee de toda la máquina: una cuenta agotada lo está en todos. */
async function accountPause(project, now, env) {
  const { provider, name } = await usableAccount(project.account, env);
  const pause = await providerPause(project.root, provider, { now: now.getTime(), account: name, env }).catch(() => null);
  return pause ? { ...pause, why: describePause(EXTERNAL_AGENTS[provider], pause) } : null;
}

const skip = (reason, why, extra = {}) => ({ outcome: "skipped", reason, why, ...extra });

/** Lo que decide un proyecto en este tick, sin lanzar nada todavía. */
async function decideProject(project, { now, scope, env, off = null, retryAuditors }) {
  const base = { root: project.root, account: project.account };
  const root = await containingProject(project.root).catch(() => null);
  if (!root || !sameRoot(root, project.root)) return { ...base, ...skip("missing", t`${project.root} ya no es un proyecto de Nilo: quítalo con nilo autonomy:uninstall --project ${project.root}`) };
  // La que perdió a su supervisor se cierra y suelta lo suyo, para que otra lo retome (AG1, 1.8.0).
  await closeLostUnattended(root, { env, now });
  // Un chat del propietario abierto no detiene la autonomía (AU4, 1.3.0): `next` deja fuera las initiatives que trabaja otra sesión viva.
  const pause = await accountPause(project, now, env);
  if (pause) return { ...base, ...skip("account-paused", t`la cuenta ${project.account} está en pausa: ${pause.why}`, { pause: { reason: pause.reason, until: pause.until } }) };
  // Sin la autonomía de initiatives no se consulta el trabajo: sólo puede tocar la inspección, que tiene su interruptor (AU2, 1.3.0).
  if (off) return { ...base, ...skip(off.reason, off.why) };
  // El presupuesto de consumo (CO2, 1.5.0), antes de leer el trabajo: al llegar a su corte no se lanza nada,
  // tampoco la inspección, hasta que lo antiguo sale de la ventana. Sin presupuesto declarado no cuenta.
  const { provider } = parseAccount(project.account);
  const budget = (await admissionCapacity(root, now.getTime(), { unattended: true }))?.budget?.[provider];
  if (budget?.reached) {
    return { ...base, ...skip("budget", describeBudget(budget), { budget: { provider, spent: budget.spent, reserved: budget.reserved, cutoff: budget.cutoff,
      tokens_per_window: budget.tokens_per_window, window_hours: budget.window_hours, reopens_at: budget.reopens_at } }) };
  }
  let payload;
  // Lo que decide es si abrir una sesión sin el propietario: `next` contesta como a una de ellas (RA1, 1.8.0).
  const decide = () => nextAction({ project: root, maintenanceNow: now.getTime(), scope, unattended: true });
  let auditors = [];
  try {
    // El auditor aparte que antes no cabía se lanza aquí, sin gastar una sesión en pedirlo.
    auditors = await retryAuditors(root, { scope, env, now });
    // Recuperar una operación interrumpida restaura la memoria antes de leerla;
    // no abre una sesión ni amplía las initiatives autorizadas.
    if (await memoryTransactionPending(root)) await recoverMemory({ project: root });
    payload = await decide();
    if (payload.next?.maintenance === "memory" && payload.next.command === "nilo memory:recover") {
      await recoverMemory({ project: root });
      payload = await decide();
    }
    if (payload.next?.maintenance === "memory" && payload.next.command === "nilo memory:review:check") {
      await checkMemorySources({ project: root, now: () => now });
      payload = await decide();
    }
    if (payload.next?.maintenance === "memory" && payload.next.command === "nilo memory:review") {
      await prepareMemoryReview({ project: root, now: () => now });
      payload = await decide();
    }
  } catch (error) {
    return { ...base, outcome: "failed", reason: "next-failed", why: t`next no respondió: ${error.message}` };
  }
  if (auditors.length) base.auditors = auditors;
  const executable = executableStep(payload);
  // Todo lo ejecutable espera al Human-Gate: es lo que A2 avisa con un issue.
  const waiting = payload.next?.owner_decision && payload.human_gate?.pending ? { owner_waiting: { pending: payload.human_gate.pending, initiatives: payload.human_gate.initiatives } } : {};
  // Lo que queda lo trabaja otra sesión viva (AU4, 1.3.0): se dice quién, y la inspección no lo sustituye.
  const held = payload.held_elsewhere ?? [];
  if (!executable.ok && held.length) {
    return { ...base, ...skip("held-elsewhere", `${held.map((lease) => t`${lease.initiative} la trabaja la sesión ${lease.holder} hasta ${lease.until}`).join("; ")}`, { held_elsewhere: held }) };
  }
  // Todo lo que podría avanzar espera una respuesta (WK1, 1.5.0): el motivo lo dice con sus initiatives y preguntas.
  // Hasta 1.4.1 era `nothing-executable` y la inspección lo tapaba con su propio motivo (`inspect-off`).
  if (!executable.ok && waiting.owner_waiting) {
    const pending = payload.human_gate.pending;
    return { ...base, ...skip("owner-waiting", t(p`todo lo ejecutable espera al propietario: ${waiting.owner_waiting.initiatives.join(", ")} `,
      p`(${pending} pregunta${either(pending === 1, "", "s")}); se responden con nilo human-gate:list`), waiting) };
  }
  if (!executable.ok) return { ...base, ...skip("nothing-executable",t`next no tiene nada ejecutable sin el propietario: ${executable.reason}`, waiting) };
  const memoryReview = payload.next?.maintenance === "memory" ? payload.memory_maintenance : null;
  const lastDispatch = Date.parse(memoryReview?.last_dispatched_at ?? "");
  if (memoryReview?.review && Number.isFinite(lastDispatch) && now.getTime() - lastDispatch < 3_600_000) {
    return { ...base, ...skip("nothing-executable", t("la revisión ya abrió una sesión durante la última hora")) };
  }
  const initiative = payload.active?.initiative_id ?? null;
  return { ...base, outcome: "ready", priority: await initiativePriority(root, initiative), step: { do: payload.next.do, command: payload.next.command, initiative,
    ...(memoryReview?.review ? { memory_review_id: memoryReview.review } : {}) } };
}

/**
 * Sin trabajo de initiatives (I3, 21.7.0): la inspección diaria, sólo con la
 * inspección del proyecto encendida (E1) y vencida. Cada caso deja su motivo.
 */
async function inspectionDecision(project, decision, { env, now }) {
  // Lo que espera al propietario conserva su motivo: la inspección sólo lo sustituye si se lanza.
  const reason = (own) => (decision.reason === "owner-waiting" ? "owner-waiting" : own);
  if (!inspectionOf(project).enabled) return { ...decision, reason: reason("inspect-off"), why: t`${decision.why}; la inspección de este proyecto está apagada` };
  const due = await inspectionDue(project.root, { env, now });
  if (!due.due) {
    return { ...decision, reason: reason("inspect-not-due"), next_inspection_at: due.next_at,
      why: t`${decision.why}; la inspección ya se lanzó el ${due.last_at} y vence de nuevo el ${due.next_at}` };
  }
  return { ...decision, outcome: "ready", reason: null, motive: INSPECT_MOTIVE, priority: null,
    step: { do: t("Inspeccionar el proyecto: la revisión diaria"), command: "nilo inspect", initiative: null } };
}

/** En una PC, ¿está inactiva y enchufada? null si se puede seguir; si no, el motivo. */
async function pcReason(machine, probe) {
  if (machine.type !== "pc") return null;
  const observed = await probe();
  if (observed.on_ac === false) return skip("on-battery", t("la PC funciona con batería: sólo se trabaja enchufada"), { probe: observed });
  if (observed.on_ac === null) return skip("pc-unknown", t("no se pudo saber si la PC está enchufada: sin saberlo no se trabaja"), { probe: observed });
  if (observed.idle_minutes === null) return skip("pc-unknown", t("no se pudo leer la inactividad de la PC: sin saberlo no se trabaja"), { probe: observed });
  if (observed.idle_minutes < machine.idle_minutes) {
    return skip("pc-busy", t`alguien usó la PC hace ${observed.idle_minutes} min: sólo se trabaja tras ${machine.idle_minutes} min inactiva`, { probe: observed });
  }
  return null;
}

/**
 * Un tick. `launch` abre la sesión desatendida de un proyecto (W2) y devuelve su
 * resumen; `probe` lee la PC. Los dos se sustituyen en las pruebas.
 */
export async function runWake({ env: timerEnv = process.env, now = () => new Date(), launch, probe = () => probeMachine(), gh = systemGh, syncHub = wakeHub, takeMail = takeMailbox, retryAuditors = launchWaitingAuditors } = {}) {
  if (typeof launch !== "function") throw new Error(t("WAKE-LAUNCHER-REQUIRED: wake necesita con qué lanzar la sesión desatendida"));
  const env = await machineEnvironment(timerEnv);
  const wakeId = newWakeId();
  const at = now();
  const record = (outcome, reason, why, projects = [], hub = null, reasons = null) => writeWakeRecord(env, { schema_version: "1.0.0", wake_id: wakeId, at: at.toISOString(),
    outcome, reason, why, ...(reasons ? { reasons } : {}), projects, ...(hub ? { hub } : {}) });
  const switched = await wakeSwitch(timerEnv);
  if (switched.disabled) return record("skipped", "disabled", t`el apagado de administrador está puesto (${switched.source})`);
  const machine = await readMachine(env).catch((error) => ({ invalid: error.message }));
  if (!machine) return record("skipped", "not-installed", t("esta máquina no tiene proyectos registrados: nilo autonomy:install"));
  if (machine.invalid) return record("failed", "machine-invalid", machine.invalid);
  // Un agente que perdió a quien lo llevaba no espera a que alguien lo busque (AG1, 1.8.0). Es una limpieza: si falla, el despertar sigue y se reintenta.
  await closeLostAgents({ env }).catch((error) => console.error(t`No se pudo cerrar un agente huérfano: ${error.message}`));
  try {
    return await withLock(machinePaths(env).locks, "wake", async () => {
      const states = await Promise.all(machine.projects.map((project) => projectAutonomy(project.root, { env })));
      if (!states.some((state) => state.active) && !machine.projects.some((project) => inspectionOf(project).enabled)) {
        return record("skipped", "inactive", t("ningún proyecto tiene la autonomía ni la inspección encendidas"));
      }
      const pc = await pcReason(machine, probe);
      if (pc) return record("skipped", pc.reason, pc.why);
      // El buzón del hub (S2, 22.0.0): los encargos para esta máquina se vuelven initiatives locales antes de decidir. Un fallo queda en el registro.
      const mailbox = await takeMail({ env, now: at }).catch((error) => ({ status: "failed", error: error.message }));
      const projects = [];
      for (const project of machine.projects) {
        // La lista autorizada (AU1): terminada, se apaga sola; apagada, el proyecto sólo puede inspeccionarse (AU2).
        const state = await projectAutonomy(project.root, { env });
        const finished = state.active && await containingProject(project.root).then((root) => sameRoot(root, project.root), () => false)
          ? await completeIfFinished(project.root, { env, now: at }) : null;
        const off = !state.active ? { reason: "autonomy-off", why: state.why }
          : finished?.completed ? { reason: "autonomy-completed", why: finished.autonomy.why } : null;
        const decision = await decideProject(project, { now: at, scope: state.initiatives, env, off, retryAuditors });
        const idle = ["nothing-executable", "owner-waiting"].includes(decision.reason) || (off && decision.reason === off.reason && inspectionOf(project).enabled);
        projects.push(idle ? await inspectionDecision(project, decision, { env, now: at }) : decision);
      }
      // Turno entre proyectos (P2): primero el trabajo de más prioridad, con la misma regla que next; a igual, el orden de registro.
      const ready = projects.map((decision, index) => ({ decision, index })).filter(({ decision }) => decision.outcome === "ready")
        // La inspección va detrás de todo el trabajo de initiatives: es lo que se hace cuando no hay otra cosa.
        .sort((left, right) => (left.decision.motive === INSPECT_MOTIVE) - (right.decision.motive === INSPECT_MOTIVE)
          || comparePriority(left.decision.priority, right.decision.priority) || left.index - right.index);
      // Una sesión a la vez por cuenta: la que ya corre en cualquier proyecto de la máquina, o la que se abre en este tick.
      const busy = new Map();
      for (const project of machine.projects) {
        const live = await liveUnattended(project.root, { now: at.getTime() });
        if (live && !busy.has(project.account)) busy.set(project.account, t`la sesión desatendida ${live.session_id} de ${project.root} sigue con ella`);
      }
      for (const { decision, index } of ready) {
        if (busy.has(decision.account)) {
          projects[index] = { ...decision, ...skip("account-busy", t`la cuenta ${decision.account} ya trabaja: ${busy.get(decision.account)}`) };
          continue;
        }
        try {
          const motive = decision.motive ?? "work";
          if (decision.step.memory_review_id) await markMemoryReviewDispatch({ project: decision.root, id: decision.step.memory_review_id, now: () => at });
          const session = await launch({ root: decision.root, account: decision.account, step: decision.step, motive, wakeId, env, machine, now: at });
          projects[index] = { ...decision, outcome: "launched", reason: "launched", motive, session,
            why: motive === INSPECT_MOTIVE ? t`sin trabajo de initiatives y con la inspección vencida: ${decision.step.do}` : t`next tiene trabajo ejecutable: ${decision.step.do}` };
          busy.set(decision.account, t`este despertar abrió su sesión en ${decision.root}${decision.priority ? t`, de prioridad ${decision.priority}` : ""}`);
        } catch (error) {
          projects[index] = { ...decision, outcome: "failed", reason: "launch-failed", why: t`no se pudo lanzar la sesión desatendida: ${error.message}` };
        }
      }
      // Lo urgente abre un issue en el repo del proyecto (A2), salvo donde alguien tiene el mando y ya lo ve.
      for (const [index, entry] of projects.entries()) {
        if (["missing", "autonomy-off", "autonomy-completed", "held-elsewhere"].includes(entry.reason)) continue;
        const incidents = await projectIncidents(entry.root, { ownerWaiting: entry.owner_waiting ?? null });
        if (incidents.length) projects[index] = { ...entry, incidents: await raiseIncidents(entry.root, incidents, { gh, now: at }) };
      }
      const outcome = outcomeOf(projects);
      // Las fichas de la máquina y de sus proyectos van al hub en cada tick con la autonomía activa (H2, 22.0.0).
      const sync = await syncHub({ env, now: at });
      const hub = mailbox || sync ? { ...(mailbox ? { mailbox } : {}), ...(sync ? { sync } : {}) } : null;
      // El motivo sale de sus proyectos (U5, 22.4.1): un lease, el propietario presente o una cuenta en pausa no son «sin trabajo».
      const { reason, why, reasons } = wakeReason(outcome, projects);
      return record(outcome, reason, why, projects, hub, reasons);
    }, { timeoutMs: 0, staleMs: 10 * 60_000 });
  } catch (error) {
    if (error.code === "LOCK-BUSY") return record("skipped", "locked", t("otro wake está decidiendo en esta máquina: dos ticks a la vez no lanzan dos sesiones"));
    throw error;
  }
}
