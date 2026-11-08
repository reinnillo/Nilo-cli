import { join } from "node:path";
import { credentialOnlyObjects, snapshotPaths } from "#core/snapshot";

/**
 * Lo que `upgrade` hace al llevar un proyecto sin git a 21.1.0 (S2, #93): hasta
 * entonces `scm:commit` de un `.env` lo copiaba a `.Nilo/scm/objects/`. Las
 * credenciales son entorno, no contenido, así que esos objetos se borran. Los
 * compartidos con una ruta que no es de credenciales se quedan.
 *
 * No pasan por el backup del upgrade (`backup: false`): copiarlos allí dejaría
 * las credenciales en `.Nilo` con otro nombre. Lo que se pierde es una copia que
 * Nilo nunca debió tener; las instantáneas que las listan se leen sin ellas.
 */
export async function credentialObjects(root) {
  const found = credentialOnlyObjects(root);
  if (!found.length) return { retirements: [], report: null };
  const { objects } = snapshotPaths(root);
  return {
    retirements: found.map(({ digest }) => ({ relative_path: `.Nilo/scm/objects/${digest}`, path: join(objects, digest), backup: false })),
    report: { removed: found.length, paths: [...new Set(found.flatMap(({ paths }) => paths))].sort() },
  };
}
