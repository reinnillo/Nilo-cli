import { hubInit, hubJoin, readHubConfig, syncHub } from "#hub/hub";
import { publishCards } from "#hub/cards";

/**
 * Los comandos del hub tal como los llama la CLI y `wake`: cada sincronización
 * publica antes las fichas de la máquina y de sus proyectos (H2, 22.0.0), así
 * lo que las demás leen es el estado de ahora.
 */

const publisher = (env, now) => () => publishCards({ env, now });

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
