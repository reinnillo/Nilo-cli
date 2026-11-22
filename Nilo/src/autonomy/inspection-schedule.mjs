import { inspectionOf, machineProject } from "#autonomy/machine";
import { autonomyWindow } from "#autonomy/window";

/**
 * La inspección de un proyecto vista por el propietario (E1, 21.7.0): si está
 * encendida y si va a correr. Sólo corre dentro del periodo de activación (M2),
 * así que encenderla con el periodo cerrado no lanza nada hasta `autonomy:on`:
 * lo dicen `autonomy:inspect:on`, `autonomy:status` y el parte.
 */
export function describeInspection(project, window) {
  const { enabled, changed_at: changedAt } = inspectionOf(project);
  const base = { enabled, ...(changedAt ? { changed_at: changedAt } : {}) };
  if (!enabled) return { ...base, why: "apagada: wake no inspecciona este proyecto (nilo autonomy:inspect:on la enciende)" };
  if (!window.active) return { ...base, waiting: true, why: `encendida, pero espera a un periodo activo: ${window.why}` };
  return { ...base, why: `encendida: corre una vez al día dentro del periodo, ${window.why}` };
}

/** La inspección del proyecto `root` con el periodo vigente: lo que lleva el parte. */
export async function projectInspectionStatus(root, { env = process.env, now = new Date() } = {}) {
  const project = await machineProject(root, env);
  if (!project) return { enabled: false, registered: false, why: "el proyecto no está registrado en esta máquina: no se inspecciona" };
  return { registered: true, ...describeInspection(project, await autonomyWindow({ env, now })) };
}
