import { copyFile, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { discoverKnowledge } from "./knowledge.mjs";
import { canonicalJson, readJson, sha256, writeJsonAtomic } from "./json.mjs";
import { exists, resolveProject } from "./paths.mjs";
import { renderTemplate } from "./templates.mjs";
import { PRODUCT_NAME, VERSION } from "./version.mjs";
import { ownershipDocument, PROVIDER_IDS, ROLE_IDS, roleCatalogDocument } from "./roles.mjs";

const TARGET_VERSION = "2.0.0";
const LEGACY_CONFIGS = new Set(["1.5.0", "1.6.0", "1.7.0", "2.0.0"]);

function normalized(path) { return path.replaceAll("\\", "/"); }
function storageConfig(scope) {
  return { schema_version: TARGET_VERSION, scope, intake: { enabled: true, max_signal_bytes: 1048576,
    deduplication: "stable-fingerprint", trust_assignment: "harness-untrusted" },
  investigation: { mode: "deterministic-read-only", max_scan_files: 2000, raw_content_in_context: false },
  automation: { enabled: false, interval_seconds: 60 }, retention: { resolved_days: 90, raw_evidence_days: 30 } };
}

function transformConfig(config) {
  if (!LEGACY_CONFIGS.has(config.schema_version)) throw new Error(`upgrade no reconoce config ${config.schema_version}`);
  return {
    ...config,
    schema_version: TARGET_VERSION,
    paths: { ...config.paths, storage: ".harness/storage", connectors: ".harness/connectors", roles: ".harness/roles" },
    signal_storage: { authority: "harness-only", local_path: ".harness/storage", automatic_processing: "scheduled-one-shot",
      automatic_investigation: "preliminary-read-only", executable_work_requires_approval: true },
    execution: { mode: "approval-required", automatic_actions: "internal-read-only", external_processes: "exact-human-approval",
      shell: "forbidden", inherit_environment: false,
      network: { default: "deny", unenforced: "fail-closed", unrestricted_requires_explicit_override: true },
      approval: { single_use: true, default_ttl_seconds: 900, binds_candidate_and_worktree: true } },
    connectors: { authority: "harness-only", unknown: "blocked", drift: "blocked", approval: "owner-required-expiring" },
  };
}

async function transformedIndex(path) {
  if (!(await exists(path))) return { schema_version: TARGET_VERSION, updated_at: null, records: [] };
  const index = await readJson(path);
  return { ...index, schema_version: TARGET_VERSION, records: (index.records ?? []).map((entry) => {
    const next = { ...entry, trust: entry.trust ?? "UNTRUSTED" };
    if (next.summary !== undefined) { next.summary_sha256 = sha256(String(next.summary)); delete next.summary; }
    return next;
  }) };
}

async function transformedCatalog(path, scope) {
  if (!(await exists(path))) return { schema_version: TARGET_VERSION, scope, entries: [] };
  const catalog = await readJson(path);
  return { ...catalog, schema_version: TARGET_VERSION, entries: (catalog.entries ?? []).map((entry) => ({ ...entry,
    trust: entry.trust ?? (entry.status === "ACTIVE" ? "REVIEWED" : "UNTRUSTED") })) };
}

async function transformedKnowledgeConfig(path, root) {
  const config = await readJson(path);
  const portable = (value, fallback) => {
    const absolute = value ? (isAbsolute(value) ? value : resolve(root, value)) : fallback;
    return normalized(relative(root, absolute) || ".");
  };
  return { ...config, schema_version: TARGET_VERSION,
    ecosystem_root: portable(config.ecosystem_root, root), authority_root: portable(config.authority_root, root) };
}

function target(root, path, content, kind = "harness", label = "project") {
  return { root, label, path: join(root, path), relative_path: normalized(path), content: Buffer.isBuffer(content) ? content : Buffer.from(content), kind };
}

async function buildTargets(discovery, config) {
  const context = { projectName: config.project?.name ?? "Project", docsProfile: config.documentation?.profile ?? "standard",
    date: new Date().toISOString().slice(0, 10), docsRoot: ".harness/docs" };
  const nextConfig = transformConfig(config);
  const targets = [
    target(discovery.project, ".harness/config.json", `${JSON.stringify(nextConfig, null, 2)}\n`),
    target(discovery.project, ".harness/schema/config.schema.json", await renderTemplate("harness/config.schema.json", context)),
    target(discovery.project, ".harness/schema/knowledge.schema.json", await renderTemplate("harness/knowledge.schema.json", context)),
    target(discovery.project, ".harness/schema/storage-record.schema.json", await renderTemplate("harness/storage-record.schema.json", context)),
    target(discovery.project, ".harness/schema/knowledge-catalog.schema.json", await renderTemplate("harness/knowledge-catalog.schema.json", context)),
    target(discovery.project, ".harness/schema/connector-catalog.schema.json", await renderTemplate("harness/connector-catalog.schema.json", context)),
    target(discovery.project, ".harness/schema/execution-proposal.schema.json", await renderTemplate("harness/execution-proposal.schema.json", context)),
    target(discovery.project, ".harness/schema/execution-approval.schema.json", await renderTemplate("harness/execution-approval.schema.json", context)),
    target(discovery.project, ".harness/schema/role-catalog.schema.json", await renderTemplate("harness/role-catalog.schema.json", context)),
    target(discovery.project, ".harness/schema/agent-session.schema.json", await renderTemplate("harness/agent-session.schema.json", context)),
    target(discovery.project, ".harness/schema/delegation.schema.json", await renderTemplate("harness/delegation.schema.json", context)),
    target(discovery.project, ".harness/schema/work-item.schema.json", await renderTemplate("harness/work-item.schema.json", context)),
    target(discovery.project, ".harness/storage/config.json", `${JSON.stringify(storageConfig("PROJECT"), null, 2)}\n`),
    target(discovery.project, ".harness/storage/index/records.json", `${JSON.stringify(await transformedIndex(join(discovery.project, ".harness/storage/index/records.json")), null, 2)}\n`),
    target(discovery.project, ".harness/storage/.gitignore", "inbox/\nrecords/\nevidence/\nindex/\narchive/\nquarantine/\nautomation/\n"),
    target(discovery.project, ".harness/connectors/catalog.json", `${JSON.stringify(await transformedCatalog(join(discovery.project, ".harness/connectors/catalog.json"), "PROJECT"), null, 2)}\n`),
    target(discovery.project, ".harness/knowledge/project/catalog.json", `${JSON.stringify(await transformedCatalog(join(discovery.project, ".harness/knowledge/project/catalog.json"), "PROJECT"), null, 2)}\n`),
    target(discovery.project, "AGENTS.md", await renderTemplate("root/AGENTS.md", context), "integration"),
    target(discovery.project, "CLAUDE.md", await renderTemplate("root/CLAUDE.md", context), "integration"),
    target(discovery.project, ".harness/roles/catalog.json", `${JSON.stringify(roleCatalogDocument(), null, 2)}\n`),
    target(discovery.project, ".harness/ownership.json", `${JSON.stringify(ownershipDocument(), null, 2)}\n`),
    target(discovery.project, ".harness/ROLES.md", await renderTemplate("harness/ROLES.md", context)),
  ];
  for (const role of ROLE_IDS) {
    targets.push(target(discovery.project, `.harness/prompts/${role}.md`, await renderTemplate(`prompts/${role}.md`, context)));
    for (const provider of PROVIDER_IDS) targets.push(target(discovery.project, `.harness/profiles/${provider}/${role}.md`,
      await renderTemplate(`profiles/${provider}/${role}.md`, context)));
  }
  const projectKnowledgeConfig = join(discovery.project, ".harness/knowledge/config.json");
  if (await exists(projectKnowledgeConfig)) targets.push(target(discovery.project, ".harness/knowledge/config.json",
    `${JSON.stringify(await transformedKnowledgeConfig(projectKnowledgeConfig, discovery.project), null, 2)}\n`));
  if (discovery.config.mode === "ecosystem" && discovery.authority !== discovery.project) {
    targets.push(
      target(discovery.authority, ".harness/storage/config.json", `${JSON.stringify(storageConfig("ECOSYSTEM"), null, 2)}\n`, "harness", "authority"),
      target(discovery.authority, ".harness/storage/index/records.json", `${JSON.stringify(await transformedIndex(join(discovery.authority, ".harness/storage/index/records.json")), null, 2)}\n`, "harness", "authority"),
      target(discovery.authority, ".harness/storage/.gitignore", "inbox/\nrecords/\nevidence/\nindex/\narchive/\nquarantine/\nautomation/\n", "harness", "authority"),
      target(discovery.authority, ".harness/connectors/catalog.json", `${JSON.stringify(await transformedCatalog(join(discovery.authority, ".harness/connectors/catalog.json"), "ECOSYSTEM"), null, 2)}\n`, "harness", "authority"),
      target(discovery.authority, ".harness/knowledge/shared/catalog.json", `${JSON.stringify(await transformedCatalog(join(discovery.authority, ".harness/knowledge/shared/catalog.json"), "ECOSYSTEM"), null, 2)}\n`, "harness", "authority"),
    );
    const authorityKnowledgeConfig = join(discovery.authority, ".harness/knowledge/config.json");
    if (await exists(authorityKnowledgeConfig)) targets.push(target(discovery.authority, ".harness/knowledge/config.json",
      `${JSON.stringify(await transformedKnowledgeConfig(authorityKnowledgeConfig, discovery.authority), null, 2)}\n`, "harness", "authority"));
  }
  return targets;
}

async function currentHash(path) { return (await exists(path)) ? sha256(await readFile(path)) : null; }

async function writeBytesAtomic(path, content) {
  await mkdir(resolve(path, ".."), { recursive: true });
  const temporary = `${path}.migration-${randomSuffix()}.tmp`;
  let handle;
  try {
    handle = await open(temporary, "wx");
    await handle.writeFile(content); await handle.sync(); await handle.close(); handle = undefined;
    await rename(temporary, path);
  } finally {
    if (handle) await handle.close();
    await rm(temporary, { force: true });
  }
}

function randomSuffix() { return randomUUID(); }

async function buildManifest(root, targets) {
  const path = join(root, ".harness", "manifest.json");
  const manifest = (await exists(path)) ? await readJson(path) : { schema_version: "2.0.0", product: {}, installed_at: new Date().toISOString(), docs_root: ".harness/docs", managed: [] };
  manifest.schema_version = "2.0.0";
  manifest.product = { name: PRODUCT_NAME, version: VERSION };
  manifest.managed ??= [];
  for (const item of targets.filter((candidate) => candidate.root === root)) {
    const digest = sha256(item.content);
    const entry = manifest.managed.find((candidate) => candidate.path === item.relative_path);
    if (entry) Object.assign(entry, { sha256: digest, kind: item.kind });
    else manifest.managed.push({ path: item.relative_path, sha256: digest, kind: item.kind });
  }
  manifest.managed.sort((a, b) => a.path.localeCompare(b.path));
  return { path, content: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`) };
}

export async function planUpgrade({ project = "." } = {}) {
  const root = await resolveProject(project);
  const discovery = await discoverKnowledge(root);
  const configPath = join(discovery.project, ".harness", "config.json");
  const config = await readJson(configPath);
  const targets = await buildTargets(discovery, config);
  const projectManifest = await buildManifest(discovery.project, targets);
  targets.push(target(discovery.project, ".harness/manifest.json", projectManifest.content));
  if (discovery.authority !== discovery.project && await exists(join(discovery.authority, ".harness", "manifest.json"))) {
    const authorityManifest = await buildManifest(discovery.authority, targets);
    targets.push(target(discovery.authority, ".harness/manifest.json", authorityManifest.content, "harness", "authority"));
  }
  const actions = [];
  for (const item of targets) {
    const before = await currentHash(item.path);
    const after = sha256(item.content);
    actions.push({ label: item.label, root: item.root, path: item.relative_path, action: before === after ? "noop" : before ? "update" : "create",
      before_sha256: before, after_sha256: after, kind: item.kind });
  }
  const planBody = { schema_version: TARGET_VERSION, migration: "1.5-1.9-to-2.0", project: discovery.project,
    mode: discovery.config.mode, from: config.schema_version, to: TARGET_VERSION, actions, created_at: new Date().toISOString() };
  return { ...planBody, plan_sha256: sha256(planBody), applied: false, idempotent: actions.every((entry) => entry.action === "noop"), _targets: targets };
}

async function createBackup(plan) {
  const backupId = `${new Date().toISOString().replace(/[:.]/g, "-")}-${plan.plan_sha256.slice(0, 12)}`;
  const backupRoot = join(plan.project, ".harness", "runtime", "upgrades", TARGET_VERSION, backupId);
  const entries = [];
  for (const item of plan._targets) {
    const existed = await exists(item.path);
    const backupPath = join(backupRoot, "raw", item.label, item.relative_path);
    let digest = null;
    if (existed) {
      await mkdir(resolve(backupPath, ".."), { recursive: true });
      await copyFile(item.path, backupPath);
      digest = sha256(await readFile(backupPath));
      if (digest !== sha256(await readFile(item.path))) throw new Error(`backup no verificable: ${item.relative_path}`);
    }
    entries.push({ label: item.label, target_root: item.root, relative_path: item.relative_path, existed,
      source_sha256: existed ? digest : null, backup_path: existed ? normalized(relative(backupRoot, backupPath)) : null, backup_sha256: digest });
  }
  const body = { schema_version: TARGET_VERSION, backup_id: backupId, migration_plan_sha256: plan.plan_sha256,
    created_at: new Date().toISOString(), entries };
  const manifest = { ...body, manifest_sha256: sha256(body) };
  await writeJsonAtomic(join(backupRoot, "backup-manifest.json"), manifest);
  await verifyBackup(backupRoot);
  return { backupRoot, manifest };
}

export async function verifyBackup(backupRoot) {
  const manifest = await readJson(join(backupRoot, "backup-manifest.json"));
  const { manifest_sha256, ...body } = manifest;
  if (sha256(body) !== manifest_sha256) throw new Error("backup manifest modificado");
  for (const entry of manifest.entries) {
    if (!entry.existed) continue;
    const path = join(backupRoot, entry.backup_path);
    if (!(await exists(path)) || sha256(await readFile(path)) !== entry.backup_sha256) throw new Error(`backup corrupto: ${entry.relative_path}`);
  }
  return { ok: true, entries: manifest.entries.length, manifest_sha256 };
}

export async function applyUpgrade({ project = ".", apply = false } = {}) {
  const plan = await planUpgrade({ project });
  const publicPlan = Object.fromEntries(Object.entries(plan).filter(([key]) => key !== "_targets"));
  if (!apply) return publicPlan;
  if (plan.idempotent) return { ...publicPlan, applied: true, idempotent: true, backup: null };
  const { backupRoot } = await createBackup(plan);
  try {
    for (const item of plan._targets) {
      if (sha256(item.content) === await currentHash(item.path)) continue;
      await writeBytesAtomic(item.path, item.content);
      if (sha256(await readFile(item.path)) !== sha256(item.content)) throw new Error(`post-write hash incorrecto: ${item.relative_path}`);
    }
  } catch (error) {
    await restoreBackup(backupRoot);
    throw new Error(`${error.message}; rollback automático verificado`);
  }
  const receipt = { schema_version: TARGET_VERSION, migration: plan.migration, plan_sha256: plan.plan_sha256,
    backup: backupRoot, applied_at: new Date().toISOString(), actions: plan.actions.filter((entry) => entry.action !== "noop") };
  await writeJsonAtomic(join(backupRoot, "apply-receipt.json"), receipt);
  return { ...publicPlan, applied: true, idempotent: false, backup: backupRoot, receipt };
}

function resolveBackupRoot(project, backup) {
  if (!backup || !isAbsolute(backup)) throw new Error("upgrade:rollback requiere --backup absoluto");
  const allowed = join(project, ".harness", "runtime", "upgrades", TARGET_VERSION);
  const resolved = resolve(backup);
  const child = relative(allowed, resolved);
  if (child.startsWith("..") || isAbsolute(child)) throw new Error("backup fuera del directorio de upgrades 2.0");
  return resolved;
}

export async function rollbackUpgrade({ project = ".", backup, apply = false } = {}) {
  const root = await resolveProject(project);
  const backupRoot = resolveBackupRoot(root, backup);
  await verifyBackup(backupRoot);
  const manifest = await readJson(join(backupRoot, "backup-manifest.json"));
  const actions = manifest.entries.map((entry) => ({ target: join(entry.target_root, entry.relative_path), action: entry.existed ? "restore" : "remove-created",
    expected_sha256: entry.backup_sha256 }));
  if (!apply) return { applied: false, backup: backupRoot, actions };
  await restoreBackup(backupRoot);
  const receipt = { schema_version: TARGET_VERSION, backup: backupRoot, rolled_back_at: new Date().toISOString(), actions };
  await writeJsonAtomic(join(backupRoot, "rollback-receipt.json"), receipt);
  return { applied: true, backup: backupRoot, actions, receipt };
}

async function restoreBackup(backupRoot) {
  await verifyBackup(backupRoot);
  const manifest = await readJson(join(backupRoot, "backup-manifest.json"));
  for (const entry of [...manifest.entries].reverse()) {
    const targetPath = join(entry.target_root, entry.relative_path);
    if (entry.existed) {
      const source = join(backupRoot, entry.backup_path);
      await writeBytesAtomic(targetPath, await readFile(source));
      if (sha256(await readFile(targetPath)) !== entry.backup_sha256) throw new Error(`rollback no verificable: ${entry.relative_path}`);
    } else await rm(targetPath, { force: true });
  }
  return { ok: true, entries: manifest.entries.length };
}
