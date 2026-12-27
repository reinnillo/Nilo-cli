import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { exists } from "#core/paths";
import { unitFile, unitKey } from "#work/unit-ref";

/**
 * Ficheros de claim que se escriben dentro del lock de otro dueño, sin la
 * admisión de `claims`. `history` cierra una unit (9.0.0, E2) y `claims` lee la
 * historia para admitir, así que lo que `history` necesita de un claim vive aquí
 * y no en `claims`: si no, cada uno importaría al otro.
 */

/**
 * Suelta el claim de una unit que acaba de llegar a DONE. Lo llama `history`
 * dentro de su lock de control; el titular que después pida `release` recibe un
 * verde (`handedOffClaim` en `claims`), porque hizo lo que se le pedía.
 */
export async function handOffDoneClaim(paths, id) {
  const claimPath = unitFile(paths.claims, id);
  if (!(await exists(claimPath))) return null;
  const claim = await readJson(claimPath);
  await mkdir(paths.recovery, { recursive: true });
  const releasedPath = join(paths.recovery, `${Date.now()}-${unitKey(id)}-released.json`);
  await writeJsonAtomic(releasedPath, { ...claim, released_at: new Date().toISOString(), released_via: "done" });
  await rm(claimPath, { force: true });
  return releasedPath;
}

/**
 * Los claims que un agente soltó al parar, por si sigue (DG2, 1.8.2): el anfitrión anuncia el fin de un turno igual que el fin
 * del agente, también cuando sólo espera una prueba larga o un mensaje. Uno por unit, con las rutas que había sumado; tomar
 * la unit, sea quien sea, lo borra: si está, nadie la tomó después.
 */
const pausedDirectory = (paths) => join(paths.recovery, "paused");
const pausedPath = (paths, id) => join(pausedDirectory(paths), `${unitKey(id)}.json`);

export async function keepPaused(paths, claim, extensions) {
  await mkdir(pausedDirectory(paths), { recursive: true });
  await writeJsonAtomic(pausedPath(paths, claim.work_item_id), { claim, extensions, paused_at: new Date().toISOString() });
}

export const forgetPaused = (paths, id) => rm(pausedPath(paths, id), { force: true });

export async function readPaused(paths) {
  const directory = pausedDirectory(paths);
  if (!(await exists(directory))) return [];
  return (await Promise.all((await readdir(directory)).filter((name) => name.endsWith(".json"))
    .map((name) => readJson(join(directory, name)).catch((error) => { if (error.code === "ENOENT") return null; throw error; })))).filter(Boolean);
}
