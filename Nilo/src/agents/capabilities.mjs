import { cp, mkdir, readdir, readFile, stat } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { LOWER_ID, assertString, readJson, writeJsonAtomic } from "#core/json";
import { discoverKnowledge } from "#knowledge/knowledge";
import { exists, harnessPaths, resolveProject, writeManagedJson } from "#core/paths";
import { getWorkItem } from "#work/work-items";
import { assertProviderId } from "#agents/roles";
import { requireApprover } from "#governance/owner-profile";

const ID = LOWER_ID;
const SCOPES = new Set(["PROJECT", "ECOSYSTEM"]);
const RISK_PATTERNS = [
  ["network-download", /\b(curl|wget|Invoke-WebRequest|fetch\s*\(|https?:\/\/)/i],
  ["destructive-filesystem", /\b(rm\s+-rf|Remove-Item\s+.*-Recurse|rmdir\s+\/s)\b/i],
  ["privilege-escalation", /\b(sudo|runas|chmod\s+777)\b/i],
  ["secret-access", /\b(secret|credential|private[_ -]?key|\.env)\b/i],
  ["code-execution", /\b(eval\s*\(|exec\s*\(|child_process|Start-Process)\b/i],
];

async function filesRecursively(root) {
  const value = await stat(root);
  if (value.isFile()) return [root];
  const output = [];
  for (const name of (await readdir(root)).sort()) output.push(...await filesRecursively(join(root, name)));
  return output;
}

async function sourceDigest(source) {
  const files = await filesRecursively(source);
  const hash = createHash("sha256");
  const indicators = new Set();
  let bytes = 0;
  for (const file of files) {
    const content = await readFile(file);
    bytes += content.length;
    hash.update(relative(source, file).replaceAll("\\", "/"));
    hash.update(content);
    if (content.length <= 1024 * 1024) {
      const text = content.toString("utf8");
      for (const [id, pattern] of RISK_PATTERNS) if (pattern.test(text)) indicators.add(id);
    }
  }
  return { sha256: hash.digest("hex"), files: files.length, bytes, risk_indicators: [...indicators].sort() };
}

function capabilityRoot(discovery, scope) {
  return scope === "ECOSYSTEM" ? join(discovery.config.authority_root, ".Nilo", "capabilities")
    : join(discovery.project, ".Nilo", "capabilities");
}

async function loadCatalog(root, scope) {
  const path = join(root, "catalog.json");
  if (!(await exists(path))) return { path, catalog: { schema_version: "1.0.0", scope, entries: [] } };
  return { path, catalog: await readJson(path) };
}

export async function requestSkill({ project = ".", id, need, provider = "any", workItemId } = {}) {
  assertString(id, "id", { pattern: ID });
  assertString(need, "need", { min: 12 });
  assertProviderId(provider);
  const root = await resolveProject(project);
  if (workItemId) await getWorkItem(root, workItemId);
  const request = { schema_version: "1.0.0", request_id: id, need, provider, work_item_id: workItemId ?? null,
    status: "MISSING_CAPABILITY", requested_at: new Date().toISOString() };
  const path = join(root, ".Nilo", "capabilities", "requests", `${id}.json`);
  await mkdir(join(root, ".Nilo", "capabilities", "requests"), { recursive: true });
  if (await exists(path)) throw new Error(`Solicitud de skill existente: ${id}`);
  await writeJsonAtomic(path, request);
  return request;
}

export async function registerSkill({ project = ".", id, source, version, provider = "any", scope = "PROJECT", permissions = [] } = {}) {
  assertString(id, "id", { pattern: ID });
  assertString(version, "version");
  if (!source || !isAbsolute(source)) throw new Error("skills:register requiere --source absoluto");
  assertProviderId(provider);
  if (!SCOPES.has(scope)) throw new Error("scope debe ser PROJECT o ECOSYSTEM");
  if (!Array.isArray(permissions) || permissions.some((item) => typeof item !== "string")) throw new Error("permissions debe ser una lista");
  const root = await resolveProject(project);
  const sourcePath = resolve(source);
  if (!(await exists(sourcePath))) throw new Error(`Fuente de skill inexistente: ${sourcePath}`);
  const discovery = await discoverKnowledge(root);
  if (scope === "ECOSYSTEM" && discovery.config.mode !== "ecosystem") throw new Error("scope ECOSYSTEM requiere modo ecosystem");
  const digest = await sourceDigest(sourcePath);
  const proposal = {
    schema_version: "1.0.0", skill_id: id, version, provider, scope, source: sourcePath,
    source_sha256: digest.sha256, files: digest.files, bytes: digest.bytes,
    permissions: [...new Set(permissions)].sort(), risk_indicators: digest.risk_indicators,
    status: "PROPOSED", grants_install_permission: false, registered_at: new Date().toISOString(),
  };
  const directory = join(root, ".Nilo", "capabilities", "proposals");
  await mkdir(directory, { recursive: true });
  const path = join(directory, `${id}.json`);
  if (await exists(path)) throw new Error(`Propuesta de skill existente: ${id}`);
  await writeJsonAtomic(path, proposal);
  return { ...proposal, proposal: path };
}

export async function approveSkill({ project = ".", id, approvedBy, apply = false } = {}) {
  if (!apply) throw new Error("skills:approve requiere --apply");
  assertString(id, "id", { pattern: ID });
  const root = await resolveProject(project);
  const approver = await requireApprover(root, approvedBy, "approved-by debe ser texto no vacío");
  const proposalPath = join(root, ".Nilo", "capabilities", "proposals", `${id}.json`);
  if (!(await exists(proposalPath))) throw new Error(`Propuesta de skill inexistente: ${id}`);
  const proposal = await readJson(proposalPath);
  const digest = await sourceDigest(proposal.source);
  if (digest.sha256 !== proposal.source_sha256) throw new Error("La fuente de la skill cambió desde su revisión");
  const discovery = await discoverKnowledge(root);
  const catalogRoot = capabilityRoot(discovery, proposal.scope);
  const { path, catalog } = await loadCatalog(catalogRoot, proposal.scope);
  if (catalog.entries.some((entry) => entry.skill_id === id && entry.status === "ACTIVE")) throw new Error(`Skill ya activa: ${id}`);
  const entry = { ...proposal, status: "ACTIVE", approved_by: approver.id, approver, approved_at: new Date().toISOString() };
  await mkdir(catalogRoot, { recursive: true });
  await writeManagedJson(path, { ...catalog, entries: [...catalog.entries, entry] });
  await writeJsonAtomic(proposalPath, { ...proposal, status: "APPROVED", approved_by: approver.id, approver, approved_at: entry.approved_at });
  return entry;
}

async function catalogsForProject(root) {
  const discovery = await discoverKnowledge(root);
  const roots = [{ scope: "PROJECT", root: capabilityRoot(discovery, "PROJECT") }];
  if (discovery.config.mode === "ecosystem") roots.unshift({ scope: "ECOSYSTEM", root: capabilityRoot(discovery, "ECOSYSTEM") });
  const entries = [];
  for (const item of roots) entries.push(...(await loadCatalog(item.root, item.scope)).catalog.entries);
  return entries;
}

export async function listSkills(project = ".") {
  const root = await resolveProject(project);
  return catalogsForProject(root);
}

export async function resolveSkillDecision({ project = ".", decision, provider = "generic", permissions = [] } = {}) {
  assertProviderId(provider);
  if (!decision || !["none", "use", "request"].includes(decision.mode)) throw new Error("skill_decision requiere none/use/request explícito");
  assertString(decision.reason, "skill_decision.reason", { min: 8 });
  if (!Array.isArray(permissions) || permissions.some((entry) => typeof entry !== "string")) throw new Error("permissions debe ser lista");
  if (decision.mode === "none") return { mode: "none", reason: decision.reason, permissions: [] };
  assertString(decision.skill_id, "skill_id", { pattern: ID });
  if (decision.mode === "request") return { mode: "request", reason: decision.reason, skill_id: decision.skill_id, permissions: [], ready: false };
  const entry = [...await listSkills(project)].reverse().find((candidate) => candidate.skill_id === decision.skill_id && candidate.status === "ACTIVE");
  if (!entry) throw new Error(`Skill no aprobada: ${decision.skill_id}`);
  if (entry.provider !== "any" && entry.provider !== provider) throw new Error("Skill incompatible con provider");
  if (decision.version !== entry.version || decision.sha256 !== entry.source_sha256) throw new Error("Skill version/hash no coincide con catálogo");
  if ((await sourceDigest(entry.source)).sha256 !== entry.source_sha256) throw new Error("Skill con drift en fuente");
  const requested = decision.permissions ?? entry.permissions;
  if (!Array.isArray(requested) || requested.some((value) => !entry.permissions.includes(value) || !permissions.includes(value))) {
    throw new Error("Skill excede permisos de catálogo o delegación");
  }
  return { mode: "use", reason: decision.reason, skill_id: entry.skill_id, version: entry.version,
    sha256: entry.source_sha256, permissions: [...new Set(requested)].sort(), ready: true };
}

export async function installSkill({ project = ".", id, target, apply = false } = {}) {
  if (!apply) throw new Error("skills:install requiere --apply");
  assertString(id, "id", { pattern: ID });
  if (!target || !isAbsolute(target)) throw new Error("skills:install requiere --target absoluto");
  const root = await resolveProject(project);
  const entries = await catalogsForProject(root);
  const entry = [...entries].reverse().find((item) => item.skill_id === id && item.status === "ACTIVE");
  if (!entry) throw new Error(`Skill no aprobada: ${id}`);
  const source = resolve(entry.source);
  const current = await sourceDigest(source);
  if (current.sha256 !== entry.source_sha256) throw new Error("La fuente aprobada cambió antes de instalar");
  const destination = resolve(target);
  if (await exists(destination)) throw new Error(`El target ya existe; no se sobrescribe: ${destination}`);
  await mkdir(resolve(destination, ".."), { recursive: true });
  await cp(source, destination, { recursive: true, errorOnExist: true, force: false });
  const installed = await sourceDigest(destination);
  const receipt = { schema_version: "1.0.0", installation_id: randomUUID(), skill_id: id, version: entry.version,
    provider: entry.provider, source_sha256: entry.source_sha256, target: destination,
    installed_sha256: installed.sha256, generated_mirror: true, canonical_authority: "harness",
    installed_at: new Date().toISOString() };
  const directory = join(harnessPaths(root).runtime, "capabilities", "installations");
  await mkdir(directory, { recursive: true });
  await writeJsonAtomic(join(directory, `${receipt.installation_id}.json`), receipt);
  return receipt;
}

export async function skillDoctor(project = ".") {
  const root = await resolveProject(project);
  const entries = await catalogsForProject(root);
  const errors = [];
  for (const entry of entries) {
    if (entry.status !== "ACTIVE") continue;
    if (!(await exists(entry.source))) errors.push(`${entry.skill_id}: fuente ausente`);
    else if ((await sourceDigest(entry.source)).sha256 !== entry.source_sha256) errors.push(`${entry.skill_id}: fuente cambió`);
  }
  const receiptsPath = join(harnessPaths(root).runtime, "capabilities", "installations");
  const receipts = (await exists(receiptsPath)) ? (await readdir(receiptsPath)).filter((name) => name.endsWith(".json")) : [];
  for (const name of receipts) {
    const receipt = await readJson(join(receiptsPath, name));
    if (!(await exists(receipt.target))) errors.push(`${receipt.skill_id}: mirror instalado ausente`);
    else if ((await sourceDigest(receipt.target)).sha256 !== receipt.installed_sha256) errors.push(`${receipt.skill_id}: drift en mirror del proveedor`);
  }
  return { ok: errors.length === 0, errors, active: entries.filter((entry) => entry.status === "ACTIVE").length, installations: receipts.length };
}
