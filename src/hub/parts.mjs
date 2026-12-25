import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { containingProject, exists, harnessPaths } from "#core/paths";
import { machineProject, sameRoot, usableAccount } from "#autonomy/machine";
import { machineIdentity } from "#autonomy/identity";
import { wakeRuns } from "#autonomy/wake-records";
import { liveUnattended } from "#autonomy/unattended-store";
import { providerPause } from "#agents/external-providers";
import { t } from "#core/texts";
import { pendingQuestions, readHumanGate } from "#work/human-gate";
import { pausedInitiatives } from "#work/stream-paused";
import { hubProjects, writeHubFile } from "#hub/hub";
import { partStatusPath } from "#hub/part-state";

/**
 * Las partes que trabaja esta máquina (S2/S3, 22.0.0): el registro local de
 * cada encargo tomado y el estado que publica en el hub para el coordinador.
 *
 * El registro vive en el proyecto (`.Nilo/runtime/hub/parts/<compartida>.json`):
 * la compartida, su initiative local, el origen (hub, compartida, parte) y, al
 * terminar, la entrega. El estado se deriva sin modelo, del estado de Nilo:
 *
 * - `delivered`: la sesión marcó la entrega (`hub:part:deliver`);
 * - `paused`: la cuenta del proyecto está en pausa (cupo agotado), hasta cuándo;
 * - `waiting-owner`: el Human-Gate de su initiative tiene preguntas sin responder;
 * - `working`: lo demás, con la sesión desatendida viva si la hay.
 *
 * La hora que publica es la de esta máquina y va a la hora: el coordinador la
 * lee como «según publicó», sin comparar relojes.
 */

export const partsDirectory = (root) => join(harnessPaths(root).runtime, "hub", "parts");
export const partRecordPath = (root, share) => join(partsDirectory(root), `${share}.json`);

export async function readPartRecord(root, share) {
  const path = partRecordPath(root, share);
  return (await exists(path)) ? readJson(path) : null;
}

export const writePartRecord = (root, record) => writeJsonAtomic(partRecordPath(root, record.share_id), record);

/** Las partes que trabaja el proyecto. */
export async function localParts(root) {
  const directory = partsDirectory(root);
  if (!(await exists(directory))) return [];
  const records = [];
  for (const name of (await readdir(directory)).filter((entry) => entry.endsWith(".json")).sort()) records.push(await readJson(join(directory, name)));
  return records;
}

const toHour = (iso) => (iso ? `${iso.slice(0, 13)}:00:00Z` : null);

/** El estado de una parte, del estado de Nilo y sin modelo. */
export async function partState(root, record, { env = process.env, now = new Date() } = {}) {
  if (record.delivered) return { state: "delivered", delivered_at: record.delivered.at, ...(record.delivered.contract ? { contract: record.delivered.contract } : {}) };
  const project = await machineProject(root, env);
  if (project?.account) {
    const { provider, name } = await usableAccount(project.account, env);
    const pause = await providerPause(root, provider, { now: now.getTime(), account: name, env });
    if (pause) return { state: "paused", until: pause.until ?? null, reason: pause.reason ?? null };
  }
  // El propietario pausó su frente (FRE2, 1.4.0): la parte no avanza hasta que lo retome.
  const stream = (await pausedInitiatives(root)).get(record.initiative);
  if (stream) return { state: "paused", until: null, reason: stream.paused.reason ?? t`frente ${stream.title} en pausa` };
  const pending = pendingQuestions(await readHumanGate(root, record.initiative)).length;
  if (pending) return { state: "waiting-owner", pending };
  const live = await liveUnattended(root, { now: now.getTime() });
  return { state: "working", ...(live?.step?.initiative === record.initiative ? { session: live.session_id } : {}) };
}

/**
 * Publica en el clon el estado de cada parte de los proyectos de esta máquina,
 * sin commitear: lo sube `hubSync`. Reescribir el mismo estado no deja cambio.
 */
export async function publishPartStatuses({ env = process.env, now = new Date() } = {}) {
  const { machine_id: machine } = await machineIdentity(env);
  const { wakes } = await wakeRuns({ env });
  const published = [];
  for (const root of await hubProjects(env)) {
    const installed = await containingProject(root);
    if (!installed || !sameRoot(installed, root)) continue;
    for (const record of await localParts(root)) {
      const state = await partState(root, record, { env, now });
      await writeHubFile(env, partStatusPath(record.share_id, machine), { schema_version: "1.0.0", share_id: record.share_id, part: record.origin.part, machine,
        initiative: record.initiative, revision: record.revision, ...state, last_wake_at: toHour(wakes[0]?.at ?? null), at: toHour(now.toISOString()) });
      published.push({ share: record.share_id, state: state.state });
    }
  }
  return published;
}
