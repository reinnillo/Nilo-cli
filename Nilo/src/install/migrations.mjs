import { copyFile, mkdir, open, readFile, readdir, realpath, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { discoverKnowledge } from "#knowledge/knowledge";
import { canonicalJson, readJson, sha256, writeJsonAtomic } from "#core/json";
import { exists, isDerivedView, resolveProject, safeRelativePath, underRoot } from "#core/paths";
import { renderRolePrompt, renderTemplate } from "#install/templates";
import { GUIDE_TOPICS, guideTemplate } from "#agents/guides";
import { PRODUCT_NAME, VERSION } from "#core/version";
import { GENERATED_PROFILE_MARKER, ownershipDocument, RETIRED_ROLE_IDS, RETIRED_ROLE_REPLACEMENT, ROLE_IDS, roleCatalogDocument } from "#agents/roles";
import { archiveDoneWork, buildInitiativesWorkspace, inspectInitiativesWorkspace, snapshotQueue, validateInitiativesWorkspace } from "#work/work-plan";
import { migrateHistoryEvents } from "#work/history";
import { HUMAN_GATE_FILE } from "#work/human-gate";
import { generateCurrent } from "#work/handoff";
import { archivedUnitLocations, storeContent, unitFileName, unitLocations } from "#work/unit-storage";
import { assertStoreIntegrity, upgradeJournal } from "#work/store-journal";
import { REQUEST_STORE } from "#work/request-store";
import { NODE_LEVELS, isNodeNumber } from "#work/unit-placement";
import { RENAMED_PHASE_KINDS, RESTRUCTURE_MARK, isMarkedForRestructure, isPhaseKind } from "#work/phase-kinds";
import { HARNESS_SELF_TEST, HARNESS_SELF_TEST_IDS, integrationSummary, isHarnessProductRepo } from "#install/install";
import { agentIntegrationStatus, syncAgentIntegration } from "#agents/hooks";
import { loadOwnerProfile } from "#governance/owner-profile";
import { convertUnit, gateTargets, signedRecordTargets } from "#install/owner-model-migration";
import { RETIRED_INITIATIVES, convertUnitTo9, currentExecution, legacyArchive } from "#install/release-9-migration";
import { convertUnitTo10 } from "#install/release-10-migration";
import { openUnitsWritingOutside, readOnlyExtraMounts } from "#install/release-11-migration";
import { retiredWatchFiles } from "#install/release-12-migration";
import { scmMigration } from "#install/release-12-1-migration";
import { strayHarnessDirectories } from "#install/release-12-2-migration";
import { isOpenStatus } from "#work/unit-states";

const TARGET_VERSION = "2.1.0";
/** Directorios que vacían las migraciones anteriores a 9.0.0: el queue legacy, el feedback y los grants. */
const LEGACY_DIRECTORIES = Object.freeze([".Nilo/queue", ".Nilo/work/initiatives", ".Nilo/runtime/feedback", ".Nilo/runtime/grants"]);
const LEGACY_CONFIGS = new Set(["1.5.0", "1.6.0", "1.7.0", "2.0.0", "2.0.1", "2.0.2", "2.1.0"]);

function normalized(path) { return path.replaceAll("\\", "/"); }

/**
 * Ficheros de un rol retirado. La migración sólo sabía crear y actualizar, así
 * que fusionar dos roles habría dejado su prompt y sus profiles en disco y en el
 * manifest: `roles:doctor` los leería como ids sobrantes y el proyecto quedaría
 * en INVALID después de un upgrade correcto.
 *
 * El perfil de subagente que generó `agents:profiles:sync` para el rol también
 * sale: publicaría un subagente que ya no se puede delegar. Sin la marca de
 * generado, el fichero es del propietario y se queda.
 */
async function retiredRoleFiles(root) {
  const retirements = [];
  for (const role of RETIRED_ROLE_IDS) {
    const prompt = `.Nilo/prompts/${role}.md`;
    if (await exists(join(root, prompt))) retirements.push({ label: "project", root, relative_path: prompt, path: join(root, prompt) });
    const profile = `.claude/agents/nilo-${role}.md`;
    const generated = await readFile(join(root, profile), "utf8").then((content) => content.includes(GENERATED_PROFILE_MARKER), () => false);
    if (generated) retirements.push({ label: "project", root, relative_path: profile, path: join(root, profile) });
  }
  return retirements;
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
    knowledge: { ...(config.knowledge ?? {}), facts: { registry: ".Nilo/knowledge/facts.json", replacement: "atomic-versioned" } },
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
    // `queue` apuntaba a `.Nilo/queue`, que 2.2.0 elimina. Sin esto un
    // proyecto migrado conserva un puntero a un directorio inexistente mientras
    // una instalacion nueva apunta bien: el mismo config diciendo dos cosas.
    paths: { ...config.paths, queue: ".Nilo/work/queue", storage: ".Nilo/storage", connectors: ".Nilo/connectors", roles: ".Nilo/roles" },
    signal_storage: { authority: "harness-only", local_path: ".Nilo/storage", automatic_processing: "scheduled-one-shot",
      automatic_investigation: "preliminary-read-only", executable_work_requires_approval: true },
    // El modo (`isolation`) y el runner que el proyecto ya tenga se conservan
    // (`currentExecution`, 9.0.0); el resto de la política es fija.
    execution: currentExecution({ mode: "approval-required", automatic_actions: "internal-read-only", external_processes: "exact-human-approval",
      shell: "forbidden", inherit_environment: false,
      network: { default: "deny", unenforced: "record-only", unrestricted_requires_explicit_override: true },
      approval: { single_use: true, default_ttl_seconds: 900, binds_candidate_and_worktree: true },
      classes: { release: { candidate_binding: "exact", publication: "owner-approval-required", operations: ["git-tag", "git-push-tag", "github-release"] } },
      isolation: config.execution?.isolation,
      // Un mount escribible pasa a sólo lectura (G1, 11.0.0): una unit sólo escribe en su repo.
      runners: { docker: readOnlyExtraMounts({ executable: "docker", image: null, user: "65534:65534", cpus: 2,
        memory_mb: 2048, pids: 256, tmpfs_mb: 64, workspace_read_only: true, extra_mounts: [], rootfs_read_only: true,
        no_new_privileges: true, cap_drop_all: true, ...(config.execution?.runners?.docker ?? {}) }).docker } }),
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
  const directory = join(root, ".Nilo", "runtime", "findings");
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
      targets.push(target(root, `.Nilo/runtime/findings/${unit.name}/${file.name}`,
        `${JSON.stringify(migrated, null, 2)}\n`, "runtime-state"));
    }
  }
  return targets;
}

/** Todos los ficheros bajo un directorio, para poder retirarlo entero. */
async function filesUnder(root, relativeDirectory) {
  const base = join(root, relativeDirectory);
  if (!(await exists(base))) return [];
  const found = [];
  const walk = async (directory, prefix) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const next = join(directory, entry.name);
      const relative_path = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) await walk(next, relative_path);
      else found.push({ label: "project", root, relative_path, path: next });
    }
  };
  await walk(base, relativeDirectory);
  return found.sort((left, right) => left.relative_path.localeCompare(right.relative_path));
}

/**
 * 5.14.0: el feedback es sólo por issue y no se guarda en el proyecto. Los
 * borradores que dejó `harness:feedback` antes se retiran, pero la preview los
 * nombra (ID, título y si llegaron a publicarse) para que el propietario vea qué
 * se descarta antes de aceptarlo; el backup del upgrade permite recuperarlos.
 */
async function legacyFeedbackDrafts(root) {
  const files = await filesUnder(root, ".Nilo/runtime/feedback");
  const drafts = [];
  for (const file of files.filter((entry) => /\/FB-[^/]+\.json$/.test(entry.relative_path) && !entry.relative_path.endsWith(".published.json"))) {
    const record = await readJson(file.path).catch(() => null);
    const id = file.relative_path.split("/").at(-1).replace(/\.json$/, "");
    drafts.push({ id, title: typeof record?.title === "string" ? record.title : null,
      published: files.some((entry) => entry.relative_path.endsWith(`/${id}.published.json`)) });
  }
  return { retirements: files, drafts };
}

/**
 * 2.2.0: la unit deja de vivir en `.Nilo/queue/<ID>.json` y pasa a vivir
 * dentro de la jerarquia, en `.Nilo/work/queue/<INICIATIVA>/units/<slug>.json`.
 *
 * Antes habia dos copias del mismo dato con una sola autoridad, y el espejo en
 * Markdown se pudria en silencio. Ahora hay una sola copia y el indice vuelve a
 * ser una vista. La agrupacion se toma del indice anterior para no perder la
 * curacion del propietario. Lo que el indice no cubra se guarda en
 * `queue/UNASSIGNED/`, un almacén sin árbol y no una initiative: sus units son
 * huérfanas y `work:reconcile` bloquea hasta que el planner las ubique.
 *
 * El nombre del fichero es literal pero resumido; la identidad sigue siendo el
 * campo `id` de dentro, asi que acortarlo no pierde nada.
 */
/**
 * `.Nilo/queue` desaparece en 2.2.0, pero puede seguir citado dentro de los
 * datos de la unit: medido en produccion, varias units de `products/audit` lo
 * llevaban en su `write_set`. Un alcance declarado que apunta a un directorio
 * inexistente no acota nada. Se reapunta a la ubicacion nueva; nada mas de la
 * unit se toca.
 */
function repointQueuePaths(item) {
  const repoint = (values) => (values ?? []).map((value) => typeof value === "string"
    ? value.replace(/^\.Nilo\/queue(?=\/|$)/, ".Nilo/work/queue") : value);
  const read_set = repoint(item.read_set);
  const write_set = repoint(item.write_set);
  const changed = JSON.stringify([read_set, write_set]) !== JSON.stringify([item.read_set ?? [], item.write_set ?? []]);
  return changed ? { ...item, read_set, write_set } : item;
}

/**
 * La única conversión de una unit, la escriba quien la escriba (el movimiento
 * desde el queue legacy o la migración de las que ya están en el árbol), para
 * que un proyecto converja en una sola pasada venga de donde venga. Compone, en
 * orden:
 *
 *   - el reapuntado de `.Nilo/queue` y el rol retirado (`RETIRED_ROLE_REPLACEMENT`);
 *   - en una abierta, el modelo de firmas y esperas de 7.x (M1, 8.0.0), cuyas
 *     preguntas pasan al Human-Gate de su initiative;
 *   - lo que retira 9.0.0 (`convertUnitTo9`), con el run que cambia con ella;
 *   - el schema vigente (1.4.0, `convertUnitTo10`), con las constancias viejas
 *     en `changes[]` y los campos que faltan.
 *
 * Antes eran dos pasos que reescribían el mismo fichero, y el segundo pisaba al
 * primero: una unit del architect con campos de 7.x perdía la reasignación.
 * Una archivada (DONE) sólo pierde lo que le impediría leerse, y el schema
 * anterior a 1.4.0 es una de esas cosas: el lector sólo admite el vigente.
 */
async function unitConverter(root) {
  const ownerId = (await loadOwnerProfile(root).catch(() => null))?.effective.id ?? null;
  const pending = new Map();
  const units = new Map();
  const runs = [];
  const states = [];
  return {
    states,
    async convert(raw, initiativeId, { archived = false } = {}) {
      if (!archived) {
        if (!units.has(initiativeId)) units.set(initiativeId, new Set());
        units.get(initiativeId).add(raw.id);
      }
      const replacement = RETIRED_ROLE_REPLACEMENT[raw.assigned_role];
      let item = repointQueuePaths(replacement ? { ...raw, assigned_role: replacement } : raw);
      if (!archived && isOpenStatus(item.status)) {
        const converted = convertUnit(item, { ownerId });
        if (converted.questions.length) {
          if (!pending.has(initiativeId)) pending.set(initiativeId, []);
          pending.get(initiativeId).push(...converted.questions);
        }
        item = converted.item;
      }
      const release = await convertUnitTo9(root, item, { archived });
      if (release.run) runs.push(release.run);
      if (release.change) states.push(release.change);
      return convertUnitTo10(release.item);
    },
    async targets() {
      return [...(await gateTargets(root, pending, units)).map((gate) => target(root, gate.relative_path, gate.content, "runtime-state")),
        ...runs.map((run) => target(root, run.relative_path, run.content, "runtime-state"))];
    },
  };
}

/**
 * Reescribe cada unit del árbol, viva o archivada, que la conversión cambia.
 * Las de una initiative retirada (`RETIRED_INITIATIVES`) no se convierten: se
 * archivan enteras. Idempotente.
 */
async function migrateUnits(root) {
  const converter = await unitConverter(root);
  const retired = new Set(RETIRED_INITIATIVES);
  const targets = [];
  const changes = new Map();
  const visit = async (location, archived) => {
    if (retired.has(location.initiative_id)) return;
    const item = await converter.convert(location.item, location.initiative_id, { archived });
    if (item === location.item) return;
    const content = Buffer.from(storeContent(item));
    targets.push(target(root, `.Nilo/work/${location.relative_path}`, content, "runtime-state"));
    if (!archived) changes.set(location.item.id, { sha256: sha256(content), item });
  };
  for (const location of (await unitLocations(root)).values()) await visit(location, false);
  for (const location of (await archivedUnitLocations(root)).values()) await visit(location, true);
  targets.push(...await converter.targets());
  return { targets, changes, states: converter.states };
}

async function unitStorageMigration(root) {
  const legacy = join(root, ".Nilo", "queue");
  if (!(await exists(legacy))) return { targets: [], retirements: [], states: [] };
  const names = (await readdir(legacy)).filter((name) => name.endsWith(".json")).sort();
  if (!names.length) return { targets: [], retirements: await filesUnder(root, ".Nilo/work/initiatives"), states: [] };

  let previous = {};
  const indexPath = join(root, ".Nilo", "work", "index.json");
  if (await exists(indexPath)) {
    try { previous = (await readJson(indexPath)).units ?? {}; } catch { previous = {}; }
  }

  const taken = new Set();
  const entries = [];
  const targets = [];
  const converter = await unitConverter(root);
  for (const name of names) {
    const raw = JSON.parse(await readFile(join(legacy, name), "utf8"));
    // Un proyecto puede saltar de 2.1.8 a 2.2.0: la unit se convierte en el
    // mismo paso, o no validaria en su ubicacion nueva.
    const initiative_id = previous[raw.id]?.initiative_id ?? "UNASSIGNED";
    const item = await converter.convert(raw, initiative_id);
    const file = unitFileName(item.id, taken);
    taken.add(file.replace(/\.json$/, ""));
    const relative_path = `queue/${initiative_id}/units/${file}`;
    const content = Buffer.from(storeContent(item));
    targets.push(target(root, `.Nilo/work/${relative_path}`, content, "runtime-state"));
    entries.push({ id: item.id, file: relative_path, sha256: sha256(content), initiative_id, item });
  }
  entries.sort((left, right) => left.id.localeCompare(right.id));

  // El indice y las iniciativas se calculan del conjunto planificado, no del
  // disco: durante el preview el arbol nuevo todavia no existe.
  const workspace = await buildInitiativesWorkspace(root, { schema_version: "2.0.0", source: ".Nilo/work/queue", entries });
  for (const file of workspace.files) targets.push(target(root, `.Nilo/work/${file.path}`, file.content, "runtime-state"));
  targets.push(...await converter.targets());

  const retirements = [
    ...names.map((name) => ({ label: "project", root, relative_path: `.Nilo/queue/${name}`, path: join(legacy, name) })),
    ...await filesUnder(root, ".Nilo/work/initiatives"),
  ];
  return { targets, retirements, states: converter.states };
}


const LEVELS = Object.freeze([["phase", "phases"], ["block", "blocks"], ["unit", "units"]]);

/**
 * 9.0.0: el árbol en la forma de 9.0.0. Devuelve el mismo árbol si ya la tiene.
 *
 *   - La sesión sale del árbol (A1). Los bloques de cada sesión pasan a colgar
 *     de su fase, en el mismo orden y con sus números, y la secuencia de
 *     sesiones se descarta.
 *   - Las fases son las etapas del trabajo (A2): un tipo renombrado pasa al que
 *     lo sustituye (`RENAMED_PHASE_KINDS`, `analisis` → `planeacion`).
 *   - La auditoría es siempre del bloque (U1, G1): la declaración `audit` de un
 *     bloque sale.
 *
 * Corre antes de la numeración de 7.0.0, así que un árbol anterior a 7.0.0 se
 * pone al día y se numera en el mismo upgrade, y la numeración sólo conoce la
 * forma nueva.
 */
function currentTree(tree) {
  const phases = Array.isArray(tree?.phases) ? tree.phases : [];
  const record = (phase) => Boolean(phase) && typeof phase === "object";
  const nested = (phase) => record(phase) && Object.hasOwn(phase, "sessions");
  const renamed = (phase) => record(phase) && Object.hasOwn(RENAMED_PHASE_KINDS, phase.kind ?? "");
  const blocksOf = (phase) => [...(Array.isArray(phase.blocks) ? phase.blocks : []),
    ...(Array.isArray(phase.sessions) ? phase.sessions : []).flatMap((session) => (Array.isArray(session?.blocks) ? session.blocks : []))];
  const declared = (phase) => record(phase) && blocksOf(phase).some((block) => record(block) && Object.hasOwn(block, "audit"));
  if (!phases.some((phase) => nested(phase) || renamed(phase) || declared(phase)) && !Object.hasOwn(tree?.sequences ?? {}, "session")) return tree;
  const { session: _session, ...sequences } = tree.sequences ?? {};
  return { ...tree, ...(tree.sequences ? { sequences } : {}), phases: phases.map((phase) => {
    if (!record(phase)) return phase;
    const { sessions: _sessions, ...rest } = phase;
    const kind = renamed(phase) ? { kind: RENAMED_PHASE_KINDS[phase.kind] } : {};
    // La auditoría es siempre del bloque (U1): la declaración `audit` no la lee nadie.
    const blocks = blocksOf(phase).map((block) => {
      if (!record(block) || !Object.hasOwn(block, "audit")) return block;
      const { audit: _audit, ...kept } = block;
      return kept;
    });
    return nested(phase) || Array.isArray(rest.blocks) ? { ...rest, ...kind, blocks } : { ...rest, ...kind };
  }) };
}

async function treeFiles(root) {
  const work = join(root, ".Nilo", "work");
  const found = new Map();
  for (const [scope, base] of [["active", join(work, "queue")], ["archived", join(work, "history")]]) {
    if (!(await exists(base))) continue;
    for (const entry of await readdir(base, { withFileTypes: true })) {
      // Una initiative retirada se archiva entera, sin ponerla al día.
      if (!entry.isDirectory() || entry.name === "events" || RETIRED_INITIATIVES.includes(entry.name)) continue;
      const path = join(base, entry.name, "initiative.json");
      if (!(await exists(path))) continue;
      const stored = JSON.parse(await readFile(path, "utf8"));
      const tree = currentTree(stored);
      const files = found.get(entry.name) ?? {};
      files[scope] = { path, relative_path: normalized(relative(root, path)), tree, updated: tree !== stored };
      found.set(entry.name, files);
    }
  }
  return found;
}

function unnumbered(tree) {
  let missing = !tree.sequences;
  const visit = (node, depth) => {
    const [level, plural] = LEVELS[depth];
    for (const child of Array.isArray(node?.[plural]) ? node[plural] : []) {
      if (!isNodeNumber(child?.id, level)) missing = true;
      if (depth < 2) visit(child, depth + 1);
    }
  };
  visit(tree, 0);
  return missing;
}

/**
 * 7.0.0: los árboles anteriores al estándar de nombres y de fases; 9.0.0: los
 * que no están en la forma de 9.0.0 (`currentTree`).
 *
 * Renumera fases y bloques de cada initiative, activa y archivada,
 * en orden del árbol y desde `000`, y numera sus nodos de unit (`U-###`). Una
 * sola correspondencia por initiative para los dos árboles: el archivo se
 * fusiona con el activo por id, así que un nodo tiene el mismo número en ambos.
 * Conserva `work_item_id` y el id de la initiative: están en grants firmados,
 * waivers, findings con `body_sha256` y recibos encadenados, y renombrarlos los
 * invalidaría. El tipo de una fase no se adivina: una fase sin tipo válido queda
 * `kind: null` y el árbol activo, marcado para reestructurar.
 */
async function treeStandardMigration(root) {
  const targets = []; const correspondences = []; const trees = new Map();
  const markedAt = new Date().toISOString();
  for (const [initiativeId, files] of await treeFiles(root)) {
    const renumber = Object.values(files).some(({ tree }) => unnumbered(tree));
    const mark = files.active && !isMarkedForRestructure(files.active.tree)
      && (files.active.tree.phases ?? []).some((phase) => !isPhaseKind(phase?.kind));
    const updated = Object.values(files).some((file) => file.updated);
    if (!renumber && !mark && !updated) continue;
    const next = { phase: 0, block: 0, unit: 0 };
    const mapping = { phase: new Map(), block: new Map(), unit: new Map() };
    const numberOf = (level, node) => {
      const key = level === "unit" ? node.work_item_id : node.id;
      if (!mapping[level].has(key)) {
        const to = `${NODE_LEVELS[level]}-${String(next[level]).padStart(3, "0")}`;
        next[level] += 1;
        mapping[level].set(key, to);
        correspondences.push({ initiative_id: initiativeId, level, from: node.id ?? null, to, ...(level === "unit" ? { work_item_id: node.work_item_id } : {}) });
      }
      return mapping[level].get(key);
    };
    const rewrite = (node, depth) => {
      const [level, plural] = LEVELS[depth];
      const children = (Array.isArray(node[plural]) ? node[plural] : []).map((child) => {
        const numbered = renumber ? { ...child, id: numberOf(level, child) } : child;
        return depth < 2 ? rewrite(numbered, depth + 1) : numbered;
      });
      return { ...node, [plural]: children };
    };
    const rewritten = {};
    for (const scope of ["active", "archived"]) {
      if (!files[scope]) continue;
      let tree = rewrite(files[scope].tree, 0);
      if (scope === "active" && mark) {
        tree = { ...tree, [RESTRUCTURE_MARK]: { reason: "árbol anterior al estándar de fases de 7.0.0", marked_at: markedAt },
          phases: tree.phases.map((phase) => (isPhaseKind(phase.kind) ? phase : { ...phase, kind: null })) };
      }
      rewritten[scope] = tree;
    }
    // Las secuencias siguen donde acabó la numeración, en los dos árboles.
    for (const scope of Object.keys(rewritten)) {
      const tree = renumber ? { ...rewritten[scope], sequences: { ...next } } : rewritten[scope];
      targets.push(target(root, files[scope].relative_path, storeContent(tree), "runtime-state"));
      if (scope === "active") trees.set(initiativeId, tree);
    }
  }
  return { targets, correspondences, trees };
}

async function buildTargets(discovery, config, scm = null) {
  const context = { projectName: config.project?.name ?? "Project", docsProfile: config.documentation?.profile ?? "standard",
    date: new Date().toISOString().slice(0, 10), docsRoot: ".Nilo/docs" };
  const nextConfig = transformConfig(config, {
    seedHarnessSelfTest: await isHarnessProductRepo(discovery.project),
  });
  // 12.1.0 (G1): sin repositorio que lo contenga, el proyecto pasa a medirse con instantáneas.
  if (scm) nextConfig.scm = { ...nextConfig.scm, provider: "none" };
  const targets = [
    target(discovery.project, ".Nilo/config.json", `${JSON.stringify(nextConfig, null, 2)}\n`),
    ...(scm?.records ?? []).map((record) => target(discovery.project, record.path, record.content, "runtime-state")),
    target(discovery.project, ".Nilo/schema/config.schema.json", await renderTemplate("nilo/config.schema.json", context)),
    target(discovery.project, ".Nilo/schema/knowledge.schema.json", await renderTemplate("nilo/knowledge.schema.json", context)),
    target(discovery.project, ".Nilo/schema/storage-record.schema.json", await renderTemplate("nilo/storage-record.schema.json", context)),
    target(discovery.project, ".Nilo/schema/storage-config.schema.json", await renderTemplate("nilo/storage-config.schema.json", context)),
    target(discovery.project, ".Nilo/schema/knowledge-catalog.schema.json", await renderTemplate("nilo/knowledge-catalog.schema.json", context)),
    target(discovery.project, ".Nilo/schema/knowledge-facts.schema.json", await renderTemplate("nilo/knowledge-facts.schema.json", context)),
    target(discovery.project, ".Nilo/schema/usage-event.schema.json", await renderTemplate("nilo/usage-event.schema.json", context)),
    target(discovery.project, ".Nilo/schema/connector-catalog.schema.json", await renderTemplate("nilo/connector-catalog.schema.json", context)),
    target(discovery.project, ".Nilo/schema/execution-proposal.schema.json", await renderTemplate("nilo/execution-proposal.schema.json", context)),
    target(discovery.project, ".Nilo/schema/execution-approval.schema.json", await renderTemplate("nilo/execution-approval.schema.json", context)),
    target(discovery.project, ".Nilo/schema/backup-manifest.schema.json", await renderTemplate("nilo/backup-manifest.schema.json", context)),
    target(discovery.project, ".Nilo/schema/role-catalog.schema.json", await renderTemplate("nilo/role-catalog.schema.json", context)),
    target(discovery.project, ".Nilo/schema/agent-session.schema.json", await renderTemplate("nilo/agent-session.schema.json", context)),
    target(discovery.project, ".Nilo/schema/delegation.schema.json", await renderTemplate("nilo/delegation.schema.json", context)),
    target(discovery.project, ".Nilo/schema/request.schema.json", await renderTemplate("nilo/request.schema.json", context)),
    target(discovery.project, ".Nilo/schema/code-unit.schema.json", await renderTemplate("nilo/code-unit.schema.json", context)),
    target(discovery.project, ".Nilo/schema/external-service-contract.schema.json", await renderTemplate("nilo/external-service-contract.schema.json", context)),
    target(discovery.project, ".Nilo/schema/work-item.schema.json", await renderTemplate("nilo/work-item.schema.json", context)),
    target(discovery.project, ".Nilo/schema/work-plan.schema.json", await renderTemplate("nilo/work-plan.schema.json", context)),
    target(discovery.project, ".Nilo/schema/initiative-plan.schema.json", await renderTemplate("nilo/initiative-plan.schema.json", context)),
    target(discovery.project, ".Nilo/schema/finding.schema.json", await renderTemplate("nilo/finding.schema.json", context)),
    target(discovery.project, ".Nilo/schema/finding-verification.schema.json", await renderTemplate("nilo/finding-verification.schema.json", context)),
    target(discovery.project, ".Nilo/storage/config.json", `${JSON.stringify(await storageConfig(join(discovery.project, ".Nilo/storage/config.json"), "PROJECT"), null, 2)}\n`),
    target(discovery.project, ".Nilo/storage/index/records.json", `${JSON.stringify(await transformedIndex(join(discovery.project, ".Nilo/storage/index/records.json")), null, 2)}\n`),
    target(discovery.project, ".Nilo/storage/.gitignore", "inbox/\nrecords/\nevidence/\nindex/\narchive/\nquarantine/\nautomation/\n"),
    target(discovery.project, ".Nilo/connectors/catalog.json", `${JSON.stringify(await transformedCatalog(join(discovery.project, ".Nilo/connectors/catalog.json"), "PROJECT"), null, 2)}\n`),
    target(discovery.project, ".Nilo/knowledge/project/catalog.json", `${JSON.stringify(await transformedCatalog(join(discovery.project, ".Nilo/knowledge/project/catalog.json"), "PROJECT"), null, 2)}\n`),
    target(discovery.project, "AGENTS.md", await renderTemplate("root/INSTRUCTIONS.md", context), "integration"),
    target(discovery.project, "CLAUDE.md", await renderTemplate("root/INSTRUCTIONS.md", context), "integration"),
    target(discovery.project, ".Nilo/roles/catalog.json", `${JSON.stringify(roleCatalogDocument(), null, 2)}\n`),
    target(discovery.project, ".Nilo/ownership.json", `${JSON.stringify(ownershipDocument(), null, 2)}\n`),
    target(discovery.project, ".Nilo/ROLES.md", await renderTemplate("nilo/ROLES.md", context)),
    target(discovery.project, ".Nilo/docs/UPGRADE-2.0.1-EXECUTION-ROLLBACK-STORAGE.md", await renderTemplate("nilo/UPGRADE-2.0.1-EXECUTION-ROLLBACK-STORAGE.md", context), "documentation"),
  ];
  if (!(await exists(join(discovery.project, ".Nilo/knowledge/facts.json")))) targets.push(target(discovery.project, ".Nilo/knowledge/facts.json", `${JSON.stringify({ schema_version: "2.1.0", generation: 0, facts: [] }, null, 2)}\n`));
  if (!(await exists(join(discovery.project, ".Nilo/work/work-plan.json")))) {
    targets.push(target(discovery.project, ".Nilo/work/work-plan.json", `${JSON.stringify({ $schema: "../schema/work-plan.schema.json", schema_version: "3.0.0", initiatives: [] }, null, 2)}\n`));
  }
  targets.push(...await findingLifecycleTargets(discovery.project));
  for (const role of ROLE_IDS) {
    targets.push(target(discovery.project, `.Nilo/prompts/${role}.md`, await renderRolePrompt(role, context)));
  }
  // 5.13.0: el procedimiento sale de los prompts a guías bajo demanda.
  for (const topic of GUIDE_TOPICS) {
    targets.push(target(discovery.project, `.Nilo/guides/${topic}.md`, await renderTemplate(guideTemplate(topic), context)));
  }
  const projectKnowledgeConfig = join(discovery.project, ".Nilo/knowledge/config.json");
  if (await exists(projectKnowledgeConfig)) targets.push(target(discovery.project, ".Nilo/knowledge/config.json",
    `${JSON.stringify(await transformedKnowledgeConfig(projectKnowledgeConfig, discovery.project), null, 2)}\n`));
  if (discovery.config.mode === "ecosystem" && discovery.authority !== discovery.project) {
    targets.push(
      target(discovery.authority, ".Nilo/storage/config.json", `${JSON.stringify(await storageConfig(join(discovery.authority, ".Nilo/storage/config.json"), "ECOSYSTEM"), null, 2)}\n`, "harness", "authority"),
      target(discovery.authority, ".Nilo/storage/index/records.json", `${JSON.stringify(await transformedIndex(join(discovery.authority, ".Nilo/storage/index/records.json")), null, 2)}\n`, "harness", "authority"),
      target(discovery.authority, ".Nilo/storage/.gitignore", "inbox/\nrecords/\nevidence/\nindex/\narchive/\nquarantine/\nautomation/\n", "harness", "authority"),
      target(discovery.authority, ".Nilo/connectors/catalog.json", `${JSON.stringify(await transformedCatalog(join(discovery.authority, ".Nilo/connectors/catalog.json"), "ECOSYSTEM"), null, 2)}\n`, "harness", "authority"),
      target(discovery.authority, ".Nilo/knowledge/shared/catalog.json", `${JSON.stringify(await transformedCatalog(join(discovery.authority, ".Nilo/knowledge/shared/catalog.json"), "ECOSYSTEM"), null, 2)}\n`, "harness", "authority"),
    );
    const authorityKnowledgeConfig = join(discovery.authority, ".Nilo/knowledge/config.json");
    if (await exists(authorityKnowledgeConfig)) targets.push(target(discovery.authority, ".Nilo/knowledge/config.json",
      `${JSON.stringify(await transformedKnowledgeConfig(authorityKnowledgeConfig, discovery.authority), null, 2)}\n`, "harness", "authority"));
  }
  return targets;
}

/**
 * Lo que el archivado de lo terminado (`archiveDoneWork`, que `applyUpgrade`
 * corre después de escribir) puede tocar, para que el backup lo cubra. Ese paso
 * mueve las units en DONE de `queue/` a `history/`, reescribe los dos árboles,
 * el Human-Gate y `work-plan.json`, y si la initiative termina entera la saca
 * de `queue/`. Sin esto el rollback restauraba la unit en `queue/` y dejaba su
 * copia archivada: la misma unit dos veces. Desde 9.0.0 la migración cierra
 * units (G1), así que el caso es el normal y no la excepción.
 */
async function archivePreservation(root, entries) {
  const work = ".Nilo/work";
  const done = new Map();
  for (const entry of entries) {
    if (isOpenStatus(entry.item.status)) continue;
    if (!done.has(entry.initiative_id)) done.set(entry.initiative_id, []);
    done.get(entry.initiative_id).push(entry.file.split("/").at(-1));
  }
  const paths = new Set(done.size ? [`${work}/work-plan.json`] : []);
  for (const [initiativeId, names] of done) {
    for (const scope of ["queue", "history"]) {
      for (const file of await filesUnder(root, `${work}/${scope}/${initiativeId}`)) paths.add(file.relative_path);
    }
    for (const name of ["initiative.json", HUMAN_GATE_FILE, ...names.map((file) => `units/${file}`)]) paths.add(`${work}/history/${initiativeId}/${name}`);
    // Lo que archiva queda en el diario de la initiative (I1, 10.0.0): el rollback lo devuelve con lo demás.
    paths.add(`${work}/journal/${initiativeId}.jsonl`);
  }
  return [...paths].sort().map((path) => ({ label: "project", root, relative_path: path, path: join(root, path) }));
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
  const path = join(root, ".Nilo", "manifest.json");
  const manifest = (await exists(path)) ? await readJson(path) : { schema_version: "2.0.0", product: {}, installed_at: new Date().toISOString(), docs_root: ".Nilo/docs", managed: [] };
  manifest.schema_version = "2.0.0";
  manifest.product = { name: PRODUCT_NAME, version: VERSION };
  const retired = new Set(retirements.filter((entry) => entry.root === root).map((entry) => entry.relative_path));
  // Una vista derivada (`DERIVED_VIEW_PATHS`, la misma lista que usa `init`)
  // no esta gestionada: se regenera del arbol, asi que fijar su sha256 en el
  // manifest garantiza un `WARN managed modified` permanente. Tampoco lo esta
  // el estado de ejecucion que este upgrade reescribe (units migradas).
  const runtimeState = new Set(targets.filter((candidate) => candidate.root === root && candidate.kind === "runtime-state").map((candidate) => candidate.relative_path));
  manifest.managed = (manifest.managed ?? []).filter((entry) => !entry.path.startsWith(".Nilo/runtime/findings/")
    && !retired.has(entry.path) && !runtimeState.has(entry.path) && !isDerivedView(entry.path));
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
  const configPath = join(discovery.project, ".Nilo", "config.json");
  const config = await readJson(configPath);
  const nextExecution = currentExecution(config.execution);
  const scm = await scmMigration(discovery.project, config);
  const targets = await buildTargets(discovery, config, scm);
  // The queue is captured before any target is planned.  No control work-item is
  // created here: the exact captured set is what gets mirrored.
  const queueSnapshot = await snapshotQueue(discovery.project);
  // La agrupacion en iniciativas vive ahora en el propio arbol de directorios,
  // no en un fichero regenerable, asi que el indice puede reconstruirse siempre
  // sin destruir curacion. Se acabo la rama "workspace curado".
  const storage = await unitStorageMigration(discovery.project);
  const treeRenumbering = [];
  const unitStates = [...storage.states];
  const preserved = [];
  targets.push(...storage.targets);
  if (!storage.targets.length) {
    const units = await migrateUnits(discovery.project);
    targets.push(...units.targets);
    unitStates.push(...units.states);
    // El índice se deriva de las units como quedan, sin las de una initiative retirada.
    const patched = { ...queueSnapshot, entries: queueSnapshot.entries
      .filter((entry) => !RETIRED_INITIATIVES.includes(entry.initiative_id))
      .map((entry) => (units.changes.has(entry.id) ? { ...entry, ...units.changes.get(entry.id) } : entry)) };
    preserved.push(...await archivePreservation(discovery.project, patched.entries));
    // 7.0.0: los árboles se renumeran y se marcan antes de derivar el índice,
    // que se construye con ellos, no con los de disco.
    const standard = await treeStandardMigration(discovery.project);
    targets.push(...standard.targets);
    treeRenumbering.push(...standard.correspondences);
    const workspace = await buildInitiativesWorkspace(discovery.project, patched, { trees: standard.trees });
    for (const file of workspace.files) targets.push(target(discovery.project, `.Nilo/work/${file.path}`, file.content, "runtime-state"));
  }
  const workspaceRegenerated = true;
  const feedback = await legacyFeedbackDrafts(discovery.project);
  // 8.0.0 (M1): las exenciones y atestaciones firmadas pasan a registros; los grants se archivan.
  const signed = await signedRecordTargets(discovery.project);
  for (const entry of signed.targets) targets.push(target(discovery.project, entry.relative_path, entry.content, "runtime-state"));
  // 9.0.0 (G1): lo que ya no lee nadie se archiva en `.Nilo/runtime/legacy-9/`.
  const legacy = await legacyArchive(discovery.project);
  // 12.2.0 (P3): los .Nilo/ que el cwd de una sesión dejó en subcarpetas.
  const stray = await strayHarnessDirectories(discovery.project);
  for (const entry of legacy.targets) targets.push(target(discovery.project, entry.relative_path, entry.content, "runtime-state"));
  // 12.0.0 (G1): los ficheros del vigilante del relevo, que ya no existe.
  const retirements = [...await retiredRoleFiles(discovery.project), ...await retiredWatchFiles(discovery.project), ...storage.retirements, ...feedback.retirements, ...stray.retirements,
    ...[...signed.retirements, ...legacy.retirements].map((entry) => ({ label: "project", root: discovery.project, ...entry }))];
  // Lo que el upgrade escribe del almacén de trabajo queda en su diario, y un
  // proyecto sin diario (anterior a 10.0.0) lo adopta tal como queda (I1, 10.0.0).
  const work = ".Nilo/work/";
  const storeWrites = [...targets.map((item) => ({ item, sha256: sha256(item.content) })), ...retirements.map((item) => ({ item, sha256: null }))]
    .filter(({ item }) => samePath(item.root, discovery.project) && item.relative_path.startsWith(work))
    .map(({ item, sha256: digest }) => ({ path: item.relative_path.slice(work.length), sha256: digest }));
  const journal = await upgradeJournal(discovery.project, storeWrites);
  for (const file of journal.files) targets.push(target(discovery.project, `${work}${file.path}`, file.content, "runtime-state"));
  // Y el buzón de peticiones (G1, 10.1.0), con la misma regla: lo que haya sin diario queda adoptado.
  // Un proyecto 10.0.0 no tiene buzón: lo crea la primera petición, y ningún lector lo exige antes.
  const requests = await upgradeJournal(discovery.project, [], REQUEST_STORE);
  for (const file of requests.files) targets.push(target(discovery.project, `.Nilo/requests/${file.path}`, file.content, "runtime-state"));
  const projectManifest = await buildManifest(discovery.project, targets, retirements);
  targets.push(target(discovery.project, ".Nilo/manifest.json", projectManifest.content));
  if (discovery.authority !== discovery.project && await exists(join(discovery.authority, ".Nilo", "manifest.json"))) {
    const authorityManifest = await buildManifest(discovery.authority, targets, retirements);
    targets.push(target(discovery.authority, ".Nilo/manifest.json", authorityManifest.content, "harness", "authority"));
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
  // 11.0.0 (G1): los mounts que pasan a sólo lectura y las units abiertas que escriben fuera, que esperan al planner.
  const readOnlyMounts = readOnlyExtraMounts(config.execution?.runners?.docker).converted;
  const writingOutside = await openUnitsWritingOutside(discovery.project, queueSnapshot.entries);
  const planBody = { schema_version: TARGET_VERSION, migration: "universal-to-2.1.0", project: discovery.project,
    mode: discovery.config.mode, from: config.schema_version, to: TARGET_VERSION, actions, created_at: new Date().toISOString() };
  return { ...planBody, ...(feedback.drafts.length ? { discarded_feedback_drafts: feedback.drafts } : {}),
    ...(signed.report.converted.length || signed.report.archived.length ? { owner_signature_records: signed.report } : {}),
    ...(treeRenumbering.length ? { tree_renumbering: treeRenumbering } : {}),
    ...(unitStates.length ? { unit_states: unitStates } : {}),
    ...(legacy.archived.length ? { legacy_archive: legacy.archived } : {}),
    ...(readOnlyMounts.length ? { mounts_to_read_only: readOnlyMounts } : {}),
    ...(scm ? { scm: scm.report } : {}),
    ...(stray.report.removed.length ? { stray_harness: stray.report } : {}),
    ...(writingOutside.length ? { units_writing_outside: { units: writingOutside,
      next: "no se reclaman ni se lanzan: el planner las replanifica con nilo work:update (write_set dentro del repo) y pide lo del otro servicio con nilo request:send" } } : {}),
    isolation: { mode: nextExecution.isolation, image: nextExecution.runners?.docker?.image ?? null },
    workspace_regenerated: workspaceRegenerated, queue_snapshot: queueSnapshot.entries.map(({ id, file, sha256: digest }) => ({ id, file, sha256: digest })), plan_sha256: sha256(planBody), applied: false, idempotent: actions.every((entry) => entry.action === "noop"), _targets: targets, _retirements: retirements, _preserved: preserved,
    _directories: [...LEGACY_DIRECTORIES, ...legacy.directories, ...stray.directories], _journaled: journal.journaled, _requestsJournaled: requests.journaled };
}

async function assertQueueSnapshot(plan) {
  const current = await snapshotQueue(plan.project);
  const expected = canonicalJson(plan.queue_snapshot);
  const actual = canonicalJson(current.entries.map(({ id, file, sha256: digest }) => ({ id, file, sha256: digest })));
  if (expected !== actual) throw new Error("queue cambió durante el upgrade; vuelve a ejecutar el preview para tomar un snapshot estable");
}

async function createBackup(plan) {
  const backupId = `${new Date().toISOString().replace(/[:.]/g, "-")}-${plan.plan_sha256.slice(0, 12)}`;
  const backupRoot = join(plan.project, ".Nilo", "runtime", "upgrades", TARGET_VERSION, backupId);
  const entries = [];
  const covered = new Set();
  for (const item of [...plan._targets, ...(plan._retirements ?? []), ...(plan._preserved ?? [])]) {
    // Lo que el archivado puede tocar suele ser ya un target: una sola entrada por fichero.
    const key = `${resolve(item.root)} ${item.relative_path}`.toLowerCase();
    if (covered.has(key)) continue;
    covered.add(key);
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
  const expectedBackupBase = join(resolve(manifest.project), ".Nilo", "runtime", "upgrades", TARGET_VERSION);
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
  // La integración de agente se activa también cuando no hay nada más que
  // migrar (I2, 6.0.0): un proyecto sin ella, o con la de otra versión, la
  // recibe con el upgrade.
  const integration = await agentIntegrationStatus(plan.project);
  publicPlan.agent_integration = integration.status === "current" ? { status: "current", action: "noop" }
    : { status: integration.status, detail: integration.detail, action: "sync" };
  if (!apply) return publicPlan;
  // Con diario, el upgrade no reescribe ni adopta lo que cambió por fuera de los comandos.
  if (plan._journaled) await assertStoreIntegrity(plan.project);
  if (plan._requestsJournaled) await assertStoreIntegrity(plan.project, { store: REQUEST_STORE });
  if (plan.idempotent) {
    const history = await migrateHistoryEvents(plan.project); const archive = await archiveDoneWork({ project: plan.project });
    const synced = integrationSummary(await syncAgentIntegration({ project: plan.project, apply: true }));
    return { ...publicPlan, applied: true, idempotent: true, backup: null, history_events: history, archive, agent_integration: synced };
  }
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
    // Borrar los ficheros deja el directorio vacío en pie, y "eliminar el queue"
    // significa que deje de existir. Sólo se retira si ya no queda nada dentro.
    // Qué directorios vacía la migración lo dice el plan.
    for (const legacy of plan._directories) {
      const directory = join(plan.project, legacy);
      if (!(await exists(directory))) continue;
      if ((await filesUnder(plan.project, legacy)).length) continue;
      await rm(directory, { recursive: true, force: true });
    }
    // El espejo completo se exige sólo cuando esta migración lo regeneró. Una
    // reasignación puntual no puede responder por deriva que ya existía en units
    // ajenas: eso es salud del espejo, y bloquear el upgrade por ella deja al
    // proyecto sin poder actualizarse nunca. Se informa en el recibo.
    if (plan.workspace_regenerated) await validateInitiativesWorkspace(plan.project);
    await migrateHistoryEvents(plan.project);
    await archiveDoneWork({ project: plan.project });
    // La migración mueve estados (G1): las vistas derivadas se regeneran con
    // ellos, como cuando `history` cierra una unit.
    await generateCurrent(plan.project);
  } catch (error) {
    await restoreBackup(backupRoot);
    throw new Error(`${error.message}; rollback automático verificado`);
  }
  const workspace = await inspectInitiativesWorkspace(plan.project);
  const receipt = { schema_version: TARGET_VERSION, migration: plan.migration, plan_sha256: plan.plan_sha256,
    backup: backupRoot, applied_at: new Date().toISOString(), workspace_drift: workspace.drift,
    actions: plan.actions.filter((entry) => entry.action !== "noop") };
  await writeJsonAtomic(join(backupRoot, "apply-receipt.json"), receipt);
  // Fuera del backup: la integración vive en .claude y .mcp.json, y
  // `agents:integration --remove` es quien la deshace.
  const synced = integrationSummary(await syncAgentIntegration({ project: plan.project, apply: true }));
  return { ...publicPlan, applied: true, idempotent: false, backup: backupRoot, workspace_drift: workspace.drift, receipt, agent_integration: synced };
}

function resolveBackupRoot(project, backup) {
  if (!backup || !isAbsolute(backup)) throw new Error("upgrade:rollback requiere --backup absoluto");
  const allowed = join(project, ".Nilo", "runtime", "upgrades", TARGET_VERSION);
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
