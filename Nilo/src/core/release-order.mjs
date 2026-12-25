/**
 * El orden entre releases de Nilo tiene un solo dueño (R1, 1.0.22): la migración,
 * `upgrade` y la verificación de la release preguntan aquí si una release va antes
 * que otra, en vez de comparar números cada uno a su manera.
 *
 * Una release es `{ version, line }`: `version` es `X.Y.Z` y `line` nombra la línea
 * de numeración a la que pertenece. Las releases de antes de 1.0.22 (1.x a 22.x) no
 * tienen línea y van antes que cualquiera de la línea "1" (L1, 1.0.22); dentro de
 * cada línea el orden es semver. La línea sale del campo, nunca del número: 1.0.22
 * sin línea es de la línea antigua.
 */

import { t } from "#core/texts";
const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/;
const LINE = /^[1-9]\d*$/;

function versionParts(version) {
  const match = SEMVER.exec(String(version ?? ""));
  return match ? match.slice(1, 4).map((part) => Number.parseInt(part, 10)) : null;
}

/** La línea primero (0 si no tiene) y luego las partes; null si la versión o la línea son ilegibles. */
function releaseKey(release) {
  const parts = versionParts(release?.version);
  const line = release?.line ?? null;
  if (!parts || (line !== null && !LINE.test(String(line)))) return null;
  return [line === null ? 0 : Number.parseInt(line, 10), ...parts];
}

function compareKeys(left, right) {
  for (let index = 0; index < left.length; index += 1) if (left[index] !== right[index]) return left[index] > right[index] ? 1 : -1;
  return 0;
}

/**
 * Negativo si `a` va antes que `b`, positivo si va después y 0 si son la misma.
 * Una release ilegible va antes que cualquier legible.
 */
export function compareReleases(a, b) {
  const left = releaseKey(a); const right = releaseKey(b);
  if (!left || !right) return (left ? 1 : 0) - (right ? 1 : 0);
  return compareKeys(left, right);
}

/** Si `release` es `minimum` o posterior; una release ilegible no alcanza ningún mínimo. */
export function releaseAtLeast(release, minimum) {
  if (!releaseKey(minimum)) throw new Error(t`RELEASE-ORDER-MINIMUM: ${minimum?.version} no es una versión X.Y.Z`);
  if (!releaseKey(release)) return false;
  return compareReleases(release, minimum) >= 0;
}

/**
 * Cómo se le nombra a alguien una versión de antes de 1.0.22 (MT2, 1.8.0): «de la numeración
 * anterior (16.0.0)». Un texto de Nilo no escribe ese número de otra manera: suelto, parece
 * posterior a la versión que se tiene. Donde el número no ayuda a reconocer nada, no se dice.
 */
export const olderNumbering = (version) => t`de la numeración anterior (${version})`;

/** Una release dicha para leerla: la de esta línea, su número; una de antes, con su numeración. */
export const releaseName = ({ version, line }) => (version ? (line ? version : t`una versión ${olderNumbering(version)}`) : t("una versión sin número"));

/** La release que dice el `product` de un manifest (`version` y `release_line`). */
export function releaseOfProduct(product) {
  return { version: product?.version ?? null, line: product?.release_line ?? null };
}
