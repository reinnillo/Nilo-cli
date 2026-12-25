import { AsyncLocalStorage } from "node:async_hooks";
import childProcess from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Las entradas de una operación que sólo lee (RD3, 1.6.0): qué ficheros y
 * directorios leyó, cómo estaban al leerlos y cuándo vence lo que dependía del
 * reloj. Con eso se sabe, sin repetirla, si su resultado sigue valiendo.
 *
 * La decisión de `next` lee decenas de almacenes por módulos distintos; una
 * lista escrita a mano de lo que lee se quedaría corta en cuanto uno lea algo
 * nuevo y daría un estado viejo. Aquí la lista la da la propia operación: cada
 * lectura del sistema de ficheros dentro del ámbito queda anotada con su firma
 * tomada antes de leer (si cambia entre la firma y la lectura, la siguiente
 * comprobación ve la diferencia y se repite: el error va siempre hacia
 * recalcular). Un proceso hijo no se puede seguir: la operación que lanza uno
 * no es reutilizable.
 *
 * Lo que depende del reloj lo dice su dueño con `noteDeadline(at)`: el instante
 * en que su veredicto cambia (un claim que vence, un latido que caduca).
 */

const scope = new AsyncLocalStorage();

/** El instante en que cambia lo que la operación en curso acaba de decidir por el reloj. Fuera de un ámbito no hace nada. */
export function noteDeadline(at) {
  const store = scope.getStore();
  const instant = typeof at === "number" ? at : Date.parse(at ?? "");
  if (store && Number.isFinite(instant) && instant > Date.now()) store.deadlines.push(instant);
}

const SYNC_READS = ["readFileSync", "readdirSync", "statSync", "lstatSync", "existsSync", "accessSync", "openSync", "opendirSync", "realpathSync"];
const ASYNC_READS = ["readFile", "readdir", "stat", "lstat", "access", "open", "opendir", "realpath"];
const SPAWNS = ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"];

/** Qué mira de una ruta cada operación: el contenido, el listado o sólo si existe. */
const KIND = { readFileSync: "content", readFile: "content", openSync: "content", open: "content", statSync: "content", stat: "content",
  lstatSync: "content", lstat: "content", readdirSync: "listing", readdir: "listing", opendirSync: "listing", opendir: "listing",
  existsSync: "presence", accessSync: "presence", access: "presence", realpathSync: "presence", realpath: "presence" };

/**
 * La firma de una ruta tal como la mira `kind`: si existe y de qué tipo, o su
 * tamaño y fecha. La fecha de un directorio cambia al crear, borrar o renombrar
 * una entrada suya, que es lo que cambia su listado. Un `stat` por ruta; leer
 * la firma nunca falla, y una ruta que no se puede leer es `absent`.
 */
export function pathSignature(path, kind, { stat = statOf } = {}) {
  const info = stat(path);
  if (!info) return "absent";
  if (kind === "presence") return info.isDirectory() ? "dir" : "file";
  if (info.isDirectory()) return kind === "listing" ? `dir:${info.mtimeMs}` : "dir";
  return `file:${info.size}:${info.mtimeMs}`;
}

const originals = { sync: {}, promises: {}, child: {} };
// Las funciones de verdad, tomadas al cargar: firmar una ruta no se anota a sí misma.
const realStat = fs.statSync;
const statOf = (path) => { try { return realStat(path); } catch { return null; } };
let installed = 0;

function note(name, path) {
  const store = scope.getStore();
  if (!store || store.paused) return;
  if (typeof path !== "string" && !(path instanceof URL) && !Buffer.isBuffer(path)) return;
  const absolute = resolve(path instanceof URL ? fileURLToPath(path) : String(path));
  const kind = KIND[name];
  const key = `${kind}\u0000${absolute}`;
  if (store.inputs.has(key)) return;
  store.paused = true;
  // Un `stat` por ruta y operación, aunque se mire de varias formas: el primero, el de antes de la primera lectura.
  const stat = (target) => {
    if (!store.stats.has(target)) store.stats.set(target, statOf(target));
    return store.stats.get(target);
  };
  try { store.inputs.set(key, pathSignature(absolute, kind, { stat })); } finally { store.paused = false; }
}

function install() {
  installed += 1;
  if (installed > 1) return;
  for (const name of SYNC_READS) {
    originals.sync[name] = fs[name];
    fs[name] = function tracked(path, ...rest) { note(name, path); return originals.sync[name].call(this, path, ...rest); };
  }
  for (const name of ASYNC_READS) {
    originals.promises[name] = fsp[name];
    fsp[name] = function tracked(path, ...rest) { note(name, path); return originals.promises[name].call(this, path, ...rest); };
  }
  for (const name of SPAWNS) {
    originals.child[name] = childProcess[name];
    childProcess[name] = function tracked(...args) {
      const store = scope.getStore();
      if (store) store.spawned = true;
      return originals.child[name].apply(this, args);
    };
  }
  syncBuiltinESMExports();
}

function uninstall() {
  installed -= 1;
  if (installed > 0) return;
  Object.assign(fs, originals.sync);
  Object.assign(fsp, originals.promises);
  Object.assign(childProcess, originals.child);
  syncBuiltinESMExports();
}

/**
 * Ejecuta `operation` anotando sus entradas. Devuelve su resultado, las rutas
 * que leyó con su firma, los vencimientos que anotaron sus dueños y si lanzó
 * algún proceso (entonces no es reutilizable).
 */
export async function trackInputs(operation) {
  const store = { inputs: new Map(), stats: new Map(), deadlines: [], spawned: false, paused: false };
  install();
  try {
    const result = await scope.run(store, operation);
    return { result, inputs: [...store.inputs].map(([key, signature]) => [...key.split("\u0000"), signature]),
      deadline: store.deadlines.length ? Math.min(...store.deadlines) : null, reusable: !store.spawned };
  } finally { uninstall(); }
}

/** ¿Sigue cada entrada como se leyó? Para en la primera que cambió y la nombra. */
export function changedInput(inputs) {
  for (const [kind, path, signature] of inputs) if (pathSignature(path, kind) !== signature) return path;
  return null;
}
