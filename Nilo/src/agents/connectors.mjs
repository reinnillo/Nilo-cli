import { readFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { LOWER_ID, assertString, readJson, sha256 } from "#core/json";
import { discoverKnowledge } from "#knowledge/knowledge";
import { exists, resolveProject, writeManagedJson } from "#core/paths";
import { requireApprover } from "#governance/owner-profile";

const ID = LOWER_ID;
const SCOPES = new Set(["PROJECT", "ECOSYSTEM"]);
const OPERATION_TYPES = new Set(["read", "write", "network", "shell", "iam", "secret", "destructive"]);

function connectorRoot(discovery, scope) {
  return scope === "ECOSYSTEM" ? join(discovery.authority, ".Nilo", "connectors")
    : join(discovery.project, ".Nilo", "connectors");
}

async function catalogFor(discovery, scope) {
  const root = connectorRoot(discovery, scope);
  const path = join(root, "catalog.json");
  if (!(await exists(path))) return { path, catalog: { schema_version: "2.0.0", scope, entries: [] } };
  return { path, catalog: await readJson(path) };
}

function validateDescriptor(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("descriptor de connector debe ser objeto JSON");
  assertString(value.id, "connector id", { pattern: ID });
  assertString(value.version, "connector version");
  if (!Array.isArray(value.operations) || !value.operations.length) throw new Error("connector operations debe ser una lista no vacía");
  for (const operation of value.operations) {
    assertString(operation.id, "operation id", { pattern: ID });
    if (!OPERATION_TYPES.has(operation.type)) throw new Error(`operation type inválido: ${operation.type}`);
    if (operation.type !== "read" && operation.requires_human_approval !== true) {
      throw new Error(`${operation.id}: operación ${operation.type} debe exigir aprobación humana`);
    }
  }
  if (!Array.isArray(value.endpoints) || value.endpoints.some((entry) => typeof entry !== "string")) throw new Error("connector endpoints debe ser una lista");
  if (!Array.isArray(value.permissions) || value.permissions.some((entry) => typeof entry !== "string")) throw new Error("connector permissions debe ser una lista");
  if (!Array.isArray(value.secret_names) || value.secret_names.some((entry) => typeof entry !== "string" || /[=:]/.test(entry))) {
    throw new Error("connector secret_names sólo admite nombres, nunca valores");
  }
  return value;
}

export async function registerConnector({ project = ".", source, scope = "PROJECT" } = {}) {
  if (!source || !isAbsolute(source)) throw new Error("connectors:register requiere --source absoluto");
  scope = scope.toUpperCase();
  if (!SCOPES.has(scope)) throw new Error("scope debe ser PROJECT o ECOSYSTEM");
  const root = await resolveProject(project);
  const discovery = await discoverKnowledge(root);
  if (scope === "ECOSYSTEM" && discovery.config.mode !== "ecosystem") throw new Error("scope ECOSYSTEM requiere modo ecosystem");
  const sourcePath = resolve(source);
  const bytes = await readFile(sourcePath);
  const descriptor = validateDescriptor(JSON.parse(bytes.toString("utf8")));
  const proposal = { schema_version: "2.0.0", connector_id: descriptor.id, version: descriptor.version, scope,
    source: sourcePath, source_sha256: sha256(bytes), descriptor, status: "PROPOSED",
    registered_at: new Date().toISOString(), approved_by: null, approved_at: null, review_expires_at: null };
  const { path, catalog } = await catalogFor(discovery, scope);
  if (catalog.entries.some((entry) => entry.connector_id === descriptor.id && entry.status !== "REVOKED")) {
    throw new Error(`connector ya registrado: ${descriptor.id}`);
  }
  await writeManagedJson(path, { ...catalog, entries: [...catalog.entries, proposal].sort((a, b) => a.connector_id.localeCompare(b.connector_id)) });
  return { ...proposal, catalog: relative(root, path).replaceAll("\\", "/") };
}

async function findConnector(root, id) {
  const discovery = await discoverKnowledge(root);
  const locations = [{ scope: "PROJECT", ...(await catalogFor(discovery, "PROJECT")) }];
  if (discovery.config.mode === "ecosystem") locations.unshift({ scope: "ECOSYSTEM", ...(await catalogFor(discovery, "ECOSYSTEM")) });
  const matches = [];
  for (const location of locations) {
    const entry = location.catalog.entries.find((candidate) => candidate.connector_id === id && candidate.status !== "REVOKED");
    if (entry) matches.push({ location, entry });
  }
  if (matches.length !== 1) throw new Error(matches.length ? `connector ambiguo: ${id}` : `connector no encontrado: ${id}`);
  return matches[0];
}

export async function approveConnector({ project = ".", id, approvedBy, expiresInSeconds = 7_776_000, apply = false } = {}) {
  if (!apply) throw new Error("connectors:approve requiere --apply");
  assertString(id, "id", { pattern: ID });
  if (!Number.isInteger(expiresInSeconds) || expiresInSeconds < 3600 || expiresInSeconds > 31_536_000) throw new Error("expires-in fuera de rango");
  const root = await resolveProject(project);
  const approver = await requireApprover(root, approvedBy, "approved-by debe ser texto no vacío");
  const { location, entry } = await findConnector(root, id);
  const bytes = await readFile(entry.source);
  if (sha256(bytes) !== entry.source_sha256) throw new Error("fuente del connector cambió desde la revisión");
  validateDescriptor(JSON.parse(bytes.toString("utf8")));
  const approvedAt = new Date();
  const next = { ...entry, status: "ACTIVE", approved_by: approver.id, approver, approved_at: approvedAt.toISOString(),
    review_expires_at: new Date(approvedAt.getTime() + expiresInSeconds * 1000).toISOString() };
  location.catalog.entries = location.catalog.entries.map((candidate) => candidate.connector_id === id ? next : candidate);
  await writeManagedJson(location.path, location.catalog);
  return next;
}

export async function revokeConnector({ project = ".", id, approvedBy, reason, apply = false } = {}) {
  if (!apply) throw new Error("connectors:revoke requiere --apply");
  assertString(reason, "reason", { min: 8 });
  const root = await resolveProject(project);
  const approver = await requireApprover(root, approvedBy, "approved-by debe ser texto no vacío");
  const { location, entry } = await findConnector(root, id);
  const next = { ...entry, status: "REVOKED", revoked_by: approver.id, revoker: approver, revoked_at: new Date().toISOString(), revoke_reason: reason.trim() };
  location.catalog.entries = location.catalog.entries.map((candidate) => candidate.connector_id === id ? next : candidate);
  await writeManagedJson(location.path, location.catalog);
  return next;
}

export async function listConnectors(project = ".") {
  const root = await resolveProject(project);
  const discovery = await discoverKnowledge(root);
  const entries = [...(await catalogFor(discovery, "PROJECT")).catalog.entries];
  if (discovery.config.mode === "ecosystem") entries.unshift(...(await catalogFor(discovery, "ECOSYSTEM")).catalog.entries);
  return entries;
}

export async function connectorDoctor(project = ".") {
  const entries = await listConnectors(project);
  const errors = [];
  const warnings = [];
  for (const entry of entries) {
    if (entry.status === "REVOKED") continue;
    if (!(await exists(entry.source))) { errors.push(`${entry.connector_id}: fuente ausente`); continue; }
    const bytes = await readFile(entry.source);
    if (sha256(bytes) !== entry.source_sha256) errors.push(`${entry.connector_id}: fuente cambió`);
    try { validateDescriptor(JSON.parse(bytes.toString("utf8"))); } catch (error) { errors.push(`${entry.connector_id}: ${error.message}`); }
    if (entry.status !== "ACTIVE") warnings.push(`${entry.connector_id}: no aprobado`);
    if (entry.status === "ACTIVE" && (!Number.isFinite(Date.parse(entry.review_expires_at)) || Date.parse(entry.review_expires_at) <= Date.now())) {
      warnings.push(`${entry.connector_id}: revisión expirada; ejecución permitida con recibo no verificado`);
    }
  }
  return { ok: errors.length === 0, entries: entries.length, active: entries.filter((entry) => entry.status === "ACTIVE").length, errors, warnings };
}

export async function requireActiveConnector(project, id, operationId) {
  const root = await resolveProject(project);
  const { entry } = await findConnector(root, id);
  if (entry.status !== "ACTIVE") throw new Error(`connector no activo: ${id}`);
  if (!(await exists(entry.source))) throw new Error(`fuente del connector ausente: ${id}`);
  const bytes = await readFile(entry.source);
  if (sha256(bytes) !== entry.source_sha256) throw new Error(`connector cambió desde su aprobación: ${id}`);
  const descriptor = validateDescriptor(JSON.parse(bytes.toString("utf8")));
  if (sha256(descriptor) !== sha256(entry.descriptor)) throw new Error(`connector descriptor drift: ${id}`);
  const operation = entry.descriptor.operations.find((candidate) => candidate.id === operationId);
  if (!operation) throw new Error(`operación no declarada por connector ${id}: ${operationId}`);
  const reviewExpired = !Number.isFinite(Date.parse(entry.review_expires_at)) || Date.parse(entry.review_expires_at) <= Date.now();
  return { entry, operation, receipt: {
    connector_id: entry.connector_id,
    review_status: reviewExpired ? "EXPIRED_UNVERIFIED" : "CURRENT",
    warning: reviewExpired ? "connector review expired; execution allowed with explicit UNVERIFIED receipt" : null,
  } };
}
