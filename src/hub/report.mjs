import { autonomyReport } from "#autonomy/report";
import { t } from "#core/texts";
import { listHumanGates } from "#work/human-gate";
import { hubPaths, hubSync, readHubConfig, readHubFile } from "#hub/hub";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { exists } from "#core/paths";

/**
 * El Human-Gate y el parte de todas las máquinas (S4, 22.0.0).
 *
 * Cada máquina publica en su ficha las preguntas que esperan al propietario en
 * sus proyectos y su parte (la autonomía, sus despertares y sus sesiones
 * desatendidas), sin modelo. `hub:report` los junta desde cualquier máquina:
 * una pregunta pendiente en B aparece en el parte que se pide desde A, que la
 * responde en B (cada Human-Gate vive en su proyecto).
 */

const RECENT_SESSIONS = 5;

/** Las secciones de la ficha de la máquina: el Human-Gate y el parte de cada uno de sus proyectos. */
export async function machineSections(projects, { env = process.env, now = new Date() } = {}) {
  const humanGate = [], report = [];
  for (const { root, project_id: projectId, name } of projects) {
    const gates = await listHumanGates({ project: root });
    if (gates.pending) {
      humanGate.push({ project_id: projectId, name, pending: gates.pending,
        initiatives: gates.initiatives.map((entry) => ({ initiative: entry.initiative_id,
          questions: entry.questions.map(({ id, kind, header, question }) => ({ id, kind, header, question })) })) });
    }
    const autonomy = await autonomyReport(root, null, { env, now });
    report.push({ project_id: projectId, name, autonomy: autonomy.autonomy.state, inspection: autonomy.inspection?.enabled ?? false,
      wakes: { launched: autonomy.wakes.launched.length, failed: autonomy.wakes.failed.length },
      unattended: autonomy.unattended.slice(-RECENT_SESSIONS).map(({ session_id: id, status, motive, initiative = null }) => ({ session_id: id, status, motive, initiative })) });
  }
  return { human_gate: humanGate, report };
}

/**
 * `nilo hub:report`: el parte de todas las máquinas, desde cualquiera. Baja lo
 * último (sin red, lo último que bajó, y lo dice) y junta lo que cada una
 * publicó: sus preguntas pendientes, con dónde se responden, y su parte.
 */
export async function hubReport({ env = process.env } = {}) {
  if (!(await readHubConfig(env))) throw new Error(t("HUB-NOT-JOINED: esta máquina no está en ningún hub: nilo hub:join --remote URL"));
  let offline = null;
  try { await hubSync({ env }); } catch (error) { offline = error.message; }
  const directory = join(hubPaths(env).clone, "nodes");
  const machines = [];
  for (const id of (await exists(directory)) ? (await readdir(directory)).sort() : []) {
    const card = await readHubFile(env, `nodes/${id}/card.json`);
    if (!card) continue;
    machines.push({ machine_id: card.machine_id, name: card.name, type: card.type ?? null, updated_at: card.updated_at ?? null,
      last_wake_at: card.last_wake_at ?? null, human_gate: card.human_gate ?? [], report: card.report ?? [] });
  }
  const pending = machines.flatMap((machine) => machine.human_gate.map((entry) => ({ machine: machine.machine_id, ...entry })));
  return { ...(offline ? { offline: t`se leyó lo último que bajó esta máquina: ${offline}` } : {}),
    pending: pending.reduce((total, entry) => total + entry.pending, 0),
    human_gate: pending.map((entry) => ({ ...entry, answer: t`en la máquina ${entry.machine}: nilo human-gate:list --project <ruta de ${entry.name}>` })),
    machines };
}
