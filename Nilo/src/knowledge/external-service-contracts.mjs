import { access, readFile } from "node:fs/promises";
import { constants } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { UPPER_ID, assertObject, assertString, canonicalJson, readJson, sha256, writeJsonAtomic } from "#core/json";
import { exists, resolveProject } from "#core/paths";
import { discoverKnowledge } from "#knowledge/knowledge";
import { scmFor } from "#core/scm";

const ID = UPPER_ID;
const REVISION = /^[0-9a-f]{40,64}$/i;

function fail(message) { throw new Error(`EXTERNAL-SERVICE-CONTRACT-INVALID: ${message}`); }
function strings(value, label, { min = 0 } = {}) {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || !entry.trim())) fail(`${label} debe ser una lista de textos no vacíos`);
  const result = [...new Set(value.map((entry) => entry.trim()))].sort();
  if (result.length < min) fail(`${label} exige al menos ${min} entrada${min === 1 ? "" : "s"}`);
  return result;
}
function childOf(root, target) {
  const child = relative(root, target);
  return child && !child.startsWith("..") && !isAbsolute(child);
}
function immutableDocument(contract) {
  const { contract_sha256, ...unsigned } = contract;
  return sha256(canonicalJson(unsigned));
}
/** Los bytes de `path` en la revisión del servicio, o el fallo que dice que esa revisión no se puede leer. */
function revisionBytes(scm, revision, path) {
  const bytes = scm.blobAt(revision, path);
  if (bytes === null) fail(`source.revision no es un commit resoluble: ${revision}:${path}`);
  return bytes;
}

export async function validateExternalServiceContract(project, value, { checkFiles = true } = {}) {
  const root = await resolveProject(project);
  const contract = assertObject(value, "external-service-contract");
  if (contract.schema_version !== "1.0.0") fail(`schema_version desconocida: ${contract.schema_version}`);
  assertString(contract.id, "external-service-contract.id", { pattern: ID });
  const source = assertObject(contract.source, "external-service-contract.source");
  assertString(source.id, "external-service-contract.source.id", { pattern: ID });
  assertString(source.root, "external-service-contract.source.root");
  if (!REVISION.test(source.revision ?? "")) fail("source.revision debe ser un SHA o digest hexadecimal");
  const discovery = await discoverKnowledge(root);
  const ecosystem = resolve(root, discovery.config.ecosystem_root ?? ".");
  const sourceRoot = resolve(root, source.root);
  if (!childOf(ecosystem, sourceRoot) || sourceRoot === root) fail("source.root debe nombrar un servicio hermano dentro del ecosistema, no la raíz de gobierno");
  const paths = strings(contract.observed_paths, "observed_paths", { min: 1 });
  const observations = assertObject(contract.observations, "external-service-contract.observations");
  for (const key of ["operation", "request_response", "identity", "authorization", "network"]) {
    const observation = assertObject(observations[key], `observations.${key}`);
    assertString(observation.detail, `observations.${key}.detail`, { min: 3 });
    if (!paths.includes(observation.source_path)) fail(`observations.${key}.source_path debe estar en observed_paths`);
  }
  assertString(contract.observed_at, "external-service-contract.observed_at", { min: 10 });
  if (!Number.isFinite(Date.parse(contract.observed_at))) fail("observed_at debe ser ISO válido");
  assertString(contract.expires_at, "external-service-contract.expires_at", { min: 10 });
  if (!Number.isFinite(Date.parse(contract.expires_at))) fail("expires_at debe ser ISO válido");
  if (Date.parse(contract.expires_at) <= Date.now()) throw new Error(`EXTERNAL-SERVICE-CONTRACT-EXPIRED: ${contract.id}`);
  const pathHashes = {};
  if (checkFiles) {
    const scm = scmFor(sourceRoot);
    if (!scm.hasRevision(source.revision)) fail(`source.revision no es un commit resoluble: ${source.revision}^{commit}`);
    for (const path of paths) {
      const target = resolve(sourceRoot, path);
      if (!childOf(sourceRoot, target)) fail(`observed_paths sale de source.root: ${path}`);
      const bytes = revisionBytes(scm, source.revision, path);
      pathHashes[path] = sha256(bytes);
      if (contract.observed_path_sha256?.[path] && contract.observed_path_sha256[path] !== pathHashes[path]) fail(`observed_paths fue mutada en la revisión: ${path}`);
    }
  }
  if (contract.observed_path_sha256 !== undefined && (typeof contract.observed_path_sha256 !== "object" || paths.some((path) => !REVISION.test(contract.observed_path_sha256[path] ?? "") || !pathHashes[path]))) fail("observed_path_sha256 debe cubrir cada ruta observada");
  const normalized = { ...contract, observed_paths: paths, observed_path_sha256: pathHashes, source: { ...source, root: relative(root, sourceRoot).replaceAll("\\", "/") } };
  const digest = immutableDocument(normalized);
  if (contract.contract_sha256 !== undefined && contract.contract_sha256 !== digest) fail("contract_sha256 no coincide; la evidencia fue mutada");
  return { ...normalized, contract_sha256: digest };
}

export async function recordExternalServiceContract({ project = ".", contract } = {}) {
  const root = await resolveProject(project);
  const valid = await validateExternalServiceContract(root, contract);
  const directory = join(root, ".Nilo", "knowledge", "external-contracts");
  const path = join(directory, `${valid.id}.json`);
  if (await exists(path)) {
    const existing = await readJson(path);
    if (existing.contract_sha256 !== valid.contract_sha256) throw new Error(`EXTERNAL-SERVICE-CONTRACT-IMMUTABLE: ${valid.id} ya existe; crea un ID nuevo para otra revisión`);
    return existing;
  }
  await writeJsonAtomic(path, valid);
  return valid;
}

export async function readExternalServiceContract({ project = ".", id } = {}) {
  if (!ID.test(id ?? "")) fail("id inválido");
  const root = await resolveProject(project);
  const path = join(root, ".Nilo", "knowledge", "external-contracts", `${id}.json`);
  if (!(await exists(path))) throw new Error(`EXTERNAL-SERVICE-CONTRACT-NOT-FOUND: ${id}`);
  return validateExternalServiceContract(root, await readJson(path));
}

export async function validateExternalContractsForUnit({ project = ".", unit } = {}) {
  const refs = unit?.external_contract_refs ?? [];
  const contracts = [];
  for (const ref of refs) {
    const contract = await readExternalServiceContract({ project, id: ref.contract_id });
    if (contract.source.id !== ref.service_id) throw new Error(`EXTERNAL-CONTRACT-SERVICE-MISMATCH: ${ref.contract_id} no pertenece a ${ref.service_id}`);
    for (const aspect of ref.required_aspects) if (!Object.hasOwn(contract.observations, aspect)) throw new Error(`EXTERNAL-CONTRACT-COVERAGE-MISSING: ${ref.contract_id} no observa ${aspect}`);
    contracts.push({ contract_id: contract.id, service_id: contract.source.id, contract_sha256: contract.contract_sha256, limits: contract.observations });
  }
  return contracts;
}
