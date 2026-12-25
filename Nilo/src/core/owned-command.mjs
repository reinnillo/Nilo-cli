import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { exists, ownerHome } from "#core/paths";
import { RUN_MARK, familyWatch, pidExists, processIdentity, windowsFamily, windowsProcesses } from "#core/process-table";
import { onTermination } from "#core/processes";
import { scmFor } from "#core/scm";
import { systemRun } from "#core/system";

/**
 * El dueño de un comando del proyecto y de su árbol temporal (RC1, 1.8.0).
 *
 * Hasta 1.7.5 nadie lo era: un comando corría sin límite, Nilo esperaba a que se
 * cerrara la última salida heredada y no a que terminara, y lo que dejaba
 * arrancado seguía vivo; si Nilo moría, quedaban el comando y su carpeta. Aquí el
 * resultado es el del comando en cuanto termina, después se cierra lo que dejó, y
 * mientras dura hay una ficha en `NILO_HOME/processes/` con la que la siguiente
 * orden de Nilo que pruebe algo cierra lo de un Nilo que ya no vive. Nunca se
 * termina nada por su nombre ni por su puerto, y un pid sólo cuenta junto con
 * quién era cuando se apuntó.
 */

const windows = process.platform === "win32";
const OUTPUT_TAIL = 65_536;
/** Lo que se espera a que algo cierre por las buenas antes de cerrarlo a la fuerza. */
const NOTICE_MS = 2_000;
/** Lo que se espera a la última salida de un comando que ya terminó. */
const DRAIN_MS = 1_000;
/** Cuánto pueden diferir la hora en que un proceso dice que arrancó y la que da el sistema. */
const OWNER_MARGIN_MS = 60_000;
const START_MARGIN_MS = 2_000;
const TREE_LIFE_MS = 24 * 60 * 60_000;
/** Los directorios en que Nilo monta un árbol aislado: `mkdtemp` les pone seis caracteres. */
export const TREE_PREFIX = "nilo-block-";
const TREE_NAME = /^nilo-block-[A-Za-z0-9]{6}$/;

const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const recordsDirectory = (env = process.env) => join(ownerHome(env), "processes");
const isAlive = (pid) => (process.platform === "linux" ? processIdentity(pid) !== null : pidExists(pid));

async function goneWithin(found, ms) {
  for (const until = Date.now() + ms; ;) {
    if (!found.some(({ pid }) => isAlive(pid))) return true;
    if (Date.now() >= until) return false;
    await delay(40);
  }
}

function signalAll(found, signal) {
  for (const { pid } of found) {
    try { process.kill(pid, signal); } catch (error) { if (error.code !== "ESRCH") throw error; }
  }
}

/**
 * Cierra lo que `find()` encuentre, con aviso primero, y vuelve a mirar: lo que se
 * cierra puede haber lanzado algo más. Devuelve lo que cerró.
 */
async function closeFound(find) {
  const closed = new Map();
  for (let round = 0; round < 4; round += 1) {
    const found = await find();
    if (!found.length) break;
    for (const entry of found) closed.set(entry.pid, entry);
    if (windows) {
      // Windows no tiene un aviso para un programa sin ventana, y volver a listar cuesta otro segundo: `/T` alcanza lo que lanzaran.
      systemRun("taskkill", ["/F", "/T", ...found.flatMap(({ pid }) => ["/PID", String(pid)])]);
      if (!await goneWithin(found, NOTICE_MS)) throw new Error(`PROCESS-STOP-FAILED: siguen vivos ${found.filter(({ pid }) => isAlive(pid)).map(({ pid, name }) => `${name} (${pid})`).join(", ")}`);
      break;
    }
    signalAll(found, round ? "SIGKILL" : "SIGTERM");
    await goneWithin(found, NOTICE_MS);
  }
  return [...closed.values()];
}

/** Escribe la ficha de algo que dura. En una carpeta donde Nilo no puede escribir (el encierro de otra CLI) sigue sin ella y lo dice. */
async function track(record) {
  const path = join(recordsDirectory(), `${record.mark}.json`);
  try {
    await writeJsonAtomic(path, { schema_version: "1.0.0", owner: { pid: process.pid, identity: processIdentity(process.pid), started_at: performance.timeOrigin }, ...record });
    return { release: () => rm(path, { force: true }) };
  } catch (error) {
    if (!["EACCES", "EPERM", "EROFS"].includes(error.code)) throw error;
    return { problem: `sin ficha en ${dirname(path)}: ${error.message}`, release: async () => {} };
  }
}

async function records(env) {
  const directory = recordsDirectory(env);
  const names = await readdir(directory).catch((error) => { if (error.code === "ENOENT") return []; throw error; });
  const found = [];
  for (const name of names.filter((entry) => entry.endsWith(".json"))) {
    const path = join(directory, name);
    // La que otro Nilo acaba de quitar, y la que no se terminó de escribir, no dicen nada que se pueda cerrar.
    const record = await readJson(path).catch((error) => { if (error.code === "ENOENT" || error instanceof SyntaxError) return null; throw error; });
    if (record?.owner && record.mark) found.push({ ...record, path });
  }
  return found;
}

/** Si vive el Nilo que escribió la ficha: el mismo proceso, no otro con su número. */
async function ownerAlive({ owner, expires_at: expires }, listing) {
  if (!pidExists(owner.pid)) return false;
  if (owner.identity) return processIdentity(owner.pid) === owner.identity;
  // En Windows saber quién es cuesta un listado: antes de que venza lo que tenía entre manos, se le cree.
  if (owner.pid === process.pid || Date.now() < expires) return true;
  const entry = (await listing()).find(({ pid }) => pid === owner.pid);
  return Boolean(entry) && Math.abs(entry.start - owner.started_at) < OWNER_MARGIN_MS;
}

/** Los enlaces de un árbol se quitan como enlaces, antes que nada: apuntan a las dependencias del proyecto de verdad. */
async function unlinkAll(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) await rm(path, { force: true });
    else if (entry.isDirectory()) await unlinkAll(path);
  }
}

async function removeTree({ root, tree }) {
  if (!TREE_NAME.test(basename(tree)) || !await exists(tree)) return;
  await unlinkAll(tree);
  if (root && await exists(root)) await scmFor(root).dematerialize(join(tree, "tree"));
  await rm(tree, { recursive: true, force: true });
}

/** Lo que sigue vivo de la ficha de un comando cuyo Nilo murió. */
async function abandonedFamily({ mark, child, tree }, listing) {
  if (windows) {
    const processes = await listing();
    const same = processes.find(({ pid, start }) => pid === child.pid && Math.abs(start - child.started_at) < START_MARGIN_MS);
    // Con el comando ya muerto, su número pudo pasar a otro: sólo cuenta lo que nombra su árbol temporal.
    return [...(same ? [same, ...windowsFamily(processes, { pid: same.pid, from: same.start, to: Infinity })] : []), ...windowsFamily(processes, { pid: null, from: 0, to: 0, tree })];
  }
  const group = child.identity && processIdentity(child.pid) === child.identity ? child.pid : null;
  return familyWatch({ mark }).find({ pid: group });
}

let swept = null;

/** Cierra lo que dejó un Nilo que ya no vive: primero sus procesos y después sus árboles. Una vez por orden. */
export function sweepAbandoned() {
  swept ??= (async () => {
    let listed = null;
    const listing = () => (listed ??= windowsProcesses());
    const dead = [];
    for (const record of await records()) if (!await ownerAlive(record, listing)) dead.push(record);
    const closed = [];
    for (const record of dead.filter(({ kind }) => kind === "command")) {
      closed.push(...await closeFound(() => abandonedFamily(record, listing)));
      await rm(record.path, { force: true });
    }
    for (const record of dead.filter(({ kind }) => kind === "tree")) {
      await removeTree(record);
      await rm(record.path, { force: true });
    }
    return { closed, trees: dead.filter(({ kind }) => kind === "tree").map(({ tree }) => tree) };
  })();
  return swept;
}

/** Lo que quedó de un Nilo que ya no vive, sin tocarlo: fichas de comandos y árboles temporales, también los de antes de que hubiera fichas. */
export async function abandonedWork({ env = process.env } = {}) {
  let listed = null;
  const listing = () => (listed ??= windowsProcesses());
  const commands = []; const trees = new Set(); const live = new Set();
  for (const record of await records(env)) {
    const alive = await ownerAlive(record, listing);
    if (record.kind === "tree") (alive ? live : trees).add(record.tree);
    else if (!alive) commands.push({ program: record.program, started_at: record.started_at, root: record.root });
  }
  for (const name of (await readdir(tmpdir())).filter((entry) => TREE_NAME.test(entry))) {
    const path = join(tmpdir(), name);
    if (live.has(path) || trees.has(path)) continue;
    const info = await stat(path).catch(() => null);
    if (info && Date.now() - info.mtimeMs > TREE_LIFE_MS) trees.add(path);
  }
  return { commands, trees: [...trees] };
}

/**
 * Apunta el árbol temporal `tree`, que `release` sabe quitar: si una señal mata a
 * Nilo se quita antes de salir, y si muere sin poder, lo quita la siguiente orden.
 * Devuelve cómo quitarlo al terminar.
 */
export async function ownTree({ root, tree, release }) {
  await sweepAbandoned();
  const record = await track({ kind: "tree", mark: randomUUID().replaceAll("-", ""), root, tree, started_at: new Date().toISOString(), expires_at: Date.now() + TREE_LIFE_MS });
  let removed = null;
  const remove = () => (removed ??= (async () => { await release(); await record.release(); })());
  const unwatch = onTermination(remove, { phase: 2 });
  return async () => { try { await remove(); } finally { unwatch(); } };
}

async function tailOf(path) {
  const text = await readFile(path, "utf8");
  return text.slice(-OUTPUT_TAIL);
}

/**
 * Corre un comando y es su dueño hasta que no queda nada suyo. Nunca lanza por lo
 * que haga el comando. Devuelve `code` (null si no arrancó o lo mató una señal),
 * `started`, `timedOut`, su salida (`stdout`, `stderr` y las dos en orden,
 * `output`), lo que hubo que cerrar al acabar (`closed`) y, si algo no se pudo
 * cerrar o apuntar, `problems`.
 *
 * `keep`: lo que deja en marcha un comando que termina a tiempo es a propósito (un
 * despliegue arranca servicios) y no se cierra. Su salida va entonces a `logFile`,
 * que esos servicios pueden seguir usando cuando Nilo ya no está.
 */
export async function runOwned({ command, args = [], shell = false, cwd, env = process.env, timeoutMs, root = null, tree = null, keep = false, logFile = null }) {
  await sweepAbandoned();
  const mark = randomUUID().replaceAll("-", "");
  const problems = [];
  const captured = { stdout: "", stderr: "", output: "" };
  let log = null;
  if (logFile) { await mkdir(dirname(logFile), { recursive: true }); log = await open(logFile, "w"); }
  const startedAt = Date.now();
  let watch = keep ? null : familyWatch({ mark, tree });
  const child = spawn(command, args, { cwd, shell, windowsHide: true, detached: !windows, stdio: ["ignore", log?.fd ?? "pipe", log?.fd ?? "pipe"],
    env: { ...env, [RUN_MARK]: [process.env[RUN_MARK], mark].filter(Boolean).join(",") } });
  const capture = (stream) => (chunk) => {
    captured[stream] = `${captured[stream]}${chunk}`.slice(-OUTPUT_TAIL);
    captured.output = `${captured.output}${chunk}`.slice(-OUTPUT_TAIL);
  };
  child.stdout?.setEncoding("utf8").on("data", capture("stdout"));
  child.stderr?.setEncoding("utf8").on("data", capture("stderr"));
  const drained = new Promise((resolve) => { child.once("close", resolve); });
  const ended = new Promise((resolve) => {
    child.on("error", (error) => resolve({ code: null, error }));
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  const closed = new Map();
  const closeFamily = async () => {
    watch ??= familyWatch({ mark, tree });
    const to = Date.now();
    for (const entry of await closeFound(() => watch.find({ pid: child.pid, from: startedAt, to }))) if (entry.pid !== child.pid) closed.set(entry.pid, entry);
  };
  /** El comando que sigue vivo, con todo lo suyo. */
  const stop = async () => {
    if (windows) await closeFound(async () => (child.exitCode === null && child.signalCode === null ? [{ pid: child.pid, name: command }] : []));
    else await closeFamily();
  };
  const record = child.pid ? await track({ kind: "command", mark, root, tree, program: basename(command).slice(0, 80), started_at: new Date(startedAt).toISOString(),
    child: { pid: child.pid, identity: processIdentity(child.pid), started_at: startedAt }, expires_at: startedAt + timeoutMs + TREE_LIFE_MS }) : null;
  if (record?.problem) problems.push(record.problem);
  const unwatch = onTermination(async () => { await stop(); await record?.release(); });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; stop().catch((error) => problems.push(error.message)); }, timeoutMs);
  const result = await ended;
  clearTimeout(timer);
  try {
    if (child.pid && (!keep || timedOut)) await closeFamily();
  } catch (error) { problems.push(error.message); }
  finally {
    watch?.cancel();
    unwatch();
    // Lo que quedó sin poder cerrar conserva su ficha: lo intenta la siguiente orden.
    if (!problems.some((problem) => problem.startsWith("PROCESS-STOP-FAILED"))) await record?.release();
  }
  if (log) { await log.close(); captured.output = await tailOf(logFile); captured.stdout = captured.output; }
  else if (child.pid) {
    await Promise.race([drained, delay(DRAIN_MS).then(() => { child.stdout.destroy(); child.stderr.destroy(); })]);
  }
  return { code: result.code, started: Boolean(child.pid), ...(result.error ? { error: result.error.message } : {}), ...(result.signal ? { signal: result.signal } : {}), timedOut,
    ...captured, closed: [...closed.values()], ...(problems.length ? { problems } : {}), started_at: new Date(startedAt).toISOString(), finished_at: new Date().toISOString() };
}
