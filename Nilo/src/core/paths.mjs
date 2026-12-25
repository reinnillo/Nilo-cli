import { access, readFile, realpath } from "node:fs/promises";
import { usageError } from "#core/error-class";
import { readJson, sha256, writeJsonAtomic, writeTextAtomic } from "#core/json";
import { scopedRead } from "#core/read-scope";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** La carpeta de Nilo en esta máquina: lo que es del propietario o de la máquina, y no de un proyecto. */
export function ownerHome(environment = process.env) {
  return resolve(environment.NILO_HOME?.trim() || join(homedir(), ".nilo"));
}

export async function exists(path) {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/** La raíz real de `project`; dentro de un ámbito de lectura (N2, 1.0.24), se resuelve una vez. */
export async function resolveProject(project = ".") {
  const root = resolve(project);
  return scopedRead(`project:${root}`, async () => {
    if (!(await exists(root))) throw new Error(`El proyecto no existe: ${root}`);
    return realpath(root);
  });
}

/**
 * La instalación de Nilo que contiene `path` (P1, 12.2.0): el primer directorio,
 * de la ruta hacia arriba, con `.Nilo/config.json`, o null. Hasta 12.1.0 el
 * proyecto era la carpeta que se pasara, y un comando lanzado desde una
 * subcarpeta (el cwd de una sesión que hizo `cd`) dejaba allí su propio `.Nilo/`.
 * Un repo bajo la instalación es suyo (U3, 16.0.0): su `.git` ya no corta la
 * búsqueda. Un `.Nilo/` sin `config.json` no es una instalación.
 */
export async function containingProject(path = ".") {
  let current = await resolveProject(path);
  while (true) {
    if (await exists(join(current, ".Nilo", "config.json"))) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/** El directorio con `.git` más cercano que contiene `root` (él mismo incluido), o null. */
export async function enclosingRepository(root) {
  let current = root;
  while (true) {
    if (await exists(join(current, ".git"))) return current;
    const parent = resolve(current, "..");
    if (parent === current) return null;
    current = parent;
  }
}

/**
 * Dónde se instala Nilo y con qué control de versiones (S3, 12.1.0). Un proyecto
 * ya instalado conserva el suyo (se cambia con `scm:use`). Uno nuevo usa el que
 * se pide (`--scm`) o el que hay: git si la raíz es la de un repositorio, y
 * `none` (instantáneas de Nilo) si no hay ninguno. Dentro de un repositorio que
 * no empieza en la raíz, git mediría todo ese repositorio: se instala en su
 * raíz o se pide `none` a sabiendas.
 */
export async function resolveInstallTarget(project = ".", scm = undefined) {
  if (scm !== undefined && !["git", "none"].includes(scm)) throw new Error(`--scm debe ser git o none, no ${scm}`);
  const root = await resolveProject(project);
  const configPath = join(root, ".Nilo", "config.json");
  const installed = (await exists(configPath)) ? (await readJson(configPath)).scm?.provider ?? "git" : null;
  if (installed && scm && scm !== installed) {
    throw new Error(`SCM-PROVIDER-CHANGE: ${root} ya está instalado con scm.provider ${installed}; para cambiarlo, nilo scm:use --provider ${scm}`);
  }
  const provider = installed ?? scm;
  if (provider === "none") return { root, scm: "none" };
  const repository = await enclosingRepository(root);
  if (repository === root) return { root, scm: "git" };
  if (repository) {
    const error = new Error(`NILO_REPOSITORY_ROOT_REQUIRED: ${root} está dentro del repositorio ${repository}, que no empieza en él. `
      + `Prepara para Nilo ${repository}, o mide ${root} sin git con --scm none`);
    error.code = "NILO_REPOSITORY_ROOT_REQUIRED";
    throw error;
  }
  if (provider === "git") {
    throw new Error(`NILO_REPOSITORY_REQUIRED: ${root} no es un repositorio Git y se pidió scm git; haz git init, o instala con --scm none`);
  }
  return { root, scm: "none" };
}

export function safeRelativePath(path, label = "ruta") {
  if (typeof path !== "string" || !path.trim()) throw usageError(`${label} debe ser una ruta relativa no vacia`);
  const normalized = path.replaceAll("\\", "/");
  if (normalized.includes("\0") || normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized)) {
    // La ruta absoluta puede estar perfectamente dentro del proyecto: lo que se
    // rechaza es la forma, no la ubicación. Decir "fuera del proyecto" mandaba a
    // buscar un problema que no existe.
    throw usageError(`${label} debe ser relativa a la raíz del proyecto, no absoluta: ${path}`);
  }
  const resolved = resolve("/project", normalized);
  const child = relative("/project", resolved);
  if (child.startsWith("..") || isAbsolute(child)) throw new Error(`${label} sale del proyecto: ${path}`);
  return child.split(sep).join("/");
}

export function scopedRelativePath(path, label = "ruta") {
  if (typeof path !== "string" || !path.trim()) throw usageError(`${label} debe ser una ruta relativa no vacia`);
  const normalized = path.replaceAll("\\", "/");
  if (normalized.includes("\0") || normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized)) {
    throw usageError(`${label} debe ser relativa al proyecto o a su ecosistema, no absoluta: ${path}`);
  }
  return normalized;
}

export function underRoot(root, relativePath) {
  const safe = safeRelativePath(relativePath);
  const absolute = resolve(root, safe);
  const child = relative(root, absolute);
  if (child.startsWith("..") || isAbsolute(child)) throw new Error(`Ruta fuera del proyecto: ${relativePath}`);
  return absolute;
}

// Resolve existing inputs before reading or executing them. Lexical checks alone
// do not confine junctions and symlinks. A privileged broker must also prevent
// concurrent link replacement; this check is not an OS sandbox.
export async function confinedPath(root, path) {
  const canonicalRoot = await realpath(root);
  const absolute = await realpath(underRoot(canonicalRoot, path));
  const child = relative(canonicalRoot, absolute);
  if (child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child)) throw new Error(`SYMLINK-ESCAPE: ${path}`);
  return absolute;
}

/**
 * Un fichero de entrada de la CLI (`--from`, `--response`, `--diagnosis`,
 * `--check-results`…; E1, 20.1.0): absoluto o relativo al directorio desde el
 * que se ejecuta, como en cualquier CLI, y confinado a la instalación también
 * tras resolver enlaces. Hasta 20.0.0 se leía relativo a la raíz y una ruta
 * absoluta se rechazaba, así que desde un subdirectorio no había forma de
 * nombrarlo. Devuelve también la ruta relativa a la raíz: con ella separa la
 * capa de código sus ficheros de entrada de la entrega. Las rutas de alcance
 * (write-set, forbidden…) no son ficheros de entrada y siguen relativas a la raíz.
 */
export async function cliInputPath(root, path, label = "ruta", { base = process.cwd() } = {}) {
  if (typeof path !== "string" || !path.trim() || path.includes("\0")) throw usageError(`${label} debe ser una ruta no vacía`);
  const canonicalRoot = await realpath(root);
  const lexical = resolve(base, path);
  const outside = (child) => child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child);
  if (outside(relative(resolve(root), lexical)) && outside(relative(canonicalRoot, lexical))) {
    throw new Error(`${label} está fuera de la instalación (${root}): ${path}`);
  }
  const absolute = await realpath(lexical);
  const child = relative(canonicalRoot, absolute);
  if (outside(child)) throw new Error(`SYMLINK-ESCAPE: ${label} ${path} sale de la instalación`);
  return { absolute, relativePath: child.split(sep).join("/") };
}

/**
 * Vistas derivadas: el Harness las regenera del arbol en cada upgrade.
 *
 * Fijar su sha256 —en el manifest o como evidencia de un finding— es un error de
 * categoria: el fichero cambia legitimamente y nada lo reestampa, asi que la
 * comprobacion queda rota para siempre. Medido en produccion: un finding de
 * `products/audit` fijo `.Nilo/work/index.json` como evidencia y dejo el
 * proyecto en FAIL permanente, con la evidencia ya desactualizada antes incluso
 * de que ninguna migracion la tocara.
 */
export const DERIVED_VIEW_PATHS = Object.freeze([".Nilo/work/index.json", ".Nilo/work/snapshot.json"]);

export function isDerivedView(relativePath) {
  return DERIVED_VIEW_PATHS.includes(String(relativePath).replaceAll("\\", "/"));
}

const pathsByRoot = new Map();

/**
 * Las rutas de una instalación. Dependen sólo de su raíz, así que se montan una
 * vez por proceso (CE1, 1.8.0): cerrar un turno las pide más de mil veces.
 */
export function harnessPaths(root) {
  const known = pathsByRoot.get(root);
  if (known) return known;
  const paths = Object.freeze(installationPaths(root));
  pathsByRoot.set(root, paths);
  return paths;
}

function installationPaths(root) {
  const harness = join(root, ".Nilo");
  return {
    root,
    harness,
    config: join(harness, "config.json"),
    current: join(harness, "CURRENT.json"),
    handoff: join(harness, "HANDOFF.md"),
    manifest: join(harness, "manifest.json"),
    // 2.2.0: la unit vive dentro de la jerarquia. `legacyQueue` sobrevive solo
    // para que la migracion sepa de donde leerla, y desaparece al aplicarla.
    queue: join(harness, "work", "queue"),
    legacyQueue: join(harness, "queue"),
    work: join(harness, "work"),
    workPlan: join(harness, "work", "work-plan.json"),
    streams: join(harness, "work", "streams.json"),
    requests: join(harness, "requests"),
    legacyWorkPlan: join(harness, "work-plan.json"),
    workIndex: join(harness, "work", "index.json"),
    initiatives: join(harness, "work", "initiatives"),
    sessions: join(harness, "sessions"),
    runtime: join(harness, "runtime"),
    claims: join(harness, "runtime", "claims"),
    reservations: join(harness, "runtime", "reservations"),
    codeRuns: join(harness, "runtime", "code-runs"),
    history: join(harness, "runtime", "history"),
    workHistoryEvents: join(harness, "work", "history", "events"),
    findings: join(harness, "runtime", "findings"),
    findingEvidence: join(harness, "runtime", "finding-evidence"),
    failures: join(harness, "runtime", "failures"),
    validationEvidence: join(harness, "runtime", "quality", "evidence"),
    security: join(harness, "runtime", "security"),
    agents: join(harness, "runtime", "agents"),
    recovery: join(harness, "runtime", "recovery"),
    locks: join(harness, "runtime", "locks"),
    // La exploración (18.0.0): sondas, hallazgos, corridas y programas de limpieza.
    exploration: join(harness, "exploration"),
  };
}

/**
 * Reestampa en el manifest el sha256 de un fichero gestionado que el propio
 * Harness acaba de escribir por su via gobernada.
 *
 * `validate` compara cada fichero `managed` contra su sha256 y avisa
 * `managed modified` cuando difieren. Un fichero que el producto modifica de
 * forma legitima sin reestampar garantiza ese aviso para siempre, que es
 * exactamente lo que ya se documento al soltar `index.json` y `snapshot.json`
 * del manifest.
 *
 * Reestampar aqui es lo que distingue un cambio gobernado de una deriva: pasar
 * por el CLI actualiza la huella, editar el fichero a mano sigue apareciendo
 * como deriva. Soltarlo del manifest, en cambio, dejaria de detectar ambas.
 *
 * Es el detalle interno de `writeManagedJson`: nadie lo llama por su cuenta,
 * porque la regla «cada escritor se acuerda de reestampar» es la que dejaba
 * deriva cada vez que un escritor nuevo no la conocia.
 */
async function restampManagedFile(root, relativePath) {
  const paths = harnessPaths(root);
  if (!(await exists(paths.manifest))) return null;
  const manifest = await readJson(paths.manifest);
  const entry = (manifest.managed ?? []).find((candidate) => candidate.path === relativePath);
  if (!entry) return null;
  const absolute = underRoot(root, relativePath);
  if (!(await exists(absolute))) return null;
  entry.sha256 = sha256(await readFile(absolute));
  await writeJsonAtomic(paths.manifest, manifest);
  return entry.sha256;
}

/**
 * La instalacion duena de un fichero: el ancestro mas cercano con
 * `.Nilo/manifest.json`, y la ruta del fichero tal como la escribe ese
 * manifest. Un catalogo de ambito ECOSYSTEM vive en la autoridad y es
 * gestionado por el manifest de esa instalacion, no por el del proyecto que
 * ejecuto el comando. `null` si ningun ancestro es una instalacion.
 */
async function managedOwner(path) {
  const absolute = resolve(path);
  for (let directory = dirname(absolute); ; directory = dirname(directory)) {
    if (await exists(join(directory, ".Nilo", "manifest.json"))) {
      return { root: directory, relativePath: relative(directory, absolute).split(sep).join("/") };
    }
    if (dirname(directory) === directory) return null;
  }
}

/**
 * La unica via para que un comando gobernado escriba un fichero de una
 * instalacion: escribe de forma atomica y, si el fichero es `managed` en el
 * manifest de la instalacion duena, reestampa alli su sha256. Un fichero sin
 * entrada en el manifest se escribe igual y no toca nada mas.
 *
 * Devuelve el sha256 reestampado, o `null` si el fichero no es gestionado.
 *
 * Semantica: se reestampa lo que queda escrito. Un escritor que lee, modifica y
 * reescribe (config, catalogos) conserva una edicion a mano previa y la deja
 * reestampada con el; uno que regenera el fichero entero desde su modelo
 * (`work-plan.json`, los adapters) la sobrescribe.
 */
export async function writeManagedFile(path, text) {
  await writeTextAtomic(path, text);
  const owner = await managedOwner(path);
  return owner ? restampManagedFile(owner.root, owner.relativePath) : null;
}

export async function writeManagedJson(path, value) {
  return writeManagedFile(path, `${JSON.stringify(value, null, 2)}\n`);
}
