import { copyFile, mkdir, open, readFile, readdir, realpath, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { discoverKnowledge } from "./knowledge.mjs";
import { canonicalJson, readJson, sha256, writeJsonAtomic } from "./json.mjs";
import { exists, resolveProject, safeRelativePath, underRoot } from "./paths.mjs";
import { renderRolePrompt, renderTemplate } from "./templates.mjs";
import { PRODUCT_NAME, VERSION } from "./version.mjs";
import { ownershipDocument, PROVIDER_IDS, RETIRED_ROLE_IDS, RETIRED_ROLE_REPLACEMENT, ROLE_IDS, roleCatalogDocument } from "./roles.mjs";
import { buildInitiativesWorkspace, inspectInitiativesWorkspace, snapshotQueue, validateInitiativesWorkspace } from "./work-plan.mjs";
import { HARNESS_SELF_TEST, HARNESS_SELF_TEST_IDS, isHarnessProductRepo } from "./install.mjs";

const TARGET_VERSION = "2.1.0";
const LEGACY_CONFIGS = new Set(["1.5.0", "1.6.0", "1.7.0", "2.0.0", "2.0.1", "2.0.2", "2.1.0"]);

function normalized(path) { return path.replaceAll("\\", "/"); }

/**
 * Ficheros de un rol retirado. La migración sólo sabía crear y actualizar, así
 * que fusionar dos roles habría dejado su prompt y sus profiles en disco y en el
 * manifest: `roles:doctor` los leería como ids sobrantes y el proyecto quedaría
 * en INVALID después de un upgrade correcto.
 */
async function retiredRoleFiles(root) {
  const retirements = [];
  for (const role of RETIRED_ROLE_IDS) {
    const paths = [`.harness/prompts/${role}.md`, ...PROVIDER_IDS.map((provider) => `.harness/profiles/${provider}/${role}.md`)];
    for (const relative_path of paths) {
      const path = join(root, relative_path);
      if (await exists(path)) retirements.push({ label: "project", root, relative_path, path });
    }
  }
  return retirements;
}

/**
 * Una unit con `assigned_role` retirado dejaría de validar. Se reasigna al rol
 * que absorbió sus responsabilidades, que es exactamente lo que la fusión
 * significa; no se toca ningún otro campo.
 *
 * El workspace de iniciativas espeja el queue: el frontmatter de cada unit debe
 * coincidir campo a campo y el índice guarda el hash de ambos. Se editan sólo
 * las líneas afectadas en vez de regenerar el workspace, porque 2.0.8 decidió
 * conservar el workspace curado por el propietario y regenerarlo lo destruiría.
 */
async function reassignedUnits(root, { patchWorkspace }) {
  const queue = join(root, ".harness", "queue");
  if (!(await exists(queue))) return { targets: [], changes: [] };
  const changes = [];
  for (const name of (await readdir(queue)).filter((entry) => entry.endsWith(".json")).sort()) {
    const item = JSON.parse(await readFile(join(queue, name), "utf8"));
    const replacement = RETIRED_ROLE_REPLACEMENT[item.assigned_role];
    if (!replacement) continue;
    const content = Buffer.from(`${JSON.stringify({ ...item, assigned_role: replacement }, null, 2)}
`);
    changes.push({ id: item.id, file: name, replacement, content, sha256: sha256(content) });
  }
  if (!changes.length) return { targets: [], changes };
  const targets = changes.map((change) => target(root, `.harness/queue/${change.file}`, change.content, "runtime-state"));

  // Si el workspace se va a regenerar desde el snapshot, ya sale correcto y
  // tocarlo aquí produciría dos targets para el mismo índice.
  const indexPath = join(root, ".harness", "work", "index.json");
  if (!patchWorkspace || !(await exists(indexPath))) return { targets, changes };
  const index = JSON.parse(await readFile(indexPath, "utf8"));
  for (const change of changes) {
    const unit = index.units?.[change.id];
    if (!unit) continue;
    const documentPath = join(root, ".harness", "work", unit.path);
    if (!(await exists(documentPath))) continue;
    const document = (await readFile(documentPath, "utf8"))
      .replace(/^assigned_role: .*$/m, `assigned_role: ${JSON.stringify(change.replacement)}`)
      .replace(/^source_sha256: .*$/m, `source_sha256: ${JSON.stringify(change.sha256)}`);
    const documentContent = Buffer.from(document);
    targets.push(target(root, `.harness/work/${unit.path}`, documentContent, "runtime-state"));
    unit.sha256 = sha256(documentContent);
    unit.source_sha256 = change.sha256;
    const snapshotEntry = (index.snapshot ?? []).find((entry) => entry.id === change.id);
    if (snapshotEntry) snapshotEntry.sha256 = change.sha256;
  }
  targets.push(target(root, ".harness/work/index.json", `${JSON.stringify(index, null, 2)}
`, "runtime-state"));
  return { targets, changes };
}
async function storageConfig(path, scope) {
  const current = (await exists(path)) ? await readJson(path) : {};
  return { ...current, schema_version: TARGET_VERSION, scope,
    intake: { enabled: true, max_signal_bytes: 1048576, deduplication: "stable-fingerprint", trust_assignment: "harness-untrusted", ...(current.intake ?? {}) },
    investigation: { mode: "deterministic-read-only", max_scan_files: 2000, raw_content_in_context: false, ...(current.investigation ?? {}) },
    limits: { max_records_per_run: 100, max_projects_per_run: 100, max_directories_per_run: 5000,
      max_queue_entries_per_run: 1000, max_bytes_per_run: 10485760, deadline_ms: 30000, ...(current.limits ?? {}) },
    automation: { enabled: false, interval_seconds: 60, ...(current.automation ?? {}) },
    retention: { resolved_days: 90, raw_evidence_days: 30, ...(current.retention ?? {}) } };
}

// El auto-test del Harness sólo tiene sentido en el propio repositorio del
// Harness. Sembrarlo en cualquier proyecto migrado planta una validación de
// categoría e2e cuyo comando no existe allí, y como la selección del plan es
// por categoría y no por scope, entraría al bucket requerido y fallaría.
function transformConfig(config, { seedHarnessSelfTest = false } = {}) {
  if (!LEGACY_CONFIGS.has(config.schema_version)) throw new Error(`upgrade no reconoce config ${config.schema_version}`);
  return {
    ...config,
    schema_version: TARGET_VERSION,
    knowledge: { ...(config.knowledge ?? {}), facts: { registry: ".harness/knowledge/facts.json", replacement: "atomic-versioned" } },
    // Un config anterior puede no traer estos bloques. Fusionar sólo la clave
    // nueva dejaba un agent_runtime sin default_role ni acknowledgement, que
    // validate rechaza, y un proyecto sin bloque skills. Los canónicos van
    // primero para que cualquier valor ya elegido por el proyecto los gane.
    agent_runtime: {
      default_role: "orchestrator",
      preflight_acknowledgement: "HARNESS-READY",
      delegation_for_mutations: "required-when-supported",
      unavailable_subagents: "DELEGATION-BLOCKED",
      truthful_delegation_receipts: true,
      ...(config.agent_runtime ?? {}),
      skill_decision_required: true,
    },
    skills: {
      canonical_authority: "harness-only",
      provider_mirrors: "generated-only",
      discovery: "inventory-first-trusted-or-reviewed",
      installation_approval: "owner-required",
      overwrite_existing: false,
      ...(config.skills ?? {}),
    },
    observability: { logs: { discovery: "local-config-and-registered-connectors", sources: [] }, usage: { imports: "explicit-local-files-only", retain_raw_content: false } },
    quality: { ...(config.quality ?? {}), validations: [
      ...(config.quality?.validations ?? []).filter((entry) => !HARNESS_SELF_TEST_IDS.includes(entry?.id)),
      ...(seedHarnessSelfTest ? [HARNESS_SELF_TEST] : []),
    ] },
    paths: { ...config.paths, storage: ".harness/storage", connectors: ".harness/connectors", roles: ".harness/roles" },
    signal_storage: { authority: "harness-only", local_path: ".harness/storage", automatic_processing: "scheduled-one-shot",
      automatic_investigation: "preliminary-read-only", executable_work_requires_approval: true },
    execution: { mode: "approval-required", automatic_actions: "internal-read-only", external_processes: "exact-human-approval",
      shell: "forbidden", inherit_environment: false,
      network: { default: "deny", unenforced: "record-only", unrestricted_requires_explicit_override: true },
      approval: { single_use: true, default_ttl_seconds: 900, binds_candidate_and_worktree: true },
      classes: { release: { candidate_binding: "exact", publication: "owner-approval-required", operations: ["git-tag", "git-push-tag", "github-release"] } },
      runners: { docker: { enabled: false, executable: "docker", image: null, user: "65534:65534", cpus: 2,
        memory_mb: 2048, pids: 256, tmpfs_mb: 64, workspace_read_only: true, rootfs_read_only: true,
        no_new_privileges: true, cap_drop_all: true, ...(config.execution?.runners?.docker ?? {}) } } },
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
  return { ...config, schema_version: "2.0.0",
    ecosystem_root: portable(config.ecosystem_root, root), authority_root: portable(config.authority_root, root) };
}

function target(root, path, content, kind = "harness", label = "project") {
  return { root, label, path: join(root, path), relative_path: normalized(path), content: Buffer.isBuffer(content) ? content : Buffer.from(content), kind };
}

async function findingLifecycleTargets(root) {
  const directory = join(root, ".harness", "runtime", "findings");
  if (!(await exists(directory))) return [];
  const targets = [];
  for (const unit of await readdir(directory, { withFileTypes: true })) {
    if (!unit.isDirectory()) continue;
    const unitDirectory = join(directory, unit.name);
    for (const file of await readdir(unitDirectory, { withFileTypes: true })) {
      if (!file.isFile() || !file.name.endsWith(".json")) continue;
      const path = join(unitDirectory, file.name);
      const finding = await readJson(path);
      if ((finding.lifecycle === undefined) !== (finding.lifecycle_sha256 === undefined)) {
        throw new Error(`finding lifecycle incompleto: ${unit.name}/${file.name}`);
      }
      const migrated = finding.lifecycle === undefined
        ? { ...finding, lifecycle: { status: "OPEN", resolution: null } }
        : finding;
      if (migrated.lifecycle_sha256 === undefined) migrated.lifecycle_sha256 = sha256(migrated.lifecycle);
      targets.push(target(root, `.harness/runtime/findings/${unit.name}/${file.name}`,
        `${JSON.stringify(migrated, null, 2)}\n`, "runtime-state"));
    }
  }
  return targets;
}

async function curatedInitiativesWorkspaceExists(root) {
  if (await exists(join(root, ".harness/work/initiatives"))) return true;
  const indexPath = join(root, ".harness/work/index.json");
  if (!(await exists(indexPath))) return false;
  // Fresh installs carried an empty v1 scaffold.  It is safe to replace that
  // scaffold; every populated or v2 index is treated as user-curated data.
  try {
    const index = await readJson(indexPath);
    return index.schema_version !== "1.0.0"
      || Object.keys(index.initiatives ?? {}).length > 0
      || Object.keys(index.units ?? {}).length > 0;
  } catch {
    return true;
  }
}

async function buildTargets(discovery, config) {
  const context = { projectName: config.project?.name ?? "Project", docsProfile: config.documentation?.profile ?? "standard",
    date: new Date().toISOString().slice(0, 10), docsRoot: ".harness/docs" };
  const nextConfig = transformConfig(config, {
    seedHarnessSelfTest: await isHarnessProductRepo(discovery.project),
  });
  const targets = [
    target(discovery.project, ".harness/config.json", `${JSON.stringify(nextConfig, null, 2)}\n`),
    target(discovery.project, ".harness/schema/config.schema.json", await renderTemplate("harness/config.schema.json", context)),
    target(discovery.project, ".harness/schema/knowledge.schema.json", await renderTemplate("harness/knowledge.schema.json", context)),
    target(discovery.project, ".harness/schema/storage-record.schema.json", await renderTemplate("harness/storage-record.schema.json", context)),
    target(discovery.project, ".harness/schema/storage-config.schema.json", await renderTemplate("harness/storage-config.schema.json", context)),
    target(discovery.project, ".harness/schema/knowledge-catalog.schema.json", await renderTemplate("harness/knowledge-catalog.schema.json", context)),
    target(discovery.project, ".harness/schema/knowledge-facts.schema.json", await renderTemplate("harness/knowledge-facts.schema.json", context)),
    target(discovery.project, ".harness/schema/usage-event.schema.json", await renderTemplate("harness/usage-event.schema.json", context)),
    target(discovery.project, ".harness/schema/connector-catalog.schema.json", await renderTemplate("harness/connector-catalog.schema.json", context)),
    target(discovery.project, ".harness/schema/execution-proposal.schema.json", await renderTemplate("harness/execution-proposal.schema.json", context)),
    target(discovery.project, ".harness/schema/execution-approval.schema.json", await renderTemplate("harness/execution-approval.schema.json", context)),
    target(discovery.project, ".harness/schema/backup-manifest.schema.json", await renderTemplate("harness/backup-manifest.schema.json", context)),
    target(discovery.project, ".harness/schema/role-catalog.schema.json", await renderTemplate("harness/role-catalog.schema.json", context)),
    target(discovery.project, ".harness/schema/agent-session.schema.json", await renderTemplate("harness/agent-session.schema.json", context)),
    target(discovery.project, ".harness/schema/delegation.schema.json", await renderTemplate("harness/delegation.schema.json", context)),
    target(discovery.project, ".harness/schema/work-item.schema.json", await renderTemplate("harness/work-item.schema.json", context)),
    target(discovery.project, ".harness/schema/work-plan.schema.json", await renderTemplate("harness/work-plan.schema.json", context)),
    target(discovery.project, ".harness/schema/finding.schema.json", await renderTemplate("harness/finding.schema.json", context)),
    target(discovery.project, ".harness/schema/finding-verification.schema.json", await renderTemplate("harness/finding-verification.schema.json", context)),
    target(discovery.project, ".harness/storage/config.json", `${JSON.stringify(await storageConfig(join(discovery.project, ".harness/storage/config.json"), "PROJECT"), null, 2)}\n`),
    target(discovery.project, ".harness/storage/index/records.json", `${JSON.stringify(await transformedIndex(join(discovery.project, ".harness/storage/index/records.json")), null, 2)}\n`),
    target(discovery.project, ".harness/storage/.gitignore", "inbox/\nrecords/\nevidence/\nindex/\narchive/\nquarantine/\nautomation/\n"),
    target(discovery.project, ".harness/connectors/catalog.json", `${JSON.stringify(await transformedCatalog(join(discovery.project, ".harness/connectors/catalog.json"), "PROJECT"), null, 2)}\n`),
    target(discovery.project, ".harness/knowledge/project/catalog.json", `${JSON.stringify(await transformedCatalog(join(discovery.project, ".harness/knowledge/project/catalog.json"), "PROJECT"), null, 2)}\n`),
    target(discovery.project, "AGENTS.md", await renderTemplate("root/AGENTS.md", context), "integration"),
    target(discovery.project, "CLAUDE.md", await renderTemplate("root/CLAUDE.md", context), "integration"),
    target(discovery.project, ".harness/roles/catalog.json", `${JSON.stringify(roleCatalogDocument(), null, 2)}\n`),
    target(discovery.project, ".harness/ownership.json", `${JSON.stringify(ownershipDocument(), null, 2)}\n`),
    target(discovery.project, ".harness/ROLES.md", await renderTemplate("harness/ROLES.md", context)),
    target(discovery.project, ".harness/docs/UPGRADE-2.0.1-EXECUTION-ROLLBACK-STORAGE.md", await renderTemplate("harness/UPGRADE-2.0.1-EXECUTION-ROLLBACK-STORAGE.md", context), "documentation"),
  ];
  if (!(await exists(join(discovery.project, ".harness/knowledge/facts.json")))) targets.push(target(discovery.project, ".harness/knowledge/facts.json", `${JSON.stringify({ schema_version: "2.1.0", generation: 0, facts: [] }, null, 2)}\n`));
  const curatedWorkspaceExists = await curatedInitiativesWorkspaceExists(discovery.project);
  if (!curatedWorkspaceExists && !(await exists(join(discovery.project, ".harness/work/work-plan.json")))) {
    targets.push(target(discovery.project, ".harness/work/work-plan.json", `${JSON.stringify({ $schema: "../schema/work-plan.schema.json", schema_version: "2.0.0", initiatives: [] }, null, 2)}\n`));
  }
  targets.push(...await findingLifecycleTargets(discovery.project));
  for (const role of ROLE_IDS) {
    targets.push(target(discovery.project, `.harness/prompts/${role}.md`, await renderRolePrompt(role, context)));
    for (const provider of PROVIDER_IDS) targets.push(target(discovery.project, `.harness/profiles/${provider}/${role}.md`,
      await renderTemplate(`profiles/${provider}/${role}.md`, context)));
  }
  const projectKnowledgeConfig = join(discovery.project, ".harness/knowledge/config.json");
  if (await exists(projectKnowledgeConfig)) targets.push(target(discovery.project, ".harness/knowledge/config.json",
    `${JSON.stringify(await transformedKnowledgeConfig(projectKnowledgeConfig, discovery.project), null, 2)}\n`));
  if (discovery.config.mode === "ecosystem" && discovery.authority !== discovery.project) {
    targets.push(
      target(discovery.authority, ".harness/storage/config.json", `${JSON.stringify(await storageConfig(join(discovery.authority, ".harness/storage/config.json"), "ECOSYSTEM"), null, 2)}\n`, "harness", "authority"),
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

async function buildManifest(root, targets, retirements = []) {
  const path = join(root, ".harness", "manifest.json");
  const manifest = (await exists(path)) ? await readJson(path) : { schema_version: "2.0.0", product: {}, installed_at: new Date().toISOString(), docs_root: ".harness/docs", managed: [] };
  manifest.schema_version = "2.0.0";
  manifest.product = { name: PRODUCT_NAME, version: VERSION };
  const retired = new Set(retirements.filter((entry) => entry.root === root).map((entry) => entry.relative_path));
  manifest.managed = (manifest.managed ?? []).filter((entry) => !entry.path.startsWith(".harness/runtime/findings/") && !retired.has(entry.path));
  for (const item of targets.filter((candidate) => candidate.root === root && candidate.kind !== "runtime-state")) {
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
  // The queue is captured before any target is planned.  No control work-item is
  // created here: the exact captured set is what gets mirrored.
  const queueSnapshot = await snapshotQueue(discovery.project);
  const curatedWorkspaceExists = await curatedInitiativesWorkspaceExists(discovery.project);
  let workspaceRegenerated = false;
  const reassigned = await reassignedUnits(discovery.project, { patchWorkspace: curatedWorkspaceExists });
  targets.push(...reassigned.targets);
  if (!curatedWorkspaceExists) {
    // El workspace espeja el queue: se regenera desde el snapshot ya reasignado,
    // no desde el de disco, o el frontmatter conservaría el rol retirado.
    const patched = { ...queueSnapshot, entries: queueSnapshot.entries.map((entry) => {
      const change = reassigned.changes.find((candidate) => candidate.id === entry.id);
      return change ? { ...entry, sha256: change.sha256, item: { ...entry.item, assigned_role: change.replacement } } : entry;
    }) };
    const workspace = await buildInitiativesWorkspace(discovery.project, patched);
    workspaceRegenerated = true;
    for (const file of workspace.files) targets.push(target(discovery.project, `.harness/work/${file.path}`, file.content, "harness"));
  }
  const retirements = await retiredRoleFiles(discovery.project);
  const projectManifest = await buildManifest(discovery.project, targets, retirements);
  targets.push(target(discovery.project, ".harness/manifest.json", projectManifest.content));
  if (discovery.authority !== discovery.project && await exists(join(discovery.authority, ".harness", "manifest.json"))) {
    const authorityManifest = await buildManifest(discovery.authority, targets, retirements);
    targets.push(target(discovery.authority, ".harness/manifest.json", authorityManifest.content, "harness", "authority"));
  }
  const actions = [];
  for (const item of targets) {
    const before = await currentHash(item.path);
    const after = sha256(item.content);
    actions.push({ label: item.label, root: item.root, path: item.relative_path, action: before === after ? "noop" : before ? "update" : "create",
      before_sha256: before, after_sha256: after, kind: item.kind });
  }
  for (const item of retirements) {
    actions.push({ label: item.label, root: item.root, path: item.relative_path, action: "delete",
      before_sha256: await currentHash(item.path), after_sha256: null, kind: "harness" });
  }
  const planBody = { schema_version: TARGET_VERSION, migration: "universal-to-2.1.0", project: discovery.project,
    mode: discovery.config.mode, from: config.schema_version, to: TARGET_VERSION, actions, created_at: new Date().toISOString() };
  return { ...planBody, workspace_regenerated: workspaceRegenerated, queue_snapshot: queueSnapshot.entries.map(({ id, file, sha256: digest }) => ({ id, file, sha256: digest })), plan_sha256: sha256(planBody), applied: false, idempotent: actions.every((entry) => entry.action === "noop"), _targets: targets, _retirements: retirements };
}

async function assertQueueSnapshot(plan) {
  const current = await snapshotQueue(plan.project);
  const expected = canonicalJson(plan.queue_snapshot);
  const actual = canonicalJson(current.entries.map(({ id, file, sha256: digest }) => ({ id, file, sha256: digest })));
  if (expected !== actual) throw new Error("queue cambió durante el upgrade; vuelve a ejecutar el preview para tomar un snapshot estable");
}

async function createBackup(plan) {
  const backupId = `${new Date().toISOString().replace(/[:.]/g, "-")}-${plan.plan_sha256.slice(0, 12)}`;
  const backupRoot = join(plan.project, ".harness", "runtime", "upgrades", TARGET_VERSION, backupId);
  const entries = [];
  for (const item of [...plan._targets, ...(plan._retirements ?? [])]) {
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
  const body = { schema_version: TARGET_VERSION, backup_id: backupId, project: plan.project, mode: plan.mode,
    authority_roots: [...new Set([...plan._targets, ...(plan._retirements ?? [])].map((item) => resolve(item.root)))].sort(),
    migration_plan_sha256: plan.plan_sha256, created_at: new Date().toISOString(), entries };
  const manifest = { ...body, manifest_sha256: sha256(body) };
  await writeJsonAtomic(join(backupRoot, "backup-manifest.json"), manifest);
  await verifyBackup(backupRoot);
  return { backupRoot, manifest };
}

function samePath(left, right) {
  const a = resolve(left); const b = resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function assertContained(root, path, label) {
  const child = relative(resolve(root), resolve(path));
  if (!child || child.startsWith("..") || isAbsolute(child)) {
    if (!child) return resolve(path);
    throw new Error(`${label} fuera de la raíz permitida`);
  }
  return resolve(path);
}

async function assertPhysicalContainment(root, path, label) {
  const lexical = assertContained(root, path, label);
  let existing = lexical;
  while (!(await exists(existing))) {
    const parent = dirname(existing);
    if (parent === existing) throw new Error(`${label} sin ancestro verificable`);
    existing = parent;
  }
  const [physicalRoot, physicalExisting] = await Promise.all([realpath(root), realpath(existing)]);
  assertContained(physicalRoot, physicalExisting, `${label} mediante symlink`);
  return lexical;
}

async function validateBackupManifest(manifest, backupRoot, { project = null, allowedRoots = null } = {}) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) throw new Error("backup manifest inválido");
  for (const field of ["schema_version", "backup_id", "project", "mode", "migration_plan_sha256", "created_at", "entries", "authority_roots", "manifest_sha256"]) {
    if (!(field in manifest)) throw new Error(`backup manifest sin ${field}`);
  }
  if (manifest.schema_version !== TARGET_VERSION || !isAbsolute(manifest.project)) throw new Error("backup manifest schema/project inválido");
  if (!new Set(["standalone", "ecosystem"]).has(manifest.mode)) throw new Error("backup manifest mode inválido");
  if (!Array.isArray(manifest.authority_roots) || !manifest.authority_roots.length || manifest.authority_roots.some((root) => !isAbsolute(root))) {
    throw new Error("backup manifest authority_roots inválido");
  }
  if (!Array.isArray(manifest.entries)) throw new Error("backup manifest entries inválido");
  const expectedBackupBase = join(resolve(manifest.project), ".harness", "runtime", "upgrades", TARGET_VERSION);
  await assertPhysicalContainment(expectedBackupBase, backupRoot, "backupRoot");
  if (project && !samePath(manifest.project, project)) throw new Error("backup pertenece a otro proyecto");
  const manifestRoots = manifest.authority_roots.map((root) => resolve(root));
  if (!manifestRoots.some((root) => samePath(root, manifest.project))) throw new Error("backup no autoriza project root");
  if (manifest.mode === "standalone" && manifestRoots.length !== 1) throw new Error("backup standalone contiene autoridades extra");
  if (allowedRoots) {
    for (const root of manifestRoots) if (!allowedRoots.some((allowed) => samePath(root, allowed))) throw new Error(`target_root fuera de autoridad permitida: ${root}`);
  }
  const targets = new Set(); const backups = new Set();
  for (const entry of manifest.entries) {
    if (!entry || typeof entry !== "object" || !isAbsolute(entry.target_root) || !manifestRoots.some((root) => samePath(root, entry.target_root))) {
      throw new Error("backup entry target_root inválido");
    }
    const relativePath = safeRelativePath(entry.relative_path, "relative_path");
    const targetPath = underRoot(entry.target_root, relativePath);
    await assertPhysicalContainment(entry.target_root, targetPath, "target");
    const targetKey = `${resolve(entry.target_root)}\0${relativePath}`.toLowerCase();
    if (targets.has(targetKey)) throw new Error(`backup target duplicado: ${relativePath}`);
    targets.add(targetKey);
    if (typeof entry.existed !== "boolean") throw new Error(`backup entry existed inválido: ${relativePath}`);
    if (entry.existed) {
      const backupPath = safeRelativePath(entry.backup_path, "backup_path");
      const sourcePath = underRoot(backupRoot, backupPath);
      await assertPhysicalContainment(backupRoot, sourcePath, "backup_path");
      if (backups.has(backupPath.toLowerCase())) throw new Error(`backup_path duplicado: ${backupPath}`);
      backups.add(backupPath.toLowerCase());
      if (!/^[a-f0-9]{64}$/.test(entry.backup_sha256 ?? "")) throw new Error(`backup hash inválido: ${relativePath}`);
      if (entry.source_sha256 !== entry.backup_sha256) throw new Error(`source/backup hash no coincide: ${relativePath}`);
    } else if (entry.backup_path !== null || entry.backup_sha256 !== null) throw new Error(`backup inexistente con payload: ${relativePath}`);
  }
}

export async function verifyBackup(backupRoot, options = {}) {
  const manifest = await readJson(join(backupRoot, "backup-manifest.json"));
  await validateBackupManifest(manifest, backupRoot, options);
  const { manifest_sha256, ...body } = manifest;
  if (sha256(body) !== manifest_sha256) throw new Error("backup manifest modificado");
  for (const entry of manifest.entries) {
    if (!entry.existed) continue;
    const path = underRoot(backupRoot, safeRelativePath(entry.backup_path, "backup_path"));
    if (!(await exists(path)) || sha256(await readFile(path)) !== entry.backup_sha256) throw new Error(`backup corrupto: ${entry.relative_path}`);
  }
  return { ok: true, entries: manifest.entries.length, manifest_sha256 };
}

export async function applyUpgrade({ project = ".", apply = false } = {}) {
  const plan = await planUpgrade({ project });
  const publicPlan = Object.fromEntries(Object.entries(plan).filter(([key]) => !key.startsWith("_")));
  if (!apply) return publicPlan;
  if (plan.idempotent) return { ...publicPlan, applied: true, idempotent: true, backup: null };
  await assertQueueSnapshot(plan);
  const { backupRoot } = await createBackup(plan);
  try {
    for (const item of plan._targets) {
      if (sha256(item.content) === await currentHash(item.path)) continue;
      await writeBytesAtomic(item.path, item.content);
      if (sha256(await readFile(item.path)) !== sha256(item.content)) throw new Error(`post-write hash incorrecto: ${item.relative_path}`);
    }
    // Después de escribir: si algo falla antes, el rollback restaura y estos
    // ficheros no llegaron a desaparecer.
    for (const item of plan._retirements ?? []) await rm(item.path, { force: true });
    // El espejo completo se exige sólo cuando esta migración lo regeneró. Una
    // reasignación puntual no puede responder por deriva que ya existía en units
    // ajenas: eso es salud del espejo, y bloquear el upgrade por ella deja al
    // proyecto sin poder actualizarse nunca. Se informa en el recibo.
    if (plan.workspace_regenerated) await validateInitiativesWorkspace(plan.project);
  } catch (error) {
    await restoreBackup(backupRoot);
    throw new Error(`${error.message}; rollback automático verificado`);
  }
  const workspace = await inspectInitiativesWorkspace(plan.project);
  const receipt = { schema_version: TARGET_VERSION, migration: plan.migration, plan_sha256: plan.plan_sha256,
    backup: backupRoot, applied_at: new Date().toISOString(), workspace_drift: workspace.drift,
    actions: plan.actions.filter((entry) => entry.action !== "noop") };
  await writeJsonAtomic(join(backupRoot, "apply-receipt.json"), receipt);
  return { ...publicPlan, applied: true, idempotent: false, backup: backupRoot, workspace_drift: workspace.drift, receipt };
}

function resolveBackupRoot(project, backup) {
  if (!backup || !isAbsolute(backup)) throw new Error("upgrade:rollback requiere --backup absoluto");
  const allowed = join(project, ".harness", "runtime", "upgrades", TARGET_VERSION);
  const resolved = resolve(backup);
  const child = relative(allowed, resolved);
  if (child.startsWith("..") || isAbsolute(child)) throw new Error("backup fuera del directorio de upgrades 2.1");
  return resolved;
}

export async function rollbackUpgrade({ project = ".", backup, apply = false } = {}) {
  const root = await resolveProject(project);
  const discovery = await discoverKnowledge(root);
  const backupRoot = resolveBackupRoot(root, backup);
  const allowedRoots = [discovery.project, ...(discovery.config.mode === "ecosystem" ? [discovery.authority] : [])];
  await verifyBackup(backupRoot, { project: root, allowedRoots });
  const manifest = await readJson(join(backupRoot, "backup-manifest.json"));
  const actions = manifest.entries.map((entry) => ({ target: underRoot(entry.target_root, safeRelativePath(entry.relative_path, "relative_path")), action: entry.existed ? "restore" : "remove-created",
    expected_sha256: entry.backup_sha256 }));
  if (!apply) return { applied: false, backup: backupRoot, actions };
  await restoreBackup(backupRoot, { project: root, allowedRoots });
  const receipt = { schema_version: TARGET_VERSION, backup: backupRoot, rolled_back_at: new Date().toISOString(), actions };
  await writeJsonAtomic(join(backupRoot, "rollback-receipt.json"), receipt);
  return { applied: true, backup: backupRoot, actions, receipt };
}

async function restoreBackup(backupRoot, options = {}) {
  await verifyBackup(backupRoot, options);
  const manifest = await readJson(join(backupRoot, "backup-manifest.json"));
  for (const entry of [...manifest.entries].reverse()) {
    const targetPath = underRoot(entry.target_root, safeRelativePath(entry.relative_path, "relative_path"));
    if (entry.existed) {
      const source = underRoot(backupRoot, safeRelativePath(entry.backup_path, "backup_path"));
      await writeBytesAtomic(targetPath, await readFile(source));
      if (sha256(await readFile(targetPath)) !== entry.backup_sha256) throw new Error(`rollback no verificable: ${entry.relative_path}`);
    } else await rm(targetPath, { force: true });
  }
  return { ok: true, entries: manifest.entries.length };
}
