import { join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { harnessPaths } from "#core/paths";
import { installationRepositories, scmFor } from "#core/scm";
import { liveReservations, reservationsMatcher } from "#work/reservations";

/**
 * Lo que el árbol tiene sin commitear fuera de toda reserva viva y de `.Nilo/`
 * (S1, 9.0.0): lo escribió el orchestrator (L1), no es de ninguna unit y ningún
 * commit de un bloque lo va a llevar. Este módulo es el dueño de esa medida.
 *
 * Hasta 1.6.0 `next` la rehacía en cada llamada: en un proyecto sin git eso es
 * un `stat` por fichero del árbol y cada ruta probada contra cada glob de cada
 * reserva (6 s de CPU por mensaje en un proyecto real), y el dato sólo sirve al
 * cierre del turno. Ahora se mide en vivo al cerrar el turno (`evaluateTurnEnd`)
 * y con `nilo next --detail unowned`, se guarda, y `next` enseña la última medida
 * con su hora (RD2).
 */

/** Cuántas rutas sin dueño se listan; el total va aparte. */
export const UNOWNED_LISTED = 10;

/** Donde vive la última medida: la escriben el cierre del turno y `next --detail unowned`. */
export const unownedMeasurePath = (root) => join(harnessPaths(root).runtime, "unowned.json");

/**
 * Mide ahora lo sin dueño. `repositories`: la topología, si ya se leyó;
 * `reservations`: una función que da las reservas vivas, si ya se calcularon.
 * Las reservas sólo se calculan si hay algo fuera de `.Nilo/`. null si el
 * proyecto no tiene control de versiones que medir. Sólo escribe con `persist`:
 * la caché de fechas del árbol sin git, que guarda quien se queda la medida.
 */
export async function measureUnownedChanges(root, { repositories = installationRepositories(root), reservations = () => liveReservations(root), now = Date.now(), persist = false } = {}) {
  const free = await unownedPaths(root, { repositories, reservations, persist });
  return free && { measured_at: new Date(now).toISOString(), total: free.length, paths: free.slice(0, UNOWNED_LISTED) };
}

/** Todas las rutas sin dueño, medidas ahora; null sin control de versiones. */
export async function unownedPaths(root, { repositories = installationRepositories(root), reservations = () => liveReservations(root), persist = false } = {}) {
  const scm = scmFor(root, { repositories });
  if (!scm.available()) return null;
  const paths = (await scm.workingTreePaths({ persist })).filter((path) => !path.startsWith(".Nilo/"));
  if (!paths.length) return [];
  const covered = reservationsMatcher(await reservations());
  return paths.filter((path) => !covered(path)).sort();
}

/** De `paths`, las que siguen sin guardar. */
export async function stillUnsaved(root, paths) {
  const now = new Set(await scmFor(root).workingTreePaths());
  return paths.filter((path) => now.has(path));
}

/** La última medida guardada, o null si nunca se midió. */
export async function readUnownedMeasure(root) {
  return readJson(unownedMeasurePath(root)).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

/**
 * Guarda una medida (un efecto, nunca durante una decisión). Una medida null no
 * borra la anterior. Una vacía tras otra vacía no se reescribe: `next` no
 * enseña nada de ninguna de las dos, y reescribirla en cada cierre de turno
 * obligaba a repetir su decisión (RD3, 1.6.0).
 */
export async function recordUnownedMeasure(root, measure) {
  if (!measure) return measure;
  const previous = measure.total ? null : await readUnownedMeasure(root);
  if (previous && !previous.total) return measure;
  await writeJsonAtomic(unownedMeasurePath(root), measure);
  return measure;
}

/** Lo que `next` enseña de una medida: nada si no hay rutas sin dueño. */
export function unownedPayload(measure) {
  return measure?.total ? { unowned: { total: measure.total, paths: measure.paths, measured_at: measure.measured_at } } : {};
}
