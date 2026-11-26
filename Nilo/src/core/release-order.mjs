/**
 * El orden entre releases de Nilo tiene un solo dueño (R1, 1.0.22): la migración,
 * `upgrade` y la verificación de la release preguntan aquí si una release va antes
 * que otra, en vez de comparar números cada uno a su manera.
 *
 * Una release es `{ version, line }`: `version` es `X.Y.Z` y `line` nombra la línea
 * de numeración a la que pertenece; falta en las de la línea actual.
 */

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/;

function versionParts(version) {
  const match = SEMVER.exec(String(version ?? ""));
  return match ? match.slice(1, 4).map((part) => Number.parseInt(part, 10)) : null;
}

/** Las partes de una release, o null si su versión es ilegible. */
function releaseKey(release) {
  return versionParts(release?.version);
}

function compareParts(left, right) {
  for (let index = 0; index < 3; index += 1) if (left[index] !== right[index]) return left[index] > right[index] ? 1 : -1;
  return 0;
}

/**
 * Negativo si `a` va antes que `b`, positivo si va después y 0 si son la misma.
 * Una versión ilegible va antes que cualquier legible.
 */
export function compareReleases(a, b) {
  const left = releaseKey(a); const right = releaseKey(b);
  if (!left || !right) return (left ? 1 : 0) - (right ? 1 : 0);
  return compareParts(left, right);
}

/** Si `release` es `minimum` o posterior; una versión ilegible no alcanza ningún mínimo. */
export function releaseAtLeast(release, minimum) {
  if (!releaseKey(minimum)) throw new Error(`RELEASE-ORDER-MINIMUM: ${minimum?.version} no es una versión X.Y.Z`);
  if (!releaseKey(release)) return false;
  return compareReleases(release, minimum) >= 0;
}
