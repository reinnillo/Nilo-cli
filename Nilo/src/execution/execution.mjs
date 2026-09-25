import { spawn } from "node:child_process";
import { access, chmod, cp, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { externalMountDiagnostics } from "#execution/mount-scope";
import { candidate, git } from "#core/git";
import { configurationRequiredError } from "#core/errors";
import { canonicalJson, readJson, sha256, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject, safeRelativePath, underRoot, confinedPath } from "#core/paths";
import { requireExecutionClaim } from "#work/claims";
import { bindingDrift, bindingFor, bindingMatches, gitBinding, workingTreeEntries } from "#execution/candidate-binding";

export { bindingDrift, bindingFor, bindingMatches, gitBinding, workingTreeEntries };
import { authorizeOperation } from "#execution/execution-policy";
import { buildWorkspaceGraph, resolveScopePackage } from "#execution/workspace-graph";
import { getWorkItem, listWorkItems } from "#work/work-items";
import { readHarnessConfig } from "#install/install";
import { loadPostgresLease } from "#execution/postgres-service";
import { loadOwnerProfile, matchStandingApproval, requireApprover, standingApprover } from "#governance/owner-profile";
import { currentOwnerGrant } from "#governance/owner-signature";

const NETWORK_POLICIES = new Set(["deny", "loopback", "allowlist", "unrestricted"]);
const MINIMUM_ENVIRONMENT = new Set(["PATH", "PATHEXT", "SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR", "ComSpec"]);
const IMMUTABLE_IMAGE = /^(?:[a-z0-9._/-]+@)?sha256:[a-f0-9]{64}$/i;

export function executionPaths(root) {
  const base = join(harnessPaths(root).runtime, "execution");
  return { base, proposals: join(base, "proposals"), approvals: join(base, "approvals"), runs: join(base, "runs") };
}

export function parseCommand(command) {
  if (typeof command !== "string" || !command.trim()) throw new Error("command debe ser texto no vacío");
  if (/\r|\n|\0/.test(command)) throw new Error("command contiene controles no permitidos");
  const tokens = [];
  const pattern = /"((?:\\.|[^"\\])*)"|'([^']*)'|([^\s]+)/g;
  let match;
  let consumed = 0;
  while ((match = pattern.exec(command))) {
    if (command.slice(consumed, match.index).trim()) throw new Error("command contiene sintaxis no soportada");
    const token = match[1] !== undefined ? match[1].replace(/\\"/g, '"') : match[2] !== undefined ? match[2] : match[3];
    tokens.push(token);
    consumed = pattern.lastIndex;
  }
  if (command.slice(consumed).trim() || !tokens.length) throw new Error("command no se pudo tokenizar");
  return { executable: tokens[0], args: tokens.slice(1) };
}

async function resolveExecutable(executable, environment = process.env) {
  if (isAbsolute(executable)) return executable;
  if (executable.includes("/") || executable.includes("\\")) return resolve(executable);
  const pathValue = environment.PATH ?? environment.Path ?? environment.path ?? "";
  const extensions = process.platform === "win32"
    ? (environment.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";") : [""];
  for (const directory of pathValue.split(delimiter).filter(Boolean)) {
    for (const extension of extensions) {
      const candidatePath = join(directory, extname(executable) ? executable : `${executable}${extension.toLowerCase()}`);
      try { await access(candidatePath, constants.X_OK); return candidatePath; } catch {}
      if (process.platform === "win32") {
        const upper = join(directory, extname(executable) ? executable : `${executable}${extension.toUpperCase()}`);
        try { await access(upper, constants.F_OK); return upper; } catch {}
      }
    }
  }
  throw new Error(`ejecutable no resuelto: ${executable}`);
}

function isWindowsNpmShim(requested, executable) {
  return process.platform === "win32"
    && /^npm(?:\.cmd)?$/i.test(basename(requested))
    && /^npm\.cmd$/i.test(basename(executable));
}

async function executableBinding(requested, executable, environment) {
  if (!isWindowsNpmShim(requested, executable)) {
    const bytes = await readFile(executable).catch(() => null);
    return { executable, executable_sha256: bytes ? sha256(bytes) : null };
  }
  // Un .cmd requiere cmd.exe para interpretarse. Para npm no abrimos ese shell:
  // reproducimos únicamente el launcher conocido y ligamos sus dos ejecutables
  // reales a la aprobación. Cualquier otro .cmd conserva el comportamiento
  // anterior y nunca se interpreta implícitamente.
  const npmCli = join(dirname(executable), "node_modules", "npm", "bin", "npm-cli.js");
  const siblingNode = join(dirname(executable), "node.exe");
  let nodeExecutable;
  try { await access(siblingNode, constants.F_OK); nodeExecutable = siblingNode; }
  catch { nodeExecutable = await resolveExecutable("node", environment); }
  const [nodeBytes, npmCliBytes] = await Promise.all([readFile(nodeExecutable), readFile(npmCli)]);
  return {
    executable: nodeExecutable,
    executable_sha256: sha256(nodeBytes),
    npm_cli: { path: npmCli, sha256: sha256(npmCliBytes), shim: executable },
  };
}

async function projectNiloBinding(root, requested, environment) {
  // `nilo` es el único nombre de producto que puede resolverse desde el
  // checkout. Cualquier alias conserva la resolución normal por PATH.
  if (requested !== "nilo") return null;
  let manifest;
  try { manifest = await readJson(join(root, "package.json")); }
  catch { throw new Error("NILO-PROJECT-BIN-INVALID"); }
  const declared = manifest?.bin?.nilo;
  if (typeof declared !== "string" || !declared.trim()) throw new Error("NILO-PROJECT-BIN-INVALID");
  let relativeBin;
  try { relativeBin = safeRelativePath(declared.trim(), "package.json bin.nilo"); }
  catch { throw new Error("NILO-PROJECT-BIN-OUTSIDE-PROJECT"); }
  if (!relativeBin) throw new Error("NILO-PROJECT-BIN-INVALID");
  let path;
  try { path = await confinedPath(root, relativeBin); }
  catch { throw new Error("NILO-PROJECT-BIN-OUTSIDE-PROJECT"); }
  const info = await stat(path);
  if (!info.isFile()) throw new Error("NILO-PROJECT-BIN-INVALID");
  const node = await resolveExecutable("node", environment);
  const [nodeBytes, binBytes] = await Promise.all([readFile(node), readFile(path)]);
  return {
    executable: node,
    executable_sha256: sha256(nodeBytes),
    nilo_cli: { path, sha256: sha256(binBytes) },
  };
}

function sanitizedEnvironment(allowlist = []) {
  const allowed = new Set([...MINIMUM_ENVIRONMENT, ...allowlist]);
  const allowedFolded = new Set([...allowed].map((key) => process.platform === "win32" ? key.toLowerCase() : key));
  const environment = {};
  for (const [key, value] of Object.entries(process.env)) {
    const comparable = process.platform === "win32" ? key.toLowerCase() : key;
    if (allowedFolded.has(comparable) && value !== undefined) environment[key] = value;
  }
  environment.HARNESS_EXECUTION = "governed";
  return environment;
}

export async function operationFromCommand(root, id, command, options = {}) {
  const parsed = parseCommand(command);
  const environment = sanitizedEnvironment(options.environment_allowlist ?? []);
  const projectBinding = await projectNiloBinding(root, parsed.executable, environment);
  const resolvedExecutable = projectBinding?.executable ?? await resolveExecutable(parsed.executable, environment);
  const binding = projectBinding ?? await executableBinding(parsed.executable, resolvedExecutable, environment);
  const cwd = options.cwd ?? ".";
  if (typeof cwd !== "string" || !cwd.trim() || isAbsolute(cwd) || /\0/.test(cwd)) throw new Error("cwd debe ser relativa y no vacía");
  const networkPolicy = options.network_policy ?? "deny";
  if (!NETWORK_POLICIES.has(networkPolicy)) throw new Error(`network_policy inválida: ${networkPolicy}`);
  return {
    id,
    requested_executable: parsed.executable,
    ...binding,
    args: parsed.args,
    cwd,
    environment_allowlist: [...new Set(options.environment_allowlist ?? [])].sort(),
    environment_sha256: sha256(environment),
    execution_class: options.execution_class ?? "local",
    connector_id: options.connector_id ?? null,
    operation_id: options.operation_id ?? null,
    target: options.target ?? null,
    network_policy: networkPolicy,
    network_allowlist: [...new Set(options.network_allowlist ?? [])].sort(),
    shell: false,
  };
}

function releaseRepository(remoteUrl) {
  const normalized = remoteUrl.replace(/\/$/, "").replace(/\.git$/, "");
  const match = normalized.match(/(?:[:/])([^/:]+\/[^/:]+)$/);
  if (!match) throw new Error("RELEASE-REMOTE-REPOSITORY-INVALID");
  return match[1];
}

function optionValue(args, option) {
  const index = args.indexOf(option);
  return index >= 0 ? args[index + 1] : null;
}

function releaseBinding(root, operation, candidateBinding) {
  const executable = basename(operation.requested_executable ?? operation.executable).replace(/\.(?:exe|cmd|bat)$/i, "").toLowerCase();
  if (executable === "git" && operation.args[0] === "tag") {
    return { kind: "git-tag", tag: operation.args[2], commit_sha: operation.args[3] };
  }
  if (executable === "git" && operation.args[0] === "push") {
    const remote = operation.args[1];
    const refspec = operation.args[2] ?? "";
    const tag = /^refs\/tags\/(v[^:]+):refs\/tags\/\1$/.exec(refspec)?.[1] ?? null;
    return { kind: "git-push-tag", tag, commit_sha: candidateBinding.commit_sha, remote, remote_url: git(root, ["remote", "get-url", remote]) };
  }
  if (executable === "gh" && operation.args[0] === "release" && operation.args[1] === "create") {
    const remote = "origin";
    const remoteUrl = git(root, ["remote", "get-url", remote]);
    return { kind: "github-release", tag: operation.args[2], commit_sha: optionValue(operation.args, "--target"), remote,
      remote_url: remoteUrl, repository: releaseRepository(remoteUrl) };
  }
  return null;
}

/**
 * Superficie declarada de la unit: lo que dice que va a leer y a escribir.
 *
 * Una unit que no declara superficie no acota nada y se vincula al árbol
 * entero, como antes: acotar por omisión sería debilitar el gate justo donde
 * nadie declaró nada.
 */
export async function unitScopePaths(root, workItemId) {
  if (!workItemId) return null;
  const { item } = await getWorkItem(root, workItemId).catch(() => ({ item: null }));
  const paths = [...(item?.read_set ?? []), ...(item?.write_set ?? [])];
  return paths.length ? [...new Set(paths)] : null;
}

function dockerConfig(config) {
  const value = config?.execution?.runners?.docker;
  if (!value?.enabled) throw new Error("DOCKER-RUNNER-DISABLED");
  if (!IMMUTABLE_IMAGE.test(value.image ?? "")) throw new Error("DOCKER-IMAGE-MUST-BE-PINNED-BY-DIGEST");
  if (value.user === "0:0") throw new Error("DOCKER-RUNNER-REQUIRES-NONROOT-USER");
  for (const entry of value.scoped_images ?? []) {
    if (projectRelativePath(entry?.path) !== entry?.path) throw new Error(`DOCKER-SCOPED-IMAGE-PATH-INVALID: ${entry?.path}`);
    if (!IMMUTABLE_IMAGE.test(entry.image ?? "")) throw new Error(`DOCKER-IMAGE-MUST-BE-PINNED-BY-DIGEST: ${entry.path}`);
  }
  return value;
}

// La parte literal de una entrada del write_set: `rrhh-service/**` → `rrhh-service`.
function literalPrefix(entry) {
  const literal = [];
  for (const part of String(entry).replaceAll("\\", "/").split("/")) {
    if (/[*?[\]{}!]/.test(part)) break;
    if (part && part !== ".") literal.push(part);
  }
  return literal.join("/");
}

/**
 * La config del runner con la imagen que corresponde a la unit (#54): la del
 * ámbito más largo que contiene todo su write_set o, si ninguno, la del
 * proyecto. Sustituir `image` hace que la invocación, el inspect, el reclamo de
 * la copia efímera y el recibo usen la misma sin otra ruta de código.
 */
export function runnerConfigForUnit(config, writeSet) {
  const docker = config?.execution?.runners?.docker;
  const prefixes = (writeSet ?? []).map(literalPrefix);
  const within = (path, scope) => path === scope || path.startsWith(`${scope}/`);
  const scoped = prefixes.length ? (docker?.scoped_images ?? [])
    .filter((entry) => prefixes.every((path) => within(path, entry.path)))
    .sort((left, right) => right.path.length - left.path.length)[0] : null;
  if (!scoped) return config;
  return { ...config, execution: { ...config.execution, runners: { ...config.execution.runners,
    docker: { ...docker, image: scoped.image, image_scope: scoped.path } } } };
}

// Ruta relativa dentro del proyecto, sin . ni .., con / y sin barra final; o
// null si no lo es.
function projectRelativePath(entry) {
  const path = typeof entry === "string" ? entry.trim().replaceAll("\\", "/").replace(/\/+$/, "") : "";
  if (!path || isAbsolute(path) || /\0/.test(path) || path.split("/").some((part) => !part || part === "." || part === "..")) return null;
  return path;
}

function containerExecutable(operation) {
  const requested = operation.requested_executable ?? operation.executable;
  if (requested.includes("/") || requested.includes("\\") || isAbsolute(requested)) {
    throw new Error("DOCKER-RUNNER-REQUIRES-PORTABLE-EXECUTABLE");
  }
  return requested.replace(/\.(cmd|bat|exe|ps1)$/i, "");
}

// A diferencia de las rutas que Nilo guarda dentro de su proyecto, un mount
// adicional puede nombrar un hermano con ../.  Nunca aceptamos una absoluta ni
// una forma ambigua: la comprobación async de configure lo convierte además en
// un destino canónico antes de dejarlo persistido.
function extraMountPath(value) {
  if (typeof value !== "string" || !value.trim() || isAbsolute(value) || /\0/.test(value)) throw new Error("DOCKER-EXTRA-MOUNT-PATH-INVALID");
  const normalized = value.trim().replaceAll("\\", "/");
  if (normalized.split("/").some((part) => !part || part === ".")) throw new Error("DOCKER-EXTRA-MOUNT-PATH-INVALID");
  return normalized;
}

const insidePath = (path, base) => path === base || path.startsWith(`${base}${process.platform === "win32" ? "\\" : "/"}`);

/**
 * Un mount hermano (`../x`) va a `/external/N`. Uno dentro del proyecto va a su
 * propia ruta bajo `/workspace`, que es donde la herramienta lo busca: antes
 * también iba a `/external/N` y no tenía ningún efecto (#45). Su origen es el
 * del candidato que corre, no el del proyecto de gobierno: montar el directorio
 * del árbol principal sobre un worktree aislado sustituiría el candidato.
 */
function configuredExtraMounts(runner, root, workspace = root) {
  const seen = new Set();
  // Las copias efímeras (W4) no son mounts del host: las monta cada ejecución.
  // La posición fija el /external/N, así que se omiten después de numerar.
  return (runner.extra_mounts ?? []).map((entry, index) => {
    if (entry?.mode === "ephemeral") return null;
    const hostPath = extraMountPath(entry?.host_path);
    const governanceHost = resolve(root, hostPath);
    const key = process.platform === "win32" ? governanceHost.toLowerCase() : governanceHost;
    if (seen.has(key)) throw new Error("DOCKER-EXTRA-MOUNT-DUPLICATE");
    seen.add(key);
    if (entry.read_only !== true && entry.read_only !== false) throw new Error("DOCKER-EXTRA-MOUNT-MODE-INVALID");
    if (insidePath(governanceHost, root)) {
      const inner = relative(root, governanceHost).replaceAll("\\", "/");
      if (!inner) throw new Error("DOCKER-EXTRA-MOUNT-PATH-INVALID");
      return { host_path: hostPath, host: resolve(workspace, inner), read_only: entry.read_only, destination: `/workspace/${inner}`, inner: true };
    }
    return { host_path: hostPath, host: governanceHost, read_only: entry.read_only, destination: `/external/${index}` };
  }).filter(Boolean);
}

function operationContainerCwd(operation, workspace, mounts) {
  const cwd = operation.cwd ?? ".";
  const hostCwd = resolve(workspace, cwd);
  if (hostCwd === workspace || hostCwd.startsWith(`${workspace}${process.platform === "win32" ? "\\" : "/"}`)) {
    return hostCwd === workspace ? "/workspace" : `/workspace/${relative(workspace, hostCwd).replaceAll("\\", "/")}`;
  }
  for (const mount of mounts) {
    if (hostCwd === mount.host || hostCwd.startsWith(`${mount.host}${process.platform === "win32" ? "\\" : "/"}`)) {
      return hostCwd === mount.host ? mount.destination : `${mount.destination}/${relative(mount.host, hostCwd).replaceAll("\\", "/")}`;
    }
  }
  throw new Error("DOCKER-EXTRA-MOUNT-REQUIRED");
}

function externalMountAuthorization(config, root, cwd) {
  const workspace = resolve(root);
  const target = resolve(workspace, cwd);
  if (target === workspace || target.startsWith(`${workspace}${process.platform === "win32" ? "\\" : "/"}`)) return [];
  const mount = configuredExtraMounts(dockerConfig(config), workspace).find((entry) => target === entry.host || target.startsWith(`${entry.host}${process.platform === "win32" ? "\\" : "/"}`));
  if (!mount) throw new Error("DOCKER-EXTRA-MOUNT-REQUIRED");
  return [{ host_path: mount.host_path, read_only: mount.read_only }];
}

/**
 * Modelo de montaje del contenedor (5.18.0, K1).
 *
 * Cada ruta que ve el contenedor tiene una clase, y cada clase una sola
 * traducción a argumentos de `docker` con su garantía de escritura para
 * `runner.user`. Antes cada clase lo resolvía a su manera en un sitio distinto,
 * y cada una falló en producción por separado (#42, #45, #47, #48, #49, #53):
 *
 *   - `workspace`: el candidato, en sólo lectura. Nadie escribe.
 *   - `ephemeral`: una copia del candidato fuera del proyecto, escribible (W4).
 *     `prepareEphemeral` la abre a `a+rwX` antes de montarla (#47), y la limpieza
 *     reclama con el mismo uid lo que el contenedor creó (#53).
 *   - `excluded`: lo que la copia deja fuera (node_modules, .git, .Nilo),
 *     montado del original en sólo lectura encima de ella.
 *   - `external`: un montaje declarado en `extra_mounts`, con su modo. La
 *     escritura depende de los permisos del host: Nilo no los cambia.
 *   - `tmp`: /tmp en memoria, sin ejecución.
 *   - `scratch`: cachés de herramientas en un tmpfs (W3). El `mode=1777` va al
 *     final: si el punto de montaje existe, runc antepone el modo del directorio
 *     del host (0755, dueño root en el tmpfs) y un `runner.user` no-root fallaba
 *     con EACCES (#48). El último `mode=` gana.
 */

function mountArgs(mount, runner) {
  switch (mount.class) {
    case "workspace":
    case "excluded":
      return ["--mount", `type=bind,src=${mount.source},dst=${mount.destination},readonly`];
    case "ephemeral":
      return ["--mount", `type=bind,src=${mount.source},dst=${mount.destination}`];
    case "external":
      return ["--mount", `type=bind,src=${mount.source},dst=${mount.destination}${mount.read_only ? ",readonly" : ""}`];
    case "tmp":
      return ["--tmpfs", `${mount.destination}:rw,noexec,nosuid,size=${runner.tmpfs_mb}m`];
    case "scratch":
      return ["--tmpfs", `${mount.destination}:rw,nosuid,size=${runner.tmpfs_mb}m,mode=1777`];
    default:
      throw new Error(`DOCKER-MOUNT-CLASS-UNKNOWN: ${mount.class}`);
  }
}

/**
 * Las rutas del contenedor de una ejecución, en el orden en que se montan. Una
 * copia efímera se monta en su ruta y, encima, lo que se dejó fuera de ella; si
 * es la del proyecto entero (`.`), sustituye al workspace de sólo lectura.
 */
function containerMounts(workspace, { ephemeral = [], external = [], scratch = [] }) {
  const whole = ephemeral.find((entry) => entry.path === ".");
  const mounts = [whole ? { class: "ephemeral", source: whole.source, destination: "/workspace" }
    : { class: "workspace", source: workspace, destination: "/workspace" }];
  for (const entry of [...ephemeral].sort((left, right) => left.path.localeCompare(right.path))) {
    const destination = entry.path === "." ? "/workspace" : `/workspace/${entry.path}`;
    if (entry.path !== ".") mounts.push({ class: "ephemeral", source: entry.source, destination });
    for (const excluded of entry.excluded) {
      mounts.push({ class: "excluded", source: join(entry.original, excluded), destination: `${destination}/${excluded}` });
    }
  }
  for (const mount of external) {
    mounts.push({ class: "external", source: mount.host, destination: mount.destination, read_only: mount.read_only });
  }
  mounts.push({ class: "tmp", destination: "/tmp" });
  for (const path of scratch) mounts.push({ class: "scratch", destination: `/workspace/${path}` });
  return mounts;
}

// `workspaceRoot` is the candidate that Docker runs. `mountRoot` is the
// project that owns config.json, so persisted relative extra_mounts retain
// their meaning even when the candidate is an isolated worktree.
export function buildDockerInvocation(config, operation, workspaceRoot, mountRoot = workspaceRoot, { scratch = [], ephemeral = [] } = {}) {
  const runner = dockerConfig(config);
  const workspace = resolve(workspaceRoot);
  const mounts = configuredExtraMounts(runner, resolve(mountRoot), workspace);
  const containerCwd = operationContainerCwd(operation, workspace, mounts);
  const service = operation.test_service;
  const serviceArgs = service ? ["--env", `PGHOST=${service.host}`, "--env", `PGPORT=${service.port}`, "--env", `PGUSER=${service.credentials.PGUSER}`, "--env", `PGPASSWORD=${service.credentials.PGPASSWORD}`, "--env", `PGDATABASE=${service.credentials.PGDATABASE}`] : [];
  const container = containerMounts(workspace, { ephemeral, external: mounts, scratch });
  const binds = container.filter((mount) => !["tmp", "scratch"].includes(mount.class));
  const tmpfs = container.filter((mount) => ["tmp", "scratch"].includes(mount.class));
  const args = ["run", "--rm", "--network", service ? service.network : "none", "--read-only", "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges", "--pids-limit", String(runner.pids),
    "--memory", `${runner.memory_mb}m`, "--cpus", String(runner.cpus), "--user", runner.user,
    ...binds.flatMap((mount) => mountArgs(mount, runner)), ...serviceArgs,
    ...tmpfs.flatMap((mount) => mountArgs(mount, runner)),
    "--workdir", containerCwd,
    // El executable declarado va como entrypoint: con él tras la imagen, el
    // ENTRYPOINT de ésta lo interpretaba (`node:*` convertía `bun run test` en
    // `node bun run test`, #44) y un executable ausente se disfrazaba de fallo
    // del candidato. Así Docker ejecuta exactamente lo declarado o dice que no existe.
    "--entrypoint", containerExecutable(operation),
    runner.image, ...operation.args];
  return { executable: runner.executable, args, cwd: workspace, shell: false, image: runner.image, mounts: container,
    limits: { cpus: runner.cpus, memory_mb: runner.memory_mb, pids: runner.pids, tmpfs_mb: runner.tmpfs_mb } };
}

function invokeDocker(executable, args, options = {}) {
  return new Promise((resolvePromise) => {
    const startedAt = new Date().toISOString();
    const child = spawn(executable, args, { cwd: options.cwd, shell: false, windowsHide: true,
      env: sanitizedEnvironment(options.environment ?? []) });
    let stdout = ""; let stderr = "";
    child.stdout?.on("data", (chunk) => { stdout = `${stdout}${chunk}`.slice(-65_536); });
    child.stderr?.on("data", (chunk) => { stderr = `${stderr}${chunk}`.slice(-65_536); });
    child.on("error", (error) => resolvePromise({ exit_code: -1, stdout, stderr: error.message, started_at: startedAt, finished_at: new Date().toISOString() }));
    child.on("close", (code) => resolvePromise({ exit_code: code ?? -1, stdout, stderr, started_at: startedAt, finished_at: new Date().toISOString() }));
  });
}

/**
 * Raíz de las copias efímeras escribibles (W4). Un bind read-write bajo
 * /workspace sólo mantiene el confinamiento si su origen es una copia que Nilo
 * crea aquí y descarta al terminar: el proyecto del host nunca es escribible.
 */
export const EPHEMERAL_PREFIX = "nilo-ephemeral-";

export function isEphemeralSource(source) {
  if (!source) return false;
  const path = relative(resolve(tmpdir()), resolve(source));
  if (!path || path.startsWith("..") || isAbsolute(path)) return false;
  return path.split(/[\\/]/)[0].startsWith(EPHEMERAL_PREFIX);
}

function mountSpec(value) {
  const spec = {};
  for (const part of String(value).split(",")) {
    const index = part.indexOf("=");
    if (index === -1) spec[part] = true; else spec[part.slice(0, index)] = part.slice(index + 1);
  }
  return spec;
}

const mountsOf = (args) => args.flatMap((flag, index) => flag === "--mount" ? [mountSpec(args[index + 1])] : []);
const underWorkspace = (destination) => destination === "/workspace" || String(destination ?? "").startsWith("/workspace/");

// Flags que meterían credenciales del host dentro del contenedor.
const CREDENTIAL_FLAGS = new Set(["--env", "-e", "--env-file"]);

/**
 * Capacidades de aislamiento **leídas de la invocación real**, no declaradas.
 *
 * `authorizeOperation` concede el carril `unit-local-isolated` a un runner que
 * declare `enforces_network`, `isolates_credentials` y `confines_workspace`. El
 * runner docker sólo declaraba la primera desde que ese gate entró en 2.1.0, así
 * que `quality:run --execution-runner docker` caía a `verifyAuthorityGrant` y
 * moría con `EXTERNAL-AUTHORITY-REQUIRED`; la CLI no expone `--grant`, de modo
 * que no había vía soportada de ejecutarlo.
 *
 * Declararlas a mano habría sido una aserción de confianza sin respaldo, que es
 * la clase de agujero que cerró el gate de cobertura. Aquí se calculan
 * escaneando el vector de argumentos que produce `buildDockerInvocation`: si
 * alguien añade un `--env`, quita `--network none` o deja de montar el
 * workspace en sólo lectura, la capacidad correspondiente pasa a `false` sola y
 * el runner vuelve a exigir autoridad externa.
 */
export function dockerInvocationCapabilities({ args, image }) {
  // Sólo las flags de docker, nunca los argumentos del comando del contenedor:
  // el `-e` de `node -e "..."` no es el `--env` de docker, y confundirlos hacía
  // que una corrida legítima fallara cerrada.
  const boundary = args.indexOf(image);
  if (boundary === -1) throw new Error("DOCKER-INVOCATION-IMAGE-NOT-FOUND");
  const flags = args.slice(0, boundary);
  const valueAfter = (flag) => { const index = flags.indexOf(flag); return index === -1 ? null : flags[index + 1] ?? null; };
  // Todos los mounts, no sólo el primero (#42): un segundo bind read-write que
  // aterrice en /workspace abre el proyecto del host aunque el primero sea readonly.
  const mounts = mountsOf(flags);
  const workspaceMount = mounts.find((mount) => mount.dst === "/workspace");
  const writableIntoWorkspace = mounts.some((mount) => underWorkspace(mount.dst) && !mount.readonly
    && !(mount.type === "bind" && isEphemeralSource(mount.src)));
  const workdir = valueAfter("--workdir") ?? "";
  const network = valueAfter("--network");
  const networkNone = network === "none";
  const testServiceNetwork = /^nilo-test-[a-z0-9-]+$/.test(network ?? "");
  return {
    enforces_network: networkNone || testServiceNetwork,
    // Sin --env/--env-file no entra ninguna credencial, y sin red no puede ir a
    // buscarla a un metadata service.
    isolates_credentials: (networkNone && !flags.some((flag) => CREDENTIAL_FLAGS.has(flag)))
      || (testServiceNetwork && flags.filter((flag) => CREDENTIAL_FLAGS.has(flag)).every((flag) => flag === "--env")),
    confines_workspace: flags.includes("--read-only") && workspaceMount?.type === "bind"
      && (workspaceMount.readonly === true || isEphemeralSource(workspaceMount.src)) && !writableIntoWorkspace
      && underWorkspace(workdir),
  };
}

/** Cachés que las herramientas de Node escriben bajo node_modules (Vite, Vitest, babel, etc.). */
const DEFAULT_TOOL_CACHES = Object.freeze([".vite-temp", ".vite", ".vitest", ".cache"]);

const isDirectory = async (path) => (await stat(path).catch(() => null))?.isDirectory() === true;

function insideRelative(workspace, target) {
  const path = relative(workspace, target).replaceAll("\\", "/");
  return path && !path.startsWith("..") && !isAbsolute(path) ? path : null;
}

/**
 * Qué rutas del candidato reciben un tmpfs escribible en esta ejecución (W3).
 *
 * Las declaradas en `scratch_paths` más, sin declararlas, las cachés conocidas
 * bajo cada node_modules de la raíz, del cwd y del `--prefix` de la operación:
 * Vite ≥ 5.1 escribe su config empaquetada en node_modules/.vite-temp y moría
 * con EROFS (#45). El punto de montaje tiene que existir dentro del bind de
 * sólo lectura; Nilo sólo lo crea, vacío, si Git ignora la ruta. Si no, la omite
 * y el recibo dice por qué.
 */
async function prepareScratch(workspaceRoot, runner, operation) {
  const workspace = resolve(workspaceRoot);
  if (!(await isDirectory(workspace))) return { paths: [], skipped: [] };
  const cwd = resolve(workspace, operation.cwd ?? ".");
  const bases = new Set(["."]);
  const cwdPath = insideRelative(workspace, cwd);
  if (cwdPath) bases.add(cwdPath);
  const prefix = optionValue(operation.args ?? [], "--prefix");
  const prefixPath = prefix ? insideRelative(workspace, resolve(cwd, prefix)) : null;
  if (prefixPath) bases.add(prefixPath);
  const candidates = new Set(normalizeScratchPaths(runner.scratch_paths ?? []));
  for (const base of bases) {
    const modules = base === "." ? "node_modules" : `${base}/node_modules`;
    if (await isDirectory(join(workspace, modules))) for (const cache of DEFAULT_TOOL_CACHES) candidates.add(`${modules}/${cache}`);
  }
  const paths = [];
  const skipped = [];
  for (const path of [...candidates].sort()) {
    if (paths.some((parent) => path.startsWith(`${parent}/`))) continue;
    const host = join(workspace, path);
    if (await isDirectory(host)) { paths.push(path); continue; }
    if (await exists(host)) { skipped.push({ path, reason: "existe y no es un directorio" }); continue; }
    if (!(await isDirectory(dirname(host)))) { skipped.push({ path, reason: "su directorio padre no existe" }); continue; }
    if (git(workspace, ["check-ignore", "-q", "--", path], { optional: true }) === null) {
      skipped.push({ path, reason: "Git no la ignora y Nilo no crea directorios del proyecto" });
      continue;
    }
    await mkdir(host);
    paths.push(path);
  }
  return { paths, skipped };
}

// Lo que nunca se copia: se monta encima, en sólo lectura, desde el original.
const EPHEMERAL_EXCLUDED_AT_ROOT = new Set([".git", ".Nilo"]);

/**
 * Abre la copia efímera a cualquier usuario (`a+rwX`). El contenedor corre como
 * `runner.user` (por defecto 65534), que no es el dueño de lo que `cp` copió:
 * caía en la clase *other*, sin escritura, y Vite fallaba con EACCES en vez de
 * EROFS (#47). `chown` a ese uid exigiría root en el host. La copia cuelga de un
 * `mkdtemp` con modo 0700, así que ningún otro usuario del host llega a ella.
 * Los enlaces no se siguen: un chmod a través de uno cambiaría un fichero de
 * fuera de la copia.
 */
async function openToContainerUser(path) {
  const info = await lstat(path);
  if (info.isDirectory()) {
    await chmod(path, (info.mode & 0o7777) | 0o777);
    for (const name of await readdir(path)) await openToContainerUser(join(path, name));
  } else if (info.isFile()) {
    await chmod(path, (info.mode & 0o7777) | 0o666 | (info.mode & 0o100 ? 0o111 : 0));
  }
}

/**
 * Copias escribibles de directorios del candidato (W4), para herramientas que
 * escriben junto a su configuración: Vite 4 deja `vite.config.js.timestamp-*`
 * al lado de la config y moría con EROFS (#42). La copia vive fuera del
 * proyecto, bajo \`os.tmpdir()/nilo-ephemeral-*\`, sin node_modules, .git ni
 * .Nilo (que se montan del original en sólo lectura), y se borra al terminar:
 * lo que escriba el contenedor nunca llega al host.
 */
async function prepareEphemeral(workspaceRoot, runner, remove = rm) {
  const declared = (runner.extra_mounts ?? []).filter((entry) => entry?.mode === "ephemeral");
  if (!declared.length) return { entries: [], cleanup: async () => {} };
  const workspace = resolve(workspaceRoot);
  // Una copia del proyecto entero ya contiene cualquier subdirectorio.
  const paths = declared.some((entry) => entry.host_path === ".") ? ["."]
    : [...new Set(declared.map((entry) => extraMountPath(entry.host_path)))].sort();
  const base = await mkdtemp(join(tmpdir(), EPHEMERAL_PREFIX));
  const cleanup = () => remove(base, { recursive: true, force: true });
  try {
    const entries = [];
    for (const [index, path] of paths.entries()) {
      const original = path === "." ? workspace : resolve(workspace, path);
      if (!insidePath(original, workspace) || !(await isDirectory(original))) {
        throw new Error(`DOCKER-EPHEMERAL-NOT-FOUND: ${path} no es un directorio de este candidato`);
      }
      const source = join(base, String(index));
      const excluded = [];
      await cp(original, source, { recursive: true, verbatimSymlinks: true, filter: (from) => {
        const inner = relative(original, from).replaceAll("\\", "/");
        if (!inner) return true;
        const name = basename(from);
        if (name === "node_modules" || (!inner.includes("/") && EPHEMERAL_EXCLUDED_AT_ROOT.has(name))) {
          excluded.push(inner);
          return false;
        }
        return true;
      } });
      // Los puntos de montaje de lo excluido, para montarlo del original encima.
      for (const inner of excluded) {
        const target = join(source, inner);
        if ((await stat(join(original, inner))).isDirectory()) await mkdir(target, { recursive: true });
        else { await mkdir(dirname(target), { recursive: true }); await writeFile(target, ""); }
      }
      await openToContainerUser(source);
      entries.push({ path, original, source, excluded: excluded.sort() });
    }
    return { base, entries, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

/**
 * La imagen pineada no está en el host, casi siempre por una limpieza de Docker
 * (#51). Se recupera la imagen y se repite el comando: firmar sin runner
 * renunciaría al aislamiento por un problema que se arregla.
 */
function pinnedImageUnavailable(image, scope) {
  // La imagen de un ámbito (#54) se recupera nombrando ese ámbito.
  const path = scope ? ` --path ${scope}` : "";
  const recovery = image.includes("@")
    ? "El propietario la vuelve a descargar, la misma referencia y sin tocar la configuración, con "
      + `\`nilo quality:runner:repair${path} --apply\`; después repite este comando.`
    : "Es el image id de un build local: el propietario la reconstruye y la registra con "
      + `\`nilo quality:runner:configure --image NOMBRE:TAG${path} --apply\`; después repite este comando.`;
  return new Error(`DOCKER-LOCAL-PINNED-IMAGE-UNAVAILABLE: la imagen ${image} del runner${scope ? ` para ${scope}` : ""} no está en este host `
    + `(p. ej. tras un \`docker image prune\`). No es un fallo del candidato. ${recovery}`);
}

// Invocación representativa para leer las capacidades antes de tener operación.
const CAPABILITY_PROBE = Object.freeze({ executable: "node", requested_executable: "node", args: [], cwd: ".", network_policy: "deny" });

// Se abren los hijos de la copia, nunca su raíz: la raíz es del usuario del
// host y `runner.user` no puede cambiarla. `chmod -R` de busybox (imágenes
// alpine) abandona el recorrido al fallar en ella, y lo que creó el contenedor
// seguía sin poder borrarse (K2, 5.18.0). Los enlaces no se tocan: un chmod a
// través de uno cambiaría su destino.
const RECLAIM_SCRIPT = "find /nilo-ephemeral -mindepth 1 ! -type l -exec chmod a+rwX {} + 2>/dev/null; exit 0";

export function createDockerQualityRunner(config, { invoke = invokeDocker, buildInvocation = buildDockerInvocation, remove = rm } = {}) {
  const runner = dockerConfig(config);
  const capabilities = dockerInvocationCapabilities(buildInvocation(config, CAPABILITY_PROBE, "."));
  return {
    name: "docker", ...capabilities,
    async run(operation, workspaceRoot, mountRoot = workspaceRoot) {
      if (operation.network_policy === "unrestricted") throw new Error("DOCKER-RUNNER-ONLY-SUPPORTS-RESTRICTED-NETWORK");
      const scratch = await prepareScratch(workspaceRoot, runner, operation);
      const ephemeral = await prepareEphemeral(workspaceRoot, runner, remove);
      let result;
      try {
        result = await runPrepared(operation, workspaceRoot, mountRoot, scratch, ephemeral.entries);
      } catch (error) {
        await discardEphemeral(ephemeral);
        throw error;
      }
      // La copia vive fuera del proyecto, bajo un mkdtemp 0700: si no se pudo
      // borrar es espacio en disco, no motivo para perder la ronda (#53).
      const leftover = await discardEphemeral(ephemeral);
      return leftover ? { ...result, enforcement: { ...result.enforcement, ephemeral_cleanup: leftover } } : result;
    },
  };

  function reclaimArgs(source) {
    return ["run", "--rm", "--network", "none", "--read-only", "--cap-drop", "ALL",
      "--security-opt", "no-new-privileges", "--user", runner.user, "--entrypoint", "sh",
      ...mountArgs({ class: "ephemeral", source, destination: "/nilo-ephemeral" }, runner), runner.image,
      "-c", RECLAIM_SCRIPT];
  }

  /**
   * Lo que el contenedor crea en la copia sale con `runner.user` y su umask
   * (755): el host, que no es ese uid ni root, no puede hacer unlink dentro y
   * moría con EACCES (#53). Un contenedor igual de confinado que la ejecución,
   * con ese uid y sólo la copia montada, le devuelve `a+rwX`; el borrado sigue
   * siendo del host. Nunca lanza: devuelve lo que quedó, o null.
   */
  async function discardEphemeral(ephemeral) {
    try {
      await ephemeral.cleanup();
      return null;
    } catch (error) {
      if (!["EACCES", "EPERM"].includes(error?.code)) return leftBehind(ephemeral, error);
    }
    try {
      for (const entry of ephemeral.entries) await invoke(runner.executable, reclaimArgs(entry.source), { cwd: tmpdir(), shell: false });
      await ephemeral.cleanup();
      return null;
    } catch (error) {
      return leftBehind(ephemeral, error);
    }
  }

  function leftBehind(ephemeral, error) {
    const quote = (arg) => /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`;
    const commands = ephemeral.entries.map((entry) => [runner.executable, ...reclaimArgs(entry.source)].map(quote).join(" "));
    return { status: "LEFT_BEHIND", path: ephemeral.base, error: error?.message ?? String(error),
      remedy: `La copia efímera no se pudo borrar; está fuera del proyecto y no afecta a esta ronda. Para quitarla: `
        + `${[...commands, `rm -rf ${quote(ephemeral.base)}`].join(" && ")}` };
  }

  async function runPrepared(operation, workspaceRoot, mountRoot, scratch, ephemeral) {
    const invocation = buildInvocation(config, operation, workspaceRoot, mountRoot, { scratch: scratch.paths, ephemeral });
    // La invocación real puede diferir de la sonda; una capacidad declarada
    // que esta corrida no cumple falla cerrado en vez de firmar un recibo.
    const observed = dockerInvocationCapabilities(invocation);
    const regressed = Object.keys(capabilities).filter((name) => capabilities[name] && !observed[name]);
    if (regressed.length) throw new Error(`DOCKER-RUNNER-CAPABILITY-REGRESSION: ${regressed.sort().join(", ")}`);
    const inspected = await invoke(runner.executable, ["image", "inspect", "--format", "{{.Id}}", runner.image], { cwd: workspaceRoot, shell: false });
    const imageId = inspected.stdout.trim();
    if (inspected.exit_code !== 0 || !/^sha256:[a-f0-9]{64}$/i.test(imageId)) throw pinnedImageUnavailable(runner.image, runner.image_scope);
    // Defensa en profundidad: con el workspace confinado el host no cambia, y
    // si cambió (un mount mal declarado, alguien editando mientras corría) la
    // evidencia ya no habla de este candidato.
    let before = null;
    try { before = gitBinding(workspaceRoot); } catch { before = null; }
    const result = await invoke(invocation.executable, invocation.args, { cwd: invocation.cwd, shell: false });
    if (before && !bindingMatches(workspaceRoot, before)) {
      throw new Error(`DOCKER-RUN-MUTATED-CANDIDATE: el candidato cambió durante la ejecución en Docker (${bindingDrift(workspaceRoot, before)}); `
        + "la evidencia no se firma. Repite la ejecución sin tocar el árbol de trabajo mientras corre.");
    }
    // Lo que se montó y con qué clase lo dice el modelo de la invocación, no una relectura de sus argumentos.
    const inWorkspace = (className) => invocation.mounts.filter((mount) => mount.class === className && underWorkspace(mount.destination))
      .map((mount) => mount.destination);
    return { ...result, enforcement: { runner: "docker", verified_local_image: true, image: runner.image,
      image_scope: runner.image_scope ?? null, image_id: imageId, capabilities: observed, network: "none", shell: false, entrypoint_overridden: true, rootfs_read_only: true,
      // Lo que esta invocación hizo, no un valor fijo.
      workspace_read_only: invocation.mounts.find((mount) => mount.destination === "/workspace")?.class === "workspace",
      scratch_paths: inWorkspace("scratch"), scratch_skipped: scratch.skipped,
      ephemeral_paths: inWorkspace("ephemeral"),
      cap_drop_all: true, no_new_privileges: true, user: runner.user, cwd: invocation.args[invocation.args.indexOf("--workdir") + 1],
      limits: invocation.limits, invocation_sha256: sha256({ executable: invocation.executable, args: invocation.args }) } };
  }
}

/**
 * Qué runner ejecuta las operaciones de una unit.
 *
 * Un runner explícito (incluido `null`) manda. Si no, el runner Docker
 * habilitado, salvo que el propietario haya firmado para este candidato que
 * corra fuera de él (`owner:sign --without-runner`). Antes, con Docker
 * habilitado, una firma válida era inalcanzable: el carril aislado se concedía
 * antes de mirarla aunque el runner fallara por una causa ajena a la
 * seguridad (#42). Un nombre de runner pedido explícitamente también manda.
 */
export async function selectExecutionRunner(project, { workItemId, owner, runner, runnerName, runnerOptions } = {}) {
  if (runner !== undefined) return runner;
  if (!runnerName && workItemId) {
    const signed = await currentOwnerGrant(project, workItemId, owner).catch(() => null);
    if (signed?.envelope?.grant?.runner === "local") return null;
  }
  return configuredQualityRunner(project, runnerName ?? undefined, { ...runnerOptions, workItemId });
}

// Con `workItemId`, el runner usa la imagen del ámbito de esa unit (#54).
export async function configuredQualityRunner(project, name, { workItemId, ...options } = {}) {
  const read = await readHarnessConfig(project);
  const config = workItemId && read?.execution?.runners?.docker?.scoped_images?.length
    ? runnerConfigForUnit(read, (await getWorkItem(project, workItemId).catch(() => ({ item: null }))).item?.write_set)
    : read;
  // Un proyecto que ya habilitó un runner Docker con imagen inmutable no debe
  // depender de que cada agente recuerde una flag opcional. La selección sigue
  // siendo opt-in: si Docker no está habilitado, no se intenta ejecutar nada
  // localmente y el flujo conserva el requisito de autoridad externa.
  if (!name) {
    if (!config?.execution?.runners?.docker?.enabled) return null;
    return createDockerQualityRunner(config, options);
  }
  if (name !== "docker") throw new Error(`execution runner desconocido: ${name}`);
  return createDockerQualityRunner(config, options);
}

/**
 * Resuelve una referencia mutable a la forma inmutable que el gate exige.
 *
 * Calcular el digest a mano era el paso más hostil de configurar el aislamiento,
 * y para una imagen construida localmente ni siquiera existe un `REPO@sha256:`:
 * sólo tiene image id. Nilo lee ambos de Docker y fija el más específico que
 * exista. El invariante se conserva porque quien escribe la referencia inmutable
 * es Nilo, no el usuario: una etiqueta nunca llega a `config.json`.
 */
async function resolveImmutableImage(image, invoke) {
  if (!image?.trim()) throw new Error("quality:runner:configure requiere --image");
  const inspected = await invoke("docker", ["image", "inspect", "--format", "{{.Id}}|{{join .RepoDigests \",\"}}", image], {});
  if (inspected.exit_code !== 0) {
    if (/ENOENT|not recognized|no such file/i.test(inspected.stderr ?? "")) {
      throw new Error("DOCKER-RUNNER-UNAVAILABLE: no se pudo ejecutar `docker`. El aislamiento verificable exige Docker "
        + "instalado y corriendo en esta máquina.");
    }
    throw new Error(`DOCKER-IMAGE-NOT-FOUND: Docker no conoce la imagen ${image} en esta máquina. `
      + "Constrúyela (`docker build -t NOMBRE:TAG .`) o descárgala (`docker pull ...`) antes de registrarla.");
  }
  const [imageId = "", digests = ""] = inspected.stdout.trim().split("|");
  if (!/^sha256:[a-f0-9]{64}$/i.test(imageId)) throw new Error(`DOCKER-IMAGE-NOT-FOUND: respuesta inesperada de Docker para ${image}`);
  const repoDigests = digests.split(",").map((entry) => entry.trim()).filter(Boolean);
  // Un repo digest identifica el manifest publicado y viaja entre máquinas; el
  // image id sólo vale aquí, que es exactamente el caso del build local.
  const pinned = IMMUTABLE_IMAGE.test(image) ? image : repoDigests.find((entry) => IMMUTABLE_IMAGE.test(entry)) ?? imageId;
  return { pinned, image_id: imageId, repo_digests: repoDigests, requested: image,
    portable: pinned !== imageId };
}

/**
 * Una copia efímera (W4) es de un directorio del propio proyecto, o de todo él
 * con `.`. Se guarda relativa al proyecto porque se copia del candidato que
 * corre, que puede ser un worktree aislado y no el árbol principal.
 */
async function normalizeEphemeral(project, value, canonical) {
  const requested = value === "." ? project : resolve(project, extraMountPath(value));
  let target;
  try { target = await realpath(requested); } catch { throw new Error(`DOCKER-EXTRA-MOUNT-NOT-FOUND: ${value}`); }
  if (!insidePath(target, project)) {
    throw new Error(`DOCKER-EPHEMERAL-OUTSIDE-PROJECT: ${value} está fuera del proyecto; una copia efímera sólo se hace de un directorio del candidato`);
  }
  if (!(await isDirectory(target))) throw new Error(`DOCKER-EXTRA-MOUNT-NOT-DIRECTORY: ${value}`);
  const key = process.platform === "win32" ? target.toLowerCase() : target;
  if (canonical.has(key)) throw new Error("DOCKER-EXTRA-MOUNT-DUPLICATE");
  canonical.add(key);
  return { host_path: relative(project, target).replaceAll("\\", "/") || ".", read_only: false, mode: "ephemeral" };
}

async function normalizeExtraMounts(root, entries = []) {
  if (!Array.isArray(entries)) throw new Error("DOCKER-EXTRA-MOUNTS-INVALID");
  const normalized = [];
  const canonical = new Set();
  const project = await realpath(root);
  for (const entry of entries) {
    if (entry?.mode === "ephemeral") {
      normalized.push(await normalizeEphemeral(project, entry.host_path, canonical));
      continue;
    }
    const host_path = extraMountPath(entry?.host_path);
    const requested = resolve(root, host_path);
    let target;
    try { target = await realpath(requested); } catch { throw new Error(`DOCKER-EXTRA-MOUNT-NOT-FOUND: ${host_path}`); }
    // Un mount read-write dentro del proyecto dejaría que una prueba reescriba el
    // candidato, o su .git, que después corre sin aislamiento. La escritura que
    // una herramienta necesita se da sin tocar el host.
    if (insidePath(target, project) && entry.read_only === false) {
      throw new Error(`DOCKER-EXTRA-MOUNT-INSIDE-WORKSPACE-WRITABLE: ${host_path} está dentro del proyecto y un mount read-write `
        + "abriría el candidato del host al contenedor. Para cachés de herramientas usa --scratch RUTA (tmpfs vacío y descartable); "
        + "si la herramienta escribe junto a su configuración, usa --extra-mount RUTA:ephemeral (copia escribible que se descarta).");
    }
    if (target === project) throw new Error("DOCKER-EXTRA-MOUNT-PATH-INVALID: el proyecto ya es /workspace");
    const key = process.platform === "win32" ? target.toLowerCase() : target;
    if (canonical.has(key)) throw new Error("DOCKER-EXTRA-MOUNT-DUPLICATE");
    canonical.add(key);
    const info = await stat(target);
    if (!info.isDirectory()) throw new Error(`DOCKER-EXTRA-MOUNT-NOT-DIRECTORY: ${host_path}`);
    if (entry.read_only !== true && entry.read_only !== false) throw new Error("DOCKER-EXTRA-MOUNT-MODE-INVALID");
    normalized.push({ host_path, read_only: entry.read_only });
  }
  return normalized;
}

/**
 * ¿Trae la imagen los executables que las units activas declaran? (#44)
 *
 * Una imagen `node:*` sin `bun` para una unit con `bun run test` sólo se
 * descubría al auditar, gastando rondas. Aquí se pregunta a la imagen con el
 * mismo aislamiento que la ejecución real, y el nombre va como argumento de
 * `sh`, nunca interpolado en el script. Sin `sh` en la imagen no se puede
 * saber: `resolved: null`, y se dice.
 */
async function imageExecutables(root, docker, invoke) {
  // Cada unit se pregunta a la imagen que va a usar: la de su ámbito o la del
  // proyecto (#54). La clave une imagen y executable sin ambigüedad.
  const units = new Map();
  for (const item of await listWorkItems(root)) {
    if (item.status === "DONE") continue;
    const command = item.code_unit?.acceptance?.test_command;
    if (!command) continue;
    let executable;
    try { executable = containerExecutable({ requested_executable: parseCommand(command).executable }); } catch { continue; }
    const { image } = runnerConfigForUnit({ execution: { runners: { docker } } }, item.write_set).execution.runners.docker;
    const key = `${image}\0${executable}`;
    units.set(key, { executable, image, units: [...(units.get(key)?.units ?? []), item.id] });
  }
  const results = [];
  for (const entry of [...units.values()].sort((left, right) => left.executable.localeCompare(right.executable) || left.image.localeCompare(right.image))) {
    const probe = await invoke(docker.executable ?? "docker", ["run", "--rm", "--network", "none", "--read-only", "--cap-drop", "ALL",
      "--security-opt", "no-new-privileges", "--user", docker.user, "--entrypoint", "sh", entry.image,
      "-c", "command -v \"$1\"", "sh", entry.executable], {});
    // `command -v` sale con 1 si no lo encuentra; cualquier otra cosa (sin sh,
    // un error de Docker) deja la pregunta sin respuesta.
    results.push({ ...entry, resolved: probe.exit_code === 0 ? true : probe.exit_code === 1 ? false : null });
  }
  return results;
}

function executableWarnings(executables) {
  return executables.filter((entry) => entry.resolved !== true).map((entry) => entry.resolved === false
    ? `DOCKER-IMAGE-EXECUTABLE-MISSING: la imagen ${entry.image} no trae ${entry.executable}, que declaran ${entry.units.join(", ")}; `
      + "su aceptación fallará en el runner. Registra una imagen que lo incluya (con --path RUTA si es sólo para un directorio)."
    : `DOCKER-IMAGE-EXECUTABLE-UNVERIFIED: no se pudo comprobar ${entry.executable} (${entry.units.join(", ")}) en la imagen ${entry.image}; `
      + "sin sh en ella no hay forma de preguntarlo.");
}

/**
 * Rutas del proyecto que el contenedor puede escribir en un tmpfs vacío (W3).
 * Son relativas, sin `..` y nunca el proyecto entero: un tmpfs en /workspace
 * ocultaría el candidato. No se exige que existan: el punto de montaje se crea
 * al ejecutar, y sólo si Git lo ignora.
 */
function normalizeScratchPaths(entries = []) {
  if (!Array.isArray(entries)) throw new Error("DOCKER-SCRATCH-PATHS-INVALID");
  const normalized = new Set();
  for (const entry of entries) {
    const path = projectRelativePath(entry);
    if (!path) throw new Error(`DOCKER-SCRATCH-PATH-INVALID: ${entry} debe ser una ruta relativa dentro del proyecto, sin . ni ..`);
    normalized.add(path);
  }
  return [...normalized].sort();
}

/**
 * Imágenes por ámbito (#54): un proyecto con units en dos toolchains (Node en
 * un directorio, Python en otro) sólo podía aislar uno. Cada `--path` apunta a
 * la imagen ya pineada; reemplaza la de esa ruta y conserva las demás.
 */
function mergeScopedImages(current = [], paths = [], image) {
  const merged = new Map((current ?? []).map((entry) => [entry.path, entry]));
  for (const entry of paths) {
    const path = projectRelativePath(entry);
    if (!path) throw new Error(`DOCKER-SCOPED-IMAGE-PATH-INVALID: ${entry} debe ser una ruta relativa dentro del proyecto, sin . ni ..`);
    merged.set(path, { path, image });
  }
  return [...merged.values()].sort((left, right) => left.path.localeCompare(right.path));
}

// Declarar un mount o un scratch no borra los que ya había: las recomendaciones
// de Nilo añaden uno, y reemplazar la lista entera desmontaba repos hermanos.
function mergeExtraMounts(current = [], requested = []) {
  const merged = new Map((current ?? []).map((entry) => [entry.host_path, entry]));
  for (const entry of requested ?? []) merged.set(entry.host_path, entry);
  return [...merged.values()];
}

export async function configureDockerQualityRunner({ project = ".", image, paths = [], extraMounts, scratchPaths, apply = false, invoke = invokeDocker } = {}) {
  const root = await resolveProject(project);
  const config = await readHarnessConfig(root);
  const current = config?.execution?.runners?.docker ?? {};
  // Sin imagen de proyecto, las units fuera de todo ámbito se quedarían sin runner.
  if (paths?.length && !(current.enabled && IMMUTABLE_IMAGE.test(current.image ?? ""))) {
    throw new Error("DOCKER-RUNNER-DEFAULT-IMAGE-REQUIRED: registra primero la imagen del proyecto con "
      + "`nilo quality:runner:configure --image NOMBRE:TAG --apply`; --path añade la de un ámbito a esa.");
  }
  // Antes esto sólo escribía una referencia: aceptaba una imagen inexistente y el
  // primer chequeo real ocurría al auditar, con el trabajo ya hecho.
  const resolved = await resolveImmutableImage(image, invoke);
  const mounts = await normalizeExtraMounts(root, mergeExtraMounts(current.extra_mounts, extraMounts));
  const scratch = normalizeScratchPaths([...(current.scratch_paths ?? []), ...(scratchPaths ?? [])]);
  const scoped = paths?.length ? mergeScopedImages(current.scoped_images, paths, resolved.pinned) : current.scoped_images;
  const docker = {
    ...current,
    enabled: true,
    image: paths?.length ? current.image : resolved.pinned,
    ...(scoped?.length ? { scoped_images: scoped } : {}),
    user: "65534:65534",
    workspace_read_only: true,
    rootfs_read_only: true,
    no_new_privileges: true,
    cap_drop_all: true,
    extra_mounts: mounts,
    scratch_paths: scratch,
  };
  const next = { ...config, execution: { ...config.execution, runners: { ...config.execution?.runners, docker } } };
  dockerConfig(next);
  // Las tres capacidades se leen de la invocación que este config produciría. Un
  // runner que no las acredita no desbloquea nada: dejarlo escrito sólo aplaza el
  // rechazo hasta la auditoría.
  const capabilities = dockerInvocationCapabilities(buildDockerInvocation(next, CAPABILITY_PROBE, root));
  const missing = Object.keys(capabilities).filter((name) => !capabilities[name]).sort();
  if (missing.length) {
    throw new Error(`DOCKER-RUNNER-CAPABILITY-INCOMPLETE: la configuración no acredita ${missing.join(", ")}, `
      + "así que la ejecución local seguiría exigiendo autoridad externa.");
  }
  const executables = await imageExecutables(root, docker, invoke);
  const path = harnessPaths(root).config;
  const result = { status: apply ? "configured" : "preview", path, runner: { name: "docker", image: docker.image,
    user: docker.user, workspace_read_only: docker.workspace_read_only, rootfs_read_only: docker.rootfs_read_only,
    no_new_privileges: docker.no_new_privileges, cap_drop_all: docker.cap_drop_all, extra_mounts: docker.extra_mounts,
    scratch_paths: docker.scratch_paths, ...(docker.scoped_images ? { scoped_images: docker.scoped_images } : {}) },
    verification: { requested_image: resolved.requested, image_id: resolved.image_id, repo_digests: resolved.repo_digests,
      capabilities, isolation_verified: true,
      // Un image id sólo existe en esta máquina: otro checkout tiene que repetir
      // el registro. Decirlo aquí evita descubrirlo al auditar en otra parte.
      portable: resolved.portable, executables },
    ...(executableWarnings(executables).length ? { warnings: executableWarnings(executables) } : {}),
  };
  if (apply) await writeJsonAtomic(path, next);
  return result;
}

// Lo que el cliente Docker del host lee para llegar al daemon y al registro:
// sin ellas un registro privado no encuentra las credenciales del propietario.
const DOCKER_CLIENT_ENVIRONMENT = Object.freeze(["HOME", "USERPROFILE", "DOCKER_CONFIG", "DOCKER_HOST",
  "DOCKER_CONTEXT", "DOCKER_CERT_PATH", "DOCKER_TLS_VERIFY"]);

/**
 * Vuelve a traer la imagen que el runner ya tiene pineada (#51).
 *
 * Una limpieza de Docker del host (`image prune`) la borraba y cada auditoría
 * fallaba sin salida, hasta firmar unit por unit sin runner. Un digest de repo
 * identifica el manifest: descargar esa misma referencia devuelve exactamente
 * lo registrado, así que no hace falta volver a decidir el aislamiento. Nunca
 * escribe la configuración ni cambia la imagen; sale a la red, y por eso es un
 * gate del propietario. Un image id sin repo sólo existe en la máquina que lo
 * construyó: no hay nada que descargar.
 */
export async function repairDockerQualityRunner({ project = ".", paths = [], apply = false, invoke = invokeDocker } = {}) {
  const root = await resolveProject(project);
  const configured = dockerConfig(await readHarnessConfig(root));
  // Con --path, la imagen de ese ámbito (#54); sin él, la del proyecto.
  if (paths.length > 1) throw new Error("DOCKER-IMAGE-SCOPE-UNKNOWN: quality:runner:repair repara un ámbito por vez");
  const scope = paths.length ? projectRelativePath(paths[0]) : null;
  const scoped = scope ? (configured.scoped_images ?? []).find((entry) => entry.path === scope) : null;
  if (paths.length && !scoped) {
    throw new Error(`DOCKER-IMAGE-SCOPE-UNKNOWN: no hay imagen registrada para ${paths[0]}; las registradas son `
      + `${(configured.scoped_images ?? []).map((entry) => entry.path).join(", ") || "ninguna"}.`);
  }
  const runner = scoped ? { ...configured, image: scoped.image } : configured;
  const path = scoped ? ` --path ${scoped.path}` : "";
  const executable = runner.executable ?? "docker";
  const inspect = () => invoke(executable, ["image", "inspect", "--format", "{{.Id}}", runner.image], { cwd: root, shell: false });
  const imageId = (inspected) => inspected.exit_code === 0 && /^sha256:[a-f0-9]{64}$/i.test(inspected.stdout.trim())
    ? inspected.stdout.trim() : null;
  const current = imageId(await inspect());
  if (current) return { status: "present", image: runner.image, image_id: current };
  if (!runner.image.includes("@")) {
    throw new Error(`DOCKER-IMAGE-NOT-PULLABLE: ${runner.image} es el image id de un build local y no se puede descargar. `
      + `Reconstruye la imagen (\`docker build -t NOMBRE:TAG .\`) y regístrala con \`nilo quality:runner:configure --image NOMBRE:TAG${path} --apply\`.`);
  }
  const pull = `${executable} pull ${runner.image}`;
  if (!apply) return { status: "preview", image: runner.image, pull };
  const pulled = await invoke(executable, ["pull", runner.image], { cwd: root, shell: false, environment: DOCKER_CLIENT_ENVIRONMENT });
  if (pulled.exit_code !== 0) {
    throw new Error(`DOCKER-IMAGE-PULL-FAILED: \`${pull}\` terminó con ${pulled.exit_code}: ${(pulled.stderr ?? "").trim().slice(-500)}`);
  }
  const restored = imageId(await inspect());
  if (!restored) throw new Error(`DOCKER-IMAGE-PULL-FAILED: tras \`${pull}\` Docker sigue sin conocer ${runner.image}`);
  return { status: "restored", image: runner.image, image_id: restored, pull };
}

export async function createExecutionProposal({ project = ".", workItemId, command, cwd = ".", networkPolicy = "deny",
  networkAllowlist = [], environmentAllowlist = [], expiresInSeconds = 900, claimId, owner,
  executionClass = "local", connectorId, operationId, target, testServiceLeaseId } = {}) {
  const root = await resolveProject(project);
  if (!workItemId?.trim()) throw new Error("execution:plan requiere --work-item-id");
  const { claim } = await requireExecutionClaim(root, workItemId, { claimId, owner });
  if (!Number.isInteger(expiresInSeconds) || expiresInSeconds < 60 || expiresInSeconds > 86400) throw new Error("expires-in debe estar entre 60 y 86400");
  const operation = await operationFromCommand(root, "command", command, { cwd, network_policy: networkPolicy,
    network_allowlist: networkAllowlist, environment_allowlist: environmentAllowlist,
    execution_class: executionClass, connector_id: connectorId, operation_id: operationId, target });
  const config = await readHarnessConfig(root);
  const external_mounts = externalMountAuthorization(config, root, operation.cwd);
  if (external_mounts.length) operation.external_mounts = external_mounts;
  if (testServiceLeaseId) {
    const lease = await loadPostgresLease(root, testServiceLeaseId, { workItemId, claimId, owner });
    if (networkPolicy !== "allowlist" || !networkAllowlist.includes("postgres:5432")) throw new Error("TEST-SERVICE-ALLOWLIST-REQUIRED");
    operation.test_service = { lease_id: testServiceLeaseId, kind: "postgres", network: lease.network, host: lease.host, port: lease.port, expires_at: lease.expires_at };
  }
  // La aprobación se vincula a lo que la unit declara suyo. Un fichero ajeno
  // que cambie entre aprobar y ejecutar no invalida un permiso que nunca dijo
  // cubrirlo; el candidato commiteado sigue vinculado entero.
  const candidateBinding = bindingFor(root, await unitScopePaths(root, workItemId));
  if (executionClass === "release") operation.release_binding = releaseBinding(root, operation, candidateBinding);
  const createdAt = new Date();
  const body = { schema_version: "2.0.0", proposal_id: randomUUID(), project: root, work_item_id: workItemId,
    candidate: candidateBinding, claim_id: claimId, owner, claim_role: claim.role, operation, created_at: createdAt.toISOString(),
    expires_at: new Date(createdAt.getTime() + expiresInSeconds * 1000).toISOString(), status: "PROPOSED" };
  const proposal = { ...body, proposal_sha256: sha256(body) };
  const paths = executionPaths(root);
  const path = join(paths.proposals, `${proposal.proposal_id}.json`);
  await writeJsonAtomic(path, proposal);
  const relativePath = relative(root, path).replaceAll("\\", "/");
  const standing = await standingExecutionApproval(root, workItemId, operation, command, relativePath);
  return { ...proposal, path: relativePath, ...(standing ? { standing_approval: standing } : {}) };
}

const parsedCommand = (entry) => { try { return canonicalJson(parseCommand(entry)); } catch { return null; } };

/**
 * Qué es este comando para la unit: su aceptación (el del code_unit o, en una
 * unit general, sus tests declarados) o una validación que el proyecto declara
 * para su Quality Plan. Una regla permanente sólo cubre la clase que nombra.
 */
async function commandKindFor(root, workItemId, command) {
  const { item } = await getWorkItem(root, workItemId);
  const wanted = parsedCommand(command);
  const acceptance = item.code_unit?.acceptance?.test_command ? [item.code_unit.acceptance.test_command] : (item.tests ?? []);
  if (acceptance.map(parsedCommand).includes(wanted)) return { item, kind: "acceptance" };
  const validations = ((await readHarnessConfig(root))?.quality?.validations ?? []).map((entry) => entry?.command).filter(Boolean);
  if (validations.map(parsedCommand).includes(wanted)) return { item, kind: "required-validations" };
  return { item, kind: null };
}

/**
 * Aprobación permanente del propietario (O3): si la proposal es la aceptación
 * de la unit o una validación declarada, y encaja con una regla de su perfil,
 * la aprobación se crea con la proposal y queda firmada por `policy:<regla>@<sha>`.
 * Las validaciones de `quality:run` no la necesitan: con el runner aislado van
 * por el carril efímero, y sin él una aprobación tampoco concede la ejecución. La regla se evalúa por
 * código; lo que no encaja sigue pidiendo aprobación como siempre.
 */
async function standingExecutionApproval(root, workItemId, operation, command, proposalPath) {
  const { item, kind } = await commandKindFor(root, workItemId, command);
  if (!kind) return null;
  const profile = await loadOwnerProfile(root).catch(() => null);
  const rule = matchStandingApproval(profile, { operation, item, commandKind: kind });
  if (!rule) return null;
  const approval = await approveExecutionProposal({ project: root, proposal: proposalPath, approver: standingApprover(profile, rule), apply: true });
  return { rule_id: rule.id, approved_by: approval.approved_by, approval: approval.path };
}

function verifyProposalHash(proposal) {
  const { proposal_sha256, ...body } = proposal;
  if (sha256(body) !== proposal_sha256) throw new Error("execution proposal modificada");
}

export async function approveExecutionProposal({ project = ".", proposal, approvedBy, approver: presetApprover = null, apply = false,
  allowUnrestrictedNetwork = false } = {}) {
  if (!proposal) throw new Error("execution:approve requiere --proposal");
  const root = await resolveProject(project);
  const approver = presetApprover ?? await requireApprover(root, approvedBy, "execution:approve requiere --approved-by");
  const proposalPath = underRoot(root, safeRelativePath(proposal, "proposal"));
  const value = await readJson(proposalPath);
  verifyProposalHash(value);
  if (Date.parse(value.expires_at) <= Date.now()) throw new Error("execution proposal expirada");
  if (value.operation.network_policy === "unrestricted" && !allowUnrestrictedNetwork) {
    throw new Error("network unrestricted requiere --allow-unrestricted-network");
  }
  // La approval no puede sobrevivir a su proposal, porque es esa proposal la que
  // liga candidato, working tree y entorno. Pero heredar el vencimiento en
  // silencio producía approvals que nacían con segundos de vida cuando la
  // aprobación la daba una persona: el fallo aparecía después, al ejecutar.
  // El piso queda por debajo del TTL mínimo plannable (60s) para no volver
  // inaprobable una proposal legítimamente corta apenas creada.
  const remainingSeconds = Math.ceil((Date.parse(value.expires_at) - Date.now()) / 1000);
  if (remainingSeconds < 30) {
    throw new Error(`EXECUTION-APPROVAL-WINDOW-TOO-SHORT: la proposal vence en ${remainingSeconds}s y la approval no puede `
      + "durar más que ella, así que nacería inutilizable. Vuelve a planificar con "
      + "`nilo execution:plan ... --expires-in SEGUNDOS` dando margen a la respuesta humana.");
  }
  const body = { schema_version: "2.1.0", approval_id: randomUUID(), proposal_id: value.proposal_id,
    proposal_sha256: value.proposal_sha256, approved_by: approver.id, approver, approved_at: new Date().toISOString(),
    expires_at: value.expires_at, single_use: true, network_override: allowUnrestrictedNetwork ? "unrestricted" : null,
    status: "APPROVED", used_at: null, run_id: null };
  const approval = { ...body, approval_sha256: sha256(body) };
  if (!apply) return { applied: false, expires_in_seconds: remainingSeconds, approval };
  const path = join(executionPaths(root).approvals, `${approval.approval_id}.json`);
  await writeJsonAtomic(path, approval);
  return { applied: true, ...approval, expires_in_seconds: remainingSeconds,
    path: relative(root, path).replaceAll("\\", "/") };
}

function verifyApprovalHash(approval) {
  const { approval_sha256, ...body } = approval;
  if (sha256(body) !== approval_sha256) throw new Error("execution approval modificada");
}

/**
 * Reata una autorización humana viva a la identidad vigente equivalente.
 *
 * La aprobación no se vuelve transferible: sólo cambia el binding de claim
 * dentro de la misma proposal, con el mismo aprobador humano confirmándolo.
 * Cualquier fallo entre ambos documentos deja hashes que no coinciden y por
 * tanto falla cerrado al ejecutar.
 */
export async function rebindExecutionApproval({ project = ".", proposal, approval, claimId, owner,
  approvedBy, reason, apply = false } = {}) {
  if (!proposal) throw new Error("execution:rebind requiere --proposal");
  if (!approval) throw new Error("execution:rebind requiere --approval");
  if (!reason?.trim() || reason.trim().length < 8) throw new Error("EXECUTION-REBIND-REASON-REQUIRED");
  const root = await resolveProject(project);
  const approver = await requireApprover(root, approvedBy, "execution:rebind requiere --approved-by");
  const proposalPath = underRoot(root, safeRelativePath(proposal, "proposal"));
  const approvalPath = underRoot(root, safeRelativePath(approval, "approval"));
  const lock = await acquireApprovalLock(approvalPath);
  try {
    const [proposalValue, approvalValue] = await Promise.all([readJson(proposalPath), readJson(approvalPath)]);
    verifyProposalHash(proposalValue); verifyApprovalHash(approvalValue);
    if (proposalValue.project !== root) throw new Error("EXECUTION-PROJECT-MISMATCH");
    if (approvalValue.proposal_sha256 !== proposalValue.proposal_sha256) throw new Error("approval no corresponde a proposal");
    // Los documentos anteriores a este contrato no fijaban el rol. Reatarlos
    // convertiría una laguna de versión en una transferencia de autoridad.
    if (typeof proposalValue.claim_role !== "string" || !proposalValue.claim_role) throw new Error("EXECUTION-REBIND-ROLE-BINDING-REQUIRED");
    if (approvalValue.status !== "APPROVED" || approvalValue.used_at) await rejectOrReconcileApproval(approvalPath, approvalValue, "approval");
    if (!Number.isFinite(Date.parse(proposalValue.expires_at)) || Date.parse(proposalValue.expires_at) <= Date.now()
      || !Number.isFinite(Date.parse(approvalValue.expires_at)) || Date.parse(approvalValue.expires_at) <= Date.now()) throw new Error("EXECUTION-REBIND-EXPIRED");
    if (approvalValue.approved_by !== approver.id) throw new Error("EXECUTION-REBIND-APPROVER-MISMATCH");
    if (!bindingMatches(root, proposalValue.candidate)) throw new Error(`EXECUTION-REBIND-CANDIDATE-DRIFT: ${bindingDrift(root, proposalValue.candidate)}`);
    const { claim } = await requireExecutionClaim(root, proposalValue.work_item_id, { claimId, owner, role: proposalValue.claim_role });
    if (claim.claim_id === proposalValue.claim_id && claim.owner === proposalValue.owner) throw new Error("EXECUTION-REBIND-NOT-NEEDED");
    const at = new Date().toISOString();
    const transition = { at, kind: "claim_rebind", reason: reason.trim(), authorized_by: approver.id, approver,
      previous_proposal_sha256: proposalValue.proposal_sha256,
      previous_binding: { claim_id: proposalValue.claim_id, owner: proposalValue.owner, role: proposalValue.claim_role },
      next_binding: { claim_id: claim.claim_id, owner: claim.owner, role: claim.role } };
    const nextProposalBody = { ...proposalValue, claim_id: claim.claim_id, owner: claim.owner, claim_role: claim.role,
      rebindings: [...(proposalValue.rebindings ?? []), transition] };
    delete nextProposalBody.proposal_sha256;
    const nextProposal = { ...nextProposalBody, proposal_sha256: sha256(nextProposalBody) };
    const nextApprovalBody = { ...approvalValue, proposal_sha256: nextProposal.proposal_sha256,
      rebindings: [...(approvalValue.rebindings ?? []), transition] };
    delete nextApprovalBody.approval_sha256;
    const nextApproval = { ...nextApprovalBody, approval_sha256: sha256(nextApprovalBody) };
    if (!apply) return { applied: false, proposal: nextProposal, approval: nextApproval, transition };
    await writeJsonAtomic(proposalPath, nextProposal);
    await writeJsonAtomic(approvalPath, nextApproval);
    return { applied: true, proposal: nextProposal, approval: nextApproval, transition,
      proposal_path: relative(root, proposalPath).replaceAll("\\", "/"), approval_path: relative(root, approvalPath).replaceAll("\\", "/") };
  } finally { await releaseApprovalLock(lock); }
}

async function rejectOrReconcileApproval(path, approval, label) {
  if (new Set(["RESERVED", "EXECUTING"]).has(approval.status)) {
    await transitionApproval(path, approval, "FAILED_UNCERTAIN", {
      reconciled_at: new Date().toISOString(), failed_at: new Date().toISOString(),
      failure: "previous execution ended without a durable terminal result",
    });
  }
  throw new Error(`${label} ya consumida o reservada (${approval.status})`);
}

async function acquireApprovalLock(approvalPath) {
  const lockPath = `${approvalPath}.lock`;
  try {
    const handle = await open(lockPath, "wx", 0o600);
    return { handle, lockPath };
  } catch (error) {
    if (error.code === "EEXIST") throw new Error("approval ya está en uso");
    throw error;
  }
}

async function releaseApprovalLock(lock) {
  if (!lock) return;
  await lock.handle.close().catch(() => {});
  await rm(lock.lockPath, { force: true });
}

export async function verifyExecutable(operation, root) {
  if (!operation.environment_sha256 || operation.environment_sha256 !== sha256(sanitizedEnvironment(operation.environment_allowlist))) throw new Error("EXECUTION-ENVIRONMENT-DRIFT");
  if (operation.npm_cli) {
    if (!isWindowsNpmShim(operation.requested_executable, operation.npm_cli.shim)
      || resolve(operation.npm_cli.path) !== resolve(join(dirname(operation.npm_cli.shim), "node_modules", "npm", "bin", "npm-cli.js"))
      || basename(operation.executable).toLowerCase() !== "node.exe"
      || typeof operation.npm_cli.sha256 !== "string") throw new Error("EXECUTION-NPM-BINDING-INVALID");
    const npmCliDigest = sha256(await readFile(operation.npm_cli.path));
    if (npmCliDigest !== operation.npm_cli.sha256) throw new Error(`npm-cli.js cambió: ${operation.npm_cli.path}`);
  }
  if (!operation.executable_sha256) return;
  const digest = sha256(await readFile(operation.executable));
  if (digest !== operation.executable_sha256) throw new Error(`ejecutable cambió: ${operation.executable}`);
  if (operation.nilo_cli) {
    if (operation.requested_executable !== "nilo" || operation.npm_cli
      || typeof operation.nilo_cli.path !== "string" || typeof operation.nilo_cli.sha256 !== "string") {
      throw new Error("EXECUTION-NILO-BINDING-INVALID");
    }
    let path;
    try { path = await confinedPath(root, relative(root, operation.nilo_cli.path)); }
    catch { throw new Error("EXECUTION-NILO-BINDING-OUTSIDE-PROJECT"); }
    if (resolve(path) !== resolve(operation.nilo_cli.path) || !(await stat(path)).isFile()) throw new Error("EXECUTION-NILO-BINDING-INVALID");
    const digest = sha256(await readFile(path));
    if (digest !== operation.nilo_cli.sha256) throw new Error(`nilo local cambió: ${operation.nilo_cli.path}`);
  }
}

function localInvocation(operation) {
  if (operation.nilo_cli) return { executable: operation.executable, args: [operation.nilo_cli.path, ...operation.args] };
  if (!operation.npm_cli) return { executable: operation.executable, args: operation.args };
  if (!isWindowsNpmShim(operation.requested_executable, operation.npm_cli.shim)) {
    throw new Error("EXECUTION-NPM-BINDING-INVALID");
  }
  return { executable: operation.executable, args: [operation.npm_cli.path, ...operation.args] };
}

function operationForRunner(operation, runner) {
  if (runner?.name === "docker") return operation;
  return { ...operation, ...localInvocation(operation) };
}

function spawnCaptured(operation, root, { networkOverride, runner, governanceRoot = root } = {}) {
  if (operation.network_policy === "unrestricted" && networkOverride !== "unrestricted") {
    throw new Error("network unrestricted no fue aprobada");
  }
  if (runner?.enforces_network) return runner.run(operationForRunner(operation, runner), root, governanceRoot);
  const enforcement = operation.network_policy === "unrestricted" || networkOverride === "unrestricted"
    ? { network_enforced: false, network_policy: "unrestricted", status: "NOT-REQUESTED" }
    : { network_enforced: false, network_policy: operation.network_policy, status: "UNVERIFIED",
      warning: "network enforcement was not verified; local process was allowed by explicit owner policy" };
  return new Promise((resolvePromise) => {
    const startedAt = new Date().toISOString();
    const invocation = localInvocation(operation);
    const child = spawn(invocation.executable, invocation.args, { cwd: underRoot(root, operation.cwd), shell: false,
      windowsHide: true, env: sanitizedEnvironment(operation.environment_allowlist) });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk) => { stdout = `${stdout}${chunk}`.slice(-65_536); });
    child.stderr?.on("data", (chunk) => { stderr = `${stderr}${chunk}`.slice(-65_536); });
    child.on("error", (error) => resolvePromise({ exit_code: -1, stdout, stderr: error.message, started_at: startedAt, finished_at: new Date().toISOString(), enforcement }));
    child.on("close", (code) => resolvePromise({ exit_code: code ?? -1, stdout, stderr, started_at: startedAt, finished_at: new Date().toISOString(), enforcement }));
  });
}

function spawnChild(operation, root, { networkOverride, runner } = {}) {
  if (runner?.enforces_network && runner.spawn) return runner.spawn(operationForRunner(operation, runner), root);
  if (runner?.enforces_network) throw new Error("RUNNER-SERVICE-UNSUPPORTED");
  if (operation.network_policy === "unrestricted" && networkOverride !== "unrestricted") throw new Error("network unrestricted no fue aprobada");
  const invocation = localInvocation(operation);
  return spawn(invocation.executable, invocation.args, { cwd: underRoot(root, operation.cwd), shell: false,
    windowsHide: true, env: sanitizedEnvironment(operation.environment_allowlist), stdio: "ignore" });
}

export async function runExecutionProposal({ project = ".", proposal, approval, apply = false, runner, runnerOptions, grant, authority } = {}) {
  if (!apply) throw new Error("execution:run requiere --apply");
  const root = await resolveProject(project);
  // Un proyecto que ya habilitó un runner verificable no debe depender de que
  // cada camino recuerde pasarlo: `code:run:audit` y `execution:run` no lo
  // hacían, así que una unit con aislamiento configurado moría igualmente en
  // EXTERNAL-AUTHORITY-REQUIRED. Resolverlo aquí cubre a todos los llamantes; un
  // `runner` explícito —incluido `null`— sigue mandando, que es lo que permite a
  // las pruebas ejercitar el carril sin aislamiento. La proposal va antes: su
  // unit decide la imagen (#54).
  const proposalValue = await readJson(await confinedPath(root, safeRelativePath(proposal, "proposal")));
  verifyProposalHash(proposalValue);
  const selected = runner === undefined
    ? await configuredQualityRunner(root, undefined, { ...runnerOptions, workItemId: proposalValue.work_item_id })
    : runner;
  if (!Number.isFinite(Date.parse(proposalValue.expires_at)) || Date.parse(proposalValue.expires_at) <= Date.now()) throw new Error("execution proposal expirada");
  if (proposalValue.project !== root) throw new Error("EXECUTION-PROJECT-MISMATCH");
  // Las credenciales del lease se cargan en una copia: la proposal firmada no
  // las lleva, y reescribirla en memoria rompía su hash al volver a verificarla
  // en la vía con aprobación.
  let operation = proposalValue.operation;
  if (operation.test_service) {
    const lease = await loadPostgresLease(root, operation.test_service.lease_id, { workItemId: proposalValue.work_item_id,
      claimId: proposalValue.claim_id, owner: proposalValue.owner });
    operation = { ...operation, test_service: { ...operation.test_service,
      network: lease.network, host: lease.host, port: lease.port, credentials: lease.credentials } };
  }
  // La aprobación se verifica entera más abajo, antes de ejecutar nada: aquí
  // sólo dice que alguien consintió la red de un servicio de prueba.
  const authorization = await authorizeOperation({ root, workItemId: proposalValue.work_item_id, claimId: proposalValue.claim_id,
    owner: proposalValue.owner, operation, runner: selected, envelope: grant, authority, candidate: proposalValue.candidate,
    approved: Boolean(approval) });
  if (!approval) {
    if (["sensitive", "release"].includes(proposalValue.operation.execution_class)) throw new Error("EXECUTION-SINGLE-USE-APPROVAL-REQUIRED");
    await verifyExecutable(operation, root);
    const result = await spawnCaptured(operation, root, { runner: selected });
    const run = { schema_version: "2.1.0", run_id: randomUUID(), proposal_id: proposalValue.proposal_id, authorization,
      result: { ...result, stdout_trust: "UNTRUSTED", stderr_trust: "UNTRUSTED" } };
    await writeJsonAtomic(join(executionPaths(root).runs, `${run.run_id}.json`), run);
    return run;
  }
  const approvalPath = underRoot(root, safeRelativePath(approval, "approval"));
  const lock = await acquireApprovalLock(approvalPath);
  try {
    const approvalValue = await readJson(approvalPath);
    verifyProposalHash(proposalValue); verifyApprovalHash(approvalValue);
    if (approvalValue.proposal_sha256 !== proposalValue.proposal_sha256) throw new Error("approval no corresponde a proposal");
    if (approvalValue.status !== "APPROVED" || approvalValue.used_at) await rejectOrReconcileApproval(approvalPath, approvalValue, "approval");
    if (Date.parse(approvalValue.expires_at) <= Date.now()) throw new Error("approval expirada");
    if (!bindingMatches(root, proposalValue.candidate)) {
      throw new Error(`candidato o working tree cambió: ${bindingDrift(root, proposalValue.candidate)}`);
    }
    await verifyExecutable(operation, root);
    const runId = randomUUID();
    let current = await transitionApproval(approvalPath, approvalValue, "RESERVED", {
      run_id: runId, reserved_at: new Date().toISOString(), used_at: new Date().toISOString(),
    });
    try {
      current = await transitionApproval(approvalPath, current, "EXECUTING", { execution_started_at: new Date().toISOString() });
      if (proposalValue.operation.execution_class === "sensitive") await authority.consumeGrant(authorization.grant_id);
      const result = await spawnCaptured(operation, root, { networkOverride: current.network_override, runner: selected });
      const run = { schema_version: "2.0.1", run_id: runId, proposal_id: proposalValue.proposal_id,
        approval_id: current.approval_id, approved_by: current.approved_by, approver: current.approver ?? null, authorization, result: { ...result, stdout_trust: "UNTRUSTED", stderr_trust: "UNTRUSTED" } };
      await writeJsonAtomic(join(executionPaths(root).runs, `${runId}.json`), run);
      await transitionApproval(approvalPath, current, "CONSUMED", { completed_at: new Date().toISOString() });
      return run;
    } catch (error) {
      await transitionApproval(approvalPath, current, "FAILED_UNCERTAIN", {
        failed_at: new Date().toISOString(), failure: "execution result unavailable or uncertain",
      }).catch(() => {});
      throw error;
    }
  } finally { await releaseApprovalLock(lock); }
}

/**
 * Carril `unit-policy` de una operación de la unit, sin proposal ni approval.
 *
 * `quality:run` ya concedía este carril efímero a sus validaciones cuando el
 * runner verificado aísla red, credenciales y workspace; `code:run:audit`, en
 * cambio, exigía siempre proposal y aprobación humana para ejecutar el único
 * comando que la unit ya declara. La operación se construye aquí, no se recibe:
 * clase `local`, red `deny`, sin entorno heredado y el comando que se le pase,
 * que el llamante toma de la unit persistida. Sin aislamiento verificable la
 * autorización falla antes de ejecutar nada y sin haber pedido aprobación.
 */
export async function runUnitLocalOperation({ project = ".", workItemId, command, claimId, owner, runner, runnerOptions, grant, authority } = {}) {
  const root = await resolveProject(project);
  const selected = await selectExecutionRunner(root, { workItemId, owner, runner, runnerOptions });
  const operation = await operationFromCommand(root, "acceptance", command, { cwd: ".", network_policy: "deny" });
  const candidateBinding = bindingFor(root, await unitScopePaths(root, workItemId));
  // Sin runner aislado, la única autoridad para el carril local es la firma
  // del propietario sobre este candidato (O4). Un grant explícito sigue mandando.
  const signed = grant === undefined && authority === undefined ? await currentOwnerGrant(root, workItemId, owner) : null;
  const authorization = await authorizeOperation({ root, workItemId, claimId, owner, operation, runner: selected,
    envelope: grant ?? signed?.envelope, authority: authority ?? signed?.authority, candidate: candidateBinding });
  await verifyExecutable(operation, root);
  const result = await spawnCaptured(operation, root, { runner: selected });
  // La operación y el candidato se conservan enteros: son lo que permite a la
  // certificación reconocer que una validación requerida es esta misma ejecución.
  const run = { schema_version: "2.1.0", run_id: randomUUID(), lane: "unit-policy", work_item_id: workItemId,
    operation, operation_sha256: sha256(operation), candidate: candidateBinding, authorization,
    result: { ...result, stdout_trust: "UNTRUSTED", stderr_trust: "UNTRUSTED" } };
  await writeJsonAtomic(join(executionPaths(root).runs, `${run.run_id}.json`), run);
  return run;
}

async function transitionApproval(path, approval, status, fields = {}) {
  const next = { ...approval, ...fields, status };
  delete next.approval_sha256;
  next.approval_sha256 = sha256(next);
  await writeJsonAtomic(path, next);
  return next;
}

export async function executionDoctor(project = ".") {
  const root = await resolveProject(project);
  const paths = executionPaths(root);
  const errors = [];
  const warnings = [];
  const items = await listWorkItems(root);
  const mountDeficits = await externalMountDiagnostics(root, items.filter((item) => item.status !== "DONE"));
  let proposals = 0;
  let approvals = 0;
  for (const [directory, kind] of [[paths.proposals, "proposal"], [paths.approvals, "approval"]]) {
    if (!(await exists(directory))) continue;
    for (const name of await readdir(directory)) {
      if (!name.endsWith(".json")) continue;
      try {
        const value = await readJson(join(directory, name));
        if (kind === "proposal") { verifyProposalHash(value); proposals += 1; }
        else { verifyApprovalHash(value); approvals += 1; }
      } catch (error) { errors.push(`${kind} ${name}: ${error.message}`); }
    }
  }
  // Este diagnóstico describía un carril local degradado que `authorizeOperation`
  // nunca concede sin grant firmado: el propietario llegaba al final del flujo y
  // recibía un throw donde el doctor le había prometido una advertencia.
  const runner = await configuredQualityRunner(root).catch(() => null);
  const isolated = Boolean(runner?.enforces_network && runner?.isolates_credentials && runner?.confines_workspace);
  if (isolated) warnings.push(`runner ${runner.name} acredita aislamiento; las ejecuciones locales deny/loopback se certifican sin autoridad externa`);
  else {
    warnings.push("sin runner verificable, execution:run de clase local termina en EXTERNAL-AUTHORITY-REQUIRED: "
      + "no existe carril degradado que ejecute igual y declare network_enforced=false. "
      + "Configura el aislamiento con `nilo quality:runner:configure --image REPO@sha256:DIGEST --apply` "
      + "o provee un broker externo de autoridad.");
  }
  for (const deficit of mountDeficits) warnings.push(`${deficit.code}: ${deficit.unit_id} ${deficit.mode} ${deficit.path}`);
  return { ok: errors.length === 0, mode: "approval-required", isolation_verified: isolated,
    runner: runner?.name ?? null, proposals, approvals, errors, warnings, owner_decisions: mountDeficits };
}

function validationsInPlan(plan) {
  const values = [...(plan.required ?? []), ...(plan.recommended ?? []), ...(plan.prohibited_unless_justified ?? [])];
  return [...new Map(values.map((entry) => [entry.id, entry])).values()];
}

const SCRIPT_RUNNERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const LIFECYCLE_SCRIPTS = new Set(["test", "start", "stop", "restart"]);
// Un flag de directorio elige dónde corre el script, igual que uno de workspace,
// y su valor no es un posicional (#58).
const WORKSPACE_FLAGS = [/^--workspace(=|$)/, /^--workspaces$/, /^-w$/, /^--filter(=|$)/, /^--recursive$/, /^-r$/,
  /^--prefix(=|$)/, /^-C$/, /^--dir(=|$)/, /^--cwd(=|$)/];

function runnerName(executable) {
  const base = executable.split(/[\\/]/).pop() ?? executable;
  return base.toLowerCase().replace(/\.(cmd|bat|exe|ps1)$/, "");
}

export function packageScriptTarget(command) {
  let parsed;
  try { parsed = parseCommand(command); } catch { return null; }
  if (!SCRIPT_RUNNERS.has(runnerName(parsed.executable))) return null;
  if (parsed.args.some((arg) => WORKSPACE_FLAGS.some((pattern) => pattern.test(arg)))) return { workspace_run: true, script: null };
  const positional = parsed.args.filter((arg) => !arg.startsWith("-"));
  if (!positional.length) return null;
  if (positional[0] === "run" || positional[0] === "run-script") {
    return positional[1] ? { workspace_run: false, script: positional[1] } : null;
  }
  if (LIFECYCLE_SCRIPTS.has(positional[0])) return { workspace_run: false, script: positional[0] };
  return null;
}

async function definesScript(root, directory, script) {
  const path = join(underRoot(root, directory), "package.json");
  if (!(await exists(path))) return false;
  try {
    const manifest = await readJson(path);
    return typeof manifest?.scripts?.[script] === "string";
  } catch { return false; }
}

/**
 * Si el comando ya nombra el scope desde la raíz (`node apps/x/run.mjs`), correrlo
 * desde el scope duplicaría la ruta: `apps/x/apps/x/run.mjs` (#58).
 */
function namesPath(command, path) {
  let parsed;
  try { parsed = parseCommand(command); } catch { return false; }
  return parsed.args.some((arg) => {
    const value = arg.replace(/^-[^=]*=/, "").replaceAll("\\", "/").replace(/^\.\//, "");
    return value === path || value.startsWith(`${path}/`);
  });
}

async function resolveOperationCwd(root, workspaceGraph, { id, scope, cwd: declared, command }) {
  if (typeof declared === "string" && declared.trim()) {
    const path = safeRelativePath(declared.trim(), "cwd") || ".";
    if (path !== "." && !(await exists(underRoot(root, path)))) throw new Error(`${id}: cwd declarado no existe (${declared})`);
    return path;
  }
  const scoped = resolveScopePackage(workspaceGraph, scope);
  const raw = scoped?.path ?? (typeof scope === "string" ? scope.trim() : "");
  const candidatePath = raw && !raw.includes(",") ? safeRelativePath(raw, "cwd") || "." : ".";
  if (candidatePath === "." || !(await exists(underRoot(root, candidatePath)))) return ".";
  const target = packageScriptTarget(command);
  if (target?.workspace_run || namesPath(command, candidatePath)) return ".";
  if (!target) return candidatePath;
  if (await definesScript(root, candidatePath, target.script)) return candidatePath;
  if (await definesScript(root, ".", target.script)) return ".";
  return candidatePath;
}

export async function approveQualityExecution({ project = ".", qualityPlan, approvedBy, approver: presetApprover = null, apply = false,
  expiresInSeconds = 900, allowUnrestrictedNetwork = false, claimId, owner } = {}) {
  if (!qualityPlan) throw new Error("quality:approve requiere --quality-plan");
  const root = await resolveProject(project);
  // El carril efímero no lo aprueba nadie: lo concede la política de la unit.
  const approver = presetApprover ?? await requireApprover(root, approvedBy, "quality:approve requiere --approved-by");
  const planPath = underRoot(root, safeRelativePath(qualityPlan, "quality-plan"));
  const planBytes = await readFile(planPath);
  const plan = JSON.parse(planBytes.toString("utf8"));
  await requireExecutionClaim(root, plan.work_item_id, { claimId, owner });
  if (plan.status !== "READY") throw configurationRequiredError(plan);
  const diffRoot = plan.diff_project?.root ?? root;
  if (canonicalJson(plan.head) !== canonicalJson(candidate(diffRoot))) throw new Error(`QUALITY-HEAD-MISMATCH: el plan audita ${plan.head.commit_sha} y el repo de diff está en ${candidate(diffRoot).commit_sha}`);
  const operations = [];
  const workspaceGraph = await buildWorkspaceGraph(diffRoot);
  for (const validation of validationsInPlan(plan)) {
    const cwdFor = (command) => resolveOperationCwd(diffRoot, workspaceGraph, { id: `validación ${validation.id}`, scope: validation.scope, cwd: validation.cwd, command });
    operations.push(await operationFromCommand(diffRoot, `validation:${validation.id}`, validation.command, {
      cwd: await cwdFor(validation.command), network_policy: validation.network_policy ?? "deny",
      network_allowlist: validation.network_allowlist ?? [], environment_allowlist: validation.environment_allowlist ?? [],
    }));
    if (validation.service) {
      const service = validation.service;
      if (!operations.some((entry) => entry.id === `service:${service.id}:start`)) {
        operations.push(await operationFromCommand(diffRoot, `service:${service.id}:start`, service.start_command, {
          cwd: await cwdFor(service.start_command), network_policy: service.network_policy ?? "loopback" }));
      }
      if (service.stop_command && !operations.some((entry) => entry.id === `service:${service.id}:stop`)) {
        operations.push(await operationFromCommand(diffRoot, `service:${service.id}:stop`, service.stop_command, {
          cwd: await cwdFor(service.stop_command), network_policy: service.network_policy ?? "loopback" }));
      }
    }
  }
  const approvedAt = new Date();
  const body = { schema_version: "2.1.0", approval_id: randomUUID(), kind: "QUALITY-PLAN", work_item_id: plan.work_item_id,
    quality_plan: relative(root, planPath).replaceAll("\\", "/"), quality_plan_sha256: sha256(planBytes),
    candidate: bindingFor(diffRoot), governance_candidate: bindingFor(root, await unitScopePaths(root, plan.work_item_id)), diff_project: plan.diff_project ?? null,
    claim_id: claimId, owner, operations, approved_by: approver.id, approver, approved_at: approvedAt.toISOString(),
    expires_at: new Date(approvedAt.getTime() + expiresInSeconds * 1000).toISOString(),
    network_override: allowUnrestrictedNetwork ? "unrestricted" : null,
    single_use: true, status: "APPROVED", used_at: null, run_id: null };
  const approval = { ...body, approval_sha256: sha256(body) };
  if (!apply) return { applied: false, approval };
  const path = join(executionPaths(root).approvals, `${approval.approval_id}.json`);
  await writeJsonAtomic(path, approval);
  return { applied: true, ...approval, path: relative(root, path).replaceAll("\\", "/") };
}

export async function loadQualityExecutionApproval({ project = ".", qualityPlan, executionApproval, runId, runner, grant, authority, claimId, owner } = {}) {
  const root = await resolveProject(project);
  if (!executionApproval) return ephemeralQualityContext({ root, qualityPlan, runner, grant, authority, claimId, owner });
  return persistedQualityContext({ root, qualityPlan, executionApproval, runId, runner, grant, authority });
}

async function ephemeralQualityContext({ root, qualityPlan, runner, grant, authority, claimId, owner }) {
  const { approval } = await approveQualityExecution({ project: root, qualityPlan, claimId, owner,
    approver: { id: "unit-policy", source: "unit-policy", profile_sha256: null } });
  const diffRoot = approval.diff_project?.root ?? root;
  // Sin aprobacion persistida no hay concesion del propietario que leer, asi
  // que este carril sólo obtiene la ejecucion sin aislamiento con la firma del
  // propietario sobre este candidato y estas operaciones (O4).
  const signed = grant === undefined && authority === undefined ? await currentOwnerGrant(root, approval.work_item_id, owner) : null;
  const modes = [];
  for (const operation of approval.operations) {
    modes.push((await authorizeOperation({ governanceRoot: root, executionRoot: diffRoot, workItemId: approval.work_item_id,
      claimId, owner, operation, runner, envelope: grant ?? signed?.envelope, authority: authority ?? signed?.authority,
      candidate: approval.candidate })).mode);
  }
  return { root: diffRoot, governanceRoot: root, approval, ephemeral: true, authorization_modes: [...new Set(modes)].sort(),
    operations: new Map(approval.operations.map((entry) => [entry.id, entry])) };
}

async function persistedQualityContext({ root, qualityPlan, executionApproval, runId, runner, grant, authority }) {
  const planPath = underRoot(root, safeRelativePath(qualityPlan, "quality-plan"));
  const approvalPath = underRoot(root, safeRelativePath(executionApproval, "execution-approval"));
  const lock = await acquireApprovalLock(approvalPath);
  try {
    const approval = await readJson(approvalPath);
    await requireExecutionClaim(root, approval.work_item_id, { claimId: approval.claim_id, owner: approval.owner });
    verifyApprovalHash(approval);
    if (approval.kind !== "QUALITY-PLAN") throw new Error("approval no corresponde a Quality Plan");
    if (approval.status !== "APPROVED" || approval.used_at) await rejectOrReconcileApproval(approvalPath, approval, "quality execution approval");
    if (Date.parse(approval.expires_at) <= Date.now()) throw new Error("quality execution approval expirada");
    if (sha256(await readFile(planPath)) !== approval.quality_plan_sha256) throw new Error("Quality Plan cambió después de aprobación");
    const diffRoot = approval.diff_project?.root ?? root;
    if (!bindingMatches(diffRoot, approval.candidate)) {
      throw new Error(`candidato o working tree del repo de diff cambió después de aprobación: ${bindingDrift(diffRoot, approval.candidate)}`);
    }
    const modes = [];
    for (const operation of approval.operations) {
      await verifyExecutable(operation, diffRoot);
      modes.push((await authorizeOperation({ governanceRoot: root, executionRoot: diffRoot, workItemId: approval.work_item_id, claimId: approval.claim_id, owner: approval.owner,
        operation, runner, envelope: grant, authority, candidate: approval.candidate, approved: true })).mode);
    }
    const reserved = await transitionApproval(approvalPath, approval, "RESERVED", {
      run_id: runId, reserved_at: new Date().toISOString(), used_at: new Date().toISOString(),
    });
    return { root: diffRoot, governanceRoot: root, approval: reserved, approvalPath, approvalLock: lock, executing: false,
      authorization_modes: [...new Set(modes)].sort(),
      operations: new Map(reserved.operations.map((entry) => [entry.id, entry])) };
  } catch (error) { await releaseApprovalLock(lock); throw error; }
}

export async function runQualityOperation(context, id, runner) {
  const operation = context.operations.get(id);
  if (!operation) throw new Error(`operación no aprobada: ${id}`);
  await confinedPath(context.root, operation.cwd);
  await verifyExecutable(operation, context.root);
  await markQualityExecutionStarted(context);
  const result = await spawnCaptured(operation, context.root, { networkOverride: context.approval.network_override, runner,
    governanceRoot: context.governanceRoot });
  return { ...result, stdout_trust: "UNTRUSTED", stderr_trust: "UNTRUSTED" };
}

export async function spawnQualityService(context, id, runner) {
  const operation = context.operations.get(id);
  if (!operation) throw new Error(`operación no aprobada: ${id}`);
  await confinedPath(context.root, operation.cwd);
  await verifyExecutable(operation, context.root);
  await markQualityExecutionStarted(context);
  return spawnChild(operation, context.root, { networkOverride: context.approval.network_override, runner });
}

async function markQualityExecutionStarted(context) {
  if (context.ephemeral) return context.approval;
  if (context.executing) return context.approval;
  context.executionTransition ??= (async () => {
    context.approval = await transitionApproval(context.approvalPath, context.approval, "EXECUTING", {
      execution_started_at: new Date().toISOString(),
    });
    context.executing = true;
    return context.approval;
  })();
  await context.executionTransition;
  return context.approval;
}

export async function consumeQualityExecutionApproval(context, runId, { uncertain = false } = {}) {
  if (context.ephemeral) return { status: uncertain ? "FAILED_UNCERTAIN" : "COMPLETED", run_id: runId, authorization: "unit-or-reusable-grant" };
  const status = uncertain ? "FAILED_UNCERTAIN" : "CONSUMED";
  const fields = uncertain
    ? { failed_at: new Date().toISOString(), failure: "quality execution result unavailable or uncertain", run_id: runId }
    : { completed_at: new Date().toISOString(), run_id: runId };
  try { return await transitionApproval(context.approvalPath, context.approval, status, fields); }
  finally { await releaseApprovalLock(context.approvalLock); }
}
