import { access, readFile, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { createFileSafely, mergeGitignore } from "#core/files";
import { renderRolePrompt, renderTemplate } from "#install/templates";
import { GUIDE_TOPICS, guideTemplate } from "#agents/guides";
import { sha256 } from "#core/json";
import { isDerivedView } from "#core/paths";
import { PRODUCT_NAME, VERSION } from "#core/version";
import { DEFAULT_MODEL_PROFILE, ownershipDocument, ROLE_IDS, roleCatalogDocument } from "#agents/roles";
import { runProbe } from "#knowledge/probes";
import { projectProfileTemplate } from "#governance/owner-profile";
import { syncAgentIntegration } from "#agents/hooks";
import { createBaseSnapshot, snapshotFiles } from "#core/snapshot";

// Auto-test del propio repositorio del Harness. Categoría `harness`, no `unit` ni
// `integration`: la auditoría corre las de las categorías que pide el riesgo, y
// esta prueba de instalación no es la suite de ningún candidato.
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

/**
 * Lo único que lleva CLAUDE.md (I1, 17.0.0): Claude Code lo resuelve cargando
 * AGENTS.md, y Codex lee AGENTS.md directamente. Hasta 16.0.0 los dos llevaban
 * una copia del adaptador que podía divergir.
 */
export const CLAUDE_IMPORT = "@AGENTS.md\n";

export const INSTRUCTION_START = "<!-- NILO:START -->";
export const INSTRUCTION_END = "<!-- NILO:END -->";

export function instructionBlockRange(content) {
  const text = String(content);
  const start = text.indexOf(INSTRUCTION_START), end = text.indexOf(INSTRUCTION_END);
  if (start < 0 || end < start || text.indexOf(INSTRUCTION_START, start + 1) !== -1 || text.indexOf(INSTRUCTION_END, end + 1) !== -1) return null;
  return { start, end: end + INSTRUCTION_END.length };
}

export function instructionBlockHash(content) {
  const range = instructionBlockRange(content);
  return range ? sha256(String(content).slice(range.start, range.end)) : null;
}

export function managedContentMatches(entry, content) {
  return Boolean(entry && (entry.sha256 === sha256(content)
    || (entry.kind === "integration" && ["AGENTS.md", "CLAUDE.md"].includes(entry.path)
      && typeof entry.block_sha256 === "string" && instructionBlockHash(content) === entry.block_sha256)));
}

/** Conserva el contenido ajeno activo; sólo sustituye un bloque identificable de Nilo. */
export async function instructionAdapters(context, root) {
  const desired = [{ relativePath: "AGENTS.md", content: await renderTemplate("root/INSTRUCTIONS.md", context) },
    { relativePath: "CLAUDE.md", content: CLAUDE_IMPORT }];
  if (!root) return desired;
  let manifest = null;
  try { manifest = JSON.parse(await readFile(join(root, ".Nilo", "manifest.json"), "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  for (const adapter of desired) {
    let previous;
    try { previous = await readFile(join(root, adapter.relativePath), "utf8"); }
    catch (error) { if (error.code === "ENOENT") { adapter.expected_sha256 = null; continue; } throw error; }
    adapter.expected_sha256 = sha256(previous);
    const starts = previous.split(INSTRUCTION_START).length - 1;
    const ends = previous.split(INSTRUCTION_END).length - 1;
    const block = `${INSTRUCTION_START}\n${adapter.content.trimEnd()}\n${INSTRUCTION_END}`;
    const entry = manifest?.managed?.find((item) => item.path === adapter.relativePath);
    if (starts || ends) {
      const range = instructionBlockRange(previous);
      if (!range) throw new Error(`Marcadores Nilo ambiguos en ${adapter.relativePath}`);
      if (!managedContentMatches(entry, previous)) {
        throw new Error(`El bloque de ${adapter.relativePath} no verificable con el manifiesto; conserva y revisa sus instrucciones`);
      }
      adapter.content = previous.slice(0, range.start) + block + previous.slice(range.end);
      continue;
    }
    if (previous === adapter.content) { if (!entry) adapter.unmanaged = true; continue; }
    if (entry && sha256(previous) === entry.sha256) continue;
    if (entry) throw new Error(`${adapter.relativePath} gestionado fue modificado; conserva y revisa sus instrucciones antes de actualizar`);
    adapter.content = `${previous}${previous.endsWith("\n") || !previous ? "" : "\n"}\n${block}\n`;
  }
  return desired;
}

function officialInstructionSources(root, actions) {
  return actions
    .filter((action) => action.kind === "integration" && action.relativePath !== ".gitignore")
    .map((action) => ({ path: action.path, relativePath: action.relativePath, content: action.content }));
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

/**
 * La política fija del `config.json` (13.0.0): la escribe `init` y la repone
 * `upgrade` (`config13`). Es la única fuente: lo que es del proyecto (nombre,
 * adopción, documentación, scm, autonomía y validaciones) va aparte.
 */
export const CANONICAL_CONFIG = Object.freeze({
  version: "3.0.0",
  paths: ["docs", "current", "handoff", "queue", "receipts", "runtime", "roles"],
  defaultPaths: Object.freeze({ docs: ".Nilo/docs", current: ".Nilo/CURRENT.json", handoff: ".Nilo/HANDOFF.md", queue: ".Nilo/work/queue",
    receipts: ".Nilo/sessions", runtime: ".Nilo/runtime", roles: ".Nilo/roles" }),
  agentRuntime: Object.freeze({
    default_role: "orchestrator",
    delegation_for_mutations: "required-when-supported",
    unavailable_subagents: "DELEGATION-BLOCKED",
    truthful_delegation_receipts: true,
  }),
  // Lo que el proyecto elige en `agent_runtime` y `upgrade` conserva (P1, 22.5.0): la única lista, la leen la migración y `validate`.
  projectAgentRuntime: Object.freeze(["autonomy", "profile", "roles", "limits"]),
  defaultModelProfile: DEFAULT_MODEL_PROFILE,
  // Las pruebas corren en el host (R9, 13.0.0): red y entorno contenidos y no verificados.
  execution: Object.freeze({
    mode: "approval-required",
    automatic_actions: "internal-read-only",
    external_processes: "exact-human-approval",
    shell: "forbidden",
    inherit_environment: false,
    network: { default: "deny", unenforced: "record-only", unrestricted_requires_explicit_override: true },
    approval: { single_use: true, default_ttl_seconds: 900, binds_candidate_and_worktree: true },
    classes: { release: { candidate_binding: "exact", publication: "owner-approval-required", operations: ["git-tag", "git-push-tag", "github-release"] } },
  }),
  validation: Object.freeze({
    candidate_scope: "candidate-diff-and-direct-acceptance-only",
    global_health: { command: "nilo validate", candidate_effect: "none" },
    finding_classifications: ["DIRECT-CANDIDATE", "RELATED-FOLLOW-UP", "UNRELATED-EVIDENCE"],
  }),
  securityAdversary: Object.freeze({
    classification: "L5",
    default_mode: "passive-read-only",
    active_test_authorization: "owner-human-gate",
    grants_automatic_permission: false,
    follow_up: "RELATED-FOLLOW-UP",
  }),
});

function initialConfig({ projectName, docsRoot, scm, seedHarnessSelfTest = false }) {
  return {
    $schema: "./schema/config.schema.json",
    schema_version: CANONICAL_CONFIG.version,
    project: { name: projectName },
    adoption: {
      mode: "observe",
      baseline: "installation",
      enforce_existing_debt: false,
    },
    paths: { ...CANONICAL_CONFIG.defaultPaths, docs: docsRoot },
    scm: {
      provider: scm,
      required_for_governance: true,
      required_for_bootstrap: false,
    },
    agent_runtime: { ...CANONICAL_CONFIG.agentRuntime, profile: DEFAULT_MODEL_PROFILE },
    execution: CANONICAL_CONFIG.execution,
    quality: { validations: seedHarnessSelfTest ? [HARNESS_SELF_TEST] : [] },
    // Una instalación nueva se explora antes de cualquier otro trabajo (F1, 18.0.0).
    exploration: { mandatory: true },
    validation: CANONICAL_CONFIG.validation,
    security_adversary: CANONICAL_CONFIG.securityAdversary,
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
  date = new Date().toISOString().slice(0, 10),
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
  // `.Nilo/docs` es donde viven los documentos del proyecto que no son código. Desde
  // 18.0.0 la instalación no los siembra: lo que hay se prueba explorando (EXPLORACION.md).
  const selectedDocsRoot = existingConfig?.paths?.docs ?? ".Nilo/docs";
  const docsRoot = safeProjectPath(root, selectedDocsRoot, "paths.docs");
  const scmProvider = existingConfig?.scm?.provider ?? scm;
  const context = { projectName, date, docsRoot };
  const candidates = [];
  {
    candidates.push(
      {
        path: join(root, ".Nilo", "config.json"),
        content: json(initialConfig({ projectName, docsRoot, scm: scmProvider,
          seedHarnessSelfTest: await isHarnessProductRepo(root) })),
        kind: "harness",
      },
      {
        path: join(root, ".Nilo", "CURRENT.json"),
        content: json(initialCurrent(projectName, date)),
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
      // El contrato de arquitectura que elige el propietario (A1, 22.8.0).
      { path: join(root, ".Nilo", "schema", "architecture-contract.schema.json"), content: await renderTemplate("nilo/architecture-contract.schema.json", context), kind: "harness" },
      {
        path: join(root, ".Nilo", "schema", "work-plan.schema.json"),
        content: await renderTemplate("nilo/work-plan.schema.json", context),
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
      { path: join(root, ".Nilo", "schema", "agent-session.schema.json"), content: await renderTemplate("nilo/agent-session.schema.json", context), kind: "harness" },
      { path: join(root, ".Nilo", "schema", "delegation.schema.json"), content: await renderTemplate("nilo/delegation.schema.json", context), kind: "harness" },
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
      {
        path: join(root, ".Nilo", ".gitignore"),
        content: await renderTemplate("nilo/runtime.gitignore", context),
        kind: "harness",
      },
      ...(await instructionAdapters(context, root)).map((adapter) => ({ path: join(root, adapter.relativePath), content: adapter.content,
        expected_sha256: adapter.expected_sha256, unmanaged: adapter.unmanaged, kind: "integration" })),
    );
    for (const role of ROLE_IDS) {
      candidates.push({ path: join(root, ".Nilo", "prompts", `${role}.md`),
        content: await renderRolePrompt(role, context), kind: "harness" });
    }
    for (const topic of GUIDE_TOPICS) {
      candidates.push({ path: join(root, ".Nilo", "guides", `${topic}.md`), content: await renderTemplate(guideTemplate(topic), context), kind: "harness" });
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
      action: candidate.unmanaged ? "preserve" : candidate.kind === "integration" ? "replace" : (await exists(candidate.path)) ? "preserve" : "create",
    });
  }
  {
    const gitignorePath = join(root, ".gitignore");
    const mixed = new Set(actions.filter((action) => action.kind === "integration" && (action.unmanaged || action.content.includes(INSTRUCTION_START)))
      .map((action) => `/${action.relativePath}`));
    actions.push({ path: gitignorePath, relativePath: ".gitignore", kind: "integration",
      entries: ROOT_GITIGNORE_ENTRIES.filter((entry) => !mixed.has(entry)), action: "merge" });
  }
  {
    // Se gestiona lo que `init` escribe entero, como hace `upgrade`: lo creado y
    // los adapters de raiz que reemplaza. Las vistas derivadas se crean pero no
    // se gestionan: se regeneran del arbol y su sha256 fijado seria deriva en
    // cuanto cambie la primera unit. Es la misma lista con la que `upgrade`
    // las suelta del manifest.
    const managed = actions
      .filter((action) => (action.action === "create" || action.action === "replace") && !isDerivedView(action.relativePath))
      .map((action) => ({ path: action.relativePath, sha256: sha256(action.content), kind: action.kind,
        ...(action.kind === "integration" && instructionBlockHash(action.content) ? { block_sha256: instructionBlockHash(action.content) } : {}) }));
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
  // Las instrucciones que la instalación reemplaza (CLAUDE.md, AGENTS.md) se guardan antes, byte a byte.
  const replacedInstructions = [];
  for (const source of officialInstructionSources(root, actions)) {
    if (!(await exists(source.path))) continue;
    const content = await readFile(source.path, "utf8");
    if (content !== source.content) replacedInstructions.push({ path: source.path, relativePath: source.relativePath });
  }
  return { root, projectName, actions, replacedInstructions, scm: scmProvider };
}

export async function applyInstallPlan(plan, { dryRun = false, baseline = true } = {}) {
  const result = { created: [], preserved: [], replaced: [], updated: [], preservedInstructions: [], dryRun };
  const assertUnchanged = async (action) => {
    let current = null;
    try { current = sha256(await readFile(action.path)); } catch (error) { if (error.code !== "ENOENT") throw error; }
    if (current !== action.expected_sha256) throw new Error(`${action.relativePath} cambió después del plan; vuelve a planificar`);
  };
  if (!dryRun) for (const action of plan.actions.filter((entry) => entry.action === "replace")) await assertUnchanged(action);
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
    for (const source of plan.replacedInstructions ?? []) result.preservedInstructions.push({ path: source.relativePath });
    for (const action of plan.actions.filter((entry) => entry.action === "replace")) result.replaced.push(action.relativePath);
    for (const action of plan.actions.filter((entry) => entry.action === "merge")) result.updated.push(action.relativePath);
    return result;
  }
  for (const source of plan.replacedInstructions ?? []) {
    const bytes = await readFile(source.path);
    const copy = `.Nilo/runtime/replaced-instructions/${sha256(bytes).slice(0, 12)}-${basename(source.relativePath)}`;
    await createFileSafely(join(plan.root, copy), bytes);
    result.preservedInstructions.push({ path: source.relativePath, preserved_at: copy });
  }
  for (const action of plan.actions.filter((entry) => entry.action === "replace")) {
    await assertUnchanged(action);
    await writeFile(action.path, action.content, "utf8");
    result.replaced.push(action.relativePath);
  }
  for (const action of plan.actions.filter((entry) => entry.action === "merge")) {
    if (await mergeGitignore(plan.root, action.entries)) result.updated.push(action.relativePath);
    else result.preserved.push(action.relativePath);
  }
  // La integración de agente está activa por defecto (I2, 6.0.0): un proyecto
  // nuevo sale reanclado, medido y con la autonomía de la sesión.
  if (!dryRun) result.agentIntegration = integrationSummary(await syncAgentIntegration({ project: plan.root, apply: true }));
  // Sin git, la base contra la que se mide todo es lo que hay al instalar (S3, 12.1.0).
  if (!dryRun && baseline && plan.scm === "none") result.scm = scmBaseSummary(plan.root, await createBaseSnapshot(plan.root));
  // La primera evidencia de la exploración (X2, 18.0.0): el inventario de los
  // repos y de los restos que se prueban por fichero, registrado como sonda.
  // Hasta 17.0.0 aquí se leían manifiestos y se afirmaba lo que decían.
  if (!dryRun) {
    const inventory = await runProbe({ project: plan.root, type: "inventory" });
    result.inventory = { probe: inventory.id, repositories: inventory.summary.repositories.length, leftovers: inventory.summary.leftovers.length };
    result.exploration = { status: "pendiente", command: "nilo explore", guide: "nilo guide explore" };
  }
  return result;
}

/** Lo que el recibo dice de la instantánea base de un proyecto sin git. */
export function scmBaseSummary(root, snapshot) {
  return { provider: "none", head: snapshot.id, files: Object.keys(snapshotFiles(root, snapshot)).length };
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
