import { mkdir, readdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { REQUEST_ID, readJson, sha256, writeTextAtomic } from "#core/json";
import { exists, harnessPaths } from "#core/paths";
import { withLock } from "#core/lock";
import { assertUnchanged, recordStoreWrite } from "#work/store-journal";

/**
 * El buzón de peticiones de un servicio (P1, P3; 10.1.0): `.Nilo/requests/`,
 * con `inbox/` (lo que el servicio atiende), `outbox/` (las referencias de lo que
 * envió) y su diario. Como el almacén de trabajo, sólo cambia por sus comandos:
 * aquí están su descriptor y su único escritor, sin más dependencias, para que
 * el gate de escritura y `next` lo consulten sin cargar el ciclo de vida.
 */

const REQUEST_FILE = /^(?:inbox|outbox)\/REQ-\d{8}-[0-9a-f]{8}\.json$/;

/** Los ficheros del buzón en disco, relativos a `.Nilo/requests`. */
async function requestStoreFiles(base, scope) {
  const found = [];
  for (const area of ["inbox", "outbox"]) {
    if (scope && !scope.has(area)) continue;
    const directory = join(base, area);
    if (!(await exists(directory))) continue;
    for (const name of (await readdir(directory)).filter((entry) => entry.endsWith(".json"))) found.push(`${area}/${name}`);
  }
  return found;
}

/** El buzón como almacén que sólo cambia por sus comandos (R2): un diario por área. */
export const REQUEST_STORE = Object.freeze({
  directory: "requests",
  areas: Object.freeze([".Nilo/requests/"]),
  filePattern: REQUEST_FILE,
  files: requestStoreFiles,
  journalOf: (relativePath) => relativePath.split("/")[0],
  errorCode: "REQUEST-STORE-OUT-OF-BAND",
  eventCode: "REQUEST-STORE-EVENT",
  label: "el buzón de peticiones",
  commands: "request:send, request:accept, request:reject, request:complete o request:cancel",
  create: "envía la petición con request:send",
});

const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
export const inboxPath = (id) => `inbox/${id}.json`;
export const outboxPath = (id) => `outbox/${id}.json`;
export const storeFile = (root, relativePath) => join(harnessPaths(root).requests, relativePath);

/** Escribe un fichero del buzón de `root` y lo deja en su diario; antes comprueba que nadie lo cambió por fuera. */
export async function writeRequestFile(root, relativePath, value, record) {
  await assertUnchanged(root, relativePath, REQUEST_STORE);
  const content = json(value);
  const path = storeFile(root, relativePath);
  await mkdir(dirname(path), { recursive: true });
  await writeTextAtomic(path, content);
  await recordStoreWrite(root, relativePath, sha256(content), record, REQUEST_STORE);
}

export async function removeRequestFile(root, relativePath, record) {
  await rm(storeFile(root, relativePath), { force: true });
  await recordStoreWrite(root, relativePath, null, record, REQUEST_STORE);
}

/** Un buzón se escribe de a un comando: dos emisores pueden escribir a la vez en el mismo. */
export const withMailbox = (root, operation) => withLock(harnessPaths(root).locks, "requests", operation);

export async function readStoreJson(root, relativePath) {
  const path = storeFile(root, relativePath);
  return (await exists(path)) ? readJson(path) : null;
}

/** Las peticiones de un área del buzón de `root`. */
export async function readArea(root, area) {
  const directory = join(harnessPaths(root).requests, area);
  if (!(await exists(directory))) return [];
  const names = (await readdir(directory)).filter((name) => REQUEST_ID.test(name.replace(/\.json$/, ""))).sort();
  return Promise.all(names.map((name) => readJson(join(directory, name))));
}
