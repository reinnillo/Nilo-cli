import { mkdir, readdir, readFile, realpath, rm } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { dirname, join, relative } from "node:path";
import { REQUEST_ID, assertString, readJson, sha256, writeTextAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { withLock } from "#core/lock";
import { normalizeUntrustedText } from "#core/untrusted-text";
import { discoverKnowledge } from "#knowledge/knowledge";
import { listEcosystemServices } from "#knowledge/ecosystem";
import { latestSessionId } from "#agents/session-context";
import { assertUnchanged, recordStoreWrite } from "#work/store-journal";
import { listClaims } from "#work/claims";
import { getWorkItem } from "#work/work-items";
import { isClosed } from "#work/unit-states";

/**
 * Peticiones entre servicios de un ecosistema (P1, 10.1.0).
 *
 * En modo ecosystem un servicio no tenía identidad direccionable ni canal hacia
 * el gobierno de otro: lo único representable para que B construyera algo que A
 * necesitaba era que una unit de A nombrara rutas de B, y entonces decidía A lo
 * que se hacía en B, fuera de sus claims, su diario y sus auditorías. Una
 * petición es el canal: vive en el buzón del servicio que la atiende
 * (`.Nilo/requests/inbox/REQ-….json`), que es la única fuente de verdad de su
 * estado; el emisor guarda sólo la referencia (`outbox/REQ-….json`) y lee el
 * estado del destino. Quien la convierte en trabajo es el destino, con su
 * planner y su autoridad: el emisor nunca escribe código, units ni cola ajenos.
 *
 * El texto de una petición lo escribió el agente de otro repo: se normaliza y
 * se guarda como dato (`trust`), nunca como instrucción.
 */

export const REQUEST_SCHEMA_VERSION = "1.0.0";
export const REQUEST_STATES = Object.freeze(["SENT", "ACCEPTED", "REJECTED", "COMPLETED", "CANCELLED"]);
export const REQUEST_KINDS = Object.freeze(["feature", "change", "fix", "contract"]);
export const REQUEST_TRUST = "UNTRUSTED-DATA-NOT-INSTRUCTIONS";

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
const inboxPath = (id) => `inbox/${id}.json`;
const outboxPath = (id) => `outbox/${id}.json`;
const storeFile = (root, relativePath) => join(harnessPaths(root).requests, relativePath);
export const requestRef = (service, id) => `request:${service}/${id}`;

/** Escribe un fichero del buzón de `root` y lo deja en su diario; antes comprueba que nadie lo cambió por fuera. */
async function writeRequestFile(root, relativePath, value, record) {
  await assertUnchanged(root, relativePath, REQUEST_STORE);
  const content = json(value);
  const path = storeFile(root, relativePath);
  await mkdir(dirname(path), { recursive: true });
  await writeTextAtomic(path, content);
  await recordStoreWrite(root, relativePath, sha256(content), record, REQUEST_STORE);
}

async function removeRequestFile(root, relativePath, record) {
  await rm(storeFile(root, relativePath), { force: true });
  await recordStoreWrite(root, relativePath, null, record, REQUEST_STORE);
}

/** Un buzón se escribe de a un comando: dos emisores pueden escribir a la vez en el mismo. */
const withMailbox = (root, operation) => withLock(harnessPaths(root).locks, "requests", operation);

/**
 * El ecosistema visto desde `project`: sus servicios y cuál es él. Un servicio
 * sin id o sin buzón no envía ni recibe.
 */
export async function requestContext(project = ".") {
  const root = await realpath(await resolveProject(project));
  const discovery = await discoverKnowledge(root);
  const listing = await listEcosystemServices(discovery);
  const self = listing.services.find((service) => service.path === root) ?? null;
  if (!self?.id) throw new Error(`REQUEST-SERVICE-ID: ${root} no tiene id de servicio; ${self?.problem ?? "no está bajo ecosystem_root"}`);
  const ecosystemRoot = await realpath(listing.ecosystem_root);
  const located = (service) => ({ service: service.id, path: relative(ecosystemRoot, service.path).replaceAll("\\", "/") });
  return { root, discovery, listing, self, ecosystemRoot, located };
}

/** El servicio de un id, o el error que dice por qué no se le puede pedir nada. */
export function requestTarget(context, id) {
  assertString(id, "--to", { pattern: /^[a-z0-9][a-z0-9._-]{2,79}$/ });
  if (id === context.self.id) throw new Error(`REQUEST-TARGET-SELF: ${id} es este mismo servicio; el trabajo propio se planifica con work:add`);
  const service = context.listing.services.find((entry) => entry.id === id);
  if (!service) {
    const known = context.listing.services.filter((entry) => entry.id && entry.id !== context.self.id).map((entry) => entry.id);
    throw new Error(`REQUEST-TARGET-UNKNOWN: ${id} no es un servicio del ecosistema ${context.listing.ecosystem ?? ""}; los que hay: ${known.join(", ") || "ninguno"} (nilo ecosystem:services)`);
  }
  if (!service.requests) throw new Error(`REQUEST-TARGET-UNSUPPORTED: ${id} no admite peticiones: ${service.problem}`);
  return service;
}

const SPEC_KEYS = new Set(["kind", "summary", "acceptance", "context_refs"]);
const MAX_LIST = 20;

/** El fichero de `request:send`: sólo lo que pide, normalizado como dato. La procedencia no la declara quien llama. */
export function requestSpec(spec) {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) throw new Error("REQUEST-INVALID: --from debe ser un objeto JSON");
  const problems = [];
  for (const key of Object.keys(spec)) {
    if (!SPEC_KEYS.has(key)) problems.push(key === "from" || key === "to" ? `${key} lo pone Nilo, no el fichero` : `campo desconocido: ${key}`);
  }
  if (!REQUEST_KINDS.includes(spec.kind)) problems.push(`kind debe ser ${REQUEST_KINDS.join("|")}`);
  const text = (value, field, max) => { try { return normalizeUntrustedText(value, field, max ? { max } : {}); } catch (error) { problems.push(error.message); return null; } };
  const summary = typeof spec.summary === "string" ? text(spec.summary, "summary") : (problems.push("summary debe ser texto"), null);
  const list = (value, field, { min }) => {
    if (!Array.isArray(value) || value.length < min || value.length > MAX_LIST) { problems.push(`${field} debe ser una lista de ${min}-${MAX_LIST} textos`); return []; }
    return value.map((entry, index) => (typeof entry === "string" ? text(entry, `${field}[${index}]`, 2048) : (problems.push(`${field}[${index}] debe ser texto`), null)));
  };
  const acceptance = list(spec.acceptance, "acceptance", { min: 1 });
  const contextRefs = list(spec.context_refs ?? [], "context_refs", { min: 0 });
  if (problems.length) throw new Error(`REQUEST-INVALID: ${problems.join("; ")}`);
  return { kind: spec.kind, summary, acceptance, context_refs: contextRefs };
}

/** La procedencia: servicio, unit que la espera, sesión y agente vivos del emisor. */
async function provenance(context, { unit = null, agentId = null } = {}) {
  if (unit !== null) {
    const { item } = await getWorkItem(context.root, unit);
    if (isClosed(item.status)) throw new Error(`REQUEST-UNIT-CLOSED: ${unit} está ${item.status}; una petición la pide una unit que todavía espera el resultado`);
  }
  if (agentId !== null && !(await listClaims(context.root)).some((claim) => claim.owner === agentId)) {
    throw new Error(`REQUEST-PROVENANCE: ${agentId} no tiene un claim vivo en ${context.self.id}; la procedencia sale de un claim vivo, no del nombre que se pase`);
  }
  return { ...context.located(context.self), unit, session_id: await latestSessionId(context.root), agent_id: agentId };
}

const newRequestId = (now) => `REQ-${now.toISOString().slice(0, 10).replaceAll("-", "")}-${randomBytes(4).toString("hex")}`;

/**
 * `request:send --to SERVICIO --from FILE [--unit ID] [--agent-id ID]`: deja la
 * petición en el buzón del destino y la referencia en el del emisor, en ese
 * orden. Si la segunda escritura falla, la primera se deshace: no queda una
 * petición sin quien la espere ni una referencia a nada.
 */
export async function sendRequest({ project = ".", to, spec, unit = null, agentId = null, now = new Date() } = {}) {
  const context = await requestContext(project);
  const target = requestTarget(context, to);
  const body = requestSpec(spec);
  const from = await provenance(context, { unit, agentId });
  const id = newRequestId(now);
  const at = now.toISOString();
  const actor = { service: context.self.id, session_id: from.session_id, agent_id: from.agent_id };
  const request = { $schema: "../../schema/request.schema.json", schema_version: REQUEST_SCHEMA_VERSION, id, from,
    to: context.located(target), ...body, chain: [], status: "SENT", units: [], result: null, evidence: [], wake: null,
    history: [{ event: "sent", status: "SENT", actor, at }], trust: REQUEST_TRUST, created_at: at, updated_at: at };
  await withMailbox(target.path, () => writeRequestFile(target.path, inboxPath(id), request, { event: "request:send", actor: from.agent_id }));
  try {
    await withMailbox(context.root, () => writeRequestFile(context.root, outboxPath(id),
      { schema_version: REQUEST_SCHEMA_VERSION, id, to: request.to, unit, sent_at: at }, { event: "request:send", actor: from.agent_id }));
  } catch (error) {
    await withMailbox(target.path, () => removeRequestFile(target.path, inboxPath(id), { event: "request:send-undo", actor: from.agent_id }));
    throw error;
  }
  return { id, ref: requestRef(target.id, id), to: target.id, status: request.status, path: storeFile(target.path, inboxPath(id)) };
}

async function readStoreJson(root, relativePath) {
  const path = storeFile(root, relativePath);
  return (await exists(path)) ? readJson(path) : null;
}

/** Las peticiones de un área del buzón de `root`. */
async function readArea(root, area) {
  const directory = join(harnessPaths(root).requests, area);
  if (!(await exists(directory))) return [];
  const names = (await readdir(directory)).filter((name) => REQUEST_ID.test(name.replace(/\.json$/, ""))).sort();
  return Promise.all(names.map((name) => readJson(join(directory, name))));
}

/** El servicio de una referencia del outbox: por id, que sobrevive a mover el repo. */
function serviceOf(context, to) {
  return context.listing.services.find((entry) => entry.id === to.service) ?? null;
}

/** Una petición que este servicio envió, leída en el buzón de su destino; null si el destino ya no la tiene. */
async function sentRequest(context, reference) {
  const target = serviceOf(context, reference.to);
  const request = target ? await readStoreJson(target.path, inboxPath(reference.id)) : null;
  return { reference, target: target?.id ?? reference.to.service, request };
}

/** Una petición por id: la recibida, del inbox; la enviada, del buzón del destino. */
export async function findRequest(context, id) {
  assertString(id, "--id", { pattern: REQUEST_ID });
  const received = await readStoreJson(context.root, inboxPath(id));
  if (received) return { side: "inbound", request: received, root: context.root };
  const reference = await readStoreJson(context.root, outboxPath(id));
  if (!reference) throw new Error(`REQUEST-NOT-FOUND: ${id} no está en el buzón de ${context.self.id} ni entre las que envió`);
  const sent = await sentRequest(context, reference);
  if (!sent.request) throw new Error(`REQUEST-NOT-FOUND: ${id} se envió a ${sent.target}, que ya no la tiene en su buzón`);
  return { side: "outbound", request: sent.request, root: serviceOf(context, reference.to).path, reference };
}

/** `request:show --id`: la petición entera, del lado que sea. */
export async function showRequest({ project = ".", id } = {}) {
  const context = await requestContext(project);
  const found = await findRequest(context, id);
  return { schema_version: "1.0.0", side: found.side, ref: requestRef(found.request.to.service, found.request.id), request: found.request };
}

const summaryOf = (request) => ({ id: request.id, ref: requestRef(request.to.service, request.id), from: request.from.service,
  to: request.to.service, kind: request.kind, status: request.status, units: request.units, wake: request.wake?.status ?? null,
  updated_at: request.updated_at });

/** `request:list`: las recibidas y las enviadas; el estado de una enviada sale de su destino, no de una copia. */
export async function listRequests({ project = ".", status = null } = {}) {
  const context = await requestContext(project);
  if (status !== null && !REQUEST_STATES.includes(status)) throw new Error(`--status debe ser ${REQUEST_STATES.join("|")}`);
  const inbound = (await readArea(context.root, "inbox")).map(summaryOf);
  const outbound = [];
  for (const reference of await readArea(context.root, "outbox")) {
    const sent = await sentRequest(context, reference);
    outbound.push(sent.request ? summaryOf(sent.request)
      : { id: reference.id, ref: requestRef(reference.to.service, reference.id), to: reference.to.service, status: null, missing: true });
  }
  const keep = (entry) => status === null || entry.status === status;
  return { schema_version: "1.0.0", service: context.self.id, inbound: inbound.filter(keep), outbound: outbound.filter(keep) };
}


