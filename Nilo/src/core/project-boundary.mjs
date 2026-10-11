import { isAbsolute, posix, relative, resolve, sep } from "node:path";

/**
 * El límite del repo (L1, 11.0.0): una unit, su `code_unit`, un flash y el gate
 * de escritura sólo escriben dentro del proyecto. Hasta 11.0.0 el alcance de
 * escritura de una unit era el ecosistema (`ecosystem_root`), así que una unit
 * de A podía escribir en B fuera de los claims, el diario y las auditorías de B,
 * y cada escritor decidía por su cuenta qué ruta era «del proyecto». Aquí se
 * responde una sola vez. Leer el ecosistema sigue permitido; escribir en otro
 * servicio se le pide (`request:send`).
 */

const WINDOWS_DRIVE = /^[A-Za-z]:\//;
const normalized = (path) => String(path ?? "").trim().replaceAll("\\", "/");
const isAbsolutePath = (path) => path.startsWith("/") || WINDOWS_DRIVE.test(path) || isAbsolute(path);
const leavesParent = (child) => child === ".." || child.startsWith(`..${sep}`) || child.startsWith("../") || isAbsolute(child);

/** Si una ruta relativa sale de su raíz al resolverla (`../x`, `src/../../x`), sin mirar el disco. */
export function escapesRoot(path) {
  const clean = posix.normalize(normalized(path));
  return clean === ".." || clean.startsWith("../");
}

/** Si `path` —relativa al proyecto o absoluta— cae fuera de `root`. Una ruta vacía no es del proyecto. */
export function outsideProject(root, path) {
  const value = normalized(path);
  if (!value) return true;
  if (!isAbsolutePath(value)) return escapesRoot(value);
  return leavesParent(relative(resolve(root), resolve(value)));
}

/** La ruta como la ve el proyecto: relativa a `root` si está dentro, o tal cual si está fuera. */
export function projectRelative(root, path) {
  const value = normalized(path);
  if (!isAbsolutePath(value) || outsideProject(root, value)) return value;
  return relative(resolve(root), resolve(value)).replaceAll("\\", "/");
}

/** El remedio de una escritura fuera del repo: pedírsela al servicio que la tiene. */
export const WRITE_OUTSIDE_REMEDY = "una unit sólo escribe en su repo; lo que se construye en otro servicio se le pide con "
  + "nilo request:send --to SERVICIO --from FILE (guía ecosystem-requests)";

/** El servicio de `services` (`[{ id, path }]`) que contiene la ruta absoluta `target`, o null. */
function owningService(services, target) {
  const inside = services.filter((service) => service.id && service.path && !leavesParent(relative(resolve(service.path), target)));
  return inside.sort((left, right) => right.path.length - left.path.length)[0]?.id ?? null;
}

/**
 * El problema `WRITE-OUTSIDE-PROJECT` de las rutas de escritura de `paths` que
 * salen de `root`, o null si todas están dentro. Nombra cada ruta y, si cae en
 * un servicio del ecosistema, cuál: `services` es una función que los da
 * (`ecosystemServices`) y sólo se llama cuando hay algo que nombrar, porque
 * recorrer el ecosistema cuesta.
 */
export async function writeOutsideProblem(root, label, paths = [], { services = async () => [] } = {}) {
  const outside = paths.filter((path) => outsideProject(root, path));
  if (!outside.length) return null;
  const known = await services();
  const named = outside.map((path) => {
    const owner = owningService(known, resolve(root, normalized(path)));
    return owner ? `${path} (servicio ${owner})` : path;
  });
  return `WRITE-OUTSIDE-PROJECT: ${label} sale del proyecto: ${named.join(", ")}; ${WRITE_OUTSIDE_REMEDY}`;
}

/** Falla con el problema de `writeOutsideProblem` si lo hay: quien declara una escritura no la guarda. */
export async function assertWritesInside(root, label, paths = [], options = {}) {
  const problem = await writeOutsideProblem(root, label, paths, options);
  if (!problem) return;
  const error = new Error(problem);
  error.code = "WRITE-OUTSIDE-PROJECT";
  throw error;
}
