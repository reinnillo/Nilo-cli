import { join } from "node:path";
import { withLock } from "#core/lock";
import { readJson, writeJsonAtomic } from "#core/json";
import { exists, resolveProject } from "#core/paths";
import { systemRun } from "#core/system";
import { listDelegations } from "#agents/delegation-store";
import { heldInitiative } from "#agents/relay-state";
import { assertAttended, machinePaths, sameRoot } from "#autonomy/machine";
import { ensureLinger, installTimer, resumeTimer, uninstallTimer } from "#autonomy/timer";
import { t } from "#core/texts";

/**
 * Las citas para seguir cuando vuelva el cupo (MC7, 1.7.3).
 *
 * Una sesión del propietario que se corta por el cupo terminaba ahí: en un
 * proyecto real, más de la mitad no se retomó nunca. Con `nilo resume:on` en el
 * proyecto, el corte deja aquí una cita: qué conversación era, qué initiative
 * trabajaba, con qué cuenta y a qué hora vuelve. Un temporizador del sistema con
 * esa única hora corre `nilo resume:run`, que decide y la reanuda (`#autonomy/resume`).
 *
 * Es de la máquina (`NILO_HOME/resume.json`), como el temporizador, y sobrevive a
 * un reinicio. Hay una cita por conversación: un corte posterior la mueve.
 */

/** Cuántas veces seguidas se reanuda una conversación que se vuelve a cortar, sin que el propietario haya vuelto. */
export const MAX_ATTEMPTS = 5;
/** Margen sobre la hora del proveedor, que la da redondeada al minuto. */
const MARGIN_MS = 60_000;
const HISTORY = 20;

const storePath = (env) => join(machinePaths(env).home, "resume.json");
const EMPTY = Object.freeze({ schema_version: "1.0.0", projects: [], appointments: [], history: [] });

export async function readResume(env = process.env) {
  const path = storePath(env);
  return (await exists(path)) ? { ...EMPTY, ...await readJson(path) } : { ...EMPTY };
}

/** Cambia el registro bajo su candado y deja el temporizador en la primera cita que quede. */
export async function updateResume(change, { env = process.env, ...system } = {}) {
  return withLock(machinePaths(env).locks, "resume", async () => {
    const store = await readResume(env);
    const next = await change(structuredClone(store)) ?? store;
    next.history = next.history.slice(-HISTORY);
    // Un temporizador que no se pudo poner no pierde la cita: queda dicho en ella y lo enseñan la sesión y autonomy:status.
    const problem = await arm(next, { env, ...system });
    next.timer_error = problem;
    await writeJsonAtomic(storePath(env), next);
    return next;
  });
}

/** Un solo temporizador, el de la cita más próxima; sin citas, ninguno. Devuelve por qué no se pudo poner, o null. */
async function arm(store, { env, platform = process.platform, home, run = systemRun, now = Date.now() }) {
  const due = store.appointments.map((entry) => Date.parse(entry.due_at)).sort((left, right) => left - right)[0];
  const timer = resumeTimer({ platform, ...(home ? { home } : {}), niloHome: machinePaths(env).home, path: env.PATH ?? env.Path ?? null,
    at: new Date(Math.max(due ?? 0, now + MARGIN_MS)) });
  try {
    // El de macOS se quita sólo al apagar el último proyecto: descargarlo desde su propio trabajo lo mataría.
    if (due === undefined && timer.files.some((file) => file.keep) && store.projects.length) return null;
    if (due === undefined) await uninstallTimer(timer, { run });
    else await installTimer(timer, { run });
    return null;
  } catch (error) {
    return error.message;
  }
}

export const resumeEnabled = async (root, env = process.env) => (await readResume(env)).projects.some((entry) => sameRoot(entry.root, root));

/** `nilo resume:on|off`: si este proyecto sigue solo al volver el cupo. Apagarlo anula sus citas y termina lo que haya reanudado. */
export async function setResume({ project = ".", enabled, env = process.env, now = Date.now(), platform = process.platform, run = systemRun, ...system } = {}) {
  assertAttended(env, enabled ? t("encender la reanudación") : t("apagar la reanudación"));
  const root = await resolveProject(project);
  // En Linux, sin linger el temporizador no corre con la sesión cerrada, que es justo cuando hace falta.
  if (enabled && platform === "linux") ensureLinger({ env, run });
  const cancelled = [];
  const store = await updateResume((value) => {
    value.projects = value.projects.filter((entry) => !sameRoot(entry.root, root));
    if (enabled) value.projects.push({ root, set_by: "owner", set_at: new Date(now).toISOString() });
    else {
      cancelled.push(...value.appointments.filter((entry) => sameRoot(entry.root, root)));
      value.appointments = value.appointments.filter((entry) => !sameRoot(entry.root, root));
    }
    return value;
  }, { env, now, platform, run, ...system });
  return enabled
    ? { status: "on", project: root, why: t("Si una conversación de este proyecto se corta por el cupo mientras trabaja una initiative, Nilo la reanuda a la hora en que vuelve y sigue sólo con esa initiative, en su rama. ",
      "Publicar, desplegar y borrar te esperan a ti. Si vuelves antes, no hace nada. Se apaga con nilo resume:off"), appointments: projectAppointments(store, root) }
    : { status: "off", project: root, cancelled, why: t("Nilo no seguirá solo en este proyecto; lo que estuviera reanudado se detiene") };
}

const projectAppointments = (store, root) => store.appointments.filter((entry) => sameRoot(entry.root, root));
/** Las citas pendientes de un proyecto, con el problema del temporizador si no se pudo poner. */
export async function pendingAppointments(root, env = process.env) {
  const store = await readResume(env);
  return projectAppointments(store, root).map((entry) => ({ ...entry, ...(store.timer_error ? { timer_error: store.timer_error } : {}) }));
}

/**
 * La cita de un corte: qué se reanuda y cuándo. null si el proyecto no lo pidió,
 * si no se sabe la hora o la cuenta, o si la sesión no trabajaba una initiative:
 * no hay nada acotado que seguir.
 */
export async function scheduleResume(root, { provider, account, session_id: sessionId, resets_at: resetsAt, initiative = null, attempts = 0 }, { env = process.env, now = Date.now(), ...system } = {}) {
  if (!account || !resetsAt || !(await resumeEnabled(root, env))) return null;
  const target = initiative ?? await heldInitiative(root, sessionId)
    ?? (await listDelegations(root, { includeArchived: false })).filter((entry) => entry.session_id === sessionId && entry.initiative_id).at(-1)?.initiative_id ?? null;
  if (!target || attempts >= MAX_ATTEMPTS) return null;
  const appointment = { root, provider, account, session_id: sessionId, initiative: target, cut_at: new Date(now).toISOString(),
    due_at: new Date(Date.parse(resetsAt) + MARGIN_MS).toISOString(), attempts };
  await updateResume((store) => {
    store.appointments = [...store.appointments.filter((entry) => entry.session_id !== sessionId), appointment];
    return store;
  }, { env, now, ...system });
  return appointment;
}
