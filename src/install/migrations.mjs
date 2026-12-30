import { usageError } from "#core/error-class";
import { p, t } from "#core/texts";
import { cleanExpired } from "#work/runtime-cleanup";
import { copyFile, mkdir, open, readFile, readdir, realpath, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { canonicalJson, readJson, sha256, writeJsonAtomic } from "#core/json";
import { exists, isDerivedView, resolveProject, safeRelativePath, underRoot } from "#core/paths";
import { renderRolePrompt, harnessSchemas, renderTemplate, settledText } from "#install/templates";
import { GUIDE_TOPICS, guideTemplate } from "#agents/guides";
import { VERSION, installedProduct } from "#core/version";
import { olderNumbering, releaseAtLeast, releaseName, releaseOfProduct } from "#core/release-order";
import { NOTES_IMPORT_REVIEW_FILE, looseNotesCandidates } from "#knowledge/note-import";
import { MEMORY_IMPORT_REVIEW_FILE, claudeNotesOutside } from "#knowledge/memory-import";
import { isGeneratedProfile, ownershipDocument, RETIRED_ROLE_IDS, RETIRED_ROLE_REPLACEMENT, ROLE_IDS, roleCatalogDocument } from "#agents/roles";
import { archiveDoneWork, archiveIndexContent, buildArchiveIndex, generateWorkIndex, leftoverQuestions, liveWorkView, queueLeftovers, snapshotQueue } from "#work/work-plan";
import { migrateHistoryEvents } from "#work/history";
import { HUMAN_GATE_FILE } from "#work/human-gate";
import { generateCurrent } from "#work/handoff";
import { archivedUnitLocations, storeContent, unitFileName, unitLocations } from "#work/unit-storage";
import { WORK_STORE, assertStoreIntegrity, upgradeJournal } from "#work/store-journal";
import { SCM_STORE, keepContent } from "#core/snapshot";
import { freezeAdapters } from "#install/scm-provider";
import { NODE_LEVELS, isNodeNumber, locateUnitInTree, readInitiativeTree } from "#work/unit-placement";
import { RENAMED_PHASE_KINDS, RESTRUCTURE_MARK, declarationErrors, isMarkedForRestructure, isPhaseKind } from "#work/phase-kinds";
import { CANONICAL_CONFIG, HARNESS_SELF_TEST, HARNESS_SELF_TEST_IDS, instructionAdapters, instructionBlockHash, integrationSummary, isHarnessProductRepo } from "#install/install";
import { agentIntegrationStatus, removeAgentIntegration, syncAgentIntegration } from "#agents/hooks";
import { openUnitsWritingOutside } from "#install/release-11-migration";
import { config13, release13Archive } from "#install/release-13-migration";
import { renderRolesDocument } from "#agents/roles-document";
import { release15Archive } from "#install/release-15-migration";
import { ECOSYSTEM_LOCATOR, ecosystemArchive, legacyEcosystemRoot, release16Archive, withoutRequestDependencies } from "#install/release-16-migration";
import { release17Archive } from "#install/release-17-migration";
import { release20Archive, release20Successor } from "#install/release-20-migration";
import { sessionRegistryMigration } from "#install/release-21-session-migration";
import { credentialObjects } from "#install/release-21-1-migration";
import { rawOutputs } from "#install/release-1-8-5-migration";
import { providerAccountMigration } from "#install/release-21-6-migration";
import { release22Migration } from "#install/release-22-migration";
import { usageLedgerMigration } from "#install/release-22-1-migration";
import { machineIdentity } from "#autonomy/identity";
import { rememberProject } from "#autonomy/installed-projects";
import { retiredWatchFiles } from "#install/release-12-migration";
import { isRetiredPath } from "#install/retired-paths";
import { scmMigration } from "#install/release-12-1-migration";
import { strayHarnessDirectories } from "#install/release-12-2-migration";
import { isOpenStatus } from "#work/unit-states";
import { rebuildMemoryViews } from "#knowledge/memory";
import { PREVIOUS_UNIT_SCHEMA_VERSIONS, UNIT_SCHEMA_VERSION } from "#work/unit-fields";

/** El formato del plan, de la copia y de sus recibos. No es una versión de Nilo: no se enseña como tal (MT2, 1.8.0). */
const BACKUP_FORMAT = "2.1.0";
// El modo del plan y del backup: desde 16.0.0 hay uno solo, la instalación con los repos que hay bajo ella.
// Un backup de antes dice standalone o ecosystem, y se sigue verificando.
const INSTALLATION_MODE = "installation";
const BACKUP_MODES = new Set(["standalone", "ecosystem", INSTALLATION_MODE]);
const LEGACY_CONFIGS = new Set(["1.5.0", "1.6.0", "1.7.0", "2.0.0", "2.0.1", "2.0.2", "2.1.0", CANONICAL_CONFIG.version]);

function normalized(path) { return path.replaceAll("\\", "/"); }

/**
 * Ficheros de un rol retirado. La migración sólo sabía crear y actualizar, así
 * que fusionar dos roles habría dejado su prompt y sus profiles en disco y en el
 * manifest: `roles:doctor` los leería como ids sobrantes y el proyecto quedaría
 * en INVALID después de un upgrade correcto.
 *
 * El perfil nativo de subagente que generó Nilo para el rol también
 * sale: publicaría un subagente que ya no se puede delegar. Sin la marca de
 * generado, el fichero es del propietario y se queda.
 */
async function retiredRoleFiles(root) {
  const retirements = [];
  for (const role of RETIRED_ROLE_IDS) {
    const prompt = `.Nilo/prompts/${role}.md`;
    if (await exists(join(root, prompt))) retirements.push({ label: "project", root, relative_path: prompt, path: join(root, prompt) });
    const profile = `.claude/agents/nilo-${role}.md`;
    const generated = await readFile(join(root, profile), "utf8").then(isGeneratedProfile, () => false);
    if (generated) retirements.push({ label: "project", root, relative_path: profile, path: join(root, profile) });
  }
  return retirements;
}

// El auto-test del Harness sólo tiene sentido en el propio repositorio del
// Harness. Sembrarlo en cualquier proyecto migrado planta una validación de
// categoría e2e cuyo comando no existe allí, y como la selección del plan es
// por categoría y no por scope, entraría al bucket requerido y fallaría.
function transformConfig(config, { seedHarnessSelfTest = false } = {}) {
  if (!LEGACY_CONFIGS.has(config.schema_version)) throw new Error(t`upgrade no reconoce config ${config.schema_version}`);
  // 13.0.0 (M1): el config queda en su forma de 13.0.0, con la política del paquete y lo que es del proyecto.
  return config13({ ...config, quality: { ...(config.quality ?? {}), validations: [
    ...(config.quality?.validations ?? []).filter((entry) => !HARNESS_SELF_TEST_IDS.includes(entry?.id)),
    ...(seedHarnessSelfTest ? [HARNESS_SELF_TEST] : []),
  ] } }, CANONICAL_CONFIG);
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
        throw new Error(t`finding lifecycle incompleto: ${unit.name}/${file.name}`);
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
 * La conversión de una unit del árbol: el rol retirado pasa a su sucesor
 * (`RETIRED_ROLE_REPLACEMENT`), y la petición a otro servicio que esperaba sale
 * de su `depends_on` (U4, 16.0.0), dicha en `request_dependencies` si la unit
 * sigue viva. Las conversiones de 2.2.0 (el queue legacy), 8.x, 9.x y 10.x salen
 * en 13.0.0 (M2): un proyecto anterior a 11.0.0 no llega aquí
 * (`assertUpgradableVersion`).
 */
function unitConverter(root) {
  const requestDependencies = [];
  const trees = new Map();
  // La fase de la unit en su árbol: decide el sucesor de una del planner (20.0.0).
  const phaseKindOf = async (raw, initiative) => {
    if (!trees.has(initiative)) trees.set(initiative, await readInitiativeTree(root, initiative).catch(() => null));
    const found = trees.get(initiative);
    return found ? locateUnitInTree(found.tree, raw.id)?.phase?.kind ?? null : null;
  };
  return {
    states: [],
    requestDependencies,
    async convert(raw, initiative, { archived = false } = {}) {
      const replacement = (raw.assigned_role === "planner" ? release20Successor(raw.assigned_role, await phaseKindOf(raw, initiative)) : null)
        ?? RETIRED_ROLE_REPLACEMENT[raw.assigned_role];
      const { item, requests } = withoutRequestDependencies(replacement ? { ...raw, assigned_role: replacement } : raw);
      if (requests.length && !archived) requestDependencies.push({ unit: raw.id, status: raw.status, requests });
      // 1.6.0 (21.3.0) y 1.7.0 (1.4.0) sólo añaden un campo opcional: la unit anterior cambia de versión y nada más.
      const outdated = PREVIOUS_UNIT_SCHEMA_VERSIONS.includes(raw.schema_version);
      if (!replacement && !requests.length && !outdated) return raw;
      return outdated ? { ...item, schema_version: UNIT_SCHEMA_VERSION } : item;
    },
    async targets() { return []; },
  };
}

/** Reescribe cada unit del árbol, viva o archivada, que la conversión cambia. Idempotente. */
async function migrateUnits(root) {
  const converter = unitConverter(root);
  const targets = [];
  const changes = new Map();
  const visit = async (location, archived) => {
    const item = await converter.convert(location.item, location.initiative_id, { archived });
    if (item === location.item) return;
    const content = Buffer.from(storeContent(item));
    targets.push(target(root, `.Nilo/work/${location.relative_path}`, content, "runtime-state"));
    if (!archived) changes.set(location.item.id, { sha256: sha256(content), item });
  };
  for (const location of (await unitLocations(root)).values()) await visit(location, false);
  for (const location of (await archivedUnitLocations(root)).values()) await visit(location, true);
  targets.push(...await converter.targets());
  return { targets, changes, states: converter.states, requestDependencies: converter.requestDependencies };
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
      if (!entry.isDirectory() || entry.name === "events") continue;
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
 * `kind: null` y el árbol activo, marcado para reestructurar. 19.0.0: tampoco el
 * propósito y la publicación de una initiative; la activa que no los declara
 * queda marcada igual. Sus units se siguen trabajando; planificar más pide
 * reescribirla con `work:plan:write`.
 */
async function treeStandardMigration(root) {
  const targets = []; const correspondences = []; const trees = new Map();
  const markedAt = new Date().toISOString();
  for (const [initiativeId, files] of await treeFiles(root)) {
    const renumber = Object.values(files).some(({ tree }) => unnumbered(tree));
    const unmarked = Boolean(files.active) && !isMarkedForRestructure(files.active.tree);
    const reasons = [
      ...(unmarked && (files.active.tree.phases ?? []).some((phase) => !isPhaseKind(phase?.kind)) ? [t("árbol sin fases con tipo")] : []),
      ...(unmarked && declarationErrors("initiative", files.active.tree).length ? [t("declarar propósito y publicación")] : []),
    ];
    const mark = reasons.length > 0;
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
        tree = { ...tree, [RESTRUCTURE_MARK]: { reason: reasons.join("; "), marked_at: markedAt },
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

async function buildTargets(root, config, scm = null) {
  const context = { projectName: config.project?.name ?? "Project",
    date: new Date().toISOString().slice(0, 10), docsRoot: ".Nilo/docs" };
  const { config: nextConfig, report: configReport } = transformConfig(config, {
    seedHarnessSelfTest: await isHarnessProductRepo(root),
  });
  // 12.1.0 (G1): sin repositorio que lo contenga, el proyecto pasa a medirse con instantáneas.
  if (scm) nextConfig.scm = { ...nextConfig.scm, provider: "none" };
  const settled = async (path, render) => target(root, path, await settledText(join(root, path), render));
  const targets = [
    target(root, ".Nilo/config.json", `${JSON.stringify(nextConfig, null, 2)}\n`),
    ...(scm?.records ?? []).map((record) => target(root, record.path, record.content, "runtime-state")),
    // Los schemas del arnés, de la misma lista que init (templates/nilo/*.schema.json).
    ...(await harnessSchemas(context)).map(({ name, content }) => target(root, `.Nilo/schema/${name}`, content)),
    ...(await instructionAdapters(context, root)).filter((adapter) => !adapter.unmanaged)
      .map((adapter) => target(root, adapter.relativePath, adapter.content, "integration")),
    await settled(".Nilo/roles/catalog.json", () => `${JSON.stringify(roleCatalogDocument(), null, 2)}\n`),
    await settled(".Nilo/ownership.json", () => `${JSON.stringify(ownershipDocument(), null, 2)}\n`),
    await settled(".Nilo/ROLES.md", () => renderRolesDocument(nextConfig.agent_runtime)),
    target(root, ".Nilo/docs/UPGRADE-2.0.1-EXECUTION-ROLLBACK-STORAGE.md", await renderTemplate("nilo/UPGRADE-2.0.1-EXECUTION-ROLLBACK-STORAGE.md", context), "documentation"),
  ];
  if (!(await exists(join(root, ".Nilo/work/work-plan.json")))) {
    targets.push(target(root, ".Nilo/work/work-plan.json", `${JSON.stringify({ $schema: "../schema/work-plan.schema.json", schema_version: "3.0.0", initiatives: [] }, null, 2)}\n`));
  }
  targets.push(...await findingLifecycleTargets(root));
  for (const role of ROLE_IDS) {
    targets.push(await settled(`.Nilo/prompts/${role}.md`, () => renderRolePrompt(role, context)));
  }
  // 5.13.0: el procedimiento sale de los prompts a guías bajo demanda.
  for (const topic of GUIDE_TOPICS) {
    targets.push(target(root, `.Nilo/guides/${topic}.md`, await renderTemplate(guideTemplate(topic), context)));
  }
  return { targets, configReport };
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

/** El plan sin lo que quedó a medias y, en el historial de cada una, lo que preguntaba. */
async function leftoverTargets(root, leftovers) {
  const path = ".Nilo/work/work-plan.json";
  const plan = await readJson(join(root, path)).catch(() => ({ initiatives: [] })); const gone = new Set(leftovers.map((entry) => entry.initiative_id));
  const initiatives = plan.initiatives.filter((entry) => !gone.has(entry));
  return [...(initiatives.length < plan.initiatives.length ? [target(root, path, `${JSON.stringify({ ...plan, initiatives }, null, 2)}\n`)] : []),
    ...leftovers.filter((entry) => entry.archived).map((entry) => target(root, `.Nilo/work/history/${entry.initiative_id}/${HUMAN_GATE_FILE}`, `${JSON.stringify(entry.archived, null, 2)}\n`, "runtime-state"))];
}

async function buildManifest(root, targets, retirements = []) {
  const path = join(root, ".Nilo", "manifest.json");
  const manifest = (await exists(path)) ? await readJson(path) : { schema_version: "2.0.0", product: {}, installed_at: new Date().toISOString(), docs_root: ".Nilo/docs", managed: [] };
  manifest.schema_version = "2.0.0";
  manifest.product = installedProduct();
  const retired = new Set(retirements.filter((entry) => entry.root === root).map((entry) => entry.relative_path));
  // Lo retirado por cualquier versión sale aunque su fichero ya no estuviera (VD2, 1.7.4): dependiendo de que
  // este upgrade lo retire, la entrada de uno ya borrado se quedaba avisando para siempre.
  // Una vista derivada (`DERIVED_VIEW_PATHS`, la misma lista que usa `init`)
  // no esta gestionada: se regenera del arbol, asi que fijar su sha256 en el
  // manifest garantiza un `WARN managed modified` permanente. Tampoco lo esta
  // el estado de ejecucion que este upgrade reescribe (units migradas).
  const runtimeState = new Set(targets.filter((candidate) => candidate.root === root && candidate.kind === "runtime-state").map((candidate) => candidate.relative_path));
  manifest.managed = (manifest.managed ?? []).filter((entry) => !entry.path.startsWith(".Nilo/runtime/findings/")
    && !retired.has(entry.path) && !isRetiredPath(entry.path) && !runtimeState.has(entry.path) && !isDerivedView(entry.path));
  for (const item of targets.filter((candidate) => candidate.root === root && candidate.kind !== "runtime-state")) {
    const digest = sha256(item.content);
    const entry = manifest.managed.find((candidate) => candidate.path === item.relative_path);
    if (entry) Object.assign(entry, { sha256: digest, kind: item.kind });
    else manifest.managed.push({ path: item.relative_path, sha256: digest, kind: item.kind });
    const managed = entry ?? manifest.managed.at(-1);
    const blockHash = item.kind === "integration" ? instructionBlockHash(item.content) : null;
    if (blockHash) managed.block_sha256 = blockHash; else delete managed.block_sha256;
  }
  manifest.managed.sort((a, b) => a.path.localeCompare(b.path));
  return { path, content: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`) };
}

/** La primera versión desde la que se sube a esta: las conversiones de antes salieron en 13.0.0 (M2). */
export const UPGRADE_FROM = "11.0.0";

/**
 * Un proyecto anterior a 11.0.0 no se sube de un salto (13.0.0, M2): sus formatos
 * los convertían migraciones que ya no están, y la 12.x que sí los convierte no está
 * en npm (1.0.22): la tiene en tarball quien le dio Nilo. Sin versión en el manifest,
 * el proyecto es anterior. La release instalada se lee con su línea (L1, 1.0.22).
 */
async function assertUpgradableVersion(project) {
  const manifest = await readJson(join(project, ".Nilo", "manifest.json")).catch(() => null);
  const installed = releaseOfProduct(manifest?.product);
  if (releaseAtLeast(installed, { version: UPGRADE_FROM })) return installed;
  throw new Error(t(p`UPGRADE-FROM-TOO-OLD: el proyecto está en ${releaseName(installed)} y Nilo ${VERSION} sólo sube desde una versión ${olderNumbering(UPGRADE_FROM)} o posterior. `,
    p`Súbelo primero con el tarball ${olderNumbering("12.x")} que te dio quien te entregó Nilo (npx -y ./nilo-cli-12.x.y.tgz upgrade --apply --project RUTA) y después con esta versión`));
}

/**
 * Un ecosistema de antes de 16.0.0 se sube por su raíz (M1, 16.0.0), que pasa a
 * ser la instalación: sin instalar, se instala primero; en un servicio, se dice
 * cuál es su raíz. Subir un servicio solo lo dejaría como otra instalación
 * anidada bajo la de la raíz.
 */
async function assertEcosystemRoot(root, config) {
  if (!config) {
    if (!(await exists(join(root, ECOSYSTEM_LOCATOR)))) return;
    throw new Error(t(p`UPGRADE-ECOSYSTEM-ROOT-INSTALL: ${root} es la raíz de un ecosistema de una versión vieja, y ahora es la instalación de todos sus servicios. `,
      p`Instálala con nilo init --project ${root} y después sube con nilo upgrade --apply --project ${root}`));
  }
  if (config.knowledge?.mode !== "ecosystem" || await exists(join(root, ECOSYSTEM_LOCATOR))) return;
  const ecosystem = await legacyEcosystemRoot(dirname(root));
  throw new Error(t(p`UPGRADE-ECOSYSTEM-SERVICE: ${root} es un servicio del ecosistema${ecosystem ? t` de ${ecosystem}` : ""}; ahora hay una instalación por raíz `,
    p`y se sube la raíz, que archiva la de cada servicio: nilo upgrade --apply --project ${ecosystem ?? t("RAÍZ")}`));
}

export async function planUpgrade({ project = ".", env = process.env } = {}) {
  const root = await resolveProject(project);
  const configPath = join(root, ".Nilo", "config.json");
  await assertEcosystemRoot(root, await readJson(configPath).catch(() => null));
  const installedRelease = await assertUpgradableVersion(root);
  const config = await readJson(configPath);
  const scm = await scmMigration(root, config);
  const { targets, configReport } = await buildTargets(root, config, scm);
  // The queue is captured before any target is planned.  No control work-item is
  // created here: the exact captured set is what gets mirrored.
  const queueSnapshot = await snapshotQueue(root);
  const streamsPath = join(root, ".Nilo/work/streams.json");
  if (!(await exists(streamsPath))) {
    targets.push(target(root, ".Nilo/work/streams.json", `${JSON.stringify({ schema_version: "1.0.0", streams: [], legacy_notice_pending: queueSnapshot.entries.length > 0 }, null, 2)}\n`, "runtime-state"));
  }
  // Lo escrito antes de las notas (NT5, 1.4.0) puede estar en la memoria o en .Nilo/docs/: next propone una vez revisarlo.
  // El fichero se crea una sola vez: después es de next, que lo da por propuesto.
  const niloDocs = targets.filter((candidate) => candidate.kind === "documentation").map((candidate) => candidate.relative_path);
  if (!releaseAtLeast(installedRelease, { version: "1.4.0", line: "1" }) && !(await exists(join(root, NOTES_IMPORT_REVIEW_FILE)))
    && await looseNotesCandidates(root, { niloDocs })) {
    targets.push(target(root, NOTES_IMPORT_REVIEW_FILE, `${JSON.stringify({ pending: true }, null, 2)}\n`, "runtime-state"));
  }
  // Lo que Claude guardó en su carpeta antes de que su memoria fuera la del proyecto (ME2, 1.8.2): igual, una vez.
  if (!releaseAtLeast(installedRelease, { version: "1.8.2", line: "1" }) && !(await exists(join(root, MEMORY_IMPORT_REVIEW_FILE))) && await claudeNotesOutside(root)) {
    targets.push(target(root, MEMORY_IMPORT_REVIEW_FILE, `${JSON.stringify({ pending: true }, null, 2)}\n`, "runtime-state"));
  }
  // La agrupacion en iniciativas vive ahora en el propio arbol de directorios,
  // no en un fichero regenerable, asi que el indice puede reconstruirse siempre
  // sin destruir curacion. Se acabo la rama "workspace curado".
  const treeRenumbering = [];
  const unitStates = [];
  const requestDependencies = [];
  const preserved = [];
  // Lo que quedó a medias en la cola (HG1, 1.8.1) sale del plan, y sus preguntas van al historial: con ello no se podía leer el trabajo.
  const leftovers = await queueLeftovers(root);
  if (leftovers.length) targets.push(...await leftoverTargets(root, leftovers));
  {
    const units = await migrateUnits(root);
    targets.push(...units.targets);
    unitStates.push(...units.states);
    requestDependencies.push(...units.requestDependencies);
    // Lo vivo se comprueba con las units como quedan.
    const patched = { ...queueSnapshot, entries: queueSnapshot.entries
      .map((entry) => (units.changes.has(entry.id) ? { ...entry, ...units.changes.get(entry.id) } : entry)) };
    preserved.push(...await archivePreservation(root, patched.entries));
    // 7.0.0: los árboles se renumeran y se marcan antes de comprobar el trabajo
    // vivo, que se arma con ellos, no con los de disco.
    const standard = await treeStandardMigration(root);
    targets.push(...standard.targets);
    treeRenumbering.push(...standard.correspondences);
    await liveWorkView(root, patched, { trees: standard.trees, without: leftovers.map((entry) => entry.initiative_id) });
    // El índice de lo archivado; tras aplicar se rehace con el historial como quede.
    targets.push(target(root, ".Nilo/work/index.json", archiveIndexContent(await buildArchiveIndex(root)), "runtime-state"));
  }
  // 1.8.0 (AL4): `snapshot.json` copiaba la lista de units vivas y nadie lo leía.
  const workSnapshot = join(root, ".Nilo/work/snapshot.json");
  // 12.2.0 (P3): los .Nilo/ que el cwd de una sesión dejó en subcarpetas.
  const stray = await strayHarnessDirectories(root);
  // 13.0.0 (M1): el estado de lo retirado, y el config de antes, se archivan en `.Nilo/runtime/legacy-13/`.
  const configBytes = config.schema_version === CANONICAL_CONFIG.version ? null : await readFile(configPath);
  const legacy13 = [];
  {
    const archive = await release13Archive(root, { configBytes, preserveRuntimeContext: releaseAtLeast(installedRelease, { version: "13.0.0" }) });
    for (const entry of archive.targets) targets.push(target(root, entry.relative_path, entry.content, "runtime-state"));
    legacy13.push({ label: "project", root, configBytes, ...archive });
  }
  // 15.0.0: lo que retira el flujo único se archiva en `.Nilo/runtime/legacy-15/`.
  const legacy15 = await release15Archive(root);
  for (const entry of legacy15.targets) targets.push(target(root, entry.relative_path, entry.content, "runtime-state"));
  // 16.0.0: el buzón de peticiones se archiva en `.Nilo/runtime/legacy-16/`.
  const legacy16 = await release16Archive(root);
  for (const entry of legacy16.targets) targets.push(target(root, entry.relative_path, entry.content, "runtime-state"));
  // 17.0.0 (M4): el hook del índice y el índice derivado se retiran sin archivar.
  const legacy17 = await release17Archive(root);
  // 20.0.0 (P3): lo vivo del planner se archiva en `.Nilo/runtime/legacy-20/`.
  const legacy20 = await release20Archive(root);
  for (const entry of legacy20.targets) targets.push(target(root, entry.relative_path, entry.content, "runtime-state"));
  const sessionRegistry = await sessionRegistryMigration(root);
  for (const entry of sessionRegistry.targets) targets.push(target(root, entry.relative_path, entry.content, "runtime-state"));
  // M1: en la raíz de un ecosistema de antes, las instalaciones de sus servicios, el localizador y el gobierno.
  const ecosystem = await ecosystemArchive(root);
  for (const entry of ecosystem?.targets ?? []) targets.push(target(root, entry.relative_path, entry.content, "runtime-state"));
  // 21.1.0 (S2, #93) y 1.8.5 (SE1): las claves que se copiaron en `.Nilo` salen de ahí.
  const scmCredentials = await credentialObjects(root);
  for (const entry of scmCredentials.targets) targets.push(target(root, entry.relative_path, entry.content, "runtime-state"));
  // 1.8.5 (SE2): lo que las órdenes dijeron y se guardó tal cual, con las claves tapadas.
  const rawOutput = releaseAtLeast(installedRelease, { version: "1.8.5", line: "1" }) ? [] : await rawOutputs(root);
  for (const entry of rawOutput) targets.push({ ...target(root, entry.relative_path, entry.content, "runtime-state"), backup: false });
  // 21.6.0 (R1): el estado de un proveedor externo es el de una cuenta, `default` para lo que había.
  const providerAccounts = await providerAccountMigration(root);
  for (const entry of providerAccounts.targets) targets.push(target(root, entry.relative_path, entry.content, "runtime-state"));
  // 22.0.0 (U1): la identidad del proyecto, las sondas que se tomaron por ssh y la propuesta de unirse al hub.
  const release22 = await release22Migration(root, { env });
  for (const entry of release22.targets) targets.push(target(root, entry.relative_path, entry.content, "runtime-state"));
  // 22.1.0 (U1): las métricas de subagentes pasan al registro de consumo.
  const usageLedger = await usageLedgerMigration(root);
  for (const entry of usageLedger.targets) targets.push(target(root, entry.relative_path, entry.content, "runtime-state"));
  // 12.0.0 (G1): los ficheros del vigilante del relevo, que ya no existe.
  const retirements = [...(await exists(workSnapshot) ? [{ label: "project", root, relative_path: ".Nilo/work/snapshot.json", path: workSnapshot }] : []),
    ...leftovers.filter((entry) => entry.gate).map(({ initiative_id: id }) => ({ label: "project", root, relative_path: `.Nilo/work/queue/${id}/${HUMAN_GATE_FILE}`, path: join(root, ".Nilo/work/queue", id, HUMAN_GATE_FILE) })),
    ...await retiredRoleFiles(root), ...await retiredWatchFiles(root), ...stray.retirements,
    ...legacy13.flatMap(({ label, root: owner, retirements: retired }) => retired.map((entry) => ({ label, root: owner, ...entry }))),
    ...legacy15.retirements.map((entry) => ({ label: "project", root: root, ...entry })),
    ...legacy16.retirements.map((entry) => ({ label: "project", root: root, ...entry })),
    ...legacy17.retirements.map((entry) => ({ label: "project", root: root, ...entry })),
    ...legacy20.retirements.map((entry) => ({ label: "project", root: root, ...entry })),
    ...sessionRegistry.retirements.filter((entry) => !legacy13.some((archive) => archive.retirements.some((old) => old.relative_path === entry.relative_path)))
      .map((entry) => ({ label: "project", root, ...entry })), ...(ecosystem?.retirements ?? []),
    ...scmCredentials.retirements.map((entry) => ({ label: "project", root, ...entry })),
    ...providerAccounts.retirements.map((entry) => ({ label: "project", root, ...entry })),
    ...usageLedger.retirements.map((entry) => ({ label: "project", root, ...entry }))];
  // Lo que el upgrade escribe de un almacén con diario queda en su diario, y un
  // proyecto sin él lo adopta tal como queda: el de trabajo desde 10.0.0 (I1) y el
  // de instantáneas desde 21.1.0 (I2), que siembra la cabeza vigente.
  const written = [...targets.map((item) => ({ item, sha256: sha256(item.content) })), ...retirements.map((item) => ({ item, sha256: null }))];
  const journaled = [];
  for (const store of [WORK_STORE, SCM_STORE]) {
    const prefix = `.Nilo/${store.directory}/`;
    const storeWrites = written.filter(({ item }) => samePath(item.root, root) && item.relative_path.startsWith(prefix))
      .map(({ item, sha256: digest }) => ({ path: item.relative_path.slice(prefix.length), sha256: digest }));
    const journal = await upgradeJournal(root, storeWrites, store);
    for (const file of journal.files) targets.push(target(root, `${prefix}${file.path}`, file.content, "runtime-state"));
    if (journal.journaled) journaled.push(store);
  }
  const projectManifest = await buildManifest(root, targets, retirements);
  targets.push(target(root, ".Nilo/manifest.json", projectManifest.content));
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
  // 11.0.0 (G1): las units abiertas que escriben fuera, que esperan al planner.
  const writingOutside = await openUnitsWritingOutside(root, queueSnapshot.entries);
  const planBody = { schema_version: BACKUP_FORMAT, migration: "universal", project: root,
    mode: INSTALLATION_MODE, // De qué Nilo a cuál va; el formato del config va aparte, con su nombre.
    from: releaseName(installedRelease), to: VERSION, config_schema: { from: config.schema_version, to: CANONICAL_CONFIG.version }, actions, created_at: new Date().toISOString() };
  return { ...planBody,
    ...(sessionRegistry.unverified.length ? { unverified_session_records: sessionRegistry.unverified } : {}),
    ...(leftovers.length ? { unfinished_closings: leftovers.map((entry) => ({ initiative_id: entry.initiative_id, archived_questions: leftoverQuestions(entry) })) } : {}),
    ...(treeRenumbering.length ? { tree_renumbering: treeRenumbering } : {}),
    ...(unitStates.length ? { unit_states: unitStates } : {}),
    ...(legacy13.some((entry) => entry.archived.length) ? { legacy_13: Object.fromEntries(legacy13.filter((entry) => entry.archived.length)
      .map((entry) => [entry.label, entry.archived])) } : {}),
    ...(legacy15.report ? { legacy_15: legacy15.report } : {}),
    ...(legacy16.report || requestDependencies.length || ecosystem ? { legacy_16: { ...(legacy16.report ?? {}), ...(ecosystem ? { ecosystem: ecosystem.report } : {}),
      ...(requestDependencies.length ? { request_dependencies: requestDependencies,
        request_dependencies_next: t("estas units dejan de esperar la petición a otro servicio: el planner decide si su trabajo es otra unit de la que dependan (nilo work:update)") } : {}) } } : {}),
    ...configReport,
    release_22: release22.report,
    ...(usageLedger.report ? { usage_ledger: usageLedger.report } : {}),
    ...(scm ? { scm: scm.report } : {}),
    ...(scmCredentials.report ? { scm_credentials: { ...scmCredentials.report,
      detail: t("las claves son entorno, no contenido: sus copias salen de .Nilo sin pasar por el backup, y el fichero de trabajo no se toca. Si esta carpeta se compartió o se copió a otro sitio, conviene cambiar esas claves") } } : {}),
    ...(rawOutput.length ? { redacted_outputs: { files: rawOutput.length, detail: t("estos registros guardaban tal cual lo que imprimieron las órdenes: las claves que Nilo reconoce quedan tapadas") } } : {}),
    ...(stray.report.removed.length ? { stray_harness: stray.report } : {}),
    ...(writingOutside.length ? { units_writing_outside: { units: writingOutside,
      next: t("no se reclaman ni se lanzan: el planner las replanifica con nilo work:update (write_set dentro de la instalación)") } } : {}),
    queue_snapshot: queueSnapshot.entries.map(({ id, file, sha256: digest }) => ({ id, file, sha256: digest })), plan_sha256: sha256(planBody), applied: false, idempotent: actions.every((entry) => entry.action === "noop"), _targets: targets, _retirements: retirements, _preserved: preserved,
    _directories: [...leftovers.flatMap(({ initiative_id: id }) => [`.Nilo/work/queue/${id}/units`, `.Nilo/work/queue/${id}`]), ...stray.directories, ...legacy13.flatMap((entry) => entry.label === "project" ? entry.directories : []), ...legacy15.directories, ...legacy16.directories, ...(ecosystem?.directories ?? [])],
    _services: ecosystem?.services ?? [], _journaled: journaled };
}

async function assertQueueSnapshot(plan) {
  const current = await snapshotQueue(plan.project);
  const expected = canonicalJson(plan.queue_snapshot);
  const actual = canonicalJson(current.entries.map(({ id, file, sha256: digest }) => ({ id, file, sha256: digest })));
  if (expected !== actual) throw new Error(t("queue cambió durante el upgrade; vuelve a ejecutar el preview para tomar un snapshot estable"));
}

async function createBackup(plan) {
  const backupId = `${new Date().toISOString().replace(/[:.]/g, "-")}-${plan.plan_sha256.slice(0, 12)}`;
  const backupRoot = join(plan.project, ".Nilo", "runtime", "upgrades", VERSION, backupId);
  const entries = [];
  const covered = new Set();
  for (const item of [...plan._targets, ...(plan._retirements ?? []), ...(plan._preserved ?? [])]) {
    // Lo que el archivado puede tocar suele ser ya un target: una sola entrada por fichero.
    const key = `${resolve(item.root)} ${item.relative_path}`.toLowerCase();
    // Lo que no debe copiarse en ningún sitio (credenciales que Nilo nunca debió guardar) se borra sin backup.
    if (covered.has(key) || item.backup === false) continue;
    covered.add(key);
    const existed = await exists(item.path);
    const backupPath = join(backupRoot, "raw", item.label, item.relative_path);
    let digest = null;
    if (existed) {
      await mkdir(resolve(backupPath, ".."), { recursive: true });
      await copyFile(item.path, backupPath);
      digest = sha256(await readFile(backupPath));
      if (digest !== sha256(await readFile(item.path))) throw new Error(t`backup no verificable: ${item.relative_path}`);
    }
    entries.push({ label: item.label, target_root: item.root, relative_path: item.relative_path, existed,
      source_sha256: existed ? digest : null, backup_path: existed ? normalized(relative(backupRoot, backupPath)) : null, backup_sha256: digest });
  }
  const body = { schema_version: BACKUP_FORMAT, backup_id: backupId, project: plan.project, mode: plan.mode,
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
    throw new Error(t`${label} fuera de la raíz permitida`);
  }
  return resolve(path);
}

async function assertPhysicalContainment(root, path, label) {
  const lexical = assertContained(root, path, label);
  let existing = lexical;
  while (!(await exists(existing))) {
    const parent = dirname(existing);
    if (parent === existing) throw new Error(t`${label} sin ancestro verificable`);
    existing = parent;
  }
  const [physicalRoot, physicalExisting] = await Promise.all([realpath(root), realpath(existing)]);
  assertContained(physicalRoot, physicalExisting, `${label} mediante symlink`);
  return lexical;
}

/**
 * La carpeta de la que cuelga una copia: `upgrades/<versión de Nilo que la hizo>/<copia>` desde 1.8.0. Las de antes están
 * todas en `upgrades/2.1.0`, el formato, y valen igual. Nada fuera de `upgrades/` es una copia.
 */
function backupBase(project, backupRoot) {
  const upgrades = join(resolve(project), ".Nilo", "runtime", "upgrades");
  const [version, id, ...rest] = relative(upgrades, resolve(backupRoot)).split(sep);
  if (!/^\d+\.\d+\.\d+$/.test(version) || !id || rest.length) throw new Error(t("backup fuera de .Nilo/runtime/upgrades/VERSION/COPIA"));
  return join(upgrades, version);
}

async function validateBackupManifest(manifest, backupRoot, { project = null } = {}) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) throw new Error(t("backup manifest inválido"));
  for (const field of ["schema_version", "backup_id", "project", "mode", "migration_plan_sha256", "created_at", "entries", "authority_roots", "manifest_sha256"]) {
    if (!(field in manifest)) throw new Error(t`backup manifest sin ${field}`);
  }
  if (manifest.schema_version !== BACKUP_FORMAT || !isAbsolute(manifest.project)) throw new Error(t("backup manifest schema/project inválido"));
  if (!BACKUP_MODES.has(manifest.mode)) throw new Error(t("backup manifest mode inválido"));
  if (!Array.isArray(manifest.authority_roots) || !manifest.authority_roots.length || manifest.authority_roots.some((root) => !isAbsolute(root))) {
    throw new Error(t("backup manifest authority_roots inválido"));
  }
  if (!Array.isArray(manifest.entries)) throw new Error(t("backup manifest entries inválido"));
  const expectedBackupBase = backupBase(manifest.project, backupRoot);
  await assertPhysicalContainment(expectedBackupBase, backupRoot, "backupRoot");
  if (project && !samePath(manifest.project, project)) throw new Error(t("backup pertenece a otro proyecto"));
  const manifestRoots = manifest.authority_roots.map((root) => resolve(root));
  if (!manifestRoots.some((root) => samePath(root, manifest.project))) throw new Error(t("backup no autoriza project root"));
  if (manifest.mode === "standalone" && manifestRoots.length !== 1) throw new Error(t("backup standalone contiene autoridades extra"));
  // Una instalación sólo responde por lo que hay bajo ella.
  if (manifest.mode === INSTALLATION_MODE) for (const root of manifestRoots) assertContained(manifest.project, root, "target_root");
  const targets = new Set(); const backups = new Set();
  for (const entry of manifest.entries) {
    if (!entry || typeof entry !== "object" || !isAbsolute(entry.target_root) || !manifestRoots.some((root) => samePath(root, entry.target_root))) {
      throw new Error(t("backup entry target_root inválido"));
    }
    const relativePath = safeRelativePath(entry.relative_path, "relative_path");
    const targetPath = underRoot(entry.target_root, relativePath);
    await assertPhysicalContainment(entry.target_root, targetPath, "target");
    const targetKey = `${resolve(entry.target_root)}\0${relativePath}`.toLowerCase();
    if (targets.has(targetKey)) throw new Error(t`backup target duplicado: ${relativePath}`);
    targets.add(targetKey);
    if (typeof entry.existed !== "boolean") throw new Error(t`backup entry existed inválido: ${relativePath}`);
    if (entry.existed) {
      const backupPath = safeRelativePath(entry.backup_path, "backup_path");
      const sourcePath = underRoot(backupRoot, backupPath);
      await assertPhysicalContainment(backupRoot, sourcePath, "backup_path");
      if (backups.has(backupPath.toLowerCase())) throw new Error(t`backup_path duplicado: ${backupPath}`);
      backups.add(backupPath.toLowerCase());
      if (!/^[a-f0-9]{64}$/.test(entry.backup_sha256 ?? "")) throw new Error(t`backup hash inválido: ${relativePath}`);
      if (entry.source_sha256 !== entry.backup_sha256) throw new Error(t`source/backup hash no coincide: ${relativePath}`);
    } else if (entry.backup_path !== null || entry.backup_sha256 !== null) throw new Error(t`backup inexistente con payload: ${relativePath}`);
  }
}

export async function verifyBackup(backupRoot, options = {}) {
  const manifest = await readJson(join(backupRoot, "backup-manifest.json"));
  await validateBackupManifest(manifest, backupRoot, options);
  const { manifest_sha256, ...body } = manifest;
  if (sha256(body) !== manifest_sha256) throw new Error(t("backup manifest modificado"));
  for (const entry of manifest.entries) {
    if (!entry.existed) continue;
    const path = underRoot(backupRoot, safeRelativePath(entry.backup_path, "backup_path"));
    if (!(await exists(path)) || sha256(await readFile(path)) !== entry.backup_sha256) throw new Error(t`backup corrupto: ${entry.relative_path}`);
  }
  return { ok: true, entries: manifest.entries.length, manifest_sha256 };
}

async function describeUpgradePlan(plan) {
  const publicPlan = Object.fromEntries(Object.entries(plan).filter(([key]) => !key.startsWith("_")));
  // La integración de agente se activa también cuando no hay nada más que
  // migrar (I2, 6.0.0): un proyecto sin ella, o con la de otra versión, la
  // recibe con el upgrade.
  const integration = await agentIntegrationStatus(plan.project);
  publicPlan.agent_integration = integration.status === "current" ? { status: "current", action: "noop" }
    : { status: integration.status, detail: integration.detail, action: "sync" };
  return { publicPlan, integration };
}

export async function applyUpgrade({ project = ".", apply = false, env = process.env } = {}) {
  const plan = await planUpgrade({ project, env });
  const description = await describeUpgradePlan(plan);
  if (!apply) return description.publicPlan;
  return applyPreparedUpgrade(plan, { ...description, env });
}

/** Aplicación interna de un plan ya calculado; quien lo conserva debe comprobar su vigencia. */
export async function applyUpgradePlan(plan, { env = process.env } = {}) {
  const description = await describeUpgradePlan(plan);
  return applyPreparedUpgrade(plan, { ...description, env });
}

async function applyPreparedUpgrade(plan, { publicPlan, integration, env }) {
  // Con diario, el upgrade no reescribe ni adopta lo que cambió por fuera de los comandos.
  for (const store of plan._journaled) await assertStoreIntegrity(plan.project, { store });
  const adapters = plan._targets.filter((item) => item.kind === "integration").map((item) => item.relative_path);
  if (plan.idempotent) {
    const history = await migrateHistoryEvents(plan.project); const archive = await archiveDoneWork({ project: plan.project });
    const synced = integrationSummary(await syncAgentIntegration({ project: plan.project, apply: true }));
    const memory = await rebuildMemoryViews(plan.project);
    const frozen = await freezeAdapters(plan.project, adapters);
    return { ...publicPlan, applied: true, idempotent: true, memory, ...(frozen ? { frozen } : {}), backup: null, history_events: history, archive, agent_integration: synced, machine: await registeredMachine(plan.project, env) };
  }
  await assertQueueSnapshot(plan);
  const { backupRoot } = await createBackup(plan);
  try {
    keepContent(plan.project, adapters);
    for (const item of plan._targets) {
      if (sha256(item.content) === await currentHash(item.path)) continue;
      await writeBytesAtomic(item.path, item.content);
      if (sha256(await readFile(item.path)) !== sha256(item.content)) throw new Error(t`post-write hash incorrecto: ${item.relative_path}`);
    }
    // Después de escribir: si algo falla antes, el rollback restaura y estos
    // ficheros no llegaron a desaparecer.
    // La integración de agente de cada servicio apunta a su .Nilo, que sale (M1): se quita antes, mientras
    // conserva lo que restaura (su statusline). Vive fuera del backup, como la de la raíz.
    for (const service of plan._services ?? []) await removeAgentIntegration({ project: service, apply: true });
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
    // El plan pudo renumerar un árbol archivado: el índice se rehace con el historial que quedó.
    await generateWorkIndex(plan.project);
    await migrateHistoryEvents(plan.project);
    await archiveDoneWork({ project: plan.project });
    // La migración mueve estados (G1): las vistas derivadas se regeneran con
    // ellos, como cuando `history` cierra una unit.
    await generateCurrent(plan.project);
  } catch (error) {
    await restoreBackup(backupRoot);
    throw new Error(t`${error.message}; rollback automático verificado`);
  }
  const receipt = { schema_version: BACKUP_FORMAT, migration: plan.migration, plan_sha256: plan.plan_sha256,
    backup: backupRoot, applied_at: new Date().toISOString(),
    actions: plan.actions.filter((entry) => entry.action !== "noop") };
  await writeJsonAtomic(join(backupRoot, "apply-receipt.json"), receipt);
  // Fuera del backup: la integración vive en .claude y .mcp.json, y
  // `agents:integration --remove` es quien la deshace.
  const synced = integrationSummary(await syncAgentIntegration({ project: plan.project, apply: true }));
  // La memoria no tiene tope desde 1.4.0 (MEM2): su vista, su catálogo y su índice se rehacen con la forma nueva.
  const memory = await rebuildMemoryViews(plan.project);
  const frozen = await freezeAdapters(plan.project, adapters);
  // Las copias que esta deja viejas (RT2, 1.8.0), si el propietario ya limpió alguna vez.
  const cleaned = await cleanExpired(plan.project, { upgraded: true }).catch((error) => ({ error: error.message }));
  return { ...publicPlan, applied: true, idempotent: false, memory, ...(frozen ? { frozen } : {}), backup: backupRoot, receipt, agent_integration: synced, ...(cleaned ? { cleaned } : {}),
    machine: await registeredMachine(plan.project, env) };
}

/**
 * La máquina queda registrada al subir (U1, 22.0.0): su identidad estable vive
 * en `NILO_HOME`, fuera del proyecto y de su backup, y se crea una sola vez.
 * El proyecto se apunta entre los de este equipo (CP1, 1.8.0).
 */
async function registeredMachine(project, env) {
  await rememberProject(project, env);
  const { machine_id: id, name } = await machineIdentity(env);
  return { machine_id: id, name };
}

function resolveBackupRoot(project, backup) {
  if (!backup || !isAbsolute(backup)) throw usageError(t("upgrade:rollback requiere --backup absoluto"));
  backupBase(project, backup);
  return resolve(backup);
}

export async function rollbackUpgrade({ project = ".", backup, apply = false } = {}) {
  const root = await resolveProject(project);
  const backupRoot = resolveBackupRoot(root, backup);
  await verifyBackup(backupRoot, { project: root });
  const manifest = await readJson(join(backupRoot, "backup-manifest.json"));
  const actions = manifest.entries.map((entry) => ({ target: underRoot(entry.target_root, safeRelativePath(entry.relative_path, "relative_path")), action: entry.existed ? "restore" : "remove-created",
    expected_sha256: entry.backup_sha256 }));
  if (!apply) return { applied: false, backup: backupRoot, actions };
  await restoreBackup(backupRoot, { project: root });
  const receipt = { schema_version: BACKUP_FORMAT, backup: backupRoot, rolled_back_at: new Date().toISOString(), actions };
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
      if (sha256(await readFile(targetPath)) !== entry.backup_sha256) throw new Error(t`rollback no verificable: ${entry.relative_path}`);
    } else await rm(targetPath, { force: true });
  }
  return { ok: true, entries: manifest.entries.length };
}
