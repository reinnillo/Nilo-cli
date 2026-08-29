import { access, readFile } from "node:fs/promises";
import { constants } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { documentsForProfile } from "./catalog.mjs";
import { createFileSafely } from "./files.mjs";
import { renderDocumentation, renderTemplate } from "./templates.mjs";
import { sha256 } from "./json.mjs";
import { PRODUCT_NAME, VERSION } from "./version.mjs";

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

function json(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function initialConfig({ projectName, docsProfile, docsRoot, knowledgeMode }) {
  return {
    $schema: "./schema/config.schema.json",
    schema_version: "1.7.0",
    project: { name: projectName },
    adoption: {
      mode: "observe",
      baseline: "installation",
      enforce_existing_debt: false,
    },
    paths: {
      docs: docsRoot,
      current: ".harness/CURRENT.json",
      handoff: ".harness/HANDOFF.md",
      queue: ".harness/queue",
      receipts: ".harness/sessions",
      runtime: ".harness/runtime",
      storage: ".harness/storage",
    },
    documentation: {
      profile: docsProfile,
      create_missing_only: true,
      required: documentsForProfile(docsProfile).map((path) => `${docsRoot}/${path}`),
    },
    scm: {
      provider: "git",
      required_for_governance: true,
      required_for_bootstrap: false,
    },
    knowledge: {
      mode: knowledgeMode,
      discovery: knowledgeMode === "ecosystem" ? "ancestor-locator" : "project-only",
      memory_policy: "harness-only",
      external_provider_memory: "forbidden",
    },
    agent_runtime: {
      default_role: "orchestrator",
      preflight_acknowledgement: "HARNESS-READY",
      delegation_for_mutations: "required-when-supported",
      unavailable_subagents: "DELEGATION-BLOCKED",
      truthful_delegation_receipts: true,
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
      local_path: ".harness/storage",
      automatic_processing: "scheduled-one-shot",
      automatic_investigation: "preliminary-read-only",
      executable_work_requires_approval: true,
    },
    quality: {
      validations: [],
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
        command: "project-harness validate",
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
} = {}) {
  const root = resolve(project);
  if (!(await exists(root))) throw new Error(`El proyecto no existe: ${root}`);
  const configPath = join(root, ".harness", "config.json");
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
  const effectiveDocsProfile = docsProfile ?? existingConfig?.documentation?.profile ?? "standard";
  // `.harness` is the only canonical documentation root. Existing `docs/` content is
  // evidence to inventory/reconcile, never a reason to create a second authority.
  const selectedDocsRoot = existingConfig?.paths?.docs ?? ".harness/docs";
  const docsRoot = safeProjectPath(root, selectedDocsRoot, "paths.docs");
  const knowledgeMode = existingConfig?.knowledge?.mode ?? mode;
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
        path: join(root, ".harness", "config.json"),
        content: json(initialConfig({ projectName, docsProfile: effectiveDocsProfile, docsRoot, knowledgeMode })),
        kind: "harness",
      },
      {
        path: join(root, ".harness", "CURRENT.json"),
        content: json(initialCurrent(projectName, date)),
        kind: "harness",
      },
      {
        path: join(root, ".harness", "HANDOFF.md"),
        content: await renderTemplate("harness/HANDOFF.md", context),
        kind: "harness",
      },
      {
        path: join(root, ".harness", "schema", "config.schema.json"),
        content: await renderTemplate("harness/config.schema.json", context),
        kind: "harness",
      },
      {
        path: join(root, ".harness", "schema", "current.schema.json"),
        content: await renderTemplate("harness/current.schema.json", context),
        kind: "harness",
      },
      {
        path: join(root, ".harness", "schema", "work-item.schema.json"),
        content: await renderTemplate("harness/work-item.schema.json", context),
        kind: "harness",
      },
      {
        path: join(root, ".harness", "schema", "finding.schema.json"),
        content: await renderTemplate("harness/finding.schema.json", context),
        kind: "harness",
      },
      {
        path: join(root, ".harness", "schema", "security-authorization.schema.json"),
        content: await renderTemplate("harness/security-authorization.schema.json", context),
        kind: "harness",
      },
      {
        path: join(root, ".harness", "schema", "quality-plan.schema.json"),
        content: await renderTemplate("harness/quality-plan.schema.json", context),
        kind: "harness",
      },
      {
        path: join(root, ".harness", "schema", "validation-justification.schema.json"),
        content: await renderTemplate("harness/validation-justification.schema.json", context),
        kind: "harness",
      },
      {
        path: join(root, ".harness", "schema", "telemetry.schema.json"),
        content: await renderTemplate("harness/telemetry.schema.json", context),
        kind: "harness",
      },
      {
        path: join(root, ".harness", "schema", "knowledge.schema.json"),
        content: await renderTemplate("harness/knowledge.schema.json", context),
        kind: "harness",
      },
      {
        path: join(root, ".harness", "schema", "knowledge-catalog.schema.json"),
        content: await renderTemplate("harness/knowledge-catalog.schema.json", context),
        kind: "harness",
      },
      { path: join(root, ".harness", "schema", "agent-session.schema.json"), content: await renderTemplate("harness/agent-session.schema.json", context), kind: "harness" },
      { path: join(root, ".harness", "schema", "delegation.schema.json"), content: await renderTemplate("harness/delegation.schema.json", context), kind: "harness" },
      { path: join(root, ".harness", "schema", "skill-catalog.schema.json"), content: await renderTemplate("harness/skill-catalog.schema.json", context), kind: "harness" },
      { path: join(root, ".harness", "schema", "storage-record.schema.json"), content: await renderTemplate("harness/storage-record.schema.json", context), kind: "harness" },
      {
        path: join(root, ".harness", "ownership.json"),
        content: await renderTemplate("harness/ownership.json", context),
        kind: "harness",
      },
      {
        path: join(root, ".harness", "UPGRADES.md"),
        content: await renderTemplate("harness/UPGRADES.md", context),
        kind: "harness",
      },
      {
        path: join(root, ".harness", "prompts", "developer.md"),
        content: await renderTemplate("prompts/developer.md", context),
        kind: "harness",
      },
      {
        path: join(root, ".harness", "prompts", "auditor.md"),
        content: await renderTemplate("prompts/auditor.md", context),
        kind: "harness",
      },
      {
        path: join(root, ".harness", "prompts", "orchestrator.md"),
        content: await renderTemplate("prompts/orchestrator.md", context),
        kind: "harness",
      },
      {
        path: join(root, ".harness", "prompts", "security-adversary.md"),
        content: await renderTemplate("prompts/security-adversary.md", context),
        kind: "harness",
      },
      { path: join(root, ".harness", "prompts", "product-designer.md"), content: await renderTemplate("prompts/product-designer.md", context), kind: "harness" },
      { path: join(root, ".harness", "prompts", "frontend-developer.md"), content: await renderTemplate("prompts/frontend-developer.md", context), kind: "harness" },
      { path: join(root, ".harness", "prompts", "skill-curator.md"), content: await renderTemplate("prompts/skill-curator.md", context), kind: "harness" },
      {
        path: join(root, ".harness", "profiles", "claude", "security-adversary.md"),
        content: await renderTemplate("profiles/claude/security-adversary.md", context),
        kind: "harness",
      },
      {
        path: join(root, ".harness", "profiles", "codex", "security-adversary.md"),
        content: await renderTemplate("profiles/codex/security-adversary.md", context),
        kind: "harness",
      },
      { path: join(root, ".harness", "profiles", "claude", "product-designer.md"), content: await renderTemplate("profiles/claude/product-designer.md", context), kind: "harness" },
      { path: join(root, ".harness", "profiles", "codex", "product-designer.md"), content: await renderTemplate("profiles/codex/product-designer.md", context), kind: "harness" },
      { path: join(root, ".harness", "profiles", "claude", "frontend-developer.md"), content: await renderTemplate("profiles/claude/frontend-developer.md", context), kind: "harness" },
      { path: join(root, ".harness", "profiles", "codex", "frontend-developer.md"), content: await renderTemplate("profiles/codex/frontend-developer.md", context), kind: "harness" },
      { path: join(root, ".harness", "profiles", "claude", "skill-curator.md"), content: await renderTemplate("profiles/claude/skill-curator.md", context), kind: "harness" },
      { path: join(root, ".harness", "profiles", "codex", "skill-curator.md"), content: await renderTemplate("profiles/codex/skill-curator.md", context), kind: "harness" },
      { path: join(root, ".harness", "capabilities", "catalog.json"), content: json({ schema_version: "1.0.0", scope: "PROJECT", entries: [] }), kind: "harness" },
      { path: join(root, ".harness", "capabilities", "policy.json"), content: json({ schema_version: "1.0.0", canonical_authority: "harness-only", provider_mirrors: "generated-only", inventory_first: true, owner_approval_required: true, overwrite_existing: false }), kind: "harness" },
      { path: join(root, ".harness", "storage", "config.json"), content: json({ schema_version: "1.9.0", scope: "PROJECT", intake: { enabled: true, max_signal_bytes: 1048576, deduplication: "stable-fingerprint" }, investigation: { mode: "preliminary-read-only-then-agent", max_scan_files: 2000 }, automation: { enabled: false, interval_seconds: 60 }, retention: { resolved_days: 90, raw_evidence_days: 30 } }), kind: "harness" },
      { path: join(root, ".harness", "storage", ".gitignore"), content: "inbox/\nrecords/\nevidence/\nindex/\narchive/\nquarantine/\nautomation/\n", kind: "harness" },
      { path: join(root, ".harness", "storage", "index", "records.json"), content: json({ schema_version: "1.9.0", updated_at: null, records: [] }), kind: "harness" },
      {
        path: join(root, ".harness", ".gitignore"),
        content: await renderTemplate("harness/runtime.gitignore", context),
        kind: "harness",
      },
      {
        path: join(root, "AGENTS.md"),
        content: await renderTemplate("root/AGENTS.md", context),
        kind: "integration",
      },
      {
        path: join(root, "CLAUDE.md"),
        content: await renderTemplate("root/CLAUDE.md", context),
        kind: "integration",
      },
    );
    if (knowledgeMode === "standalone") {
      candidates.push(
        {
          path: join(root, ".harness", "knowledge", "config.json"),
          content: json({ schema_version: "1.5.0", mode: "standalone", id: projectName.toLowerCase().replace(/[^a-z0-9._-]+/g, "-"),
            ecosystem_root: root, authority_root: root, discovery: "project-only", memory_policy: "harness-only",
            external_provider_memory: "forbidden", catalogs: ["project/catalog.json"] }),
          kind: "harness",
        },
        {
          path: join(root, ".harness", "knowledge", "project", "catalog.json"),
          content: json({ schema_version: "1.5.0", scope: "PROJECT", entries: [] }),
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
      action: (await exists(candidate.path)) ? "preserve" : "create",
    });
  }
  if (!docsOnly) {
    const managed = actions
      .filter((action) => action.action === "create")
      .map((action) => ({ path: action.relativePath, sha256: sha256(action.content), kind: action.kind }));
    const manifestPath = join(root, ".harness", "manifest.json");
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
  return { root, projectName, docsProfile, actions };
}

export async function applyInstallPlan(plan, { dryRun = false } = {}) {
  const result = { created: [], preserved: [], dryRun };
  for (const action of plan.actions) {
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
  return result;
}

export async function readHarnessConfig(project = ".") {
  const path = join(resolve(project), ".harness", "config.json");
  return JSON.parse(await readFile(path, "utf8"));
}
