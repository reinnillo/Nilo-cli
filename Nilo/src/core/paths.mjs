import { access, readFile, realpath } from "node:fs/promises";
import { readJson, sha256, writeJsonAtomic } from "#core/json";
import { constants } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export async function exists(path) {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export async function resolveProject(project = ".") {
  const root = resolve(project);
  if (!(await exists(root))) throw new Error(`El proyecto no existe: ${root}`);
  return realpath(root);
}

/** Resolve a user-supplied target only when it is the repository root itself. */
export async function resolveRepositoryRoot(project = ".") {
  const root = await resolveProject(project);
  let current = root;
  while (true) {
    if (await exists(join(current, ".git"))) {
      if (current !== root) throw new Error(`NILO_REPOSITORY_ROOT_REQUIRED: use ${current}`);
      return current;
    }
    const parent = resolve(current, "..");
    if (parent === current) break;
    current = parent;
  }
  throw new Error("NILO_REPOSITORY_REQUIRED: --project debe ser la raíz de un repositorio Git");
}

export function safeRelativePath(path, label = "ruta") {
  if (typeof path !== "string" || !path.trim()) throw new Error(`${label} debe ser una ruta relativa no vacia`);
  const normalized = path.replaceAll("\\", "/");
  if (normalized.includes("\0") || normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized)) {
    // La ruta absoluta puede estar perfectamente dentro del proyecto: lo que se
    // rechaza es la forma, no la ubicación. Decir "fuera del proyecto" mandaba a
    // buscar un problema que no existe.
    throw new Error(`${label} debe ser relativa a la raíz del proyecto, no absoluta: ${path}`);
  }
  const resolved = resolve("/project", normalized);
  const child = relative("/project", resolved);
  if (child.startsWith("..") || isAbsolute(child)) throw new Error(`${label} sale del proyecto: ${path}`);
  return child.split(sep).join("/");
}

export function scopedRelativePath(path, label = "ruta") {
  if (typeof path !== "string" || !path.trim()) throw new Error(`${label} debe ser una ruta relativa no vacia`);
  const normalized = path.replaceAll("\\", "/");
  if (normalized.includes("\0") || normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized)) {
    throw new Error(`${label} debe ser relativa al proyecto o a su ecosistema, no absoluta: ${path}`);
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

export function harnessPaths(root) {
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
    legacyWorkPlan: join(harness, "work-plan.json"),
    workIndex: join(harness, "work", "index.json"),
    initiatives: join(harness, "work", "initiatives"),
    workSnapshot: join(harness, "work", "snapshot.json"),
    sessions: join(harness, "sessions"),
    runtime: join(harness, "runtime"),
    storage: join(harness, "storage"),
    claims: join(harness, "runtime", "claims"),
    codeRuns: join(harness, "runtime", "code-runs"),
    history: join(harness, "runtime", "history"),
    workHistoryEvents: join(harness, "work", "history", "events"),
    findings: join(harness, "runtime", "findings"),
    findingEvidence: join(harness, "runtime", "finding-evidence"),
    telemetry: join(harness, "runtime", "telemetry"),
    validationEvidence: join(harness, "runtime", "quality", "evidence"),
    security: join(harness, "runtime", "security"),
    securityAuthorizations: join(harness, "runtime", "security", "authorizations"),
    agents: join(harness, "runtime", "agents"),
    capabilities: join(harness, "capabilities"),
    capabilityRuntime: join(harness, "runtime", "capabilities"),
    recovery: join(harness, "runtime", "recovery"),
    locks: join(harness, "runtime", "locks"),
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
 * La unica via para que un comando gobernado escriba un JSON del proyecto:
 * escribe de forma atomica y, si el fichero es `managed`, reestampa su sha256
 * en el manifest. Un fichero fuera del proyecto (catalogos globales o de
 * ecosistema) o sin entrada en el manifest se escribe igual y no toca nada mas.
 *
 * Devuelve el sha256 reestampado, o `null` si el fichero no es gestionado.
 *
 * Semantica: se reestampa lo que queda escrito. Un escritor que lee, modifica y
 * reescribe (config, catalogos) conserva una edicion a mano previa y la deja
 * reestampada con el; uno que regenera el fichero entero desde su modelo
 * (`work-plan.json`) la sobrescribe.
 */
export async function writeManagedJson(root, path, value) {
  await writeJsonAtomic(path, value);
  const relativePath = relative(root, path);
  if (!relativePath || relativePath.startsWith("..") || isAbsolute(relativePath)) return null;
  return restampManagedFile(root, relativePath.split(sep).join("/"));
}
