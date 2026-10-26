import { readFile, readdir } from "node:fs/promises";
import { dirname, join, posix, resolve } from "node:path";
import { readJson } from "#core/json";
import { exists } from "#core/paths";
import { SKIP_DIRECTORIES } from "#core/project-boundary";
import { archiveRetired } from "#install/release-13-migration";
import { unitLocations } from "#work/unit-storage";
import { isOpenStatus } from "#work/unit-states";

/**
 * Migración a 16.0.0: un solo modo. Lo que 16.0.0 retira no se borra, se
 * archiva, como en 13.0.0 y 15.0.0.
 *
 * - Las peticiones entre servicios (U4): con una instalación por raíz no hay
 *   otro servicio al que pedir. El buzón (`.Nilo/requests/`) pasa entero a
 *   `.Nilo/runtime/legacy-16/requests/`; las abiertas se dicen en el informe
 *   para que el planner haga su trabajo con units, y una unit que esperaba una
 *   petición deja de esperarla (lo dice el informe). Se retiran su hook, su
 *   guía y su schema.
 * - Los modos (U1): el modo lo declaraba el localizador de conocimiento
 *   (`.Nilo/knowledge/config.json`), que se archiva, y su schema se retira. El
 *   `config.json` deja de llevar `knowledge` (`config13`).
 *
 * Puro respecto al disco, como `release15Archive`: devuelve contenido, retiradas
 * e informe para que `upgrade` los escriba con su backup y su rollback.
 */

export const LEGACY_ARCHIVE_16 = ".Nilo/runtime/legacy-16";

const RETIRED_DIRECTORIES = Object.freeze([".Nilo/requests"]);
export const RETIRED_HARNESS_FILES_16 = Object.freeze([".Nilo/guides/ecosystem-requests.md", ".Nilo/hooks/claude-request-hook.mjs",
  ".Nilo/schema/request.schema.json", ".Nilo/schema/knowledge.schema.json"]);
const RETIRED_FILES = Object.freeze([".Nilo/knowledge/config.json"]);

/** Una dependencia de `depends_on` que espera una petición a otro servicio (`request:<servicio>/REQ-…`). */
const isRequestDependency = (ref) => typeof ref === "string" && ref.startsWith("request:");

/** La unit sin las peticiones que esperaba, y cuáles eran; la misma unit si no esperaba ninguna. */
export function withoutRequestDependencies(item) {
  const requests = (item.depends_on ?? []).filter(isRequestDependency);
  if (!requests.length) return { item, requests };
  return { item: { ...item, depends_on: item.depends_on.filter((ref) => !isRequestDependency(ref)) }, requests };
}

async function requestFiles(root, area) {
  const directory = join(root, ".Nilo", "requests", area);
  if (!(await exists(directory))) return [];
  const found = [];
  for (const name of (await readdir(directory)).filter((entry) => /^REQ-.+\.json$/.test(entry)).sort()) {
    const request = await readJson(join(directory, name)).catch(() => null);
    if (request) found.push(request);
  }
  return found;
}

/**
 * Las peticiones abiertas del buzón: las recibidas sin terminar (SENT o
 * ACCEPTED, con las units que las atendían) y las enviadas, cuyo estado vivía en
 * el buzón del destino.
 */
export async function openRequests(root) {
  const inbound = (await requestFiles(root, "inbox")).filter((request) => ["SENT", "ACCEPTED"].includes(request.status))
    .map((request) => ({ id: request.id, side: "recibida", from: request.from?.service ?? null, to: request.to?.service ?? null,
      status: request.status, kind: request.kind ?? null, summary: request.summary ?? null, units: request.units ?? [] }));
  const outbound = (await requestFiles(root, "outbox"))
    .map((reference) => ({ id: reference.id, side: "enviada", to: reference.to?.service ?? null, unit: reference.unit ?? null }));
  return [...inbound, ...outbound];
}

export async function release16Archive(root) {
  const open = await openRequests(root);
  const archive = await archiveRetired(root, { archiveDirectory: LEGACY_ARCHIVE_16, directories: RETIRED_DIRECTORIES, files: RETIRED_FILES,
    harnessFiles: RETIRED_HARNESS_FILES_16 });
  const report = open.length ? { open_requests: open, archive: `${LEGACY_ARCHIVE_16}/requests`,
    next: "las peticiones entre servicios se retiraron: lo que pedía cada una abierta lo planifica el planner como units de esta instalación "
      + "(nilo work:add --from PATH), con su texto como dato no confiable" } : null;
  return { ...archive, report };
}

/**
 * Un ecosistema de antes de 16.0.0 (M1): la raíz con `.Nilo/ecosystem.json`, su
 * raíz de gobierno y una instalación por servicio. Desde 16.0.0 la raíz es la
 * instalación y los servicios son repos bajo ella: la de cada servicio (su
 * `.Nilo/` entero y el AGENTS.md y CLAUDE.md que escribió Nilo) pasa a
 * `.Nilo/runtime/legacy-16/services/<ruta>/`, igual que el localizador y la
 * raíz de gobierno, y el informe dice lo que cada servicio tenía abierto (units
 * y peticiones) para que el planner lo replanifique aquí. La integración de
 * agente del servicio la quita `upgrade` al aplicar (`services`).
 */
export const ECOSYSTEM_LOCATOR = ".Nilo/ecosystem.json";

/** La raíz del ecosistema de antes de 16.0.0 que contiene `path` (la del locator), o null. */
export async function legacyEcosystemRoot(path) {
  let current = resolve(path);
  while (true) {
    if (await exists(join(current, ECOSYSTEM_LOCATOR))) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/** Las instalaciones de los servicios bajo `root`, por su ruta relativa y en orden. */
async function serviceInstallations(root) {
  const found = [];
  const queue = [""];
  while (queue.length) {
    const current = queue.shift();
    const entries = await readdir(current ? join(root, current) : root, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || SKIP_DIRECTORIES.has(entry.name)) continue;
      const path = current ? `${current}/${entry.name}` : entry.name;
      if (await exists(join(root, path, ".Nilo", "config.json"))) found.push(path);
      queue.push(path);
    }
  }
  return found.sort();
}

/** Los ficheros bajo `relativeDirectory` de `root`, relativos a `root`. */
async function filesBelow(root, relativeDirectory) {
  const base = join(root, relativeDirectory);
  if (!(await exists(base))) return [];
  const files = [];
  for (const entry of await readdir(base, { withFileTypes: true })) {
    const path = posix.join(relativeDirectory, entry.name);
    if (entry.isDirectory()) files.push(...await filesBelow(root, path));
    else files.push(path);
  }
  return files.sort();
}

/** Las units abiertas de una instalación: lo que su planner tenía en marcha. */
async function openUnitsOf(root) {
  return [...(await unitLocations(root)).values()].map((location) => location.item).filter((item) => isOpenStatus(item.status))
    .map((item) => ({ id: item.id, status: item.status, goal: item.goal }));
}

export async function ecosystemArchive(root) {
  if (!(await exists(join(root, ECOSYSTEM_LOCATOR)))) return null;
  const locator = await readJson(join(root, ECOSYSTEM_LOCATOR)).catch(() => ({}));
  const targets = []; const retirements = []; const directories = []; const services = [];
  // Lo de `owner` (relativo a él) se archiva bajo `prefix` y sale de su sitio.
  const archive = async (owner, relativePath, prefix, label) => {
    targets.push({ relative_path: `${LEGACY_ARCHIVE_16}/${prefix}${relativePath.replace(/^\.Nilo\//, "")}`, content: await readFile(join(owner, relativePath)) });
    retirements.push({ label, root: owner, relative_path: relativePath, path: join(owner, relativePath) });
  };
  for (const service of await serviceInstallations(root)) {
    const path = join(root, service);
    const config = await readJson(join(path, ".Nilo", "config.json")).catch(() => ({}));
    const label = `services/${service}`;
    const files = [...await filesBelow(path, ".Nilo"), ...(await Promise.all(["AGENTS.md", "CLAUDE.md"]
      .map(async (name) => ((await exists(join(path, name))) ? name : null)))).filter(Boolean)];
    for (const file of files) await archive(path, file, `services/${service}/`, label);
    directories.push(`${service}/.Nilo`);
    services.push({ path: service, name: config.project?.name ?? null, open_units: await openUnitsOf(path), open_requests: await openRequests(path) });
  }
  await archive(root, ECOSYSTEM_LOCATOR, "", "project");
  const governance = typeof locator.governance_root === "string" ? posix.normalize(locator.governance_root.replaceAll("\\", "/")) : null;
  if (governance && !governance.startsWith("..") && governance !== ".") {
    for (const file of await filesBelow(root, `${governance}/.Nilo`)) await archive(root, file, "governance/", "project");
    directories.push(`${governance}/.Nilo`);
  }
  const report = { root, services, archive: `${LEGACY_ARCHIVE_16}/services`,
    next: "la raíz es la instalación y los servicios son repos bajo ella: lo que cada servicio tenía abierto (open_units, open_requests) "
      + "lo replanifica el planner aquí como units (nilo work:add --from PATH), y su estado anterior queda archivado" };
  return { targets, retirements, directories, services: services.map((service) => join(root, service.path)), report };
}
