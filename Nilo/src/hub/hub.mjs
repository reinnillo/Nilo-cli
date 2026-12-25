import { spawnSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { containingProject, exists, ownerHome } from "#core/paths";
import { withLock } from "#core/lock";
import { p, t, toOwner } from "#core/texts";
import { sensitiveMaterial } from "#core/untrusted-text";
import { assertAttended, readMachine, sameRoot } from "#autonomy/machine";
import { machineIdentity, projectIdentity } from "#autonomy/identity";

/**
 * El hub (H1, 22.0.0): un repo Git privado que hace de memoria común de todas
 * las máquinas del propietario. Cada máquina lo clona en `NILO_HOME/hub` y
 * trabaja con lo último que bajó: sin conexión no queda ciega, y el historial
 * de Git es la auditoría.
 *
 * Cada fichero tiene un solo escritor, y la ruta dice cuál:
 *
 * - `nodes/<máquina>/`: esa máquina.
 * - `projects/<proyecto>/`: la máquina casa del proyecto, la que publicó su
 *   ficha primero (`card.json` la nombra).
 * - `initiatives/<proyecto>.<initiative>/request/`: la casa del proyecto
 *   coordinador, que el id de la initiative compartida nombra.
 * - `initiatives/<id>/parts/<máquina>/`: esa máquina.
 *
 * Con rutas disjuntas el rebase entre máquinas siempre es limpio, y un push que
 * no avanza rápido se resuelve con el mismo fetch y rebase del protocolo. Lo que
 * se escribe fuera de las rutas propias, o con material sensible (el detector de
 * la memoria), se rechaza antes de commitear: el hub no lleva secretos.
 */

export const HUB_BRANCH = "main";
const SYNC_ROUNDS = 5;
// Un id del hub: el de una máquina o un proyecto, o el de una initiative compartida (`proyecto.slug`, que puede llevar mayúsculas).
export const HUB_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,160}$/;
const SEGMENT = HUB_SEGMENT;

export const hubPaths = (env = process.env) => {
  const home = ownerHome(env);
  return { home, clone: join(home, "hub"), config: join(home, "hub.json"), locks: join(home, "locks") };
};

function hubError(code, message) {
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  return error;
}

/** Un git sobre el clon (o donde se pida), con su código y su salida: el fallo es un resultado. */
function run(cwd, args, { env = process.env } = {}) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    env: { ...env, GIT_TERMINAL_PROMPT: "0" } });
  return { code: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr || result.error?.message || "" };
}

function must(cwd, args, what, options) {
  const result = run(cwd, args, options);
  if (result.code !== 0) throw hubError("HUB-GIT-FAILED", t`${what}: git ${args.join(" ")} salió con ${result.code} (${result.stderr.trim()})`);
  return result.stdout.trim();
}

/** El autor de los commits del hub: la máquina, no la cuenta Git del propietario. */
const author = (machineId) => ["-c", `user.name=Nilo ${machineId}`, "-c", `user.email=${machineId}@nilo.hub`];

/** La configuración local del hub (remoto y proyectos que publica esta máquina), o null si no se unió. */
export async function readHubConfig(env = process.env) {
  const path = hubPaths(env).config;
  return (await exists(path)) ? readJson(path) : null;
}

/** Los proyectos que esta máquina publica en el hub: los que se unieron y los que despierta su autonomía. */
export async function hubProjects(env = process.env) {
  const config = await readHubConfig(env);
  const machine = await readMachine(env).catch(() => null);
  const roots = [...(config?.projects ?? []), ...(machine?.projects ?? []).map((project) => project.root)];
  return roots.filter((root, index) => roots.findIndex((other) => sameRoot(other, root)) === index);
}

const normalize = (path) => posix.normalize(String(path).replaceAll("\\", "/")).replace(/^\/+/, "");

/** El dueño de un proyecto en el hub: la máquina que nombra su ficha, o null si nadie la publicó. */
export async function projectOwner(clone, projectId) {
  if (!SEGMENT.test(projectId ?? "")) return null;
  const card = await readJson(join(clone, "projects", projectId, "card.json")).catch(() => null);
  return typeof card?.machine === "string" ? card.machine : null;
}

/**
 * ¿Puede esta máquina escribir esta ruta del hub? Es la única regla de
 * escritores: la usan la escritura y, otra vez, la sincronización antes de
 * commitear (por si alguien editó el clon a mano). Devuelve null si puede, o
 * por qué no.
 */
export async function writeRefusal(clone, machineId, relativePath) {
  const path = normalize(relativePath);
  const parts = path.split("/");
  if (parts.some((part) => part === ".." || part === "") || parts.length < 3) return t`${path} no es una ruta de ficha, proyecto o initiative del hub`;
  const [area, id, ...rest] = parts;
  if (!SEGMENT.test(id)) return t`${id} no es un id del hub`;
  if (area === "nodes") return id === machineId ? null : t`nodes/${id}/ es de la máquina ${id}`;
  if (area === "projects") {
    const owner = await projectOwner(clone, id);
    return !owner || owner === machineId ? null : t`projects/${id}/ es de la máquina ${owner}, casa de ese proyecto`;
  }
  if (area === "initiatives") {
    if (rest[0] === "request" && rest.length === 2) {
      const coordinator = id.split(".")[0];
      const owner = await projectOwner(clone, coordinator);
      return owner === machineId ? null : t`initiatives/${id}/request/ es del coordinador, la casa de ${coordinator}${owner ? ` (${owner})` : t(", que no está en el hub")}`;
    }
    if (rest[0] === "parts" && rest.length === 3) return rest[1] === machineId ? null : t`initiatives/${id}/parts/${rest[1]}/ es de la máquina ${rest[1]}`;
    return t`${path}: una initiative compartida sólo tiene request/<parte>.json y parts/<máquina>/<fichero>`;
  }
  return t`${path} no está en nodes/, projects/ ni initiatives/`;
}

/** Las hojas de un JSON como `clave=valor`: así el detector reconoce un secreto también entre comillas. */
function flattened(value, path = "", key = "") {
  if (Array.isArray(value)) return value.flatMap((entry, index) => flattened(entry, `${path}[${index}]`, key));
  if (value && typeof value === "object") return Object.entries(value).flatMap(([name, entry]) => flattened(entry, path ? `${path}.${name}` : name, name));
  return typeof value === "string" ? [{ text: `${key}=${value}`, path: path || "$" }] : [];
}

/** El JSON conserva la ubicación de cada hoja; el texto libre sólo tiene raíz. */
export function sensitiveContentDetail(text) {
  let value;
  try { value = JSON.parse(text); } catch { return sensitiveMaterial(text); }
  for (const leaf of flattened(value)) {
    const detail = sensitiveMaterial(leaf.text, leaf.path);
    if (detail) return detail;
  }
  return sensitiveMaterial(text);
}

/** Los consumidores que sólo deciden si rechazar conservan su contrato booleano. */
export const sensitiveContent = (text) => sensitiveContentDetail(text) !== null;

const sensitiveReason = ({ rule, path }) => t`lleva algo con forma de secreto: regla ${rule} en ${path}`;

async function requireClone(env) {
  const paths = hubPaths(env);
  const config = await readHubConfig(env);
  if (!config || !(await exists(join(paths.clone, ".git")))) {
    throw hubError("HUB-NOT-JOINED", t("esta máquina no está en ningún hub: créalo con nilo hub:init --remote URL o únete con nilo hub:join --remote URL"));
  }
  return { paths, config };
}

/**
 * Escribe un fichero JSON del hub en el clon, sin commitear: lo sube
 * `hubSync`. Se rechaza antes de tocar nada si la ruta es de otro o el
 * contenido lleva material sensible.
 */
export async function writeHubFile(env, relativePath, value) {
  const { paths } = await requireClone(env);
  const { machine_id: machineId } = await machineIdentity(env);
  const refusal = await writeRefusal(paths.clone, machineId, relativePath);
  if (refusal) throw hubError("HUB-PATH-FOREIGN", t`${machineId} no escribe ${normalize(relativePath)}: ${refusal}`);
  const text = `${JSON.stringify(value, null, 2)}\n`;
  const sensitive = sensitiveContentDetail(text);
  if (sensitive) throw hubError("HUB-SENSITIVE", t`${normalize(relativePath)} ${sensitiveReason(sensitive)}: el hub no guarda secretos, ni redactados`);
  await mkdir(dirname(join(paths.clone, relativePath)), { recursive: true });
  await writeFile(join(paths.clone, relativePath), text, "utf8");
  return normalize(relativePath);
}

/** Un fichero JSON del hub tal como lo bajó esta máquina, o null. */
export async function readHubFile(env, relativePath) {
  const path = join(hubPaths(env).clone, normalize(relativePath));
  return (await exists(path)) ? JSON.parse(await readFile(path, "utf8")) : null;
}

/** Lo cambiado en el clon sin commitear, con su estado de `git status`. */
function pendingChanges(clone) {
  const status = run(clone, ["status", "--porcelain", "-z", "--untracked-files=all"]);
  if (status.code !== 0) throw hubError("HUB-GIT-FAILED", t`leer lo cambiado del hub: ${status.stderr.trim()}`);
  // Sin recortar: el estado de la primera entrada empieza por un espacio (` M`).
  return status.stdout.split("\0").filter(Boolean).map((entry) => ({ state: entry.slice(0, 2), path: entry.slice(3) }));
}

/** Sube lo propio: comprueba cada ruta y su contenido y commitea sólo si todo es suyo y limpio. */
async function commitOwn(clone, machineId, message) {
  const changes = pendingChanges(clone);
  if (!changes.length) return null;
  const refusals = [];
  for (const { path, state } of changes) {
    const refusal = await writeRefusal(clone, machineId, path);
    if (refusal) { refusals.push(`${path}: ${refusal}`); continue; }
    if (!state.includes("D")) {
      const sensitive = sensitiveContentDetail(await readFile(join(clone, path), "utf8"));
      if (sensitive) refusals.push(`${path}: ${sensitiveReason(sensitive)}`);
    }
  }
  if (refusals.length) {
    throw hubError("HUB-SYNC-REFUSED", t(p`no se commiteó nada; hay cambios que ${machineId} no puede subir:\n${refusals.map((line) => `  - ${line}`).join("\n")}\n`,
      p`deshazlos en ${clone} (git checkout -- RUTA, o borra lo nuevo) y vuelve a sincronizar`));
  }
  must(clone, ["add", "-A", "--", ...changes.map((change) => change.path)], t("preparar lo propio"));
  must(clone, [...author(machineId), "commit", "-q", "-m", message], t("commitear lo propio"));
  return changes.map((change) => change.path);
}

const remoteHasHistory = (cwd, remote) => must(cwd, ["ls-remote", "--heads", remote], t`leer el remoto ${remote}`).length > 0;

/**
 * Baja lo de los demás y sube lo propio. El rebase es limpio porque nadie más
 * escribe estas rutas; si el push no avanza rápido (otra máquina subió entre
 * medias), se vuelve a bajar y rebasar, que es el protocolo, no un reintento a
 * ciegas. Cualquier otro rechazo del remoto es un error con su motivo.
 */
export async function hubSync({ env = process.env, message = null } = {}) {
  const { paths } = await requireClone(env);
  const { machine_id: machineId } = await machineIdentity(env);
  return withLock(paths.locks, "hub", async () => {
    const committed = await commitOwn(paths.clone, machineId, message ?? t`${machineId}: sincroniza su parte`);
    for (let round = 1; round <= SYNC_ROUNDS; round += 1) {
      must(paths.clone, ["fetch", "-q", "origin"], t("bajar el hub"));
      const remote = run(paths.clone, ["rev-parse", "--verify", "-q", `origin/${HUB_BRANCH}`]);
      if (remote.code === 0) {
        const rebased = run(paths.clone, [...author(machineId), "rebase", "-q", `origin/${HUB_BRANCH}`]);
        if (rebased.code !== 0) {
          run(paths.clone, ["rebase", "--abort"]);
          throw hubError("HUB-SYNC-CONFLICT", t(p`el rebase sobre origin/${HUB_BRANCH} chocó (${rebased.stderr.trim()}): alguien escribió en rutas de ${machineId}; `,
            "revisa el historial del hub, nadie más debe escribirlas"));
        }
      }
      const ahead = remote.code === 0 ? Number(must(paths.clone, ["rev-list", "--count", `origin/${HUB_BRANCH}..HEAD`], t("contar lo propio"))) : 1;
      if (!ahead) return { status: "synced", machine: machineId, committed: committed ?? [], pushed: false, rounds: round };
      const pushed = run(paths.clone, ["push", "-q", "origin", `HEAD:${HUB_BRANCH}`]);
      if (pushed.code === 0) return { status: "synced", machine: machineId, committed: committed ?? [], pushed: true, rounds: round };
      if (!/non-fast-forward|fetch first|rejected|stale info|failed to update ref|cannot lock ref/i.test(pushed.stderr)) {
        throw hubError("HUB-PUSH-FAILED", t`el remoto rechazó el push (${pushed.stderr.trim()}): revisa la clave de despliegue de esta máquina`);
      }
    }
    throw hubError("HUB-SYNC-BUSY", t`otras máquinas subieron en cada una de ${SYNC_ROUNDS} rondas; lo propio quedó commiteado en el clon y sube en la próxima sincronización`);
  }, { timeoutMs: 60_000, staleMs: 10 * 60_000 });
}

/** La ficha mínima de la máquina al unirse; `hub:sync` y `wake` la completan con el estado de Nilo. */
async function registerMachine(env, now) {
  const identity = await machineIdentity(env);
  const current = await readHubFile(env, `nodes/${identity.machine_id}/card.json`);
  await writeHubFile(env, `nodes/${identity.machine_id}/card.json`, { schema_version: "1.0.0", machine_id: identity.machine_id, name: identity.name,
    joined_at: current?.joined_at ?? now.toISOString(), ...(current ?? {}), updated_at: now.toISOString() });
  return identity;
}

/** Añade el proyecto (si `project` es una instalación de Nilo) a los que esta máquina publica. */
async function rememberProject(env, project, config) {
  const root = project ? await containingProject(project) : null;
  const projects = config?.projects ?? [];
  if (!root) return { root: null, projects };
  await projectIdentity(root);
  return { root, projects: projects.some((entry) => sameRoot(entry, root)) ? projects : [...projects, root] };
}

async function cloneInto(env, remote) {
  const paths = hubPaths(env);
  if (await exists(paths.clone)) throw hubError("HUB-EXISTS", t`${paths.clone} ya existe: esta máquina ya tiene un hub (nilo hub:sync); para cambiarlo, bórralo primero`);
  await mkdir(paths.home, { recursive: true });
  return paths;
}

function assertRemote(remote) {
  if (typeof remote !== "string" || !remote.trim()) {
    throw hubError("HUB-REMOTE-REQUIRED", t("--remote es la URL del repo Git privado del hub (git@github.com:cuenta/nilo-hub.git), con la clave de despliegue de esta máquina"));
  }
  return remote.trim();
}

/**
 * `nilo hub:init --remote URL`: crea el hub en un repo privado vacío y une esta
 * máquina. Un remoto con historia ya es un hub: a ese se une con `hub:join`.
 */
export async function hubInit({ remote, project = null, env = process.env, now = new Date(), prepare = null } = {}) {
  assertAttended(env, t("crear el hub"));
  const url = assertRemote(remote);
  const paths = await cloneInto(env, url);
  if (remoteHasHistory(paths.home, url)) throw hubError("HUB-REMOTE-NOT-EMPTY", t`${url} ya tiene historia: si es el hub, únete con nilo hub:join --remote ${url}`);
  await mkdir(paths.clone, { recursive: true });
  try {
    must(paths.clone, ["init", "-q", "-b", HUB_BRANCH], t("crear el clon del hub"));
    must(paths.clone, ["remote", "add", "origin", url], t("apuntar el clon al remoto"));
    const identity = await machineIdentity(env);
    await writeFile(join(paths.clone, "hub.json"), `${JSON.stringify({ schema_version: "1.0.0", created_at: now.toISOString(), created_by: identity.machine_id }, null, 2)}\n`, "utf8");
    await writeFile(join(paths.clone, "README.md"), toOwner(() => t("# Hub de Nilo\n\nMemoria común de las máquinas del propietario. Lo escribe Nilo: cada máquina sólo sus rutas, sin secretos.\n")), "utf8");
    must(paths.clone, ["add", "hub.json", "README.md"], t("preparar el hub"));
    must(paths.clone, [...author(identity.machine_id), "commit", "-q", "-m", t`${identity.machine_id}: crea el hub`], t("commitear el hub"));
  } catch (error) {
    await rm(paths.clone, { recursive: true, force: true });
    throw error;
  }
  return joined(env, url, project, now, "created", prepare);
}

/** `nilo hub:join --remote URL`: clona el hub y une esta máquina. Un remoto vacío todavía no es un hub. */
export async function hubJoin({ remote, project = null, env = process.env, now = new Date(), prepare = null } = {}) {
  assertAttended(env, t("unirse al hub"));
  const url = assertRemote(remote);
  const paths = await cloneInto(env, url);
  if (!remoteHasHistory(paths.home, url)) throw hubError("HUB-REMOTE-EMPTY", t`${url} está vacío: créalo con nilo hub:init --remote ${url}`);
  must(paths.home, ["clone", "-q", "--branch", HUB_BRANCH, url, paths.clone], t`clonar ${url}`);
  return joined(env, url, project, now, "joined", prepare);
}

async function joined(env, remote, project, now, status, prepare) {
  const { root, projects } = await rememberProject(env, project, null);
  await writeJsonAtomic(hubPaths(env).config, { schema_version: "1.0.0", remote, projects, joined_at: now.toISOString() });
  const identity = await registerMachine(env, now);
  await prepare?.();
  const sync = await hubSync({ env, message: t`${identity.machine_id}: se une al hub` });
  return { status, machine: identity.machine_id, remote, clone: hubPaths(env).clone, projects, ...(root ? { project: root } : {}), sync };
}

/** `nilo hub:sync [--project PATH]`: añade el proyecto si es una instalación, y baja y sube. */
export async function syncHub({ project = null, env = process.env, prepare = null } = {}) {
  const config = await readHubConfig(env);
  if (config && project) {
    const { projects } = await rememberProject(env, project, config);
    if (projects.length !== config.projects.length) await writeJsonAtomic(hubPaths(env).config, { ...config, projects });
  }
  await prepare?.();
  return hubSync({ env });
}
