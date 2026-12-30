import { join } from "node:path";
import { credentialOnlyObjects, snapshotPaths } from "#core/snapshot";
import { failedCredentialCopies } from "#execution/failed-candidates";

/**
 * Las claves que versiones anteriores copiaron en `.Nilo`, fuera al actualizar. Sin git, hasta 21.1.0 `scm:commit` de un
 * `.env` lo copiaba a `.Nilo/scm/objects/` (S2, #93), y hasta 1.8.4, un `.key` o un `.pem`; éstos, con git o sin él, también
 * quedaban con lo que se guarda de una entrega reprobada (SE1, 1.8.5). Las credenciales son entorno, no contenido, así que
 * esos objetos se borran. Los compartidos con una ruta que no es de credenciales se quedan.
 *
 * No pasan por el backup del upgrade (`backup: false`): copiarlos allí dejaría
 * las credenciales en `.Nilo` con otro nombre. Lo que se pierde es una copia que
 * Nilo nunca debió tener; las instantáneas que las listan se leen sin ellas.
 */
export async function credentialObjects(root) {
  const saved = credentialOnlyObjects(root);
  const failed = await failedCredentialCopies(root);
  const { objects } = snapshotPaths(root);
  const retirements = [...saved.map(({ digest }) => ({ relative_path: `.Nilo/scm/objects/${digest}`, path: join(objects, digest), backup: false })),
    ...failed.objects.map((entry) => ({ ...entry, backup: false }))];
  const paths = [...new Set([...saved.flatMap((entry) => entry.paths), ...failed.paths])].sort();
  return { targets: failed.records, retirements, report: paths.length ? { removed: retirements.length, paths } : null };
}
