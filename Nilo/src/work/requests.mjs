import { realpath } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { relative } from "node:path";
import { LOWER_ID, REQUEST_ID, assertString } from "#core/json";
import { exists, harnessPaths, resolveProject, safeRelativePath, underRoot } from "#core/paths";
import { git } from "#core/git";
import { normalizeUntrustedText } from "#core/untrusted-text";
import { discoverKnowledge } from "#knowledge/knowledge";
import { listEcosystemServices } from "#knowledge/ecosystem";
import { latestSessionId } from "#agents/session-context";
import { REQUEST_STORE, inboxPath, outboxPath, readArea, readStoreJson, removeRequestFile, storeFile, withMailbox, writeRequestFile } from "#work/request-store";
import { assertStoreIntegrity } from "#work/store-journal";
import { listClaims } from "#work/claims";
import { getWorkItem } from "#work/work-items";
import { isActiveStatus, isClosed, isOpenStatus } from "#work/unit-states";
import { unitLocations } from "#work/unit-storage";
import { dependencyResolver } from "#work/dependency-graph";
import { assertNoWaitCycle, requestNode, unitNode } from "#work/request-graph";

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
export const requestRef = (service, id) => `request:${service}/${id}`;

/**
 * El despertar de la otra parte (W1, 10.1.0): el comando lo deja pendiente y lo
 * hace el hook PostToolUse(Bash) que lo sigue, porque el modo de permisos de la
 * sesión sólo llega en la entrada de un hook, no a la CLI.
 */
export const pendingWake = (target, at) => ({ status: "PENDING", target, requested_at: at });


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
  assertString(id, "--to", { pattern: LOWER_ID });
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

/** Los límites de las peticiones, en la config del ecosistema (`requests` de la autoridad). */
export const REQUEST_DEFAULTS = Object.freeze({ max_hops: 3, max_awake: 3 });
export function requestLimits(discovery) {
  const declared = discovery.config.requests ?? {};
  const limit = (key) => (Number.isInteger(declared[key]) && declared[key] >= 1 ? declared[key] : REQUEST_DEFAULTS[key]);
  return { max_hops: limit("max_hops"), max_awake: limit("max_awake") };
}

/**
 * La cadena de origen (P4, 10.1.0): si la unit que pide fue aceptada para otra
 * petición, la nueva es un salto más de aquélla. Con varias, cuenta la más larga.
 */
async function originChain(context, unit) {
  if (unit === null) return [];
  const chains = (await readArea(context.root, "inbox"))
    .filter((request) => ["SENT", "ACCEPTED"].includes(request.status) && request.units.includes(unit))
    .map((request) => [...request.chain, requestRef(context.self.id, request.id)]);
  return chains.sort((left, right) => right.length - left.length)[0] ?? [];
}

const newRequestId = (now) =>`REQ-${now.toISOString().slice(0, 10).replaceAll("-", "")}-${randomBytes(4).toString("hex")}`;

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
  const chain = await originChain(context, unit);
  const { max_hops: maxHops } = requestLimits(context.discovery);
  if (chain.length + 1 > maxHops) {
    throw new Error(`REQUEST-CHAIN-TOO-LONG: ${unit} atiende ${chain.at(-1)}, que ya viene de ${chain.length} salto(s) (${chain.join(" → ")}); `
      + `una petición más pasaría de requests.max_hops (${maxHops}). Atiéndela en ${context.self.id} o pide que el origen replanifique`);
  }
  const id = newRequestId(now);
  const at = now.toISOString();
  const actor = { service: context.self.id, session_id: from.session_id, agent_id: from.agent_id };
  const request = { $schema: "../../schema/request.schema.json", schema_version: REQUEST_SCHEMA_VERSION, id, from,
    to: context.located(target), ...body, chain, status: "SENT", units: [], result: null, evidence: [], wake: pendingWake(target.id, at),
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



/**
 * El ciclo de vida (P2, 10.1.0). Aceptar, rechazar y completar son del servicio
 * que atiende la petición, su orchestrator; cancelar, de quien la envió. Quién
 * actúa lo dice dónde se ejecuta el comando: la petición está en el inbox del
 * destino y en el outbox del emisor, y un tercero no la tiene en ninguno.
 */
const TRANSITIONS = Object.freeze({
  accept: { side: "inbound", from: ["SENT", "ACCEPTED"], to: "ACCEPTED" },
  reject: { side: "inbound", from: ["SENT", "ACCEPTED"], to: "REJECTED", wakes: "from" },
  complete: { side: "inbound", from: ["ACCEPTED"], to: "COMPLETED", wakes: "from" },
  cancel: { side: "outbound", from: ["SENT", "ACCEPTED"], to: "CANCELLED", wakes: "to" },
});

const sideName = (side) => (side === "inbound" ? "el servicio que la atiende" : "el servicio que la envió");

/**
 * Aplica una transición a la petición, bajo el lock del buzón que la guarda y
 * leyéndola otra vez dentro: dos comandos a la vez no se pisan. `change`
 * valida lo propio del comando y devuelve los campos que cambian y lo que
 * queda en la historia.
 */
async function transition({ project, id, command, agentId = null, now = new Date() }, change) {
  const context = await requestContext(project);
  const found = await findRequest(context, id);
  const rule = TRANSITIONS[command];
  if (found.side !== rule.side) {
    throw new Error(`REQUEST-WRONG-SIDE: request:${command} lo hace ${sideName(rule.side)} (${rule.side === "inbound" ? found.request.to.service : found.request.from.service}); `
      + `${context.self.id} es ${sideName(found.side)}`);
  }
  return withMailbox(found.root, async () => {
    const current = await readStoreJson(found.root, inboxPath(id));
    if (!rule.from.includes(current.status)) {
      throw new Error(`REQUEST-STATE: ${id} está ${current.status}; request:${command} sólo se admite desde ${rule.from.join(" o ")}`);
    }
    const { fields = {}, detail = {} } = await change(current, context);
    const at = now.toISOString();
    const actor = { service: context.self.id, session_id: await latestSessionId(context.root), agent_id: agentId };
    // Una respuesta despierta a la otra parte (W4): el emisor al completar o rechazar, el destino al cancelar.
    const next = { ...current, ...fields, ...(rule.wakes ? { wake: pendingWake(current[rule.wakes].service, at) } : {}), status: rule.to, updated_at: at,
      history: [...current.history, { event: command, status: rule.to, actor, at, ...detail }] };
    await writeRequestFile(found.root, inboxPath(id), next, { event: `request:${command}`, actor: agentId });
    return { id, ref: requestRef(next.to.service, id), status: next.status, units: next.units, request: next };
  });
}

const reasonText = (reason, command) => {
  if (typeof reason !== "string" || !reason.trim()) throw new Error(`REQUEST-INVALID: request:${command} exige --reason TEXT`);
  return normalizeUntrustedText(reason, "--reason", { max: 2048 });
};

/**
 * `request:accept --id REQ --units U,…`: el destino liga la petición a units
 * suyas que su planner ya creó con su autoridad (10.0.0). Aceptar otra vez una
 * aceptada sustituye la lista, cuando la replanificación añade o quita units.
 */
export async function acceptRequest({ project = ".", id, units = [], agentId = null, now } = {}) {
  return transition({ project, id, command: "accept", agentId, now }, async (current, context) => {
    const ids = [...new Set(units)];
    if (!ids.length) throw new Error("REQUEST-INVALID: request:accept exige --units con las units que la atienden; créalas antes con work:add");
    const resolveDependency = dependencyResolver(context.root);
    const problems = [];
    for (const unit of ids) {
      const { status, never } = await resolveDependency(unit);
      if (status === null) problems.push(`${unit} no existe en ${context.self.id}`);
      else if (never) problems.push(`${unit} está ${status} y no se va a terminar`);
    }
    if (problems.length) throw new Error(`REQUEST-UNITS-INVALID: ${problems.join("; ")}`);
    // La petición pasa a esperar a esas units: si alguna ya espera, por cualquier camino, a la petición, nadie lo destraba (P4).
    await assertNoWaitCycle(context.listing.services, requestNode(context.self.id, current.id), ids.map((unit) => unitNode(context.self.id, unit)));
    return { fields: { units: ids.sort() }, detail: { units: ids.sort(), previous_units: current.units } };
  });
}

/** `request:reject --id REQ --reason TEXT`: el destino no la va a atender, y dice por qué. */
export async function rejectRequest({ project = ".", id, reason, agentId = null, now } = {}) {
  return transition({ project, id, command: "reject", agentId, now }, async () => {
    const text = reasonText(reason, "reject");
    return { fields: { reason: text }, detail: { reason: text } };
  });
}

const COMMIT = /^[0-9a-f]{7,64}$/i;

/** La evidencia de un resultado: commits que existen en el repo del destino o rutas suyas que existen. */
async function verifiedEvidence(root, refs) {
  const evidence = []; const problems = [];
  for (const ref of [...new Set(refs)]) {
    if (COMMIT.test(ref)) {
      let found = null;
      try { found = git(root, ["cat-file", "-e", `${ref}^{commit}`], { optional: true }); } catch (error) { problems.push(`${ref}: ${error.message}`); continue; }
      if (found === null) problems.push(`${ref} no es un commit de este repositorio`);
      else evidence.push({ kind: "commit", ref });
      continue;
    }
    let relativePath;
    try { relativePath = safeRelativePath(ref, "--evidence"); } catch (error) { problems.push(error.message); continue; }
    if (await exists(underRoot(root, relativePath))) evidence.push({ kind: "path", ref: relativePath });
    else problems.push(`${ref} no existe en el servicio`);
  }
  return { evidence, problems };
}

/**
 * `request:complete --id REQ --result TEXT --evidence REF…`: el destino la da
 * por atendida. Exige sus units en `DONE` —el resultado es lo que entregaron—
 * y evidencia que el emisor pueda usar: commits y contratos.
 */
export async function completeRequest({ project = ".", id, result, evidence = [], agentId = null, now } = {}) {
  return transition({ project, id, command: "complete", agentId, now }, async (current, context) => {
    if (typeof result !== "string" || !result.trim()) throw new Error("REQUEST-INVALID: request:complete exige --result TEXT con lo que se entrega");
    const resolveDependency = dependencyResolver(context.root);
    const open = [];
    for (const unit of current.units) {
      const { status, satisfied } = await resolveDependency(unit);
      if (!satisfied) open.push(`${unit} (${status ?? "inexistente"})`);
    }
    if (open.length) throw new Error(`REQUEST-UNITS-OPEN: ${id} se completa con sus units en DONE; faltan ${open.join(", ")}`);
    if (!evidence.length) throw new Error("REQUEST-INVALID: request:complete exige al menos una --evidence (un commit o una ruta del servicio, p. ej. un contrato)");
    const checked = await verifiedEvidence(context.root, evidence);
    if (checked.problems.length) throw new Error(`REQUEST-EVIDENCE: ${checked.problems.join("; ")}`);
    const text = normalizeUntrustedText(result, "--result");
    return { fields: { result: text, evidence: checked.evidence }, detail: { evidence: checked.evidence.length } };
  });
}

/** `request:cancel --id REQ --reason TEXT`: el emisor ya no la necesita, mientras no esté completada. */
export async function cancelRequest({ project = ".", id, reason, agentId = null, now } = {}) {
  return transition({ project, id, command: "cancel", agentId, now }, async () => {
    const text = reasonText(reason, "cancel");
    return { fields: { reason: text }, detail: { reason: text } };
  });
}

/**
 * `request:verify` (P3, 10.1.0): el buzón es lo que escribieron sus comandos.
 * Falla con cada fichero cambiado por fuera y su remedio, como `work:verify`.
 */
export async function verifyRequestStore({ project = "." } = {}) {
  const root = await resolveProject(project);
  await assertStoreIntegrity(root, { store: REQUEST_STORE });
  return { ok: true, files: (await readArea(root, "inbox")).length + (await readArea(root, "outbox")).length };
}

/**
 * Las peticiones para `next` (E1, 10.1.0): las enviadas con su estado, leído en
 * el destino, y las units de aquí que las esperan; y las recibidas. Null en un
 * proyecto sin buzón, que es lo normal fuera de un ecosistema: `next` no paga
 * el recorrido del ecosistema si no hay nada que leer.
 */
export async function requestsOverview(root, items = []) {
  if (!(await exists(harnessPaths(root).requests))) return null;
  let context;
  try { context = await requestContext(root); } catch (error) { return { error: error.message, outbound: [], inbound: [] }; }
  const waiting = (ref) => items.filter((item) => (item.depends_on ?? []).includes(ref)).map((item) => item.id);
  const outbound = [];
  for (const reference of await readArea(context.root, "outbox")) {
    const sent = await sentRequest(context, reference);
    const ref = requestRef(reference.to.service, reference.id);
    outbound.push({ id: reference.id, ref, to: reference.to.service, status: sent.request?.status ?? null, unit: reference.unit,
      waiting: waiting(ref), wake: sent.request?.wake ?? null, ...(sent.request ? {} : { missing: true }) });
  }
  const inbound = (await readArea(context.root, "inbox")).map((request) => ({ id: request.id, ref: requestRef(context.self.id, request.id),
    from: request.from.service, kind: request.kind, status: request.status, units: request.units, summary: request.summary, wake: request.wake }));
  return { service: context.self.id, outbound, inbound };
}

/** Anota en la petición en qué quedó su despertar (W1, 10.1.0), bajo el lock del buzón que la guarda. */
export async function setRequestWake(root, id, wake) {
  return withMailbox(root, async () => {
    const current = await readStoreJson(root, inboxPath(id));
    if (!current) return null;
    const next = { ...current, wake };
    await writeRequestFile(root, inboxPath(id), next, { event: "request:wake", actor: null });
    return next;
  });
}

/**
 * Lo que este servicio tiene que hacer por peticiones (E1, 12.0.0): las
 * recibidas que nadie atendió (`SENT`) y las enviadas ya resueltas —completada,
 * rechazada o cancelada— que una unit abierta y sin empezar espera en su
 * `depends_on`. Resuelta es lo que dice el grafo de dependencias de `next`
 * (`dependencyResolver`): satisfecha, o que ya no se va a satisfacer.
 */
export async function actionableRequests(root) {
  const context = await requestContext(root);
  const inbound = (await readArea(context.root, "inbox")).filter((request) => request.status === "SENT").map(summaryOf);
  const waiting = [...(await unitLocations(context.root)).values()].map((entry) => entry.item)
    .filter((item) => isOpenStatus(item.status) && !isActiveStatus(item.status));
  const resolve = dependencyResolver(context.root);
  const resolved = [];
  for (const reference of await readArea(context.root, "outbox")) {
    const ref = requestRef(reference.to.service, reference.id);
    const units = waiting.filter((item) => (item.depends_on ?? []).includes(ref)).map((item) => item.id);
    if (!units.length) continue;
    const verdict = await resolve(ref);
    if (verdict.satisfied || verdict.never) resolved.push({ id: reference.id, ref, to: reference.to.service, status: verdict.status, units });
  }
  return { inbound, resolved };
}

/** Cada cuánto mira la espera, y su plazo por defecto. */
export const REQUEST_WAIT = Object.freeze({ poll_seconds: 3, timeout_seconds: 1800 });

/**
 * `nilo request:wait`: bloquea hasta que hay algo para este servicio o vence el
 * plazo, como se espera la salida de un comando (E1, 12.0.0). Hasta 11.x sólo
 * había `request:show`, una lectura puntual: el orchestrator que esperaba no
 * tenía qué esperar y sólo el propietario lo reactivaba. Mira el estado, no los
 * cambios: lo que ya estaba al armar la espera también la despierta. Lee el
 * buzón cada pocos segundos (`fs.watch` no es fiable en OneDrive ni en Windows).
 */
export async function waitForRequests({ project = ".", timeoutSeconds = REQUEST_WAIT.timeout_seconds,
  pollSeconds = REQUEST_WAIT.poll_seconds, sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }) } = {}) {
  if (!(Number.isFinite(timeoutSeconds) && timeoutSeconds >= 0)) throw new Error("--timeout-seconds debe ser un número de segundos (0 o más)");
  const root = await resolveProject(project);
  const started = Date.now();
  for (;;) {
    const found = await actionableRequests(root);
    const elapsed = Date.now() - started;
    const waited = Math.round(elapsed / 1000);
    if (found.inbound.length || found.resolved.length) return { status: "READY", ...found, waited_seconds: waited };
    if (elapsed >= timeoutSeconds * 1000) return { status: "TIMEOUT", inbound: [], resolved: [], waited_seconds: waited };
    await sleep(Math.min(pollSeconds * 1000, timeoutSeconds * 1000 - elapsed));
  }
}
