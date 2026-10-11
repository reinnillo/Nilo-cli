import { readdir, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { LOWER_ID, describePattern, readJson } from "#core/json";
import { exists } from "#core/paths";

/**
 * Los servicios de un ecosistema (R1, 10.1.0). Un servicio es un proyecto con
 * `.Nilo/config.json` bajo `ecosystem_root`. Hasta 10.1.0 lo recorrían
 * `storage` (las bandejas de señales) y `reconcileKnowledge`, cada uno con su
 * búsqueda y su lista de directorios que saltar, y ninguno daba la identidad del
 * servicio: para dirigirle algo hace falta nombrarlo. Aquí se enumeran una vez.
 */

/** Directorios donde no vive un proyecto Nilo: dependencias, salidas de build y estado de herramientas. */
const SKIP = new Set([".git", ".svn", ".Nilo", ".claude", ".codex", ".agents", "node_modules", "vendor", "dist", "build",
  "coverage", ".next", ".nuxt", ".output", "__pycache__", ".pytest_cache", ".venv", "venv", "storage", "uploads", "volumes"]);

/**
 * Las raíces de los proyectos Nilo bajo `ecosystemRoot`, ordenadas: la propia
 * raíz si es un proyecto, y los que hay dentro de otro. Un proyecto no es una
 * hoja (#86): hasta 11.0.0 sólo la reconciliación de conocimiento buscaba
 * dentro, y una raíz que era proyecto escondía a todos los servicios.
 * `budget` (el de `storage`) acota directorios y proyectos.
 */
export async function ecosystemProjectRoots(ecosystemRoot, { budget = null } = {}) {
  const roots = [];
  const queue = [resolve(ecosystemRoot)];
  while (queue.length) {
    if (budget && !budget.take("directories")) break;
    const directory = queue.shift();
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    if (await exists(join(directory, ".Nilo", "config.json"))) {
      if (budget && !budget.take("projects")) break;
      roots.push(directory);
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || SKIP.has(entry.name)) continue;
      queue.push(join(directory, entry.name));
    }
  }
  return [...new Set(roots)].sort();
}

/** La primera versión de Nilo con buzón de peticiones: un servicio anterior no las admite. */
export const REQUESTS_SINCE = "10.1.0";

const versionParts = (version) => String(version).split(/[.-]/).slice(0, 3).map((part) => Number.parseInt(part, 10));
/** Si `version` (x.y.z) es al menos `minimum`; una versión ilegible no lo es. */
export function versionAtLeast(version, minimum) {
  const have = versionParts(version); const need = versionParts(minimum);
  if (have.length < 3 || have.some((part) => !Number.isInteger(part))) return false;
  for (let index = 0; index < 3; index += 1) if (have[index] !== need[index]) return have[index] > need[index];
  return true;
}

/**
 * El id de un servicio (S1, 10.1.0): su `project.name` en minúsculas, con cada
 * tramo que no cabe en `LOWER_ID` como un guion (`Service A` → `service-a`, la
 * misma forma que `init` da al id de un proyecto standalone). En minúsculas
 * porque dos servicios que sólo difieren en mayúsculas no se distinguen en todo
 * sistema de ficheros ni al nombrarlos. Un nombre que ni así cabe no da id.
 */
export function serviceId(name) {
  const id = typeof name === "string" ? name.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-") : "";
  return LOWER_ID.test(id) ? id : null;
}

/**
 * Cada servicio del ecosistema de `discovery` con su id, su ruta, la versión de
 * Nilo que lo montó (`.Nilo/manifest.json`) y si admite peticiones (`requests`:
 * id válido y Nilo ≥ `REQUESTS_SINCE`; si no, `problem` dice por qué). Se
 * resuelve del disco cada vez: no hay registro que pueda quedar desfasado.
 */
export async function ecosystemServices(discovery) {
  const roots = discovery.config.mode === "ecosystem" ? await ecosystemProjectRoots(discovery.config.ecosystem_root) : [discovery.project];
  return Promise.all(roots.map(async (found) => {
    const path = await realpath(found);
    const config = await readJson(join(path, ".Nilo", "config.json")).catch(() => null);
    const manifest = await readJson(join(path, ".Nilo", "manifest.json")).catch(() => null);
    const name = config?.project?.name ?? null;
    const id = serviceId(name);
    const version = manifest?.product?.version ?? null;
    const problem = id === null ? `project.name ${JSON.stringify(name)} no da un id de servicio (${describePattern(LOWER_ID)})`
      : !versionAtLeast(version, REQUESTS_SINCE) ? `Nilo ${version ?? "desconocido"} no tiene buzón de peticiones (desde ${REQUESTS_SINCE}): nilo upgrade --apply en ${path}`
        : null;
    return { id, name, path, nilo_version: version, requests: problem === null, ...(problem ? { problem } : {}) };
  }));
}

/** Dos servicios con el mismo id no se pueden nombrar: el error dice cuáles y dónde. */
export function assertUniqueServices(services) {
  const byId = new Map();
  for (const service of services.filter((entry) => entry.id !== null)) byId.set(service.id, [...(byId.get(service.id) ?? []), service.path]);
  const repeated = [...byId].filter(([, paths]) => paths.length > 1);
  if (repeated.length) {
    throw new Error(`ECOSYSTEM-SERVICE-DUPLICATE: ${repeated.map(([id, paths]) => `${id} lo usan ${paths.join(" y ")}`).join("; ")}; `
      + "cambia project.name en .Nilo/config.json de uno de ellos para que cada servicio tenga su id");
  }
  return services;
}

/**
 * `ecosystem:services`: los servicios del ecosistema del proyecto de
 * `discovery` (el de `discoverKnowledge`), y cuál es él. Sólo en modo ecosystem.
 */
export async function listEcosystemServices(discovery) {
  if (discovery.config.mode !== "ecosystem") {
    throw new Error(`ECOSYSTEM-REQUIRED: ${discovery.project} es un proyecto standalone; los servicios y sus peticiones sólo existen en modo ecosystem (nilo knowledge:init --mode ecosystem)`);
  }
  const services = assertUniqueServices(await ecosystemServices(discovery));
  const own = await realpath(discovery.project);
  const self = services.find((service) => service.path === own)?.id ?? null;
  return { schema_version: "1.0.0", ecosystem: discovery.config.id ?? null, ecosystem_root: discovery.config.ecosystem_root, self, services };
}
