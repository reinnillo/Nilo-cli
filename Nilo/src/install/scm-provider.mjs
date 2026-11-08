import { enclosingRepository, harnessPaths, resolveProject, safeRelativePath, writeManagedJson } from "#core/paths";
import { readJson } from "#core/json";
import { scmFor, scmProviderName } from "#core/scm";
import { createBaseSnapshot } from "#core/snapshot";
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

/** Pasa a `none` (con su base) o a git (si la raíz es la de un repositorio). */
export async function useScmProvider({ project = ".", provider } = {}) {
  if (!["git", "none"].includes(provider)) throw new Error(`scm:use requiere --provider git o none, no ${provider}`);
  const root = await resolveProject(project);
  const previous = scmProviderName(root);
  if (provider === "git") {
    const repository = await enclosingRepository(root);
    if (repository !== root) {
      throw new Error(repository
        ? `NILO_REPOSITORY_ROOT_REQUIRED: ${root} está dentro del repositorio ${repository}, que no empieza en él; git mediría todo ese repositorio`
        : `NILO_REPOSITORY_REQUIRED: ${root} no es un repositorio Git; haz git init antes de nilo scm:use --provider git`);
    }
  }
  if (previous !== provider) {
    const path = harnessPaths(root).config;
    const config = await readJson(path);
    await writeManagedJson(path, { ...config, scm: { ...config.scm, provider } });
  }
  if (provider === "git") return { provider, previous };
  const pending = await pendingWork(root);
  const base = await createBaseSnapshot(root, { message: "base: el proyecto pasa a medirse sin git", pending });
  return { provider, previous, base: { ...scmBaseSummary(root, base), pending: scmFor(root).workingTreePaths().filter(pending) } };
}

/** Qué control de versiones tiene el proyecto, su cabeza y lo que está sin congelar. */
export async function scmStatus({ project = "." } = {}) {
  const root = await resolveProject(project);
  const scm = scmFor(root);
  return { provider: scm.name, head: scm.headId(),
    changed: scm.workingTreePaths().filter((path) => !path.startsWith(".Nilo/")).sort() };
}

/** Congela `paths` con un mensaje: un commit con git, una instantánea sin él. */
export async function scmCommit({ project = ".", paths = [], summary } = {}) {
  if (!paths.length) throw new Error("scm:commit requiere al menos un --path");
  if (typeof summary !== "string" || !summary.trim()) throw new Error("scm:commit requiere --summary con el mensaje");
  const root = await resolveProject(project);
  const scm = scmFor(root);
  const frozen = await scm.commitPaths(paths.map((path) => safeRelativePath(path, "--path")), [summary.trim()]);
  if (frozen.exit_code !== 0) throw new Error(`SCM-COMMIT-REJECTED: ${frozen.command}: ${(frozen.stderr || frozen.stdout).trim()}`);
  return { provider: scm.name, head: frozen.sha, paths };
}
