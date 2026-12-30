import { access, readFile, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { usageError } from "#core/error-class";
import { readJson, sha256, writeJsonAtomic } from "#core/json";
import { harnessPaths, resolveProject, safeRelativePath, underRoot, confinedPath } from "#core/paths";
import { runHeavy } from "#core/machine-load";
import { OUTPUT_WHOLE, runOwned } from "#core/owned-command";
import { t } from "#core/texts";
import { bindingDrift, bindingFor, bindingMatches, gitBinding, workingTreeEntries } from "#execution/candidate-binding";

export { bindingDrift, bindingFor, bindingMatches, gitBinding, workingTreeEntries };
import { authorizeOperation } from "#execution/execution-policy";
import { getWorkItem } from "#work/work-items";
import { parseCommand } from "#execution/command-line";
import { lightCommand } from "#execution/command-kind";
import { dockerEnvironment } from "#execution/docker-access";
import { useProjectDocker } from "#execution/project-docker";
import { redactRecord } from "#execution/redact-secrets";
import { minimumFreeMemory } from "#agents/admission";
import { resolveExecutable } from "#core/system";

export { parseCommand };

const NETWORK_POLICIES = new Set(["deny", "loopback", "allowlist", "unrestricted"]);
// Con HOME (GT2, 1.8.0): sin su carpeta personal, un programa guarda lo suyo en la actual, que es el árbol de la unit. En Windows
// Node ya se la da a todo proceso que lanza.
const MINIMUM_ENVIRONMENT = new Set(["PATH", "PATHEXT", "SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR", "ComSpec", ...(process.platform === "win32" ? [] : ["HOME"])]);

export function executionPaths(root) {
  const base = join(harnessPaths(root).runtime, "execution");
  return { base, runs: join(base, "runs") };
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

function sanitizedEnvironment(root, allowlist = []) {
  const allowed = new Set([...MINIMUM_ENVIRONMENT, ...allowlist]);
  const allowedFolded = new Set([...allowed].map((key) => process.platform === "win32" ? key.toLowerCase() : key));
  const environment = {};
  for (const [key, value] of Object.entries(process.env)) {
    const comparable = process.platform === "win32" ? key.toLowerCase() : key;
    if (allowedFolded.has(comparable) && value !== undefined) environment[key] = value;
  }
  environment.HARNESS_EXECUTION = "governed";
  // El Docker del proyecto, si tiene (DK1, 1.8.0): sin decirlo, `docker` hablaría con el del equipo.
  return { ...environment, ...dockerEnvironment(root) };
}

export async function operationFromCommand(root, id, command, options = {}) {
  const parsed = parseCommand(command);
  // Encendido antes de anotar el entorno: al arrancar puede cambiar su dirección. Si no arranca, lo dirá la orden que lo use.
  await useProjectDocker(root);
  const environment = sanitizedEnvironment(root, options.environment_allowlist ?? []);
  const cwd = options.cwd ?? ".";
  if (typeof cwd !== "string" || !cwd.trim() || isAbsolute(cwd) || /\0/.test(cwd)) throw usageError(t("cwd debe ser relativa y no vacía"));
  const projectBinding = await projectNiloBinding(root, parsed.executable, environment);
  const resolvedExecutable = projectBinding?.executable ?? await resolveExecutable(parsed.executable, environment, underRoot(options.execution_root ?? root, cwd));
  const binding = projectBinding ?? await executableBinding(parsed.executable, resolvedExecutable, environment);
  const networkPolicy = options.network_policy ?? "deny";
  if (!NETWORK_POLICIES.has(networkPolicy)) throw new Error(t`network_policy inválida: ${networkPolicy}`);
  return {
    id,
    requested_executable: parsed.executable,
    ...binding,
    args: parsed.args,
    cwd,
    environment_allowlist: [...new Set(options.environment_allowlist ?? [])].sort(),
    environment_sha256: sha256(environment),
    network_policy: networkPolicy,
    network_allowlist: [...new Set(options.network_allowlist ?? [])].sort(),
    shell: false,
  };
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

export async function verifyExecutable(operation, root) {
  if (!operation.environment_sha256 || operation.environment_sha256 !== sha256(sanitizedEnvironment(root, operation.environment_allowlist))) throw new Error("EXECUTION-ENVIRONMENT-DRIFT");
  if (operation.npm_cli) {
    if (!isWindowsNpmShim(operation.requested_executable, operation.npm_cli.shim)
      || resolve(operation.npm_cli.path) !== resolve(join(dirname(operation.npm_cli.shim), "node_modules", "npm", "bin", "npm-cli.js"))
      || basename(operation.executable).toLowerCase() !== "node.exe"
      || typeof operation.npm_cli.sha256 !== "string") throw new Error("EXECUTION-NPM-BINDING-INVALID");
    const npmCliDigest = sha256(await readFile(operation.npm_cli.path));
    if (npmCliDigest !== operation.npm_cli.sha256) throw new Error(t`npm-cli.js cambió: ${operation.npm_cli.path}`);
  }
  if (!operation.executable_sha256) return;
  const digest = sha256(await readFile(operation.executable));
  if (digest !== operation.executable_sha256) throw new Error(t`ejecutable cambió: ${operation.executable}`);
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
    if (digest !== operation.nilo_cli.sha256) throw new Error(t`nilo local cambió: ${operation.nilo_cli.path}`);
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

/** Lo que un comando de prueba puede tardar si el proyecto no dice otra cosa (RC1, 1.8.0). */
export const COMMAND_TIMEOUT_MINUTES = 60;

export async function commandTimeoutMinutes(root) {
  const config = await readJson(harnessPaths(root).config).catch((error) => { if (error.code === "ENOENT") return null; throw error; });
  return config?.execution?.command_timeout_minutes ?? COMMAND_TIMEOUT_MINUTES;
}

/**
 * Corre la operación en el host, sin shell, en su cwd y con el entorno mínimo.
 * La red queda declarada pero no se verifica: el registro lo dice. El comando
 * tiene dueño (`runOwned`, RC1, 1.8.0): se corta a su límite y no deja nada suyo
 * en marcha; `closed` dice qué hubo que cerrar. Con `whole` trae también la salida
 * entera (AM3, 1.8.2), que no va a ningún registro: quien la pide la guarda aparte.
 */
async function spawnCaptured(operation, { root, tree = null, whole = false }) {
  const enforcement = { network_enforced: false, network_policy: operation.network_policy, status: "UNVERIFIED",
    warning: "network enforcement was not verified: the unit runs in the host lane" };
  const minutes = await commandTimeoutMinutes(root);
  const { executable, args } = localInvocation(operation);
  const cwd = underRoot(tree ?? root, operation.cwd);
  const options = { command: executable, args, cwd, env: sanitizedEnvironment(root, operation.environment_allowlist), timeoutMs: minutes * 60_000, root, tree, ...(whole ? { whole: OUTPUT_WHOLE } : {}) };
  // Una suite o una compilación pide turno a la máquina (RC2, 1.8.0); un linter no.
  const argv = [operation.requested_executable, ...operation.args];
  const result = await lightCommand(argv, cwd) ? await runOwned(options) : await runHeavy({ ...options, program: argv.join(" ").slice(0, 80), minimum: await minimumFreeMemory(root) });
  const times = { ...(result.waited_ms >= 1_000 ? { waited_ms: result.waited_ms } : {}), started_at: result.started_at, finished_at: result.finished_at, enforcement };
  if (!result.started) return { exit_code: -1, started: false, stdout: result.stdout, stderr: result.error, ...times };
  const cut = t`COMMAND-TIMEOUT: Nilo cortó el comando a los ${minutes} min sin que terminara (config.execution.command_timeout_minutes)`;
  const ended = (text) => (result.timedOut ? `${text}${text && !text.endsWith("\n") ? "\n" : ""}${cut}\n` : text);
  return { exit_code: result.timedOut ? -1 : result.code ?? -1, ...(result.timedOut ? { timed_out: true } : {}), stdout: result.stdout,
    stderr: ended(result.stderr), ...(whole ? { whole: ended(result.whole) } : {}),
    ...(result.closed.length ? { closed: result.closed } : {}), ...(result.problems ? { problems: result.problems } : {}), ...times };
}

/**
 * Corre un comando del proyecto que no es de ninguna unit en `tree`, un árbol
 * aislado, con la misma preparación y el mismo entorno mínimo que los de una
 * unit. Quien lo pide ya comprobó su autoridad (RF2, 1.6.1).
 */
export async function runProjectCommand(root, { id, command, cwd = ".", tree }) {
  const operation = await operationFromCommand(root, id, command, { cwd, network_policy: "deny", execution_root: tree });
  await verifyExecutable(operation, root);
  return spawnCaptured(operation, { root, tree });
}

/**
 * Carril de una operación de la unit, sin propuesta ni aprobación (9.0.0): el
 * host, el único desde 13.0.0.
 *
 * La operación se construye aquí, no se recibe: red `deny`, sin entorno
 * heredado y el comando que se le pase, que el llamante toma de la unit
 * persistida. Sin el claim de la unit la autorización falla antes de ejecutar nada.
 */
export async function runUnitLocalOperation({ project = ".", workItemId, command, cwd = ".", label = "acceptance", claimId, owner, tree = null } = {}) {
  const root = await resolveProject(project);
  const operation = await operationFromCommand(root, label, command, { cwd, network_policy: "deny", execution_root: tree ?? root });
  const candidateBinding = await bindingFor(root, await unitScopePaths(root, workItemId));
  const authorization = await authorizeOperation({ root, workItemId, claimId, owner, operation });
  await verifyExecutable(operation, root);
  // La operación se autoriza contra el proyecto y corre en `tree` si se le da: el
  // árbol aislado de un bloque, con el mismo `cwd` relativo (S1, 20.1.0).
  const { whole, ...result } = await spawnCaptured(operation, { root, tree, whole: true });
  // La operación y el candidato se conservan enteros: son lo que permite reconocer
  // qué se ejecutó y sobre qué árbol. Quien lo pidió recibe la salida tal cual; en el
  // registro queda tapada (SE2, 1.8.5), y la huella es la de la operación que corrió.
  const run = { schema_version: "2.1.0", run_id: randomUUID(), lane: "unit-policy", work_item_id: workItemId,
    operation, operation_sha256: sha256(operation), candidate: candidateBinding, authorization, ...(tree ? { tree } : {}),
    result: { ...result, stdout_trust: "UNTRUSTED", stderr_trust: "UNTRUSTED" } };
  await writeJsonAtomic(join(executionPaths(root).runs, `${run.run_id}.json`), redactRecord(run));
  return { ...run, whole };
}
