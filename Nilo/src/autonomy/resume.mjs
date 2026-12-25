import { exists, harnessPaths } from "#core/paths";
import { withLock } from "#core/lock";
import { initiativesHeldByOthers, readPresence } from "#agents/relay-state";
import { describePause, providerPause } from "#agents/external-providers";
import { EXTERNAL_AGENTS } from "#agents/external-catalog";
import { liveUnattended } from "#autonomy/unattended-store";
import { MACHINE_DEFAULTS, machineEnvironment, machinePaths, readMachine, wakeSwitch } from "#autonomy/machine";
import { QUOTA_MOTIVE } from "#autonomy/activation";
import { readResume, resumeEnabled, updateResume } from "#autonomy/resume-store";
import { t, toAgent } from "#core/texts";
import { isOpenStatus } from "#work/unit-states";
import { unitLocations } from "#work/unit-storage";

/**
 * `nilo resume:run` (MC7, 1.7.3): lo que corre el temporizador a la hora de una
 * cita. No llama a ningún modelo para decidir. Reanuda la conversación que se
 * cortó, y sólo su initiative, salvo que el propietario haya vuelto, lo haya
 * apagado o ya no quede nada; cada cita que pasa deja su resultado y su motivo.
 *
 * Reanudar es una sesión desatendida como la de `wake`, con sus mismos límites:
 * trabaja en su rama y no publica. Si se vuelve a agotar, su cierre crea otra
 * cita, hasta `MAX_ATTEMPTS`.
 */

const drop = (reason, why) => ({ outcome: "skipped", reason, why });
const later = (due, reason, why) => ({ outcome: "postponed", reason, why, due_at: new Date(due).toISOString() });
const BUSY_MS = 15 * 60_000;

/** Qué se hace con una cita vencida, sin lanzar nada todavía. */
async function decide(appointment, { env, now }) {
  const { root, provider, account, session_id: sessionId, initiative } = appointment;
  if (!(await exists(harnessPaths(root).config))) return drop("missing", t`${root} ya no es un proyecto de Nilo`);
  if (!(await resumeEnabled(root, env))) return drop("resume-off", t("el propietario apagó la reanudación en este proyecto"));
  const at = now.getTime();
  // Volvió si escribió en esa conversación después del corte, o si otra sesión viva lleva la initiative.
  if (Date.parse((await readPresence(root))[sessionId]?.last_prompt_at ?? "") > Date.parse(appointment.cut_at)) return drop("owner-back", t("el propietario ya siguió con esa conversación"));
  const held = (await initiativesHeldByOthers(root, sessionId, { now }))[initiative];
  if (held) return drop("held-elsewhere", t`${initiative} la trabaja la sesión ${held.holder}`);
  if (![...(await unitLocations(root)).values()].some((entry) => entry.initiative_id === initiative && isOpenStatus(entry.item.status))) return drop("finished", t`${initiative} ya no tiene trabajo abierto`);
  const pause = await providerPause(root, provider, { now: at, account, env });
  if (pause) {
    const why = t`la cuenta ${provider}:${account} sigue sin poder: ${describePause(EXTERNAL_AGENTS[provider], pause)}`;
    return pause.reason === "EXHAUSTED" && pause.until ? later(Date.parse(pause.until) + 60_000, "account-paused", why) : drop("account-paused", why);
  }
  const live = await liveUnattended(root, { now: at });
  if (live) return later(at + BUSY_MS, "unattended-busy", t`la sesión desatendida ${live.session_id} trabaja en el proyecto`);
  return { outcome: "ready" };
}

/** Pasa por las citas vencidas. `launch` abre la sesión desatendida; se sustituye en las pruebas. */
export async function runResume({ env: timerEnv = process.env, now = () => new Date(), launch, ...system } = {}) {
  if (typeof launch !== "function") throw new Error(t("RESUME-LAUNCHER-REQUIRED: hace falta con qué lanzar la sesión"));
  const env = await machineEnvironment(timerEnv);
  const switched = await wakeSwitch(timerEnv);
  return withLock(machinePaths(env).locks, "resume-run", async () => {
    const at = now();
    const results = [];
    const machine = { ...MACHINE_DEFAULTS, ...(await readMachine(env).catch(() => null) ?? {}) };
    for (const appointment of (await readResume(env)).appointments.filter((entry) => Date.parse(entry.due_at) <= at.getTime())) {
      let result = switched.disabled ? drop("disabled", t`el apagado de administrador está puesto (${switched.source})`)
        : await decide(appointment, { env, now: at }).catch((error) => ({ outcome: "failed", reason: "decide-failed", why: error.message }));
      if (result.outcome === "ready") {
        try {
          const session = await launch({ root: appointment.root, account: `${appointment.provider}:${appointment.account}`, motive: QUOTA_MOTIVE, env, machine, now: at,
            resume: { session_id: appointment.session_id, attempts: appointment.attempts },
            step: { do: t`Seguir con ${appointment.initiative} donde se cortó al agotarse el cupo`, command: "nilo next", initiative: appointment.initiative } });
          result = { outcome: "launched", reason: "launched", why: t`volvió el cupo de ${appointment.provider}:${appointment.account}`, session: session.session_id, ...(session.branch ? { branch: session.branch } : {}) };
        } catch (error) {
          result = { outcome: "failed", reason: "launch-failed", why: error.message };
        }
      }
      results.push({ at: at.toISOString(), root: appointment.root, session_id: appointment.session_id, initiative: appointment.initiative, ...result });
    }
    // Se cierra al final: si el equipo se apaga a mitad, la cita sigue ahí y su sesión ya lanzada la aplaza.
    await updateResume((store) => {
      for (const result of results) {
        const pending = store.appointments.find((entry) => entry.session_id === result.session_id && Date.parse(entry.due_at) <= at.getTime());
        if (result.outcome === "postponed" && pending) pending.due_at = result.due_at;
        else store.appointments = store.appointments.filter((entry) => entry !== pending);
      }
      store.history.push(...results);
      return store;
    }, { env, now: at.getTime(), ...system });
    return { at: at.toISOString(), results, pending: (await readResume(env)).appointments.length };
  });
}

/** El encargo de la conversación reanudada: ya tiene su contexto, sólo le falta saber que ahora está sola. */
export const resumePrompt = (initiative) => toAgent(() => [
  t`Tu cupo volvió y Nilo reanudó esta conversación: el propietario no está. Continúa donde te quedaste, sólo con la initiative ${initiative}.`,
  t("Sigue `nilo next` paso a paso hasta que no haya nada ejecutable sin el propietario. Lo que sea suyo va al Human-Gate de la initiative y se queda esperando: no lo decidas tú."),
  t("No publiques ni borres nada: ni push, ni despliegues, ni servicios, ni datos de producción. Eso espera a que él entre; Nilo y el proveedor lo niegan igualmente."),
  t("Cuando next no tenga nada ejecutable, termina: no esperes ni preguntes, nadie va a contestar."),
].join("\n"));

