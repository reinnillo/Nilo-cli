import { hubInit, hubJoin, readHubConfig, syncHub } from "#hub/hub";
import { publishCards } from "#hub/cards";
import { publishPartStatuses } from "#hub/parts";
import { machineSections } from "#hub/report";

/**
 * Los comandos del hub tal como los llama la CLI y `wake`: cada sincronización
 * publica antes las fichas de la máquina y de sus proyectos (H2, 22.0.0) y el
 * estado de las partes que trabaja (S3), así
 * lo que las demás leen es el estado de ahora.
 */

// Las fichas y, de cada parte que trabaja esta máquina, su estado (S3).
const publisher = (env, now) => async () => {
  // Con el Human-Gate y el parte de sus proyectos en la ficha de la máquina (S4).
  await publishCards({ env, now, extra: (projects) => machineSections(projects, { env, now }) });
  await publishPartStatuses({ env, now });
};

export const initHub = ({ remote, project = null, env = process.env, now = new Date() } = {}) =>
  hubInit({ remote, project, env, now, prepare: publisher(env, now) });

export const joinHub = ({ remote, project = null, env = process.env, now = new Date() } = {}) =>
  hubJoin({ remote, project, env, now, prepare: publisher(env, now) });

export const publishHub = ({ project = null, env = process.env, now = new Date() } = {}) =>
  syncHub({ project, env, prepare: publisher(env, now) });

/**
 * Lo que hace `wake` con el hub en cada tick con la autonomía activa: publicar y
 * sincronizar. Sin hub no hace nada; un fallo (sin red, clave revocada) queda en
 * el registro del despertar y no detiene el tick: cada máquina trabaja con lo
 * último que bajó.
 */
export async function wakeHub({ env = process.env, now = new Date() } = {}) {
  if (!(await readHubConfig(env))) return null;
  try {
    const sync = await publishHub({ env, now });
    return { status: "synced", pushed: sync.pushed, committed: sync.committed.length };
  } catch (error) {
    return { status: "failed", error: error.message };
  }
}
