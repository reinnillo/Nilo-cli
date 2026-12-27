import { usageError } from "#core/error-class";
import { enclosingRepository, harnessPaths, resolveProject, safeRelativePath, writeManagedJson } from "#core/paths";
import { readJson } from "#core/json";
import { scmFor, scmProviderName } from "#core/scm";
import { commitSnapshot, createBaseSnapshot, resolveSnapshot, snapshotDigest, workingHash } from "#core/snapshot";
import { t } from "#core/texts";
import { liveReservations, reservationCovers } from "#work/reservations";
import { unitLocations } from "#work/unit-storage";
import { scmBaseSummary } from "#install/install";

/**
 * El control de versiones de un proyecto ya instalado (S3, 12.1.0): cambiarlo,
 * ver qué está sin congelar y congelar rutas, con git o sin él.
 */

/**
 * Lo que una base nueva no puede dar por medido: lo que reservan las units en
 * marcha. Lo escribieron sin que nadie midiera de qué partía, así que cuenta
 * como cambio suyo y se audita, en vez de quedar dentro de la base.
 */
export async function pendingWork(root) {
  // Las units, tal como están en disco: `upgrade` lo pregunta antes de llevarlas al schema vigente.
  const items = [...(await unitLocations(root)).values()].map((location) => location.item);
  const reservations = await liveReservations(root, items);
  return (path) => reservations.some((reservation) => reservationCovers(reservation, path));
}

/**
 * Congela lo que Nilo escribe fuera de `.Nilo` al actualizar (AGENTS.md y CLAUDE.md). Con git quedan fuera de lo que se mide
 * (`.gitignore`); sin git están en la base, y una reescritura sin congelar impedía montar el árbol de un bloque. Lo
 * reservado por una unit en marcha es suyo: no se toca. `{ head, paths }`, o null si no había nada que congelar.
 */
export async function freezeAdapters(root, paths) {
  const head = scmProviderName(root) === "none" ? resolveSnapshot(root, "HEAD") : null;
  if (!head) return null;
  const pending = await pendingWork(root);
  const changed = paths.filter((path) => !pending(path) && workingHash(root, path) !== snapshotDigest(root, head, path));
  if (!changed.length) return null;
  const frozen = await commitSnapshot(root, changed, t("Nilo actualizó sus instrucciones"));
  return { head: frozen.id, paths: changed };
}

/** Pasa a `none` (con su base) o a git (si la raíz es la de un repositorio). */
export async function useScmProvider({ project = ".", provider } = {}) {
  if (!["git", "none"].includes(provider)) throw usageError(t`scm:use requiere --provider git o none, no ${provider}`);
  const root = await resolveProject(project);
  const previous = scmProviderName(root);
  if (provider === "git") {
    const repository = await enclosingRepository(root);
    if (repository !== root) {
      throw new Error(repository
        ? t`NILO_REPOSITORY_ROOT_REQUIRED: ${root} está dentro del repositorio ${repository}, que no empieza en él; git mediría todo ese repositorio`
        : t`NILO_REPOSITORY_REQUIRED: ${root} no es un repositorio Git; haz git init antes de nilo scm:use --provider git`);
    }
  }
  if (previous !== provider) {
    const path = harnessPaths(root).config;
    const config = await readJson(path);
    await writeManagedJson(path, { ...config, scm: { ...config.scm, provider } });
  }
  if (provider === "git") return { provider, previous };
  const pending = await pendingWork(root);
  const base = await createBaseSnapshot(root, { message: t("base: el proyecto pasa a medirse sin git"), pending });
  return { provider, previous, base: { ...scmBaseSummary(root, base), pending: (await scmFor(root).workingTreePaths()).filter(pending) } };
}

/**
 * Qué control de versiones tiene el proyecto, su cabeza y lo que está sin
 * congelar. Con repos anidados (#93, 21.1.0), `repositories` agrupa lo sin
 * congelar por el repo que lo contiene, con su proveedor: es donde se congelará.
 */
export async function scmStatus({ project = "." } = {}) {
  const root = await resolveProject(project);
  const scm = scmFor(root);
  const changed = (await scm.workingTreePaths()).filter((path) => !path.startsWith(".Nilo/")).sort();
  const repositories = scm.repositories();
  // Un ejemplo de configuración con una clave dentro no se guarda, y se dice (AM2, 1.8.2).
  const withheld = scm.withheld();
  const status = { provider: scm.name, head: await scm.headId(), changed, ...(withheld.length ? { withheld } : {}) };
  if (repositories.length === 1) return status;
  return { ...status, repositories: repositories
    .map((repository) => ({ ...repository, changed: changed.filter((path) => scm.repositoryOf(path) === repository.path) }))
    .filter((repository) => repository.changed.length) };
}

/** Lo que un commit de varios repos ya congeló: `repo sha (rutas)`. */
const describeCommits = (commits) => commits.map(({ repository, sha, paths }) => `${repository} ${String(sha).slice(0, 12)} (${paths.join(", ")})`).join("; ");

/**
 * Congela `paths` con un mensaje: cada ruta en el repo que la contiene, un
 * commit por repo git y una instantánea en la raíz sin git. Con repos anidados
 * (#93, 21.1.0), `commits` dice qué commit hizo cada repo y con qué rutas; si uno
 * rechaza, el error lo nombra y dice lo que ya quedó congelado en los anteriores.
 */
export async function scmCommit({ project = ".", paths = [], summary } = {}) {
  if (!paths.length) throw new Error(t("scm:commit requiere al menos un --path"));
  if (typeof summary !== "string" || !summary.trim()) throw usageError(t("scm:commit requiere --summary con el mensaje"));
  const root = await resolveProject(project);
  const scm = scmFor(root);
  const frozen = await scm.commitPaths(paths.map((path) => safeRelativePath(path, "--path")), [summary.trim()]);
  if (frozen.exit_code !== 0) {
    throw new Error(`SCM-COMMIT-REJECTED: ${frozen.repository ? `${frozen.repository}: ` : ""}${frozen.command}: ${(frozen.stderr || frozen.stdout).trim()}`
      + (frozen.commits?.length ? t`; ya congelado: ${describeCommits(frozen.commits)}` : ""));
  }
  return { provider: scm.name, head: frozen.sha, paths, ...(frozen.commits ? { commits: frozen.commits } : {}) };
}
