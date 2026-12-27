import { spawn } from "node:child_process";
import { mkdir, open, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { exists } from "#core/paths";
import { newMark, ownerAlive, records, track } from "#core/process-records";
import { RUN_MARK, familyWatch, pidExists, processIdentity, windowsFamily, windowsProcesses } from "#core/process-table";
import { onTermination } from "#core/processes";
import { scmFor } from "#core/scm";
import { systemRun } from "#core/system";
import { t } from "#core/texts";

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
/** Lo más que se guarda de una salida entera (AM3, 1.8.2), en caracteres. */
export const OUTPUT_WHOLE = 8 * 1024 * 1024;
/** Lo que se espera a que algo cierre por las buenas antes de cerrarlo a la fuerza. */
const NOTICE_MS = 2_000;
/** Lo que se espera a la última salida de un comando que ya terminó. */
const DRAIN_MS = 1_000;
const START_MARGIN_MS = 2_000;
const TREE_LIFE_MS = 24 * 60 * 60_000;
/** Los directorios en que Nilo monta un árbol aislado: `mkdtemp` les pone seis caracteres. */
export const TREE_PREFIX = "nilo-block-";
const TREE_NAME = /^nilo-block-[A-Za-z0-9]{6}$/;

const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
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
export async function closeFound(find) {
  const closed = new Map();
  for (let round = 0; round < 4; round += 1) {
    const found = await find();
    if (!found.length) break;
    for (const entry of found) closed.set(entry.pid, entry);
    if (windows) {
      // Windows no tiene un aviso para un programa sin ventana, y volver a listar cuesta otro segundo: `/T` alcanza lo que lanzaran.
      systemRun("taskkill", ["/F", "/T", ...found.flatMap(({ pid }) => ["/PID", String(pid)])]);
      if (!await goneWithin(found, NOTICE_MS)) throw new Error(t`PROCESS-STOP-FAILED: siguen vivos ${found.filter(({ pid }) => isAlive(pid)).map(({ pid, name }) => `${name} (${pid})`).join(", ")}`);
      break;
    }
    signalAll(found, round ? "SIGKILL" : "SIGTERM");
    await goneWithin(found, NOTICE_MS);
  }
  return [...closed.values()];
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

/** Lo que sigue vivo de la ficha de un comando, o de un agente (`#core/lost-agents`), cuyo Nilo murió. */
export async function abandonedFamily({ mark, child, tree }, listing) {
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
    for (const record of await records()) if (record.kind !== "agent" && !await ownerAlive(record, listing)) dead.push(record);
    const closed = [];
    for (const record of dead.filter(({ kind }) => kind === "command")) {
      closed.push(...await closeFound(() => abandonedFamily(record, listing)));
      await rm(record.path, { force: true });
    }
    for (const record of dead.filter(({ kind }) => kind !== "command")) {
      if (record.kind === "tree") await removeTree(record);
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
  for (const record of (await records(env)).filter(({ kind }) => kind !== "agent")) {
    const alive = await ownerAlive(record, listing);
    if (record.kind === "tree") (alive ? live : trees).add(record.tree);
    else if (record.kind === "command" && !alive) commands.push({ program: record.program, started_at: record.started_at, root: record.root });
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
  const record = await track({ kind: "tree", mark: newMark(), root, tree, started_at: new Date().toISOString(), expires_at: Date.now() + TREE_LIFE_MS });
  let removed = null;
  const remove = () => (removed ??= (async () => { await release(); await record.release(); })());
  const unwatch = onTermination(remove, { phase: 2 });
  return async () => { try { await remove(); } finally { unwatch(); } };
}

/**
 * La salida entera mientras llega (AM3, 1.8.2), hasta `max` caracteres: pasado el tope quedan su principio y su
 * final, y una línea dice cuánto falta. El corte va por líneas enteras: media línea podría ser media clave, que ya
 * nadie sabría reconocer.
 */
function wholeOutput(max) {
  const half = Math.floor(max / 2);
  let head = ""; let omitted = 0; let size = 0;
  const tail = [];
  return {
    add(chunk) {
      const first = head.length < half ? chunk.slice(0, half - head.length) : "";
      head += first;
      const rest = chunk.slice(first.length);
      if (!rest) return;
      // Trozos grandes: quitar el primero no puede costar recorrer miles de los pequeños.
      if (tail.length && tail.at(-1).length < OUTPUT_TAIL) tail[tail.length - 1] += rest; else tail.push(rest);
      size += rest.length;
      while (size - tail[0].length >= half) { size -= tail[0].length; omitted += tail[0].length; tail.shift(); }
    },
    text() {
      const end = tail.join("");
      if (!omitted) return head + end;
      const start = head.slice(0, head.lastIndexOf("\n") + 1);
      const last = end.slice(end.indexOf("\n") + 1 || end.length);
      return `${start}${t`[Nilo no guardó ${omitted + head.length + end.length - start.length - last.length} caracteres de en medio]`}\n${last}`;
    },
  };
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
 *
 * `signal`: al abortarla se cierra todo, también con `keep`, y devuelve `aborted`.
 *
 * `whole`: cuántos caracteres conservar de la salida entera (`OUTPUT_WHOLE`), que se devuelve en `whole`. Lo demás
 * trae sólo el final.
 */
export async function runOwned({ command, args = [], shell = false, cwd, env = process.env, timeoutMs, root = null, tree = null, keep = false, logFile = null, mark = newMark(), signal = null, whole = 0 }) {
  await sweepAbandoned();
  const problems = [];
  const captured = { stdout: "", stderr: "", output: "" };
  const entire = whole ? wholeOutput(whole) : null;
  let log = null;
  if (logFile) { await mkdir(dirname(logFile), { recursive: true }); log = await open(logFile, "w"); }
  const startedAt = Date.now();
  let watch = keep ? null : familyWatch({ mark, tree });
  const child = spawn(command, args, { cwd, shell, windowsHide: true, detached: !windows, stdio: ["ignore", log?.fd ?? "pipe", log?.fd ?? "pipe"],
    env: { ...env, [RUN_MARK]: [process.env[RUN_MARK], mark].filter(Boolean).join(",") } });
  const capture = (stream) => (chunk) => {
    captured[stream] = `${captured[stream]}${chunk}`.slice(-OUTPUT_TAIL);
    captured.output = `${captured.output}${chunk}`.slice(-OUTPUT_TAIL);
    entire?.add(chunk);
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
  let aborted = false;
  const abort = () => { aborted = true; stop().catch((error) => problems.push(error.message)); };
  if (signal?.aborted) abort(); else signal?.addEventListener("abort", abort, { once: true });
  const result = await ended;
  clearTimeout(timer);
  signal?.removeEventListener("abort", abort);
  try {
    if (child.pid && (!keep || timedOut || aborted)) await closeFamily();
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
  return { code: result.code, started: Boolean(child.pid), ...(result.error ? { error: result.error.message } : {}), ...(result.signal ? { signal: result.signal } : {}), timedOut, ...(aborted ? { aborted } : {}),
    ...captured, ...(entire ? { whole: entire.text() } : {}), closed: [...closed.values()], ...(problems.length ? { problems } : {}), started_at: new Date(startedAt).toISOString(), finished_at: new Date().toISOString() };
}
