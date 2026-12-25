import { appendFile, mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { sha256 } from "#core/json";
import { withLock } from "#core/lock";
import { exists, harnessPaths } from "#core/paths";
import { either, p, t } from "#core/texts";

/**
 * El diario de un almacén que sólo cambia por sus comandos (I1 y R2 de 10.0.0–10.1.0;
 * en `core` desde 21.1.0, cuando el almacén de instantáneas, que es de `core`, pasó a
 * ser el segundo). Cada escritura de un almacén añade a su diario
 * `{ path, sha256, event, actor, at }`, y la última entrada de cada fichero es lo que
 * el almacén debe tener: lo que difiere, lo que no tiene entrada y lo que falta se
 * cambió por fuera de los comandos (`store.errorCode`).
 *
 * El fichero y su línea sólo valen juntos (AL2, 1.8.0): `storeWrite` es la única
 * vía que cambia un almacén, y escribe el par bajo un candado propio y breve. Quien
 * lee no lo toma: sólo si ve una diferencia la vuelve a mirar con él, porque entre
 * el fichero y su línea toda escritura legítima parece ajena.
 *
 * No se firma: el objetivo es que el atajo no pase inadvertido, no resistir a quien
 * falsifica el diario a propósito. Lo propio de cada almacén es su descriptor:
 * - `directory`: dónde vive, relativo a `.Nilo` (sus rutas son relativas a él);
 * - `areas`: lo que el gate niega a Edit y Write, relativo al proyecto;
 * - `filePattern` y `files(base, scope)`: qué ficheros guarda y cómo se listan;
 * - `journalOf(path)`: el diario de cada fichero, que acota `scope`;
 * - `restore(root, path)`: cómo se recupera un fichero;
 * - `errorCode`, `eventCode`, `label`, `commands` y `create`: cómo se nombra lo cambiado por fuera.
 */

/** Si una ruta relativa al proyecto es del almacén `store` o de su diario. */
export function isStorePath(projectPath, store) {
  const path = String(projectPath).replaceAll("\\", "/");
  return store.areas.some((area) => path.startsWith(area));
}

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
export async function readJournalEntries(root, { since = null, limit = null, store } = {}) {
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
export async function storeDrift(root, { initiatives = null, store } = {}) {
  const seen = await measureDrift(root, { initiatives, store });
  return seen.length ? confirmDrift(root, seen, store) : seen;
}

/**
 * Una diferencia vista sin candado puede ser una escritura a medias: se vuelve a medir con él, sólo en los diarios donde
 * salió. Si no se puede tomar no se acusa a nadie: `unverified`. Donde no se puede escribir (un encierro de sólo
 * lectura) no hay candado que tomar, y es de verdad lo que sigue igual tras una pausa.
 */
async function confirmDrift(root, seen, store) {
  const initiatives = [...new Set(seen.map((entry) => (entry.problem === "unreadable" ? entry.path.slice("journal/".length, -".jsonl".length) : store.journalOf(entry.path))))];
  const measure = () => measureDrift(root, { initiatives, store });
  try { return await locked(root, store, measure, { timeoutMs: READER_WAIT_MS }); } catch (error) {
    if (error.code === "LOCK-BUSY") return seen.map(({ path }) => ({ path, problem: "unverified", restore: null }));
    if (!["EROFS", "EACCES", "EPERM"].includes(error.code)) throw error;
    await new Promise((resolve) => { setTimeout(resolve, SETTLE_MS); });
    const before = new Set(seen.map((entry) => JSON.stringify(entry)));
    return (await measure()).filter((entry) => before.has(JSON.stringify(entry)));
  }
}

async function measureDrift(root, { initiatives, store }) {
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

/** Lo que se tarda en escribir un par son milisegundos: quien lo tiene más de `staleMs` murió con él. */
const LOCK_STALE_MS = 5_000;
const WRITER_WAIT_MS = 15_000;
const READER_WAIT_MS = 7_000;
const SETTLE_MS = 150;
const locked = (root, store, operation, { timeoutMs = WRITER_WAIT_MS } = {}) =>
  withLock(harnessPaths(root).locks, `store-${store.directory}`, operation, { timeoutMs, staleMs: LOCK_STALE_MS });

/**
 * La única escritura de un almacén (AL2, 1.8.0): comprueba que `paths` son lo que escribió su último comando, corre
 * `perform` —que cambia los ficheros y nada más: ni toma otro candado ni espera a nadie— y anota lo que dejó. `perform`
 * devuelve el sha256 de cada ruta, o null si la quitó. `checked: false` es para quien ya comprobó el almacén entero.
 */
export async function storeWrite(root, paths, record, perform, store, { checked = true } = {}) {
  for (const path of paths) journalRecord(path, record, store);
  return locked(root, store, async () => {
    if (checked) for (const path of paths) await assertUnchanged(root, path, store);
    const digests = await perform();
    for (const path of paths) await appendRecord(root, path, digests[path], record, store);
  });
}

/** Cómo se recupera cada fichero lo dice su almacén (`store.restore`): el de trabajo, su control de versiones. */
function restorable(root, store, drift) {
  return drift.map((entry) => ({ ...entry, restore: store.restore(root, shown(store, entry.path)) }));
}

/** El remedio de una diferencia: restaurar lo que escribió un comando, o quitar lo que no escribió ninguno. */
export function driftRemedy(entry, { store } = {}) {
  const path = shown(store, entry.path);
  if (entry.problem === "unreadable") return t`${path} tiene la línea ${entry.line} ilegible; restáuralo (${entry.restore})`;
  if (entry.problem === "unverified") return t`${path} no se pudo comprobar: otro comando de Nilo está escribiendo; repite la orden`;
  if (entry.problem === "unjournaled") {
    return t(p`${path} no tiene diario (el almacén es de antes de él, o el diario se borró): nilo upgrade --apply adopta ${store.label} `,
      "tal como está; si no reconoces lo que hay, restáuralo antes");
  }
  if (entry.problem === "missing") return t`${path} falta y su última escritura fue ${entry.event}; restáuralo (${entry.restore})`;
  if (entry.problem === "changed") {
    return t(p`${path} no es lo que escribió ${entry.event} (diario ${short(entry.recorded)}, en disco ${short(entry.actual)}): lo cambió algo que no es Nilo, o un comando suyo se cortó a medias; `,
      p`mira la diferencia, restáuralo (${entry.restore}) y repite el cambio con el comando que lo hace (${store.commands})`);
  }
  return t(p`${path} no lo escribió ningún comando de Nilo (${either(entry.problem === "removed", "el diario lo da por quitado", "sin entrada en el diario")}); `,
    p`quítalo o restáuralo (${entry.restore}), y ${store.create}`);
}

/** El error de un almacén cambiado por fuera, con cada fichero y su remedio. */
export function outOfBandError(drift, { store } = {}) {
  if (drift.every((entry) => entry.problem === "unverified")) {
    return Object.assign(new Error(drift.map((entry) => driftRemedy(entry, { store })).join("; ")), { code: "LOCK-BUSY" });
  }
  const error = new Error(t`${store.errorCode}: ${store.label} cambió fuera de sus comandos: ${drift.map((entry) => driftRemedy(entry, { store })).join("; ")}`);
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
async function assertUnchanged(root, relativePath, store) {
  const { last } = await journalState(root, store, store.journalOf(relativePath));
  const found = divergence(relativePath, last.get(relativePath), await diskDigest(root, store, relativePath));
  if (found) throw outOfBandError(restorable(root, store, [found]), { store });
}

/** La constancia de una escritura: qué comando la hace y por qué agente. Se comprueba antes de escribir nada. */
export function journalRecord(relativePath, { event, actor = null } = {}, store) {
  if (typeof event !== "string" || !event) throw new Error(t`${store.eventCode}: la escritura de ${relativePath} no dice qué comando la hace`);
  if (actor !== null && typeof actor !== "string") throw new Error(t`${store.eventCode}: el actor de la escritura de ${relativePath} es un agent_id o null`);
  return { event, actor };
}

/** Añade la escritura (o la retirada, con `sha256: null`) de un fichero del almacén a su diario. */
async function appendRecord(root, relativePath, digest, record, store) {
  const { event, actor } = journalRecord(relativePath, record, store);
  await mkdir(journalDirectory(root, store), { recursive: true });
  const entry = { path: relativePath, sha256: digest, event, actor, at: new Date().toISOString() };
  await appendFile(journalFile(root, store, store.journalOf(relativePath)), `${JSON.stringify(entry)}\n`, "utf8");
}

/** Si el proyecto ya lleva el diario del almacén: uno anterior a la versión que lo trajo no lo tiene, y `upgrade` lo adopta. */
export async function hasJournal(root, store) {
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
export async function upgradeJournal(root, writes, store) {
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
export async function adoptStore(root, { event = "adopt", actor = null, store } = {}) {
  return locked(root, store, async () => {
    const adopted = [];
    for (const entry of await measureDrift(root, { initiatives: null, store })) {
      if (entry.problem === "unreadable") continue;
      await appendRecord(root, entry.path, entry.actual ?? null, { event, actor }, store);
      adopted.push(entry.path);
    }
    return adopted;
  });
}
