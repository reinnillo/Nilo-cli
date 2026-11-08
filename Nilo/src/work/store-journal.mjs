import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { exists } from "#core/paths";
import { scmFor } from "#core/scm";
import * as journal from "#core/store-journal";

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
 * La comparación es la de todo almacén (`#core/store-journal`, desde 21.1.0 en
 * `core`, que también la usa para las instantáneas); aquí vive el descriptor del
 * de trabajo y su API, con este almacén por defecto. `path` es relativo a
 * `.Nilo/work`, y su segundo segmento es la initiative que da nombre al diario.
 */
export const STORE_FILE = /^(?:queue|history)\/[^/]+\/(?:initiative\.json|units\/[^/]+\.json)$/;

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

/** El almacén de trabajo (R2, 10.1.0), con la forma de descriptor de `#core/store-journal`. */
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
  // Cómo se recupera un fichero lo dice el control de versiones del proyecto: sin git no hay versión anterior.
  restore: (root, path) => scmFor(root).restoreHint(path),
  errorCode: "WORK-STORE-OUT-OF-BAND",
  eventCode: "WORK-STORE-EVENT",
  label: "el almacén de trabajo",
  commands: "work:add, work:update, work:remove o work:plan:write",
  create: "crea la unit con work:add o el árbol con work:plan:write",
});
export const WORK_STORE_DRAFTS = ".Nilo/runtime/planning/";

// La API de siempre, con el almacén de trabajo por defecto y `store` para otro.
export const isStorePath = (projectPath, store = WORK_STORE) => journal.isStorePath(projectPath, store);
export const isWorkStorePath = (projectPath) => journal.isStorePath(projectPath, WORK_STORE);
export const readJournalEntries = (root, { store = WORK_STORE, ...options } = {}) => journal.readJournalEntries(root, { ...options, store });
export const storeDrift = (root, { store = WORK_STORE, ...options } = {}) => journal.storeDrift(root, { ...options, store });
export const driftRemedy = (entry, { store = WORK_STORE } = {}) => journal.driftRemedy(entry, { store });
export const outOfBandError = (drift, { store = WORK_STORE } = {}) => journal.outOfBandError(drift, { store });
export const assertStoreIntegrity = (root, { store = WORK_STORE, ...options } = {}) => journal.assertStoreIntegrity(root, { ...options, store });
export const assertUnchanged = (root, relativePath, store = WORK_STORE) => journal.assertUnchanged(root, relativePath, store);
export const journalRecord = (relativePath, record = {}, store = WORK_STORE) => journal.journalRecord(relativePath, record, store);
export const recordStoreWrite = (root, relativePath, digest, record, store = WORK_STORE) => journal.recordStoreWrite(root, relativePath, digest, record, store);
export const hasJournal = (root, store = WORK_STORE) => journal.hasJournal(root, store);
export const upgradeJournal = (root, writes, store = WORK_STORE) => journal.upgradeJournal(root, writes, store);
/** Adopta el almacén tal como está; es lo que hace `upgrade` con un proyecto sin diario, no una vía para un proyecto vivo. */
export const adoptWorkStore = (root, { store = WORK_STORE, ...options } = {}) => journal.adoptStore(root, { ...options, store });
