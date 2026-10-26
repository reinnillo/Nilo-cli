import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { readJson } from "#core/json";
import { exists } from "#core/paths";
import { archiveRetired } from "#install/release-13-migration";

/**
 * Migración a 16.0.0: un solo modo. Lo que 16.0.0 retira no se borra, se
 * archiva, como en 13.0.0 y 15.0.0.
 *
 * - Las peticiones entre servicios (U4): con una instalación por raíz no hay
 *   otro servicio al que pedir. El buzón (`.Nilo/requests/`) pasa entero a
 *   `.Nilo/runtime/legacy-16/requests/`; las abiertas se dicen en el informe
 *   para que el planner haga su trabajo con units, y una unit que esperaba una
 *   petición deja de esperarla (lo dice el informe). Se retiran su hook, su
 *   guía y su schema.
 * - Los modos (U1): el modo lo declaraba el localizador de conocimiento
 *   (`.Nilo/knowledge/config.json`), que se archiva, y su schema se retira. El
 *   `config.json` deja de llevar `knowledge` (`config13`).
 *
 * Puro respecto al disco, como `release15Archive`: devuelve contenido, retiradas
 * e informe para que `upgrade` los escriba con su backup y su rollback.
 */

export const LEGACY_ARCHIVE_16 = ".Nilo/runtime/legacy-16";

const RETIRED_DIRECTORIES = Object.freeze([".Nilo/requests"]);
export const RETIRED_HARNESS_FILES_16 = Object.freeze([".Nilo/guides/ecosystem-requests.md", ".Nilo/hooks/claude-request-hook.mjs",
  ".Nilo/schema/request.schema.json", ".Nilo/schema/knowledge.schema.json"]);
const RETIRED_FILES = Object.freeze([".Nilo/knowledge/config.json"]);

/** Una dependencia de `depends_on` que espera una petición a otro servicio (`request:<servicio>/REQ-…`). */
const isRequestDependency = (ref) => typeof ref === "string" && ref.startsWith("request:");

/** La unit sin las peticiones que esperaba, y cuáles eran; la misma unit si no esperaba ninguna. */
export function withoutRequestDependencies(item) {
  const requests = (item.depends_on ?? []).filter(isRequestDependency);
  if (!requests.length) return { item, requests };
  return { item: { ...item, depends_on: item.depends_on.filter((ref) => !isRequestDependency(ref)) }, requests };
}

async function requestFiles(root, area) {
  const directory = join(root, ".Nilo", "requests", area);
  if (!(await exists(directory))) return [];
  const found = [];
  for (const name of (await readdir(directory)).filter((entry) => /^REQ-.+\.json$/.test(entry)).sort()) {
    const request = await readJson(join(directory, name)).catch(() => null);
    if (request) found.push(request);
  }
  return found;
}

/**
 * Las peticiones abiertas del buzón: las recibidas sin terminar (SENT o
 * ACCEPTED, con las units que las atendían) y las enviadas, cuyo estado vivía en
 * el buzón del destino.
 */
export async function openRequests(root) {
  const inbound = (await requestFiles(root, "inbox")).filter((request) => ["SENT", "ACCEPTED"].includes(request.status))
    .map((request) => ({ id: request.id, side: "recibida", from: request.from?.service ?? null, to: request.to?.service ?? null,
      status: request.status, kind: request.kind ?? null, summary: request.summary ?? null, units: request.units ?? [] }));
  const outbound = (await requestFiles(root, "outbox"))
    .map((reference) => ({ id: reference.id, side: "enviada", to: reference.to?.service ?? null, unit: reference.unit ?? null }));
  return [...inbound, ...outbound];
}

export async function release16Archive(root) {
  const open = await openRequests(root);
  const archive = await archiveRetired(root, { archiveDirectory: LEGACY_ARCHIVE_16, directories: RETIRED_DIRECTORIES, files: RETIRED_FILES,
    harnessFiles: RETIRED_HARNESS_FILES_16 });
  const report = open.length ? { open_requests: open, archive: `${LEGACY_ARCHIVE_16}/requests`,
    next: "las peticiones entre servicios se retiraron: lo que pedía cada una abierta lo planifica el planner como units de esta instalación "
      + "(nilo work:add --from PATH), con su texto como dato no confiable" } : null;
  return { ...archive, report };
}
