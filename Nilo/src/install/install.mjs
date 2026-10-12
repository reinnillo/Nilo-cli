import { access, readdir, readFile, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { documentsForProfile } from "#install/catalog";
import { createFileSafely, mergeGitignore } from "#core/files";
import { renderDocumentation, renderRolePrompt, renderTemplate } from "#install/templates";
import { GUIDE_TOPICS, guideTemplate } from "#agents/guides";
import { sha256 } from "#core/json";
import { isDerivedView } from "#core/paths";
import { PRODUCT_NAME, VERSION } from "#core/version";
import { ownershipDocument, ROLE_IDS, roleCatalogDocument } from "#agents/roles";
import { exploreProject } from "#knowledge/exploration";
import { importKnowledge } from "#knowledge/knowledge";
import { projectProfileTemplate } from "#governance/owner-profile";
import { syncAgentIntegration } from "#agents/hooks";
import { createBaseSnapshot } from "#core/snapshot";

// Auto-test del propio repositorio del Harness. Categoría `harness`, no `e2e`:
// una categoría es una obligación de cobertura del Quality Plan, y declararla
// `e2e` hacía que esta prueba de instalación tapara el hueco de esa categoría en
// un candidato de riesgo auth.
export const HARNESS_SELF_TEST = Object.freeze({
  id: "harness-install", category: "harness", scope: "harness-install", command: "node --test test/install.test.mjs",
});
// Ids anteriores de la misma validación; se retiran al migrar.
export const HARNESS_SELF_TEST_IDS = Object.freeze(["harness-install", "harness-install-e2e"]);

async function exists(path) {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function repoPath(root, path) {
  return relative(root, path).replaceAll("\\", "/");
}

function safeProjectPath(root, configuredPath, label) {
  if (typeof configuredPath !== "string" || !configuredPath.trim()) {
    throw new Error(`${label} debe ser una ruta relativa no vacia`);
  }
  const absolute = resolve(root, configuredPath);
  const child = relative(root, absolute);
  if (child.startsWith("..") || isAbsolute(child)) {
    throw new Error(`${label} sale del proyecto: ${configuredPath}`);
  }
  return child.replaceAll("\\", "/");
}

const ROOT_GITIGNORE_ENTRIES = Object.freeze(["/.Nilo/", "/AGENTS.md", "/CLAUDE.md"]);

function officialInstructionSources(root, actions) {
  return actions
    .filter((action) => action.kind === "integration" && action.relativePath !== ".gitignore")
    .map((action) => ({ path: action.path, relativePath: action.relativePath, content: action.content }));
}

async function memorySources(root) {
  const providers = [".claude", ".codex", ".cursor", ".aider", ".agents"];
  const sources = [];
  for (const provider of providers) {
    const providerRoot = join(root, provider);
    if (!(await exists(providerRoot))) continue;
    const queue = [providerRoot];
    while (queue.length) {
      const directory = queue.shift();
      for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
        const path = join(directory, entry.name);
        const rel = repoPath(root, path);
        if (entry.isDirectory()) {
          if (/^memor(?:y|ies)$/i.test(entry.name)) {
            for (const file of await collectFiles(path)) sources.push({ path: file, relativePath: repoPath(root, file) });
          } else queue.push(path);
        }
      }
    }
  }
  return sources;
}

async function collectFiles(root) {
  const files = [];
  const queue = [root];
  while (queue.length) {
    const directory = queue.shift();
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) queue.push(path);
      else if (entry.isFile()) files.push(path);
    }
  }
  return files.sort();
}

/**
 * ¿Este proyecto **es** el producto Nilo, o sólo lo tiene instalado?
 *
 * La distinción manda dos cosas: sembrar el auto-test, y quién puede modificar
 * el Harness. Cambiarlo dentro de un proyecto consumidor produce deriva que el
 * manifest detecta cuando ya rompió la instalación; el producto se cambia en su
 * repositorio y llega por release.
 *
 * Se exige el paquete, no sólo un fichero suelto: un proyecto cualquiera puede
 * tener un `test/install.test.mjs` propio.
 */
export async function isHarnessProductRepo(root) {
  if (!(await exists(join(root, "test", "install.test.mjs")))) return false;
  if (!(await exists(join(root, "src", "version.mjs")))) return false;
  try {
    const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
    return manifest.name === PRODUCT_NAME;
  } catch { return false; }
}

function json(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function initialConfig({ projectName, docsProfile, docsRoot, knowledgeMode, scm, seedHarnessSelfTest = false }) {
  return {
    $schema: "./schema/config.schema.json",
    schema_version: "2.1.0",
    project: { name: projectName },
    adoption: {
      mode: "observe",
      baseline: "installation",
      enforce_existing_debt: false,
    },
    paths: {
      docs: docsRoot,
      current: ".Nilo/CURRENT.json",
      handoff: ".Nilo/HANDOFF.md",
      queue: ".Nilo/work/queue",
      receipts: ".Nilo/sessions",
      runtime: ".Nilo/runtime",
      storage: ".Nilo/storage",
      connectors: ".Nilo/connectors",
      roles: ".Nilo/roles",
    },
    documentation: {
      profile: docsProfile,
      create_missing_only: true,
      required: documentsForProfile(docsProfile).map((path) => `${docsRoot}/${path}`),
    },
    scm: {
      provider: scm,
      required_for_governance: true,
      required_for_bootstrap: false,
    },
    knowledge: {
      mode: knowledgeMode,
      discovery: knowledgeMode === "ecosystem" ? "ancestor-locator" : "project-only",
      memory_policy: "harness-only",
      external_provider_memory: "forbidden",
      facts: { registry: ".Nilo/knowledge/facts.json", replacement: "atomic-versioned" },
    },
    agent_runtime: {
      default_role: "orchestrator",
      preflight_acknowledgement: "HARNESS-READY",
      delegation_for_mutations: "required-when-supported",
      unavailable_subagents: "DELEGATION-BLOCKED",
      truthful_delegation_receipts: true,
      skill_decision_required: true,
    },
    skills: {
      canonical_authority: "harness-only",
      provider_mirrors: "generated-only",
      discovery: "inventory-first-trusted-or-reviewed",
      installation_approval: "owner-required",
      overwrite_existing: false,
    },
    signal_storage: {
      authority: "harness-only",
      local_path: ".Nilo/storage",
      automatic_processing: "scheduled-one-shot",
      automatic_investigation: "preliminary-read-only",
      executable_work_requires_approval: true,
    },
    observability: {
      logs: { discovery: "local-config-and-registered-connectors", sources: [] },
      usage: { imports: "explicit-local-files-only", retain_raw_content: false },
    },
    execution: {
      mode: "approval-required",
      automatic_actions: "internal-read-only",
      external_processes: "exact-human-approval",
      shell: "forbidden",
      inherit_environment: false,
      network: { default: "deny", unenforced: "record-only", unrestricted_requires_explicit_override: true },
      approval: { single_use: true, default_ttl_seconds: 900, binds_candidate_and_worktree: true },
      classes: { release: { candidate_binding: "exact", publication: "owner-approval-required", operations: ["git-tag", "git-push-tag", "github-release"] } },
      // Dónde corren las pruebas (H1, 9.0.0): el host, salvo que el propietario active Docker con nilo isolation.
      isolation: "host",
      runners: { docker: { executable: "docker", image: null, user: "65534:65534", cpus: 2,
        memory_mb: 2048, pids: 256, tmpfs_mb: 64, workspace_read_only: true, extra_mounts: [], rootfs_read_only: true,
        no_new_privileges: true, cap_drop_all: true } },
    },
    connectors: {
      authority: "harness-only",
      unknown: "blocked",
      drift: "blocked",
      approval: "owner-required-expiring",
    },
    quality: {
      validations: seedHarnessSelfTest ? [HARNESS_SELF_TEST] : [],
      scheduler: { max_concurrency: 4, max_cpu_units: 4, max_memory_mb: 4096 },
      evidence: { environment_allowlist: [], detailed_retention_days: 30 },
      validation_budget: {
        mode: "risk-signal-not-timeout",
        historical_min_samples: 5,
      },
      commands: {
        docs: [],
        low: [],
        medium: [],
        high: [],
        critical: [],
        l5: [],
      },
    },
    validation: {
      candidate_scope: "candidate-diff-and-direct-acceptance-only",
      global_health: {
        command: "nilo validate",
        candidate_effect: "none",
      },
      finding_classifications: ["DIRECT-CANDIDATE", "RELATED-FOLLOW-UP", "UNRELATED-EVIDENCE"],
    },
    security_adversary: {
      classification: "L5",
      default_mode: "passive-read-only",
      active_test_authorization: "owner-objective-environment-targets-expiry-rollback",
      grants_automatic_permission: false,
      follow_up: "RELATED-FOLLOW-UP",
    },
  };
}

function initialCurrent(projectName, date) {
  return {
    $schema: "./schema/current.schema.json",
    schema_version: "1.0.0",
    updated_at: `${date}T00:00:00.000Z`,
    project: { name: projectName },
    adoption_mode: "observe",
    status: "READY-FOR-INVENTORY",
    goal: "Inventariar el proyecto y acordar el primer work-item sin cambiar comportamiento existente.",
    human_gate: null,
    work_item_id: null,
  };
}

export async function buildInstallPlan({
  project = ".",
  name,
  docsProfile,
  date = new Date().toISOString().slice(0, 10),
  docsOnly = false,
  mode = "standalone",
  // El control de versiones lo decide `resolveInstallTarget` (init, mount, setup);
  // un proyecto instalado conserva el suyo.
  scm = "git",
} = {}) {
  const root = resolve(project);
  if (!(await exists(root))) throw new Error(`El proyecto no existe: ${root}`);
  const configPath = join(root, ".Nilo", "config.json");
  let existingConfig = null;
  if (await exists(configPath)) {
    try {
      existingConfig = JSON.parse(await readFile(configPath, "utf8"));
    } catch {
      throw new Error(`La configuracion existente no contiene JSON valido: ${configPath}`);
    }
  }
  const projectName = name?.trim() || existingConfig?.project?.name || basename(root);
  if (!projectName) throw new Error("El nombre del proyecto no puede estar vacio");
  const effectiveDocsProfile = docsProfile ?? existingConfig?.documentation?.profile ?? "exploration";
  // `.Nilo` is the only canonical documentation root. Existing `docs/` content is
  // evidence to inventory/reconcile, never a reason to create a second authority.
  const selectedDocsRoot = existingConfig?.paths?.docs ?? ".Nilo/docs";
  const docsRoot = safeProjectPath(root, selectedDocsRoot, "paths.docs");
  const knowledgeMode = existingConfig?.knowledge?.mode ?? mode;
  const scmProvider = existingConfig?.scm?.provider ?? scm;
  if (!new Set(["standalone", "ecosystem"]).has(knowledgeMode)) throw new Error("--mode debe ser standalone o ecosystem");
  const context = { projectName, docsProfile: effectiveDocsProfile, date, docsRoot };
  const candidates = [];
  const profileDocuments = documentsForProfile(effectiveDocsProfile);

  for (const document of profileDocuments) {
    candidates.push({
      path: join(root, docsRoot, document),
      content: await renderDocumentation(document, context, profileDocuments),
      kind: "documentation",
    });
  }

  if (!docsOnly) {
    candidates.push(
      {
        path: join(root, ".Nilo", "config.json"),
        content: json(initialConfig({ projectName, docsProfile: effectiveDocsProfile, docsRoot, knowledgeMode, scm: scmProvider,
          seedHarnessSelfTest: await isHarnessProductRepo(root) })),
        kind: "harness",
      },
      {
        path: join(root, ".Nilo", "CURRENT.json"),
        content: json(initialCurrent(projectName, date)),
        kind: "runtime-state",
      },
      {
        path: join(root, ".Nilo", "HANDOFF.md"),
        content: await renderTemplate("nilo/HANDOFF.md", context),
        kind: "runtime-state",
      },
      // Plantilla sin datos personales: sin frontmatter propio, Nilo se comporta
      // como sin perfil. Sólo owner:set la rellena.
      {
        path: join(root, ".Nilo", "OWNER.md"),
        content: projectProfileTemplate(),
        kind: "runtime-state",
      },
      {
        path: join(root, ".Nilo", "schema", "config.schema.json"),
        content: await renderTemplate("nilo/config.schema.json", context),
        kind: "harness",
      },
      {
        path: join(root, ".Nilo", "schema", "current.schema.json"),
        content: await renderTemplate("nilo/current.schema.json", context),
        kind: "harness",
      },
      {
        path: join(root, ".Nilo", "schema", "work-item.schema.json"),
        content: await renderTemplate("nilo/work-item.schema.json", context),
        kind: "harness",
      },
      {
        path: join(root, ".Nilo", "schema", "code-unit.schema.json"),
        content: await renderTemplate("nilo/code-unit.schema.json", context),
        kind: "harness",
      },
      { path: join(root, ".Nilo", "schema", "external-service-contract.schema.json"), content: await renderTemplate("nilo/external-service-contract.schema.json", context), kind: "harness" },
      {
        path: join(root, ".Nilo", "schema", "work-plan.schema.json"),
        content: await renderTemplate("nilo/work-plan.schema.json", context),
        kind: "harness",
      },
      {
        path: join(root, ".Nilo", "schema", "consumer-status.schema.json"),
        content: await renderTemplate("nilo/consumer-status.schema.json", context),
        kind: "harness",
      },
      {
        path: join(root, ".Nilo", "schema", "initiative-plan.schema.json"),
        content: await renderTemplate("nilo/initiative-plan.schema.json", context),
        kind: "harness",
      },
      { path: join(root, ".Nilo", "work", "work-plan.json"), content: json({ $schema: "../schema/work-plan.schema.json", schema_version: "3.0.0", initiatives: [] }), kind: "harness" },
      { path: join(root, ".Nilo", "work", "index.json"), content: json({ schema_version: "1.0.0", initiatives: [], units: [], edges: [] }), kind: "harness" },
      {
        path: join(root, ".Nilo", "schema", "finding.schema.json"),
        content: await renderTemplate("nilo/finding.schema.json", context),
        kind: "harness",
      },
      { path: join(root, ".Nilo", "schema", "finding-verification.schema.json"), content: await renderTemplate("nilo/finding-verification.schema.json", context), kind: "harness" },
      {
        path: join(root, ".Nilo", "schema", "security-authorization.schema.json"),
        content: await renderTemplate("nilo/security-authorization.schema.json", context),
        kind: "harness",
      },
      {
        path: join(root, ".Nilo", "schema", "quality-plan.schema.json"),
        content: await renderTemplate("nilo/quality-plan.schema.json", context),
        kind: "harness",
      },
      {
        path: join(root, ".Nilo", "schema", "validation-justification.schema.json"),
        content: await renderTemplate("nilo/validation-justification.schema.json", context),
        kind: "harness",
      },
      {
        path: join(root, ".Nilo", "schema", "telemetry.schema.json"),
        content: await renderTemplate("nilo/telemetry.schema.json", context),
        kind: "harness",
      },
      {
        path: join(root, ".Nilo", "schema", "knowledge.schema.json"),
        content: await renderTemplate("nilo/knowledge.schema.json", context),
        kind: "harness",
      },
      {
        path: join(root, ".Nilo", "schema", "knowledge-catalog.schema.json"),
        content: await renderTemplate("nilo/knowledge-catalog.schema.json", context),
        kind: "harness",
      },
      { path: join(root, ".Nilo", "schema", "knowledge-facts.schema.json"), content: await renderTemplate("nilo/knowledge-facts.schema.json", context), kind: "harness" },
      { path: join(root, ".Nilo", "schema", "usage-event.schema.json"), content: await renderTemplate("nilo/usage-event.schema.json", context), kind: "harness" },
      { path: join(root, ".Nilo", "schema", "agent-session.schema.json"), content: await renderTemplate("nilo/agent-session.schema.json", context), kind: "harness" },
      { path: join(root, ".Nilo", "schema", "delegation.schema.json"), content: await renderTemplate("nilo/delegation.schema.json", context), kind: "harness" },
      { path: join(root, ".Nilo", "schema", "request.schema.json"), content: await renderTemplate("nilo/request.schema.json", context), kind: "harness" },
      { path: join(root, ".Nilo", "schema", "skill-catalog.schema.json"), content: await renderTemplate("nilo/skill-catalog.schema.json", context), kind: "harness" },
      { path: join(root, ".Nilo", "schema", "storage-record.schema.json"), content: await renderTemplate("nilo/storage-record.schema.json", context), kind: "harness" },
      { path: join(root, ".Nilo", "schema", "storage-config.schema.json"), content: await renderTemplate("nilo/storage-config.schema.json", context), kind: "harness" },
      { path: join(root, ".Nilo", "schema", "connector-catalog.schema.json"), content: await renderTemplate("nilo/connector-catalog.schema.json", context), kind: "harness" },
      { path: join(root, ".Nilo", "schema", "execution-proposal.schema.json"), content: await renderTemplate("nilo/execution-proposal.schema.json", context), kind: "harness" },
      { path: join(root, ".Nilo", "schema", "execution-approval.schema.json"), content: await renderTemplate("nilo/execution-approval.schema.json", context), kind: "harness" },
      { path: join(root, ".Nilo", "schema", "backup-manifest.schema.json"), content: await renderTemplate("nilo/backup-manifest.schema.json", context), kind: "harness" },
      {
        path: join(root, ".Nilo", "ownership.json"),
        content: json(ownershipDocument()),
        kind: "harness",
      },
      { path: join(root, ".Nilo", "roles", "catalog.json"), content: json(roleCatalogDocument()), kind: "harness" },
      { path: join(root, ".Nilo", "schema", "role-catalog.schema.json"), content: await renderTemplate("nilo/role-catalog.schema.json", context), kind: "harness" },
      {
        path: join(root, ".Nilo", "UPGRADES.md"),
        content: await renderTemplate("nilo/UPGRADES.md", context),
        kind: "harness",
      },
      { path: join(root, ".Nilo", "ROLES.md"), content: await renderTemplate("nilo/ROLES.md", context), kind: "harness" },
      { path: join(root, ".Nilo", "capabilities", "catalog.json"), content: json({ schema_version: "1.0.0", scope: "PROJECT", entries: [] }), kind: "harness" },
      { path: join(root, ".Nilo", "capabilities", "policy.json"), content: json({ schema_version: "1.0.0", canonical_authority: "harness-only", provider_mirrors: "generated-only", inventory_first: true, owner_approval_required: true, overwrite_existing: false }), kind: "harness" },
      { path: join(root, ".Nilo", "connectors", "catalog.json"), content: json({ schema_version: "2.0.0", scope: "PROJECT", entries: [] }), kind: "harness" },
      { path: join(root, ".Nilo", "storage", "config.json"), content: json({ schema_version: "2.0.1", scope: "PROJECT", intake: { enabled: true, max_signal_bytes: 1048576, deduplication: "stable-fingerprint", trust_assignment: "harness-untrusted" }, investigation: { mode: "deterministic-read-only", max_scan_files: 2000, raw_content_in_context: false }, limits: { max_records_per_run: 100, max_projects_per_run: 100, max_directories_per_run: 5000, max_queue_entries_per_run: 1000, max_bytes_per_run: 10485760, deadline_ms: 30000 }, automation: { enabled: false, interval_seconds: 60 }, retention: { resolved_days: 90, raw_evidence_days: 30 } }), kind: "harness" },
      { path: join(root, ".Nilo", "storage", ".gitignore"), content: "inbox/\nrecords/\nevidence/\nindex/\narchive/\nquarantine/\nautomation/\n", kind: "harness" },
      { path: join(root, ".Nilo", "storage", "index", "records.json"), content: json({ schema_version: "2.0.0", updated_at: null, records: [] }), kind: "harness" },
      {
        path: join(root, ".Nilo", ".gitignore"),
        content: await renderTemplate("nilo/runtime.gitignore", context),
        kind: "harness",
      },
      {
        path: join(root, "AGENTS.md"),
        content: await renderTemplate("root/INSTRUCTIONS.md", context),
        kind: "integration",
      },
      {
        path: join(root, "CLAUDE.md"),
        content: await renderTemplate("root/INSTRUCTIONS.md", context),
        kind: "integration",
      },
    );
    for (const role of ROLE_IDS) {
      candidates.push({ path: join(root, ".Nilo", "prompts", `${role}.md`),
        content: await renderRolePrompt(role, context), kind: "harness" });
    }
    for (const topic of GUIDE_TOPICS) {
      candidates.push({ path: join(root, ".Nilo", "guides", `${topic}.md`), content: await renderTemplate(guideTemplate(topic), context), kind: "harness" });
    }
    if (knowledgeMode === "standalone") {
      candidates.push(
        {
          path: join(root, ".Nilo", "knowledge", "config.json"),
          content: json({ schema_version: "2.0.0", mode: "standalone", id: projectName.toLowerCase().replace(/[^a-z0-9._-]+/g, "-"),
            ecosystem_root: ".", authority_root: ".", discovery: "project-only", memory_policy: "harness-only",
          external_provider_memory: "forbidden", catalogs: ["project/catalog.json"] }),
          kind: "harness",
        },
        { path: join(root, ".Nilo", "knowledge", "facts.json"), content: json({ schema_version: "2.1.0", generation: 0, facts: [] }), kind: "harness" },
        {
          path: join(root, ".Nilo", "knowledge", "project", "catalog.json"),
          content: json({ schema_version: "2.0.0", scope: "PROJECT", entries: [] }),
          kind: "harness",
        },
      );
    }
  }

  const actions = [];
  for (const candidate of candidates) {
    actions.push({
      ...candidate,
      relativePath: repoPath(root, candidate.path),
      // Los adapters de raíz son contrato de Nilo. Antes de reemplazarlos,
      // applyInstallPlan importa el contenido existente como referencia no
      // verificada y conserva la fuente original intacta.
      action: candidate.kind === "integration" ? "replace" : (await exists(candidate.path)) ? "preserve" : "create",
    });
  }
  if (!docsOnly) {
    const gitignorePath = join(root, ".gitignore");
    actions.push({ path: gitignorePath, relativePath: ".gitignore", kind: "integration",
      entries: ROOT_GITIGNORE_ENTRIES, action: "merge" });
  }
  if (!docsOnly) {
    // Se gestiona lo que `init` escribe entero, como hace `upgrade`: lo creado y
    // los adapters de raiz que reemplaza. Las vistas derivadas se crean pero no
    // se gestionan: se regeneran del arbol y su sha256 fijado seria deriva en
    // cuanto cambie la primera unit. Es la misma lista con la que `upgrade`
    // las suelta del manifest.
    const managed = actions
      .filter((action) => (action.action === "create" || action.action === "replace") && !isDerivedView(action.relativePath))
      .map((action) => ({ path: action.relativePath, sha256: sha256(action.content), kind: action.kind }));
    const manifestPath = join(root, ".Nilo", "manifest.json");
    actions.push({
      path: manifestPath,
      relativePath: repoPath(root, manifestPath),
      content: json({
        schema_version: "1.0.0",
        product: { name: PRODUCT_NAME, version: VERSION },
        installed_at: `${date}T00:00:00.000Z`,
        docs_root: docsRoot,
        managed,
      }),
      kind: "harness",
      action: (await exists(manifestPath)) ? "preserve" : "create",
    });
  }
  // El Harness se instala muchas veces sobre codigo que ya lleva tiempo vivo. Si
  // el proyecto no esta vacio, la instalacion trae ademas lo que se puede
  // afirmar leyendo sus ficheros: stack observado y, sobre todo, lo que falta.
  // Sin esto la adopcion es a ciegas y el primer Quality Plan decide
  // obligaciones a partir de nombres de fichero.
  const exploration = await exists(join(root, "package.json")) || (await readdir(root).catch(() => []))
    .some((entry) => !entry.startsWith(".") && entry !== "node_modules")
    ? await exploreProject(root)
    : null;
  const instructionSources = officialInstructionSources(root, actions);
  const existingKnowledge = [];
  for (const source of instructionSources) {
    if (!(await exists(source.path))) continue;
    const content = await readFile(source.path, "utf8");
    if (content !== source.content) existingKnowledge.push({ path: source.path, relativePath: source.relativePath });
  }
  if (!docsOnly) existingKnowledge.push(...await memorySources(root));
  return { root, projectName, docsProfile, actions, exploration, existingKnowledge, docsOnly, scm: scmProvider };
}

export async function applyInstallPlan(plan, { dryRun = false, baseline = true } = {}) {
  const result = { created: [], preserved: [], replaced: [], updated: [], importedKnowledge: [], omittedKnowledge: [], dryRun };
  for (const action of plan.actions) {
    if (action.action === "replace" || action.action === "merge") continue;
    if (action.action === "preserve") {
      result.preserved.push(action.relativePath);
      continue;
    }
    if (dryRun) {
      result.created.push(action.relativePath);
      continue;
    }
    const created = await createFileSafely(action.path, action.content);
    (created ? result.created : result.preserved).push(action.relativePath);
  }
  if (dryRun) {
    for (const source of plan.existingKnowledge ?? []) result.importedKnowledge.push(source.relativePath);
    for (const action of plan.actions.filter((entry) => entry.action === "replace")) result.replaced.push(action.relativePath);
    for (const action of plan.actions.filter((entry) => entry.action === "merge")) result.updated.push(action.relativePath);
    return result;
  }
  for (const source of plan.existingKnowledge ?? []) {
    const bytes = await readFile(source.path).catch(() => null);
    if (!bytes) { result.omittedKnowledge.push({ path: source.relativePath, reason: "unreadable" }); continue; }
    const label = `install-${source.relativePath.replaceAll(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "")}-${sha256(bytes).slice(0, 12)}`.toLowerCase();
    const existingImport = join(plan.root, ".Nilo", "knowledge", "imports", label, "manifest.json");
    if (await exists(existingImport)) {
      result.omittedKnowledge.push({ path: source.relativePath, reason: "already-imported", manifest: existingImport });
      continue;
    }
    const imported = await importKnowledge({ project: plan.root, source: resolve(source.path), label, scope: "PROJECT" });
    result.importedKnowledge.push({ path: source.relativePath, ...imported });
    result.omittedKnowledge.push(...(imported.omitted ?? []).map((entry) => ({ path: source.relativePath, ...entry })));
  }
  for (const action of plan.actions.filter((entry) => entry.action === "replace")) {
    await writeFile(action.path, action.content, "utf8");
    result.replaced.push(action.relativePath);
  }
  for (const action of plan.actions.filter((entry) => entry.action === "merge")) {
    if (await mergeGitignore(plan.root, action.entries)) result.updated.push(action.relativePath);
    else result.preserved.push(action.relativePath);
  }
  // La integración de agente está activa por defecto (I2, 6.0.0): un proyecto
  // nuevo sale reanclado, medido y con el relevo autónomo.
  if (!dryRun && !plan.docsOnly) result.agentIntegration = integrationSummary(await syncAgentIntegration({ project: plan.root, apply: true }));
  // Sin git, la base contra la que se mide todo es lo que hay al instalar (S3, 12.1.0).
  if (!dryRun && !plan.docsOnly && baseline && plan.scm === "none") result.scm = scmBaseSummary(await createBaseSnapshot(plan.root));
  return result;
}

/** Lo que el recibo dice de la instantánea base de un proyecto sin git. */
export function scmBaseSummary(snapshot) {
  return { provider: "none", head: snapshot.id, files: Object.keys(snapshot.files).length };
}

/** Lo que el recibo de init y upgrade dice de la integración escrita. */
export function integrationSummary(integration) {
  return { status: integration.status, version: integration.version, settings: integration.settings,
    statusline_replaced: integration.statusline.replaced, remove: "nilo agents:integration --remove --apply" };
}

export async function readHarnessConfig(project = ".") {
  const path = join(resolve(project), ".Nilo", "config.json");
  return JSON.parse(await readFile(path, "utf8"));
}
