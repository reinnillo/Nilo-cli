import { inspectionOf, machineProject } from "#autonomy/machine";
import { autonomyWindow } from "#autonomy/window";
import { lastLaunch } from "#autonomy/wake-records";

/**
 * Cuándo se inspecciona un proyecto (E1 e I3, 21.7.0).
 *
 * Sólo con la inspección encendida (E1) y dentro del periodo de activación
 * (M2): el «qué» lo decide el interruptor del proyecto y el «cuándo», el
 * periodo, que es el único. Dentro de él, una vez al día: vence 24 horas
 * después del último lanzamiento. El vencimiento sólo se mira dentro del
 * periodo, así que fuera de él no se acumulan inspecciones: tras días con el
 * periodo cerrado o la máquina apagada, al volver hay una sola, y la siguiente
 * se cuenta desde ella.
 */
export const INSPECT_MOTIVE = "inspect";
export const INSPECT_INTERVAL_MS = 24 * 60 * 60_000;

/** El último lanzamiento de la inspección del proyecto y si ya venció la siguiente. */
export async function inspectionDue(root, { env = process.env, now = new Date() } = {}) {
  const last = await lastLaunch(env, root, INSPECT_MOTIVE);
  if (!last) return { due: true, last_at: null, next_at: null };
  const next = Date.parse(last.at) + INSPECT_INTERVAL_MS;
  return { due: now.getTime() >= next, last_at: last.at, next_at: new Date(next).toISOString() };
}

/**
 * La inspección de un proyecto vista por el propietario: si está encendida, si
 * va a correr, la última y la próxima. Encenderla con el periodo cerrado no
 * lanza nada hasta `autonomy:on`: lo dicen `autonomy:inspect:on`,
 * `autonomy:status` y el parte.
 */
export function describeInspection(project, window, due = null) {
  const { enabled, changed_at: changedAt } = inspectionOf(project);
  const base = { enabled, ...(changedAt ? { changed_at: changedAt } : {}), ...(due?.last_at ? { last_at: due.last_at } : {}) };
  if (!enabled) return { ...base, why: "apagada: wake no inspecciona este proyecto (nilo autonomy:inspect:on la enciende)" };
  if (!window.active) return { ...base, waiting: true, why: `encendida, pero espera a un periodo activo: ${window.why}` };
  const next = due && !due.due ? due.next_at : null;
  return { ...base, next_at: next ?? "en el próximo despertar sin trabajo de initiatives",
    why: `encendida: corre una vez al día dentro del periodo (${window.why}); ${next ? `la próxima vence el ${next}` : "ya toca"}` };
}

/** La inspección de un proyecto registrado con el periodo vigente: lo que llevan `autonomy:status` y el parte. */
export async function inspectionStatus(project, window, { env = process.env, now = new Date() } = {}) {
  return describeInspection(project, window, await inspectionDue(project.root, { env, now }));
}

/** La inspección del proyecto `root`, registrado o no: lo que lleva el parte. */
export async function projectInspectionStatus(root, { env = process.env, now = new Date() } = {}) {
  const project = await machineProject(root, env);
  if (!project) return { enabled: false, registered: false, why: "el proyecto no está registrado en esta máquina: no se inspecciona" };
  return { registered: true, ...await inspectionStatus(project, await autonomyWindow({ env, now }), { env, now }) };
}
