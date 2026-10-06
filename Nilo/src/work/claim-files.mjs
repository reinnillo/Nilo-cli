import { mkdir, rm } from "node:fs/promises";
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
