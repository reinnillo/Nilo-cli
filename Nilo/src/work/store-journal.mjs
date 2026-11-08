import { appendFile, mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { sha256 } from "#core/json";
import { exists } from "#core/paths";
import { scmFor } from "#core/scm";

/**
 * Diario del almacén de trabajo (I1, 10.0.0): `.Nilo/work/journal/<initiative>.jsonl`.
 *
 * Hasta 9.0.0 el único rastro de una escritura era el sha256 del índice, que es
 * una vista derivada: `work:index:rebuild --apply` lo reescribía desde lo que
 * hubiera en disco, y después nada distinguía una unit editada a mano de una
 * que escribió un comando (#85). Cada escritura de `unit-storage` añade aquí
 * `{ path, sha256, event, actor, at }`, y la última entrada de cada fichero es lo
 * que el almacén debe tener: lo que difiere, lo que no tiene entrada y lo que
 * falta se cambió por fuera de los comandos (`WORK-STORE-OUT-OF-BAND`).
 *
 * No se firma: el objetivo es que el atajo no pase inadvertido, no resistir a
 * quien falsifica el diario a propósito. `path` es relativo a `.Nilo/work`, y su
 * segundo segmento es la initiative que da nombre al diario.
 */
export const STORE_FILE = /^(?:queue|history)\/[^/]+\/(?:initiative\.json|units\/[^/]+\.json)$/;

/**
 * Un almacén que sólo cambia por sus comandos (R2, 10.1.0). El diario y su
 * comparación son los mismos para todo almacén; lo propio de cada uno es esto:
 * - `directory`: dónde vive, relativo a `.Nilo` (sus rutas son relativas a él);
 * - `areas`: lo que el gate niega a Edit y Write, relativo al proyecto;
 * - `filePattern` y `files(base, scope)`: qué ficheros guarda y cómo se listan;
 * - `journalOf(path)`: el diario de cada fichero, que acota `scope`;
 * - `errorCode`, `label`, `commands` y `create`: cómo se nombra lo cambiado por fuera.
 */
export const WORK_STORE = Object.freeze({
  directory: "work",
  /**
   * Las rutas del almacén vistas desde el proyecto (I2, 10.0.0): lo que el gate de
   * escritura niega a Edit y Write, porque sólo cambia con sus comandos. Un fichero
   * que un comando lee (`--from`) se redacta en `WORK_STORE_DRAFTS`.
   */
  areas: Object.freeze([".Nilo/work/queue/", ".Nilo/work/history/", ".Nilo/work/journal/"]),
  filePattern: STORE_FILE,
  files: workStoreFiles,
  journalOf: (relativePath) => relativePath.split("/")[1],
  errorCode: "WORK-STORE-OUT-OF-BAND",
  eventCode: "WORK-STORE-EVENT",
  label: "el almacén de trabajo",
  commands: "work:add, work:update, work:remove o work:plan:write",
  create: "crea la unit con work:add o el árbol con work:plan:write",
});
export const WORK_STORE_DRAFTS = ".Nilo/runtime/planning/";

/** Si una ruta relativa al proyecto es de un almacén (por defecto, el de trabajo) o de su diario. */
export function isStorePath(projectPath, store = WORK_STORE) {
  const path = String(projectPath).replaceAll("\\", "/");
  return store.areas.some((area) => path.startsWith(area));
}
export const isWorkStorePath = (projectPath) => isStorePath(projectPath, WORK_STORE);

const storeBase = (root, store) => join(root, ".Nilo", store.directory);
const journalDirectory = (root, store) => join(storeBase(root, store), "journal");
const journalFile = (root, store, key) => join(journalDirectory(root, store), `${key}.jsonl`);
const shown = (store, relativePath) => `.Nilo/${store.directory}/${relativePath}`;
const short = (digest) => digest.slice(0, 12);

/** Cada línea de un diario, en orden: su entrada o, si no se lee, null. */
function journalLines(text) {
  return text.split("\n").flatMap((line, index) => {
    if (!line.trim()) return [];
    let entry;
    try { entry = JSON.parse(line); } catch { entry = null; }
    const valid = typeof entry?.path === "string" && (entry.sha256 === null || typeof entry.sha256 === "string");
    return [{ line: index + 1, entry: valid ? entry : null }];
  });
}

/** Las entradas de un diario: la última por fichero, y las líneas que no se leen. */
function parseJournal(name, text, last, unreadable) {
  for (const { line, entry } of journalLines(text)) {
    if (entry) last.set(entry.path, entry);
    else unreadable.push({ path: `journal/${name}`, problem: "unreadable", line });
  }
}

/**
 * Las escrituras del almacén, de todos sus diarios, de la más reciente a la
 * más antigua: desde `since` (ISO) y como mucho `limit`. Una línea ilegible no
 * es una escritura; la señala `storeDrift`.
 */
export async function readJournalEntries(root, { since = null, limit = null, store = WORK_STORE } = {}) {
  const directory = journalDirectory(root, store);
  if (!(await exists(directory))) return [];
  const entries = [];
  for (const name of (await readdir(directory)).filter((entry) => entry.endsWith(".jsonl")).sort()) {
    for (const { entry } of journalLines(await readFile(join(directory, name), "utf8"))) {
      if (entry && (!since || String(entry.at) >= since)) entries.push(entry);
    }
  }
  entries.sort((left, right) => String(right.at).localeCompare(String(left.at)));
  return limit === null ? entries : entries.slice(0, limit);
}

/**
 * La última entrada de cada fichero del almacén, de todos los diarios o, con
 * `key`, del suyo: un fichero sólo se registra en el diario que le da `journalOf`.
 */
async function journalState(root, store, key = null) {
  const directory = journalDirectory(root, store); const last = new Map(); const unreadable = [];
  if (!(await exists(directory))) return { last, unreadable };
  const names = key ? [`${key}.jsonl`] : (await readdir(directory)).filter((entry) => entry.endsWith(".jsonl")).sort();
  for (const name of names) {
    const path = join(directory, name);
    if (await exists(path)) parseJournal(name, await readFile(path, "utf8"), last, unreadable);
  }
  return { last, unreadable };
}

/** El sha256 de un fichero del almacén, o null si no está. */
async function diskDigest(root, store, relativePath) {
  const path = join(storeBase(root, store), relativePath);
  return (await exists(path)) ? sha256(await readFile(path)) : null;
}

/** Los ficheros del almacén de trabajo en disco (units y árboles, vivos y archivados), relativos a `.Nilo/work`. */
async function workStoreFiles(work, scope) {
  const found = [];
  for (const area of ["queue", "history"]) {
    const base = join(work, area);
    if (!(await exists(base))) continue;
    for (const initiative of await readdir(base, { withFileTypes: true })) {
      if (!initiative.isDirectory() || (scope && !scope.has(initiative.name))) continue;
      const prefix = `${area}/${initiative.name}`;
      if (await exists(join(base, initiative.name, "initiative.json"))) found.push(`${prefix}/initiative.json`);
      const units = join(base, initiative.name, "units");
      if (!(await exists(units))) continue;
      for (const file of (await readdir(units)).filter((entry) => entry.endsWith(".json"))) found.push(`${prefix}/units/${file}`);
    }
  }
  return found;
}

const storeFiles = async (root, store, scope = null) =>
  (await store.files(storeBase(root, store), scope)).filter((path) => store.filePattern.test(path)).sort();

/** Lo que difiere entre un fichero en disco y su última entrada, o null si coinciden. */
function divergence(path, recorded, actual) {
  const expected = recorded?.sha256 ?? null;
  if (expected === actual) return null;
  if (actual === null) return { path, problem: "missing", recorded: expected, event: recorded.event };
  if (expected === null) return { path, problem: recorded ? "removed" : "unrecorded", actual };
  return { path, problem: "changed", recorded: expected, actual, event: recorded.event };
}

/**
 * Lo que el almacén tiene distinto de lo que sus comandos escribieron, entero o
 * de los diarios de `initiatives`. Sólo se compara la última entrada de cada
 * fichero, para que `next` no pague el historial entero.
 */
export async function storeDrift(root, { initiatives = null, store = WORK_STORE } = {}) {
  const scope = initiatives ? new Set(initiatives) : null;
  const states = scope ? await Promise.all([...scope].map((key) => journalState(root, store, key))) : [await journalState(root, store)];
  const last = new Map(states.flatMap((state) => [...state.last]));
  const drift = states.flatMap((state) => state.unreadable);
  const present = await storeFiles(root, store, scope);
  for (const path of present) {
    const found = divergence(path, last.get(path), await diskDigest(root, store, path));
    if (found) drift.push(found);
  }
  const onDisk = new Set(present);
  for (const [path, entry] of last) {
    if (entry.sha256 !== null && !onDisk.has(path)) drift.push(divergence(path, entry, null));
  }
  // Sin diario no hay con qué comparar: el almacén es de antes de él (o se borró), y lo que lo
  // adopta es `upgrade`, no el comando que lo cambia.
  const journaled = await hasJournal(root, store);
  const found = journaled ? drift : drift.map((entry) => (entry.problem === "unrecorded" ? { ...entry, problem: "unjournaled" } : entry));
  return restorable(root, store, found).sort((left, right) => left.path.localeCompare(right.path));
}

/** Cómo se recupera cada fichero lo dice el control de versiones del proyecto: sin git no hay versión anterior. */
function restorable(root, store, drift) {
  const scm = scmFor(root);
  return drift.map((entry) => ({ ...entry, restore: scm.restoreHint(shown(store, entry.path)) }));
}

/** El remedio de una diferencia: restaurar lo que escribió un comando, o quitar lo que no escribió ninguno. */
export function driftRemedy(entry, { store = WORK_STORE } = {}) {
  const path = shown(store, entry.path);
  if (entry.problem === "unreadable") return `${path} tiene la línea ${entry.line} ilegible; restáuralo (${entry.restore})`;
  if (entry.problem === "unjournaled") {
    return `${path} no tiene diario (el almacén es de antes de él, o el diario se borró): nilo upgrade --apply adopta ${store.label} `
      + "tal como está; si no reconoces lo que hay, restáuralo antes";
  }
  if (entry.problem === "missing") return `${path} falta y su última escritura fue ${entry.event}; restáuralo (${entry.restore})`;
  if (entry.problem === "changed") {
    return `${path} no es lo que escribió ${entry.event} (diario ${short(entry.recorded)}, en disco ${short(entry.actual)}); `
      + `restáuralo (${entry.restore}) y repite el cambio con el comando que lo hace (${store.commands})`;
  }
  return `${path} no lo escribió ningún comando de Nilo (${entry.problem === "removed" ? "el diario lo da por quitado" : "sin entrada en el diario"}); `
    + `quítalo o restáuralo (${entry.restore}), y ${store.create}`;
}

/** El error de un almacén cambiado por fuera, con cada fichero y su remedio. */
export function outOfBandError(drift, { store = WORK_STORE } = {}) {
  const error = new Error(`${store.errorCode}: ${store.label} cambió fuera de sus comandos: ${drift.map((entry) => driftRemedy(entry, { store })).join("; ")}`);
  error.out_of_band = drift;
  return error;
}

/**
 * Falla si el almacén, entero o el de `initiatives`, no es lo que escribieron sus
 * comandos. Un comando que escribe varios ficheros lo comprueba antes del
 * primero: si no, se quedaría a medias en el primero que no coincide.
 */
export async function assertStoreIntegrity(root, options = {}) {
  const drift = await storeDrift(root, options);
  if (drift.length) throw outOfBandError(drift, options);
}

/**
 * Antes de escribir, quitar o mover un fichero: lo que hay en disco es lo que
 * escribió el último comando. Si no, el comando adoptaría como suya una edición
 * a mano, y la escritura siguiente la dejaría sin rastro.
 */
export async function assertUnchanged(root, relativePath, store = WORK_STORE) {
  const { last } = await journalState(root, store, store.journalOf(relativePath));
  const found = divergence(relativePath, last.get(relativePath), await diskDigest(root, store, relativePath));
  if (found) throw outOfBandError(restorable(root, store, [found]), { store });
}

/** La constancia de una escritura: qué comando la hace y por qué agente. Se comprueba antes de escribir nada. */
export function journalRecord(relativePath, { event, actor = null } = {}, store = WORK_STORE) {
  if (typeof event !== "string" || !event) throw new Error(`${store.eventCode}: la escritura de ${relativePath} no dice qué comando la hace`);
  if (actor !== null && typeof actor !== "string") throw new Error(`${store.eventCode}: el actor de la escritura de ${relativePath} es un agent_id o null`);
  return { event, actor };
}

/** Añade la escritura (o la retirada, con `sha256: null`) de un fichero del almacén a su diario. */
export async function recordStoreWrite(root, relativePath, digest, record, store = WORK_STORE) {
  const { event, actor } = journalRecord(relativePath, record, store);
  await mkdir(journalDirectory(root, store), { recursive: true });
  const entry = { path: relativePath, sha256: digest, event, actor, at: new Date().toISOString() };
  await appendFile(journalFile(root, store, store.journalOf(relativePath)), `${JSON.stringify(entry)}\n`, "utf8");
}

/** Si el proyecto ya lleva el diario del almacén: uno anterior a la versión que lo trajo no lo tiene, y `upgrade` lo adopta. */
export async function hasJournal(root, store = WORK_STORE) {
  const directory = journalDirectory(root, store);
  return (await exists(directory)) && (await readdir(directory)).some((name) => name.endsWith(".jsonl"));
}

/**
 * Lo que `upgrade` deja en el diario, como ficheros que escribe con el resto de
 * su plan (y que su backup cubre): `writes` son los ficheros del almacén que
 * reescribe o quita, `{ path, sha256 }` con `path` relativo al almacén. Con
 * diario, cada uno que cambia queda con `event: "upgrade"`. Sin él, el proyecto
 * es anterior al diario y éste adopta el almacén entero tal como queda
 * (`event: "adopt"`): lo editado a mano antes de actualizar queda adoptado.
 */
export async function upgradeJournal(root, writes, store = WORK_STORE) {
  const journaled = await hasJournal(root, store);
  const after = new Map();
  if (!journaled) for (const path of await storeFiles(root, store)) after.set(path, await diskDigest(root, store, path));
  const changed = [];
  for (const write of writes.filter((entry) => store.filePattern.test(entry.path))) {
    after.set(write.path, write.sha256);
    if (journaled && write.sha256 !== await diskDigest(root, store, write.path)) changed.push(write);
  }
  const entries = journaled ? changed : [...after].filter(([, digest]) => digest !== null).map(([path, digest]) => ({ path, sha256: digest }));
  const at = new Date().toISOString(); const lines = new Map();
  for (const entry of entries.sort((left, right) => left.path.localeCompare(right.path))) {
    const name = `${store.journalOf(entry.path)}.jsonl`;
    lines.set(name, `${lines.get(name) ?? ""}${JSON.stringify({ path: entry.path, sha256: entry.sha256, event: journaled ? "upgrade" : "adopt", actor: null, at })}\n`);
  }
  const files = [];
  for (const [name, appended] of lines) {
    const path = join(journalDirectory(root, store), name);
    files.push({ path: `journal/${name}`, content: `${(await exists(path)) ? await readFile(path, "utf8") : ""}${appended}` });
  }
  return { journaled, files };
}

/**
 * Adopta el almacén tal como está: cada fichero que difiere de su diario queda
 * registrado con `event`. Es lo que hace `upgrade` con un proyecto sin diario;
 * no es una vía para un proyecto vivo, porque deja sin rastro lo que adopta.
 */
export async function adoptWorkStore(root, { event = "adopt", actor = null, store = WORK_STORE } = {}) {
  const adopted = [];
  for (const entry of await storeDrift(root, { store })) {
    if (entry.problem === "unreadable") continue;
    await recordStoreWrite(root, entry.path, entry.actual ?? null, { event, actor }, store);
    adopted.push(entry.path);
  }
  return adopted;
}
