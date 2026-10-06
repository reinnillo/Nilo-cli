import { git } from "#core/git";
import { readJson } from "#core/json";
import { harnessPaths } from "#core/paths";
import { pathMatchesPattern } from "#execution/code-unit";
import { unitFile } from "#work/unit-ref";

/**
 * La reserva de una unit (9.0.0): las rutas que son suyas mientras trabaja.
 *
 * Es su write-set más sus extensiones, las rutas que escribió fuera de él y que
 * nadie más tenía reservadas (L1). Lo que una unit cambió es lo que cubre su
 * reserva (L2): con reservas disjuntas, el dueño de cada ruta se sabe sin
 * medirlo. Hasta 8.1.0 se deducía de git (la foto del árbol al abrir la ronda,
 * los escritores en curso y las entregas ajenas por contenido), y cada medida
 * fallaba a su manera (#64, #65, #71, #84).
 */

function reservationFile(root, unitId) {
  return unitFile(harnessPaths(root).reservations, unitId);
}

/** Las extensiones registradas de la unit: `[{ path, at, ... }]`. */
export async function readExtensions(root, unitId) {
  const document = await readJson(reservationFile(root, unitId)).catch(() => null);
  return Array.isArray(document?.extensions) ? document.extensions : [];
}

/**
 * La reserva de `unitId` con el write-set `writePaths` (el de la unit, o el de su
 * run con la autorización de alcance del debugger).
 */
export async function unitReservation(root, unitId, writePaths = []) {
  const extensions = await readExtensions(root, unitId);
  return { unit_id: unitId, write_paths: [...writePaths], extensions,
    patterns: [...new Set([...writePaths, ...extensions.map((entry) => entry.path)])] };
}

export function reservationCovers(reservation, path) {
  return (reservation?.patterns ?? []).some((pattern) => pathMatchesPattern(path, pattern));
}

const lines = (output) => (output ?? "").split(/\r?\n/).filter(Boolean).map((path) => path.replaceAll("\\", "/"));

/**
 * Lo que el árbol de trabajo tiene distinto de `commit`, fichero a fichero: lo
 * trackeado que difiere (también lo borrado) y lo nuevo sin trackear. Sin commit
 * (un repositorio sin historia) todo lo que hay es nuevo.
 */
function changedSince(root, commit) {
  const tracked = commit ? lines(git(root, ["diff", "--name-only", "--no-renames", commit], { optional: true })) : [];
  return [...new Set([...tracked, ...lines(git(root, ["ls-files", "--others", "--exclude-standard"], { optional: true }))])];
}

/**
 * Lo que la unit cambió frente a `base`, la base de su candidato: lo que el árbol
 * tiene distinto de ese commit, lo haya commiteado o no, dentro de su reserva.
 * Devolver una ruta a su contenido en la base la saca del candidato (#65).
 * `uncommitted` es la parte que sigue sin commitear. Lo de `.Nilo/` es estado
 * del arnés, no candidato, y `excluded` son los documentos que la CLI leyó.
 */
export function reservedChanges(root, reservation, base = null, { excluded = [] } = {}) {
  const skip = new Set(excluded);
  const own = (path) => !path.startsWith(".Nilo/") && !skip.has(path) && reservationCovers(reservation, path);
  const head = git(root, ["rev-parse", "--verify", "--quiet", "HEAD"], { optional: true }) || null;
  const paths = changedSince(root, base ?? head).filter(own).sort();
  const uncommitted = base === head ? paths : changedSince(root, head).filter(own).sort();
  return { base: base ?? head, head, paths, uncommitted };
}
