import { enclosingRepository } from "#core/paths";
import { baseSnapshot, snapshotRecords, workingManifest } from "#core/snapshot";
import { t } from "#core/texts";
import { pendingWork } from "#install/scm-provider";

/**
 * Lo que `upgrade` hace con un proyecto 12.0.x sin repositorio al llevarlo a
 * 12.1.0 (G1): su configuración dice git, que no puede medir ni congelar nada
 * (#87). Si ningún repositorio contiene la raíz, pasa a `scm.provider: none` con
 * su instantánea base. La base deja fuera lo que reservan las units en marcha:
 * lo escribieron sin que nadie midiera de qué partía, así que cuenta como cambio
 * suyo y se audita.
 *
 * Un proyecto dentro de un repositorio que no empieza en él no se toca: ese
 * repositorio sí lo versiona, y medirlo sin git lo decide el propietario con
 * `nilo scm:use --provider none`.
 */
export async function scmMigration(root, config) {
  if ((config.scm?.provider ?? "git") !== "git" || await enclosingRepository(root)) return null;
  const pending = await pendingWork(root);
  const base = baseSnapshot(root, { message: t("base: el proyecto no tiene repositorio"), pending });
  return {
    report: { from: "git", to: "none", head: base.id, files: Object.keys(base.files).length,
      pending: Object.keys(workingManifest(root)).filter(pending).sort() },
    records: snapshotRecords(base),
  };
}
