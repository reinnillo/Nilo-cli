import { usageError } from "#core/error-class";
import { p, t } from "#core/texts";
import { cleanExpired } from "#work/runtime-cleanup";
import { clearClosedOutputs } from "#work/command-outputs";
import { mkdir, readFile, readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { INITIATIVE_ID, UNIT_REF, assertObject, assertString, canonicalJson, sha256, writeJsonAtomic, writeTextAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject, writeManagedJson } from "#core/paths";
import { scopedText } from "#core/read-scope";
import { listWorkItems } from "#work/work-items";
import { archivedUnitLocations, assertInitiativeAvailable, moveUnit, removeQueueInitiative, removeUnitFile, unitFiles, unitLocations, writeTree,
  writeUnit } from "#work/unit-storage";
import { planningActor, requirePlanningAuthority } from "#work/planning-authority";
import { carryInitiative } from "#agents/session-carry";
import { assertInitiativeTree, placeCommand, initiativeTreeErrors, mergedSequences, numberInitiativeTree, readArchivedTree, readInitiativeTree,
  treeBlocks, treeUnits } from "#work/unit-placement";
import { NODE_DECLARATIONS, RESTRUCTURE_MARK, isMarkedForRestructure } from "#work/phase-kinds";
import { HUMAN_GATE_FILE } from "#work/human-gate";
import { isClosed, isOpenStatus, treeStatus } from "#work/unit-states";
import { unitFile } from "#work/unit-ref";
import { detectCycles } from "#work/dependency-graph";
import { dependencyRefs, withDependencies } from "#work/dependency-refs";
import { archivedNoteLinks } from "#work/note-links";
import { assertStoreIntegrity, driftRemedy, storeDrift } from "#work/store-journal";
import { compareInitiatives, isPriority, PRIORITY_RANGE } from "#work/priority";
import { assertAttended } from "#autonomy/machine";
import { archiveSettledDelegations } from "#agents/delegation-store";
import { archiveSettledRuns } from "#agents/external-runs";
import { archiveSettledUnattended } from "#autonomy/unattended-store";
import { archiveSettledBlockRuns } from "#work/block-runs";
import { withLock } from "#core/lock";

export { readStreams, prepareStream, saveStreams } from "#work/stream-registry";
import { readStreams, prepareStream, saveStreams } from "#work/stream-registry";

/** La vista une registro y árboles, incluidos los archivados para contar el avance. */
export async function listStreams(project = ".") {
  const root = await resolveProject(project); const paths = harnessPaths(root);
  const registry = await readStreams(root); const groups = new Map(registry.streams.map((stream) => [`stream:${stream.id}`, { ...stream, initiatives: [], progress: { closed: 0, total: 0 } }]));
  const locations = new Map([...(await archivedUnitLocations(root)), ...(await unitLocations(root))]);
  const trees = new Map();
  for (const area of ["history", "queue"]) {
    const base = join(paths.work, area);
    if (!(await exists(base))) continue;
    for (const entry of await readdir(base, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const path = join(base, entry.name, "initiative.json");
      if (!(await exists(path))) continue;
      const tree = JSON.parse(await readFile(path, "utf8"));
      const key = tree.stream ? `stream:${tree.stream}` : `legacy:${entry.name}`;
      const previous = trees.get(entry.name);
      trees.set(entry.name, { id: entry.name, title: tree.title, stream: key, units: [...(previous?.units ?? []), ...treeUnits(tree).map(({ unit }) => unit)] });
    }
  }
  for (const tree of trees.values()) {
    if (!groups.has(tree.stream)) {
      if (!tree.stream.startsWith("legacy:")) throw new Error(t`STREAM-REGISTRY-MISSING: la initiative ${tree.id} referencia un frente inexistente`);
      groups.set(tree.stream, { id: tree.id, title: tree.title, origin: null, status: "active", legacy: true, initiatives: [], progress: { closed: 0, total: 0 } });
    }
    const group = groups.get(tree.stream); const units = [...new Map(tree.units.map((unit) => [unit.work_item_id, unit])).values()];
    const progress = { closed: units.filter((unit) => isClosed(locations.get(unit.work_item_id)?.item.status)).length, total: units.length };
    group.initiatives.push({ id: tree.id, title: tree.title, progress });
    group.progress.closed += progress.closed; group.progress.total += progress.total;
  }
  return [...groups.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Las units archivadas de cada frente: todas cerradas, y sólo las cambian el
 * archivado y `stream:assign`, que las llevan al registro (`settled_units`).
 * Así el avance de un frente se sabe sin leer el historial.
 */
function addSettled(registry, deltas) {
  return { ...registry, streams: registry.streams.map((stream) => (deltas.get(stream.id)
    ? { ...stream, settled_units: (stream.settled_units ?? 0) + deltas.get(stream.id) } : stream)) };
}
const addDelta = (deltas, stream, count) => { if (stream && count) deltas.set(stream, (deltas.get(stream) ?? 0) + count); };

/**
 * Los frentes con su avance, sin leer el historial (N1): lo vivo de `queue/`
 * más lo asentado que lleva el registro. Es lo que leen las decisiones de cada
 * turno (los frentes en pausa de `next`, el resumen de una sesión, el frente de
 * una sesión de trabajo); `listStreams` sigue siendo el listado completo, con
 * las initiatives archivadas. Cada frente lleva sus initiatives vivas (id,
 * título y si les quedan units abiertas). Una initiative anterior sin frente es el suyo, con lo archivado de
 * su propio árbol.
 */
export async function liveStreams(project = ".") {
  const root = await resolveProject(project); const paths = harnessPaths(root);
  const registry = await readStreams(root);
  const groups = new Map(registry.streams.map((stream) => [stream.id,
    { ...stream, initiatives: [], progress: { closed: stream.settled_units ?? 0, total: stream.settled_units ?? 0 } }]));
  const locations = await unitLocations(root);
  const readTree = (path) => scopedText(path).then((text) => (text ? JSON.parse(text) : null)).catch(() => null);
  for (const id of await queueDirectories(paths)) {
    const tree = await readTree(join(paths.queue, id, "initiative.json"));
    if (!tree) continue;
    let group = tree.stream ? groups.get(tree.stream) : null;
    if (tree.stream && !group) throw new Error(t`STREAM-REGISTRY-MISSING: la initiative ${id} referencia un frente inexistente`);
    if (!group) {
      const archived = await readTree(join(paths.work, "history", id, "initiative.json"));
      const settled = archived ? treeUnits(archived).length : 0;
      group = { id, title: tree.title, origin: null, status: "active", legacy: true, initiatives: [], progress: { closed: settled, total: settled } };
      groups.set(`legacy:${id}`, group);
    }
    const units = [...new Set(treeUnits(tree).map(({ unit }) => unit.work_item_id))];
    const closed = units.filter((unit) => isClosed(locations.get(unit)?.item.status)).length;
    group.initiatives.push({ id, title: tree.title, open: closed < units.length });
    group.progress.total += units.length;
    group.progress.closed += closed;
  }
  return [...groups.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export async function assignStream({ project = ".", stream, title, initiatives = [] } = {}) {
  const root = await resolveProject(project); const paths = harnessPaths(root);
  const ids = typeof initiatives === "string" ? initiatives.split(",").map((id) => id.trim()).filter(Boolean) : initiatives;
  if (!Array.isArray(ids) || !ids.length || ids.some((id) => typeof id !== "string" || !INITIATIVE_ID.test(id))) throw new Error(t("STREAM-INITIATIVES-REQUIRED: declara --initiatives A,B"));
  return withLock(paths.locks, "control", async () => {
    const prepared = await prepareStream(root, { id: stream, ...(title === undefined ? {} : { title }) });
    const changes = [];
    for (const id of [...new Set(ids)]) {
      let found = false;
      for (const area of ["queue", "history"]) {
        const path = join(paths.work, area, id, "initiative.json");
        if (!(await exists(path))) continue;
        found = true; changes.push({ path, tree: JSON.parse(await readFile(path, "utf8")) });
      }
      if (!found) throw new Error(t`STREAM-INITIATIVE-UNKNOWN: no existe la initiative ${id}`);
    }
    await assertStoreIntegrity(root, { initiatives: ids });
    // Lo archivado de cada initiative pasa con ella de frente: el avance asentado lo sigue.
    const deltas = new Map();
    for (const { path, tree } of changes) {
      if (!path.startsWith(join(paths.work, "history")) || tree.stream === stream) continue;
      const settled = treeUnits(tree).length;
      addDelta(deltas, tree.stream, -settled);
      addDelta(deltas, stream, settled);
    }
    for (const { path, tree } of changes) await writeTree(root, path, { ...tree, stream }, { event: "stream-assign", actor: "owner" });
    if (prepared.created || deltas.size) await saveStreams(root, addSettled(prepared.registry, deltas));
    await generateWorkIndex(root);
    return (await listStreams(root)).find((entry) => entry.id === stream);
  });
}

const derive = (children) => children.some((x) => x.status === "BLOCKED") ? "BLOCKED" : children.some((x) => x.status === "ACTIVE") ? "ACTIVE" : children.some((x) => x.status === "READY") ? "READY" : "DONE";

/**
 * Un árbol del plan: lo valida entero el validador del árbol (forma, tipos,
 * declaraciones y ámbitos, todos los errores a la vez; con `whole`, también los
 * bloques de una unit) y aquí sólo se deriva el estado de cada nodo del de sus units.
 */
function validateInitiative(value, items) {
  const tree = assertInitiativeTree(assertObject(value, "work-plan.initiative"), items);
  const level = (node, plural, child) => {
    const children = node[plural].map(child);
    return { ...node, status: derive(children), [plural]: children };
  };
  const unit = (node) => ({ ...node, status: treeStatus(items.get(node.work_item_id).status) });
  return level(tree, "phases", (phase) => level(phase, "blocks", (block) => level(block, "units", unit)));
}

export function validateWorkPlan(value, items = []) {
  const plan = assertObject(value, "work-plan");
  if (plan.schema_version !== "2.0.0" || plan.$schema !== "../schema/work-plan.schema.json") throw new Error(t("work-plan debe ser schema 2.0.0 en .Nilo/work/work-plan.json"));
  if (!Array.isArray(plan.initiatives)) throw usageError(t("work-plan.initiatives debe ser una lista"));
  const map = new Map(items.map((x) => [x.id, x])); const initiatives = plan.initiatives.map((x) => validateInitiative(x, map));
  if (new Set(initiatives.map((x) => x.id)).size !== initiatives.length) throw new Error(t("work-plan.initiatives contiene ids duplicados"));
  const allRows = rows({ initiatives });
  if (new Set(allRows.map((row) => row.unit.work_item_id)).size !== allRows.length) throw new Error(t("work-plan contiene una unit en más de un block"));
  return { ...plan, initiatives };
}

/**
 * 4.0.0 (AL4, 1.8.0): sólo lo archivado, que ya no cambia. Lo vivo lo dicen sus ficheros (`liveWorkView`).
 */
const INDEX_VERSION = "4.0.0";

/** Clave de una fase o un bloque en la vista: su id es único dentro de su initiative. */
const nodeKey = (initiativeId, id) => `${initiativeId}/${id}`;

function rows(plan) { return plan.initiatives.flatMap((initiative) => treeUnits(initiative).map((row) => ({ initiative, ...row }))); }
// Queue is intentionally read as a snapshot.  This migration never creates a
// work item, so the set being mirrored cannot grow because of its own bookkeeping.
export async function snapshotQueue(project = ".") {
  const root = await resolveProject(project);
  const entries = [];
  for (const location of (await unitLocations(root)).values()) {
    const content = await readFile(location.path);
    entries.push({ id: location.item.id, file: location.relative_path, sha256: sha256(content),
      initiative_id: location.initiative_id, item: location.item });
  }
  entries.sort((left, right) => left.id.localeCompare(right.id));
  if (new Set(entries.map((entry) => entry.id)).size !== entries.length) throw new Error(t("hay ids de unit duplicados"));
  return { schema_version: "2.0.0", source: ".Nilo/work/queue", entries };
}

/**
 * Jerarquía de una unit: la de su bloque en el árbol curado de su initiative,
 * o `null` si no está en ninguno. Una unit huérfana no recibe jerarquía
 * inventada —ni "Sin fase asignada" ni un nodo de relleno—: el índice la lista
 * como huérfana y `work:reconcile` la bloquea con el comando que la ubica.
 */
function hierarchyFor(entry, planRows, streams) {
  const row = planRows.get(entry.item.id);
  return row && row.initiative.id === entry.initiative_id ? hierarchyOf(row, streams) : null;
}

function hierarchyOf(row, streams) {
  const streamId = row.initiative.stream ?? row.initiative.id;
  return { initiative_id: row.initiative.id, initiative_title: row.initiative.title, stream_id: streamId,
    stream_title: streams.get(streamId)?.title ?? row.initiative.title, phase_id: row.phase.id, phase_title: row.phase.title,
    block_id: row.block.id, block_title: row.block.title, unit_title: row.unit.title };
}

/** Las filas del plan curado. Un árbol inválido es un error, no una jerarquía vacía. */
async function hierarchyRows(paths, items, trees = null, without = []) {
  if (!(await exists(paths.workPlan))) return [];
  return rows(await loadManifestPlan(paths, items, trees, without));
}

/** Las units archivadas (`DONE` o `REMOVED`), en el orden de sus ids: su contenido y dónde están. */
async function archivedUnits(paths) {
  const history = join(paths.work, "history"); const archived = [];
  if (!(await exists(history))) return archived;
  for (const initiative of await readdir(history, { withFileTypes: true })) {
    if (!initiative.isDirectory() || initiative.name === "events") continue;
    const units = join(history, initiative.name, "units");
    if (!(await exists(units))) continue;
    for (const name of (await readdir(units)).filter((entry) => entry.endsWith(".json"))) {
      try {
        const content = await readFile(join(units, name), "utf8"); const item = JSON.parse(content);
        if (UNIT_REF.test(item?.id ?? "") && isClosed(item.status)) {
          archived.push({ id: item.id, status: item.status, notes: Array.isArray(item.notes) ? item.notes : [], item,
            initiative_id: initiative.name, file: `history/${initiative.name}/units/${name}`, sha256: sha256(content) });
        }
      } catch { /* un archivo histórico ilegible no concede una dependencia */ }
    }
  }
  return archived.sort((left, right) => left.id.localeCompare(right.id));
}

/** El estado de cada unit archivada (`DONE` o `REMOVED`), por id: lo que el grafo necesita del historial. */
export async function archivedStatuses(paths) {
  return new Map((await archivedUnits(paths)).map((unit) => [unit.id, unit.status]));
}

const streamTitles = async (root) => new Map((await readStreams(root)).streams.map((stream) => [stream.id, stream]));

/** Una unit como la enseñan la búsqueda y el índice: su fichero, su estado y su sitio en el árbol. */
function unitView(entry, hierarchy) {
  return { id: entry.id, title: hierarchy?.unit_title ?? entry.item.goal, path: entry.file, sha256: entry.sha256,
    status: entry.item.status, ...(hierarchy ?? { initiative_id: entry.initiative_id, orphan: true }) };
}

const edgesOf = (entries) => entries.flatMap(({ item }) => [...(item.depends_on ?? []).map((to) => ({ from: item.id, to, type: "DEPENDS_ON" })),
  ...(item.relations ?? []).map((relation) => ({ from: item.id, to: relation.work_item_id, type: relation.type, direction: relation.direction, finding_id: relation.finding_id }))]);

/**
 * El trabajo vivo tal como está ahora: cada unit con su estado y su sitio, los nodos del árbol y las dependencias. Se
 * arma de sus ficheros cada vez que se pide y no se guarda (AL4, 1.8.0): una copia se quedaba vieja en cuanto una unit
 * cambiaba, y Nilo pedía reparar lo que no estaba roto. Falla si las dependencias tienen un ciclo o un árbol no es válido.
 * `trees` sustituye a los árboles de disco y `without` son las que salen del plan (el upgrade valida lo que va a escribir).
 */
export async function liveWorkView(project = ".", snapshot = null, { trees = null, archived = null, without = [] } = {}) {
  const root = await resolveProject(project); const paths = harnessPaths(root); const queue = snapshot ?? await snapshotQueue(root);
  const entries = withDependencies(queue.entries, await dependencyRefs(root, trees ? { trees: [...trees.values()].filter(Boolean) } : {}));
  detectCycles(entries, new Map((archived ?? await archivedUnits(paths)).map((unit) => [unit.id, unit.status])));
  const planRows = new Map((await hierarchyRows(paths, queue.entries.map((x) => x.item), trees, without)).map((row) => [row.unit.work_item_id, row]));
  const streams = await streamTitles(root);
  const units = queue.entries.map((entry) => unitView(entry, hierarchyFor(entry, planRows, streams)));
  const hierarchyMaps = { initiatives: {}, phases: {}, blocks: {} };
  for (const unit of units.filter((entry) => !entry.orphan)) {
    // Fase y bloque son únicos dentro de su initiative, no en el
    // proyecto: el mapa los indexa por `<initiative>/<id>` y cada hijo se
    // nombra por su id mostrable, que se resuelve con la initiative del padre.
    const add = (map, key, id, value, childKey, child) => { if (!map[key]) map[key] = { id, ...value, [childKey]: [] }; if (!map[key][childKey].includes(child)) map[key][childKey].push(child); };
    const scoped = (id) => nodeKey(unit.initiative_id, id);
    add(hierarchyMaps.initiatives, unit.initiative_id, unit.initiative_id, { title: unit.initiative_title, stream_id: unit.stream_id, stream_title: unit.stream_title }, "phase_ids", unit.phase_id);
    add(hierarchyMaps.phases, scoped(unit.phase_id), unit.phase_id, { title: unit.phase_title, initiative_id: unit.initiative_id }, "block_ids", unit.block_id);
    add(hierarchyMaps.blocks, scoped(unit.block_id), unit.block_id, { title: unit.block_title, initiative_id: unit.initiative_id, phase_id: unit.phase_id }, "unit_ids", unit.id);
  }
  return { ...hierarchyMaps, units: Object.fromEntries(units.map((unit) => [unit.id, unit])),
    orphans: units.filter((unit) => unit.orphan).map((unit) => unit.id), edges: edgesOf(entries) };
}

/** Lo archivado, para no abrir el historial entero en cada búsqueda: cada unit con su sitio, sus dependencias y las notas que cita (NT2, 1.4.0). */
export async function buildArchiveIndex(project = ".", { archived = null } = {}) {
  const root = await resolveProject(project); const paths = harnessPaths(root);
  const entries = archived ?? await archivedUnits(paths); const streams = await streamTitles(root); const trees = new Map();
  for (const id of new Set(entries.map((entry) => entry.initiative_id))) {
    const tree = await readFile(join(paths.work, "history", id, "initiative.json"), "utf8").then(JSON.parse).catch(() => null);
    trees.set(id, new Map(tree ? treeUnits(tree).map((row) => [row.unit.work_item_id, { initiative: tree, ...row }]) : []));
  }
  // Una unit retirada salió del plan: se enseña con su initiative y sin sitio.
  const units = entries.map((entry) => {
    const row = trees.get(entry.initiative_id).get(entry.id);
    return unitView(entry, row ? hierarchyOf(row, streams) : { initiative_id: entry.initiative_id });
  });
  return { schema_version: INDEX_VERSION, generated: true, source: ".Nilo/work/history",
    units: Object.fromEntries(units.map((unit) => [unit.id, unit])), notes: archivedNoteLinks(entries), edges: edgesOf(entries) };
}

/** Los bytes del índice. */
export const archiveIndexContent = (index) => `${JSON.stringify(index, null, 2)}\n`;

/** Falla si el índice no es lo que dice el historial. Lo vivo no está en él: un cambio de estado no lo deja atrás. */
export async function assertArchiveIndex(project = ".") {
  const root = await resolveProject(project);
  const index = JSON.parse(await readFile(harnessPaths(root).workIndex, "utf8"));
  if (index.schema_version !== INDEX_VERSION) throw new Error(t`work index ${index.schema_version ?? t("sin versión")} no es ${INDEX_VERSION}; regenéralo con work:index:rebuild --apply`);
  const expected = await buildArchiveIndex(root);
  if (canonicalJson(index) !== canonicalJson(expected)) throw new Error(t("work index no es lo que hay en el historial; regenéralo con work:index:rebuild --apply"));
  return { ok: true, units: Object.keys(expected.units).length };
}

function treeReferences(tree) {
  const seen = new Map();
  for (const { unit } of treeUnits(tree)) {
    if (typeof unit?.work_item_id !== "string") throw new Error(t("WORK-TREE-INVALID-REFERENCE: una referencia de unit no tiene work_item_id"));
    if (seen.has(unit.work_item_id)) throw new Error(`WORK-TREE-DUPLICATE-UNIT: ${unit.work_item_id}`);
    seen.set(unit.work_item_id, unit);
  }
  return seen;
}

function normalizeTreeStatus(tree, items) {
  for (const { block } of treeBlocks(tree)) {
    for (const unit of block.units ?? []) unit.status = treeStatus(items.get(unit.work_item_id)?.status ?? unit.status ?? "READY");
    block.status = derive(block.units ?? []);
  }
  for (const phase of tree.phases ?? []) phase.status = derive(phase.blocks ?? []);
  tree.status = derive(tree.phases ?? []);
  return tree;
}

async function allQueueDirectories(paths) {
  if (!(await exists(paths.queue))) return [];
  return (await readdir(paths.queue, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
}

/** Una carpeta de `queue/` sin árbol ni units no es una initiative: es el resto de una cerrada, o de una que no llegó a nacer (HG1, 1.8.1). */
async function isLeftover(paths, id) {
  if (await exists(join(paths.queue, id, "initiative.json"))) return false;
  return !(await readdir(join(paths.queue, id, "units")).catch(() => [])).some((file) => file.endsWith(".json"));
}

/** Las initiatives de `queue/`. */
async function queueDirectories(paths) {
  const ids = await allQueueDirectories(paths);
  const leftovers = await Promise.all(ids.map((id) => isLeftover(paths, id)));
  return ids.filter((id, index) => !leftovers[index]);
}

const readGate = async (directory) => ((await exists(join(directory, HUMAN_GATE_FILE))) ? JSON.parse(await readFile(join(directory, HUMAN_GATE_FILE), "utf8")) : null);

/** Lo que quedó a medias en `queue/`, con el gate que tenía (`gate`) y el de su historial con él dentro (`archived`); null si no preguntaba nada. */
export async function queueLeftovers(root) {
  const paths = harnessPaths(root); const found = [];
  for (const initiativeId of await allQueueDirectories(paths)) {
    if (!INITIATIVE_ID.test(initiativeId) || !(await isLeftover(paths, initiativeId))) continue;
    const gate = await readGate(join(paths.queue, initiativeId));
    found.push({ initiative_id: initiativeId, gate, archived: gate && mergedGate(await readGate(join(paths.work, "history", initiativeId)), gate) });
  }
  return found;
}

/** Las preguntas que se van al historial con ello: quien repara dice cuáles, y cuáles no contestó nadie. */
export const leftoverQuestions = ({ gate }) => (gate?.questions ?? []).map(({ question, answer }) => ({ question, answered: Boolean(answer) }));

/**
 * Las initiatives vivas (N1, 1.0.25): las de `queue/` y las que lista el
 * manifiesto, que el archivado reescribe con lo que queda en `queue/`. La unión
 * hace que una initiative borrada de `queue/` por fuera de los comandos siga
 * contando como viva: su diario dice que falta, en vez de desaparecer de la
 * comprobación. Lo archivado entero no está en ninguna de las dos.
 */
export async function liveInitiativeIds(root) {
  const paths = harnessPaths(root);
  const manifest = await scopedText(paths.workPlan).then((text) => (text ? JSON.parse(text) : null)).catch(() => null);
  const listed = (Array.isArray(manifest?.initiatives) ? manifest.initiatives : [])
    .map((entry) => (typeof entry === "string" ? entry : entry?.id)).filter((id) => typeof id === "string");
  return [...new Set([...(await queueDirectories(paths)), ...listed])].sort();
}

/**
 * Marca como archivado lo asentado de los almacenes de registros que sólo crecen
 * (N1, 1.0.25): delegaciones cerradas, runs externos terminados y entregados de
 * lo que ya no está vivo, runs de bloque terminados (VL1, 1.8.4) y sesiones desatendidas terminadas y nombradas. Así
 * una decisión de `next` paga lo vivo y no la historia del proyecto. Corre al
 * final de cada archivado del trabajo, que es cuando algo deja de estar vivo, y
 * con él en `upgrade`, que pone al día un proyecto que ya tenía historia. Es
 * idempotente y sólo abre lo que aún no está marcado.
 */
export async function archiveSettledRecords(root) {
  const liveUnits = new Set([...(await unitLocations(root)).keys()]);
  const liveInitiatives = new Set(await liveInitiativeIds(root));
  return { delegations: (await archiveSettledDelegations(root)).length,
    external_runs: (await archiveSettledRuns(root, { liveUnits, liveInitiatives })).length,
    block_runs: await archiveSettledBlockRuns(root),
    unattended: (await archiveSettledUnattended(root)).length };
}

/**
 * Cada initiative entera, para mostrarla (18.1.0): lo vivo y lo archivado
 * juntos, en el orden del árbol (lo archivado de un bloque antes que lo vivo),
 * con el estado de cada nodo derivado del de sus units. `items` son las units,
 * vivas y archivadas, por id, y `paths` el fichero de cada una. No escribe nada.
 */
export async function initiativeTrees(project = ".") {
  const root = await resolveProject(project); const paths = harnessPaths(root);
  const entries = [...(await archivedUnitLocations(root)).values(), ...(await unitLocations(root)).values()];
  const items = new Map(entries.map((entry) => [entry.item.id, entry.item]));
  const history = join(paths.work, "history");
  const archivedIds = (await exists(history)) ? (await readdir(history, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name) : [];
  const trees = [];
  for (const id of [...new Set([...await queueDirectories(paths), ...archivedIds])].sort()) {
    const live = (await readInitiativeTree(root, id))?.tree ?? null;
    const archived = await readArchivedTree(root, id);
    if (!live && !archived) continue;
    const merged = archived ? mergeArchivedTree(archived, live ?? { phases: [] }) : JSON.parse(JSON.stringify(live));
    trees.push(normalizeTreeStatus({ ...merged, title: live?.title ?? merged.title }, items));
  }
  return { trees, items, paths: new Map(entries.map((entry) => [entry.item.id, entry.path])) };
}

async function readableQueueUnits(root) {
  const entries = []; const diagnostics = [];
  for (const file of await unitFiles(root)) {
    try {
      const item = JSON.parse(await readFile(file.path, "utf8"));
      if (!UNIT_REF.test(item?.id ?? "")) throw new Error(t("id ausente o inválido"));
      entries.push({ ...file, item });
    } catch (error) { diagnostics.push(`WORK-QUEUE-INVALID-JSON: ${file.path}: ${error.message}`); }
  }
  const duplicates = entries.filter((entry, index) => entries.findIndex((other) => other.item.id === entry.item.id) !== index);
  for (const entry of duplicates) diagnostics.push(`WORK-QUEUE-DUPLICATE-ID: ${entry.item.id}`);
  return { entries, diagnostics: [...new Set(diagnostics)] };
}

/** El comando que ubica una unit huérfana: lo que `work:reconcile` le pide al planner. */
function orphanPlacement(id, directory, hasTree) {
  return t`WORK-UNIT-ORPHAN: ${id} vive en queue/${directory} y no está en ningún bloque de un árbol; ubícala con `
    + placeCommand(id, { initiative: hasTree ? directory : "SLUG", phase: "P-000", block: "B-000" });
}

/**
 * Reconciliación nativa del árbol activo. El preview jamás escribe; --apply
 * sólo sincroniza manifest e índice y retira directorios vacíos, con su
 * Human-Gate al historial. No inventa
 * ubicación: una unit que no está en ningún árbol bloquea con el comando que
 * la ubica, y nunca se intenta escoger entre identidades contradictorias.
 */
export async function reconcileWorkTree({ project = ".", apply = false } = {}) {
  const root = await resolveProject(project); const paths = harnessPaths(root); const diagnostics = [];
  // Reconciliar no adopta lo que cambió por fuera: el índice y los árboles se
  // reescribirían sobre ello y la edición quedaría sin rastro (I1, 10.0.0).
  diagnostics.push(...(await storeDrift(root)).map((entry) => `${entry.problem === "unverified" ? "WORK-STORE-BUSY" : "WORK-STORE-OUT-OF-BAND"}: ${driftRemedy(entry)}`));
  const directories = await allQueueDirectories(paths); const scan = await readableQueueUnits(root); diagnostics.push(...scan.diagnostics);
  for (const id of directories) if (!INITIATIVE_ID.test(id)) diagnostics.push(`WORK-QUEUE-INVALID-INITIATIVE-ID: ${id}`);
  const byInitiative = new Map(directories.map((id) => [id, []]));
  for (const entry of scan.entries) byInitiative.get(entry.initiative_id)?.push(entry.item);
  let manifest = null;
  try { manifest = JSON.parse(await readFile(paths.workPlan, "utf8")); }
  catch (error) { diagnostics.push(`WORK-PLAN-INVALID-JSON: ${error.message}`); }
  if (manifest && (manifest.$schema !== "../schema/work-plan.schema.json" || !MANIFEST_VERSIONS.has(manifest.schema_version) || !Array.isArray(manifest.initiatives))) diagnostics.push("WORK-PLAN-INVALID-SHAPE");
  const trees = new Map();
  for (const id of directories) {
    const path = join(paths.queue, id, "initiative.json");
    if (!(await exists(path))) { trees.set(id, null); continue; }
    try {
      const tree = JSON.parse(await readFile(path, "utf8"));
      if (tree.id !== id) throw new Error(t`identidad ${tree.id ?? t("ausente")} contradice directorio ${id}`);
      treeReferences(tree); trees.set(id, tree);
    } catch (error) { diagnostics.push(`WORK-TREE-AMBIGUOUS: ${id}: ${error.message}`); }
  }
  for (const id of directories) {
    const items = byInitiative.get(id) ?? []; const tree = trees.get(id);
    const present = tree ? treeReferences(tree) : new Map();
    for (const item of items.filter((entry) => !present.has(entry.id))) diagnostics.push(orphanPlacement(item.id, id, Boolean(tree)));
  }
  // Reconciliar reescribe los árboles: el que incumple el estándar se reporta
  // con los mismos errores que daría cualquier otro escritor, y no se aplica.
  for (const id of directories) {
    const tree = trees.get(id);
    if (tree) diagnostics.push(...initiativeTreeErrors(tree, new Map((byInitiative.get(id) ?? []).map((item) => [item.id, item]))));
  }
  try { detectCycles(withDependencies(scan.entries.map((entry) => ({ id: entry.item.id, item: entry.item })), await dependencyRefs(root, { trees: [...trees.values()].filter(Boolean), initiatives: [] })), await archivedStatuses(paths)); }
  catch (error) { diagnostics.push(`WORK-DEPENDENCY-INVALID: ${error.message}`); }
  if (diagnostics.length) return { ok: false, applied: false, diagnostics: diagnostics.sort(), actions: [] };
  const actions = [];
  const empty = directories.filter((id) => !trees.get(id) && !(byInitiative.get(id) ?? []).length);
  const leftovers = new Map((await queueLeftovers(root)).map((entry) => [entry.initiative_id, leftoverQuestions(entry)]));
  for (const id of empty) actions.push({ action: "remove-empty-directory", initiative_id: id, ...(leftovers.get(id)?.length ? { archived_questions: leftovers.get(id) } : {}) });
  const curated = directories.filter((id) => trees.get(id));
  for (const id of curated) normalizeTreeStatus(trees.get(id), new Map((byInitiative.get(id) ?? []).map((item) => [item.id, item])));
  const expectedManifest = { $schema: "../schema/work-plan.schema.json", schema_version: "3.0.0", initiatives: curated };
  if (canonicalJson(manifest) !== canonicalJson(expectedManifest)) actions.push({ action: "synchronize-manifest", initiatives: curated });
  try { await assertArchiveIndex(root); }
  catch (error) { actions.push({ action: "rebuild-index", reason: error.message }); }
  if (!apply) return { ok: true, applied: false, diagnostics: [], actions };
  for (const id of empty) await closeQueueInitiative(root, id, { event: "work-reconcile" });
  for (const id of curated) await writeTree(root, join(paths.queue, id, "initiative.json"), trees.get(id), { event: "work-reconcile" });
  await writeManagedJson(paths.workPlan, expectedManifest);
  const index = await generateWorkIndex(root);
  const archive = await archiveDoneWork({ project: root });
  await verifyWorkTree({ project: root });
  return { ok: true, applied: true, diagnostics: [], actions, index, archive };
}

/** Verificación estricta de la representación persistida, no de objetos en memoria. */
export async function verifyWorkTree({ project = "." } = {}) {
  const root = await resolveProject(project); const paths = harnessPaths(root);
  // Lo primero: si el almacén no es lo que escribieron sus comandos, lo demás se juzgaría sobre una edición a mano.
  await assertStoreIntegrity(root);
  const directories = await queueDirectories(paths); const scan = await readableQueueUnits(root);
  if (scan.diagnostics.length) throw new Error(scan.diagnostics.sort()[0]);
  const manifest = JSON.parse(await readFile(paths.workPlan, "utf8"));
  if (manifest.schema_version !== "3.0.0" || canonicalJson(manifest.initiatives) !== canonicalJson(directories)) throw new Error("WORK-PLAN-QUEUE-MISMATCH");
  const expected = new Set(scan.entries.map((entry) => entry.item.id));
  for (const id of directories) {
    const tree = JSON.parse(await readFile(join(paths.queue, id, "initiative.json"), "utf8"));
    if (tree.id !== id) throw new Error(`WORK-TREE-IDENTITY-MISMATCH: ${id}`);
    const refs = treeReferences(tree);
    const local = scan.entries.filter((entry) => entry.initiative_id === id).map((entry) => entry.item.id);
    if (refs.size !== local.length || local.some((unitId) => !refs.has(unitId))) throw new Error(`WORK-TREE-UNIT-MISMATCH: ${id}`);
  }
  // Un ciclo, una dependencia que no existe o un árbol inválido fallan al armar la vista.
  await liveWorkView(root);
  await assertArchiveIndex(root);
  return { ok: true, initiatives: directories.length, units: expected.size };
}

function filteredTree(tree, ids) {
  const copy = JSON.parse(JSON.stringify(tree));
  for (const { block } of treeBlocks(copy)) block.units = (block.units ?? []).filter((unit) => ids.has(unit.work_item_id));
  for (const phase of copy.phases ?? []) phase.blocks = (phase.blocks ?? []).filter((block) => block.units.length);
  copy.phases = (copy.phases ?? []).filter((phase) => phase.blocks.length);
  return copy;
}

function mergeArchivedTree(existing, incoming) {
  const output = existing ? JSON.parse(JSON.stringify(existing)) : { ...incoming, phases: [] };
  // El archivo guarda también las secuencias: una initiative archivada entera y
  // reabierta sigue numerando donde se quedó.
  output.sequences = mergedSequences(existing, incoming);
  // Lo que la initiative declara (19.0.0) es lo último que publicó: una reabierta pudo declararlo de nuevo.
  // Y sus interfaces (CT1, 1.8.0): una unit archivada sigue siendo un lado.
  for (const field of [...Object.keys(NODE_DECLARATIONS.initiative), "interfaces", "signals"]) if (incoming[field] !== undefined) output[field] = incoming[field];
  for (const phase of incoming.phases ?? []) {
    let targetPhase = (output.phases ?? []).find((candidate) => candidate.id === phase.id);
    if (!targetPhase) { output.phases.push(phase); continue; }
    for (const block of phase.blocks ?? []) {
      const targetBlock = (targetPhase.blocks ?? []).find((candidate) => candidate.id === block.id);
      if (!targetBlock) { targetPhase.blocks.push(block); continue; }
      const known = new Set((targetBlock.units ?? []).map((unit) => unit.work_item_id));
      targetBlock.units.push(...(block.units ?? []).filter((unit) => !known.has(unit.work_item_id)));
    }
  }
  output.status = "DONE";
  return output;
}

/**
 * Archiva cada unit DONE después de que su byte persistido ya declara DONE.
 * Si un rename falla, el JSON DONE queda intacto en queue y la próxima llamada
 * reintenta; un destino ya escrito se reconoce por hash y no se duplica.
 */
/**
 * Lleva el Human-Gate de una initiative que sale entera de `queue/` a su
 * historial. Si ya había uno archivado (la initiative se reabrió), las preguntas
 * nuevas se añaden detrás con la numeración siguiente: ninguna se pierde.
 */
async function archiveHumanGate(source, archiveRoot) {
  const gate = await readGate(source);
  if (gate) await writeJsonAtomic(join(archiveRoot, HUMAN_GATE_FILE), mergedGate(await readGate(archiveRoot), gate));
}

function mergedGate(archived, gate) {
  if (!archived) return gate;
  let last = Math.max(0, ...archived.questions.map((question) => Number(String(question.id).slice(2))).filter(Number.isInteger));
  const appended = gate.questions.map((question) => ({ ...question, id: `Q-${String(++last).padStart(3, "0")}` }));
  return { ...archived, questions: [...archived.questions, ...appended] };
}

export async function archiveDoneWork({ project = "." } = {}) {
  const root = await resolveProject(project); const paths = harnessPaths(root); const actions = []; const pending = [];
  const settled = new Map();
  for (const initiativeId of await queueDirectories(paths)) {
    const source = join(paths.queue, initiativeId); const treePath = join(source, "initiative.json");
    let tree;
    try { tree = JSON.parse(await readFile(treePath, "utf8")); }
    catch (error) { pending.push({ initiative_id: initiativeId, error: `WORK-ARCHIVE-TREE-INVALID: ${error.message}` }); continue; }
    const local = (await readableQueueUnits(root)).entries.filter((entry) => entry.initiative_id === initiativeId);
    const done = local.filter((entry) => isClosed(entry.item.status));
    if (!done.length) continue;
    try {
      // Archivar mueve units y reescribe árboles: no sobre una initiative cambiada por fuera.
      await assertStoreIntegrity(root, { initiatives: [initiativeId] });
      const references = treeReferences(tree); const doneIds = new Set(done.map((entry) => entry.item.id));
      if (done.some((entry) => !references.has(entry.item.id))) throw new Error("WORK-ARCHIVE-UNIT-UNREFERENCED");
      const archiveRoot = join(paths.work, "history", initiativeId); const archiveUnits = join(archiveRoot, "units");
      await mkdir(archiveUnits, { recursive: true });
      const archivePath = join(archiveRoot, "initiative.json");
      const existing = (await exists(archivePath)) ? JSON.parse(await readFile(archivePath, "utf8")) : null;
      const archived = mergeArchivedTree(existing, filteredTree(tree, doneIds));
      await writeTree(root, archivePath, archived, { event: "work-archive" });
      addDelta(settled, archived.stream, treeUnits(archived).length - (existing ? treeUnits(existing).length : 0));
      for (const entry of done) {
        const destination = join(archiveUnits, entry.file);
        if (await exists(destination)) {
          if (sha256(await readFile(destination)) !== sha256(await readFile(entry.path))) throw new Error(`WORK-ARCHIVE-COLLISION: ${entry.item.id}`);
          await removeUnitFile(root, entry.path, { event: "work-archive" });
        } else await moveUnit(root, entry.path, destination, { event: "work-archive" });
      }
      const activeIds = new Set(local.filter((entry) => isOpenStatus(entry.item.status)).map((entry) => entry.item.id));
      if (activeIds.size) await writeTree(root, treePath, normalizeTreeStatus(filteredTree(tree, activeIds), new Map(local.filter((entry) => activeIds.has(entry.item.id)).map((entry) => [entry.item.id, entry.item]))), { event: "work-archive" });
      else await closeQueueInitiative(root, initiativeId, { event: "work-archive" });
      actions.push({ initiative_id: initiativeId, archived: [...doneIds].sort(), queue_removed: activeIds.size === 0 });
    } catch (error) { pending.push({ initiative_id: initiativeId, error: error.message }); }
  }
  if (actions.length) await synchronizeQueue(root);
  if (settled.size) await saveStreams(root, addSettled(await readStreams(root), settled));
  const records = await archiveSettledRecords(root);
  await clearClosedOutputs(root);
  // Lo vencido (RT2, 1.8.0): un fallo al limpiar se dice, pero no deja sin archivar lo archivado.
  const cleaned = await cleanExpired(root).catch((error) => ({ error: error.message }));
  return { archived: actions, pending, ok: pending.length === 0, records, ...(cleaned ? { cleaned } : {}) };
}

/**
 * Saca de `queue/` una initiative que se queda sin units vivas. El Human-Gate
 * es la prueba de lo que decidió el propietario: sale con ella y se conserva en
 * el historial.
 */
async function closeQueueInitiative(root, initiativeId, { event, actor = null }) {
  const paths = harnessPaths(root);
  await archiveHumanGate(join(paths.queue, initiativeId), join(paths.work, "history", initiativeId));
  await removeQueueInitiative(root, initiativeId, { event, actor, mustExist: true });
}

/** El manifiesto lista las initiatives que quedan en `queue/`, y el índice se regenera con lo que se archivó. */
async function synchronizeQueue(root) {
  const paths = harnessPaths(root);
  await writeManagedJson(paths.workPlan, { $schema: "../schema/work-plan.schema.json", schema_version: "3.0.0", initiatives: await queueDirectories(paths) });
  await generateWorkIndex(root);
}

/**
 * Lleva al historial una unit retirada (`work:remove`, 10.0.0) con su estado
 * `REMOVED` ya escrito en `item`. No pasa por el árbol archivado, que guarda lo
 * que se hizo: la unit salió del plan. Pero el árbol archivado sí guarda las
 * secuencias del vivo, porque su número no se reutiliza aunque la initiative
 * salga de `queue/`, y existe siempre que exista su historial.
 *
 * `left` es el árbol vivo sin la unit, ya validado, o null si la unit no estaba
 * en ninguno. Un árbol sin fases es una initiative sin units: sale de `queue/`.
 */
export async function archiveRemovedUnit(root, { location, item, tree, left, actor = null }) {
  const paths = harnessPaths(root); const initiativeId = location.initiative_id; const event = "work-remove";
  const archiveRoot = join(paths.work, "history", initiativeId); const destination = join(archiveRoot, "units", location.file);
  if (await exists(destination)) throw new Error(`WORK-ARCHIVE-COLLISION: ${item.id} (${destination})`);
  const archivePath = join(archiveRoot, "initiative.json");
  const existing = (await exists(archivePath)) ? JSON.parse(await readFile(archivePath, "utf8")) : null;
  const numbered = tree ?? { id: initiativeId, title: t`Iniciativa ${initiativeId}` };
  await mkdir(join(archiveRoot, "units"), { recursive: true });
  await writeTree(root, archivePath, mergeArchivedTree(existing, { ...numbered, sequences: mergedSequences(numbered), phases: [] }), { event, actor });
  await writeUnit(root, destination, item, { event, actor });
  await removeUnitFile(root, location.path, { event, actor });
  const queueRemoved = Boolean(left) && !left.phases.length;
  if (queueRemoved) await closeQueueInitiative(root, initiativeId, { event, actor });
  else if (left) {
    const remaining = new Map([...(await unitLocations(root)).values()].filter((entry) => entry.initiative_id === initiativeId).map((entry) => [entry.item.id, entry.item]));
    await writeTree(root, join(paths.queue, initiativeId, "initiative.json"), normalizeTreeStatus(left, remaining), { event, actor });
  }
  await synchronizeQueue(root);
  await archiveSettledRecords(root);
  return { archived: relative(paths.work, destination).replaceAll("\\", "/"), queue_removed: queueRemoved };
}

const MANIFEST_VERSIONS = new Set(["2.0.0", "3.0.0"]);

/**
 * Un elemento del manifiesto es un id (curado en `queue/<id>/initiative.json`,
 * fuente de verdad separada del manifiesto) o, en manifiestos schema_version
 * 2.0.0 heredados, el arbol de la iniciativa inline. Ambas formas terminan
 * validandose por el mismo `validateInitiative`, asi que un proyecto viejo sigue
 * leyendo sin migrar nada a la fuerza.
 */
async function resolveInitiativeEntry(paths, entry) {
  if (typeof entry !== "string") return entry;
  assertString(entry, "work-plan.initiatives[]", { pattern: INITIATIVE_ID });
  const path = join(paths.work, "queue", entry, "initiative.json");
  if (!(await exists(path))) throw new Error(t`work-plan referencia una iniciativa sin árbol curado: ${entry} (${path}); nilo work:reconcile dice qué repara y --apply lo hace`);
  return assertObject(JSON.parse(await readFile(path, "utf8")), `initiative-plan.${entry}`);
}

/**
 * Lee y valida el manifiesto curado. `trees` (id → árbol) sustituye a lo que
 * hay en disco: el upgrade valida los árboles que va a escribir antes de
 * escribirlos. No hay árbol sintético para las units sin initiative curada.
 */
async function loadManifestPlan(paths, items, trees = null, without = []) {
  const manifest = assertObject(JSON.parse(await readFile(paths.workPlan, "utf8")), "work-plan");
  if (!MANIFEST_VERSIONS.has(manifest.schema_version) || manifest.$schema !== "../schema/work-plan.schema.json") throw new Error(t("work-plan debe ser schema 2.0.0 o schema 3.0.0 en .Nilo/work/work-plan.json"));
  if (!Array.isArray(manifest.initiatives)) throw usageError(t("work-plan.initiatives debe ser una lista"));
  const initiatives = await Promise.all(manifest.initiatives.filter((entry) => !without.includes(entry)).map((entry) => (typeof entry === "string" && trees?.has(entry) ? trees.get(entry) : resolveInitiativeEntry(paths, entry))));
  return validateWorkPlan({ $schema: manifest.$schema, schema_version: "2.0.0", initiatives }, items);
}

/**
 * Los árboles activos tal como están en disco, en el orden del manifiesto; uno
 * ilegible no cuenta. En un ámbito de lectura (N2, 1.0.24), cada fichero se lee una vez.
 */
async function activeTrees(paths) {
  const manifest = await scopedText(paths.workPlan).then(JSON.parse).catch(() => null);
  const trees = [];
  for (const id of [...(manifest?.initiatives ?? [])].filter((entry) => typeof entry === "string").sort()) {
    const tree = await scopedText(join(paths.queue, id, "initiative.json")).then(JSON.parse).catch(() => null);
    if (tree && typeof tree === "object") trees.push(tree);
  }
  // La prioridad que fija el propietario manda (P1, 21.6.0); a igual prioridad, el id.
  return trees.sort(compareInitiatives);
}

/** El número de un nodo del árbol (`P-001` → 1): el orden en que se trabajan fases, bloques y units. */
export const nodeNumber = (node) => { const value = Number(String(node?.id ?? "").slice(2)); return Number.isInteger(value) ? value : Infinity; };

const byNumber = (nodes) => [...(Array.isArray(nodes) ? nodes : [])].sort((left, right) => nodeNumber(left) - nodeNumber(right));

/**
 * El orden en que se trabaja el plan (7.0.0): initiative por su prioridad
 * (P1, 21.6.0) y su id y, dentro, fase, bloque y unit por su número. Devuelve `work_item_id → rango`.
 * Hasta 6.x `next` elegía por id de unit, que con `U-000` en cada initiative
 * intercalaría initiatives y no respetaría las fases.
 */
export async function workTreeOrder(project = ".") {
  const root = await resolveProject(project);
  const order = new Map();
  for (const tree of await activeTrees(harnessPaths(root))) {
    for (const phase of byNumber(tree.phases)) for (const block of byNumber(phase.blocks)) {
      for (const unit of byNumber(block.units)) if (typeof unit?.work_item_id === "string" && !order.has(unit.work_item_id)) order.set(unit.work_item_id, order.size);
    }
  }
  return order;
}

/**
 * Las units por abrir: `READY` y sin ciclo de código empezado. Una de código
 * vuelve a `READY` sin claim entre rondas o tras el debugger, y ya está abierta.
 * Es lo único que retienen el orden de las fases y el bloque de una unit.
 */
async function unopened(root, status) {
  const codeRuns = harnessPaths(root).codeRuns;
  const ready = [...status].filter(([, value]) => value === "READY").map(([id]) => id);
  const started = await Promise.all(ready.map((id) => exists(unitFile(codeRuns, id))));
  return new Set(ready.filter((_, index) => !started[index]));
}

/**
 * El orden de las fases (A2, 9.0.0): la fase abierta de una initiative es la
 * primera, por número, con una unit sin DONE, y una unit `READY` de una fase
 * posterior no se abre hasta que esa se cierre. Hasta 8.x nada lo decidía: el
 * orden del árbol sólo ordenaba, y en cuanto la fase en curso tenía algo
 * bloqueado o retenido, `next` ofrecía trabajo de la siguiente.
 *
 * Es la única fuente de la regla: `claim` y `code:run:start`, que abren una
 * unit, la imponen, y `next` y el lote leen la misma respuesta. Sólo retiene lo
 * que está por abrir (`unopened`): la regla impide abrir, no deja trabajo a
 * medias. Un árbol marcado para reestructurar es anterior al estándar y queda
 * fuera. Devuelve `unit → { initiative, phase, open, pending }` de cada unit
 * retenida: su fase, la abierta y lo que le falta.
 */
export async function phaseGate(project = ".", items = null) {
  const root = await resolveProject(project);
  const status = new Map((items ?? await listWorkItems(root)).map((item) => [item.id, item.status]));
  const startable = await unopened(root, status);
  const held = new Map();
  for (const tree of await activeTrees(harnessPaths(root))) {
    if (isMarkedForRestructure(tree)) continue;
    let open = null;
    for (const phase of byNumber(tree.phases)) {
      const units = byNumber(phase.blocks).flatMap((block) => byNumber(block.units)).map((unit) => unit?.work_item_id).filter((id) => status.has(id));
      if (!open) {
        const pending = units.filter((id) => !isClosed(status.get(id)));
        if (pending.length) open = { phase: phase.id, pending };
        continue;
      }
      for (const id of units.filter((unit) => startable.has(unit))) held.set(id, { initiative: tree.id, phase: phase.id, open: open.phase, pending: open.pending });
    }
  }
  return held;
}

/** El rechazo de abrir una unit retenida por `phaseGate`: qué fase está abierta y qué le falta. */
export function phaseNotOpenError(id, gate) {
  return new Error(t(p`WORK-PHASE-NOT-OPEN: ${id} es de la fase ${gate.phase} de ${gate.initiative} y la fase ${gate.open} sigue abierta `,
    p`(${gate.pending.join(", ")} sin DONE); las fases se trabajan en orden y ${gate.phase} se abre cuando ${gate.open} se cierre`));
}

/**
 * Initiatives anteriores al estándar vigente (marcadas por el upgrade) y lo
 * que su árbol incumpliría escrito tal cual sin la marca: lo que el planner
 * tiene que resolver con `work:plan:write` antes de añadirles units.
 */
export async function restructurePending(project = ".") {
  const root = await resolveProject(project);
  const locations = [...(await unitLocations(root)).values()];
  const pending = [];
  for (const tree of await activeTrees(harnessPaths(root))) {
    if (!isMarkedForRestructure(tree)) continue;
    const { [RESTRUCTURE_MARK]: mark, ...unmarked } = tree;
    const items = new Map(locations.filter((entry) => entry.initiative_id === tree.id).map((entry) => [entry.item.id, entry.item]));
    pending.push({ initiative_id: tree.id, reason: mark.reason ?? null, errors: initiativeTreeErrors(unmarked, items) });
  }
  return pending;
}

export async function readWorkPlan(project = ".") {
  const root = await resolveProject(project); const paths = harnessPaths(root); const items = await listWorkItems(root);
  if (!(await exists(paths.workPlan))) throw new Error(t("Workspace de iniciativas inexistente; ejecuta work:migrate"));
  return loadManifestPlan(paths, items);
}

export async function writeWorkPlan({ project = ".", plan, sessionId, ...credentials }) {
  const root = await resolveProject(project); const paths = harnessPaths(root);
  return withLock(paths.locks, "control", async () => {
  let registry = await readStreams(root); let changedRegistry = false;
  // Nilo numera los nodos nuevos y rechaza un id que no asignó (7.0.0).
  const numbered = { ...assertObject(plan, "work-plan"), initiatives: [] };
  // Lo que toca la escritura: los árboles nuevos o cambiados, y los que el plan
  // deja fuera del índice. Uno idéntico al vigente no se toca aunque viaje en el plan.
  const touched = async () => {
    const changed = [];
    for (const initiative of Array.isArray(plan.initiatives) ? plan.initiatives : []) {
      assertObject(initiative, "work-plan.initiative");
      // Escribir el árbol es reestructurarlo: el que se escribe ya cumple el estándar.
      if (isMarkedForRestructure(initiative)) {
        throw new Error(t`WORK-PLAN-RESTRUCTURE-MARK: ${initiative.id} se escribe reestructurado; quita ${RESTRUCTURE_MARK} y declara el tipo de cada fase`);
      }
      const current = await readFile(join(paths.work, "queue", String(initiative.id), "initiative.json"), "utf8").then(JSON.parse).catch(() => null);
      const archived = await readArchivedTree(root, initiative.id);
      const declaration = initiative.placement?.stream;
      const { placement: _placement, stream: _stream, ...rest } = initiative;
      const inherited = current?.stream ?? archived?.stream;
      if (_stream !== undefined && _stream !== inherited) throw new Error(t`STREAM-ASSIGN-REQUIRED: el frente de ${initiative.id} se cambia con nilo stream:assign`);
      let stream = inherited;
      if (inherited && declaration !== undefined && (typeof declaration === "string" ? declaration : declaration?.id) !== inherited) {
        throw new Error(t`STREAM-ASSIGN-REQUIRED: ${initiative.id} conserva su frente; usa nilo stream:assign`);
      }
      if (!current && !archived) {
        const prepared = await prepareStream(root, declaration, { summary: initiative.purpose, sessionId, registry });
        registry = prepared.registry; changedRegistry ||= prepared.created; stream = prepared.stream.id;
      }
      const tree = numberInitiativeTree({ ...rest, ...(stream ? { stream } : {}) }, current, archived);
      numbered.initiatives.push(tree);
      const { $schema, schema_version: version, ...stored } = current ?? {};
      if (!current || canonicalJson(stored) !== canonicalJson(tree)) changed.push(tree.id);
    }
    const kept = new Set(numbered.initiatives.map((initiative) => initiative.id));
    const indexed = (await exists(paths.workPlan)) ? JSON.parse(await readFile(paths.workPlan, "utf8")).initiatives ?? [] : [];
    return [...changed, ...indexed.filter((id) => !kept.has(id))];
  };
  const authority = await requirePlanningAuthority(root, { ...credentials, sessionId, touches: touched });
  const actor = planningActor(authority).agent_id;
  // La sesión escribe el árbol entero: sin bloques de una unit (A3, 9.0.0).
  const normalized = validateWorkPlan(numbered, await listWorkItems(root));
  const locations = await unitLocations(root);
  for (const row of rows(normalized)) {
    if (locations.get(row.unit.work_item_id)?.initiative_id !== row.initiative.id) {
      throw new Error(t`work-plan.unit fuera de su iniciativa: ${row.unit.work_item_id}`);
    }
  }
  // Nunca conviertas un directorio ocupado en otra iniciativa. Una edición del
  // mismo árbol sí es legítima; una colisión de identidad no lo es.
  for (const initiative of normalized.initiatives) {
    const path = join(paths.work, "queue", initiative.id, "initiative.json");
    if (await exists(path)) {
      const current = await readFile(path, "utf8").then(JSON.parse).catch(() => null);
      if (!current || current.id !== initiative.id) throw new Error(t`initiative.json en colisión o inválido: ${initiative.id}`);
    } else await assertInitiativeAvailable(root, initiative.id);
  }
  await assertStoreIntegrity(root, { initiatives: normalized.initiatives.map((initiative) => initiative.id) });
  if (changedRegistry) await saveStreams(root, registry);
  for (const initiative of normalized.initiatives) {
    const path = join(paths.work, "queue", initiative.id, "initiative.json");
    await writeTree(root, path, initiative, { event: "work-plan-write", actor });
  }
  await writeManagedJson(paths.workPlan, { $schema: "../schema/work-plan.schema.json", schema_version: "3.0.0",
    initiatives: normalized.initiatives.map((initiative) => initiative.id) });
  await generateWorkIndex(root);
  await archiveDoneWork({ project: root });
  for (const initiative of authority.initiatives) await carryInitiative(root, authority.session, initiative);
  return normalized;
  });
}

/** Escribe el índice de lo archivado. Primero comprueba lo vivo: un árbol roto no se tapa con un índice nuevo. */
export async function generateWorkIndex(project = ".") {
  const root = await resolveProject(project); const paths = harnessPaths(root);
  const archived = await archivedUnits(paths);
  await liveWorkView(root, null, { archived });
  const index = await buildArchiveIndex(root, { archived });
  await mkdir(paths.work, { recursive: true });
  await writeTextAtomic(paths.workIndex, archiveIndexContent(index));
  return index;
}

/**
 * `work:index:rebuild`: regenera el índice sólo si el almacén es lo que
 * escribieron sus comandos. Hasta 10.0.0 reestampaba los sha256 desde lo que
 * hubiera en disco, y una unit editada a mano pasaba `work:verify` (#85).
 */
export async function rebuildWorkIndex(project = ".") {
  const root = await resolveProject(project);
  await assertStoreIntegrity(root);
  return generateWorkIndex(root);
}

/** Lo archivado, del índice; si falta o es de otra versión, del historial, sin escribir: buscar es leer. */
async function readArchiveIndex(root) {
  const index = await readFile(harnessPaths(root).workIndex, "utf8").then(JSON.parse).catch(() => null);
  return index?.schema_version === INDEX_VERSION ? index : buildArchiveIndex(root);
}

export async function searchWork({ project = ".", query }) {
  assertString(query, "query", { min: 2 });
  const root = await resolveProject(project); const q = query.toLowerCase();
  const [live, archive] = [await liveWorkView(root), await readArchiveIndex(root)];
  const units = Object.values({ ...archive.units, ...live.units });
  const matches = units.filter((unit) => `${unit.id} ${unit.title}`.toLowerCase().includes(q));
  const selected = new Set(matches.map((unit) => unit.id));
  const edges = [...live.edges, ...archive.edges.filter((edge) => !live.units[edge.from])].filter((edge) => selected.has(edge.from) || selected.has(edge.to));
  return { matches, connected: units.filter((unit) => edges.some((edge) => edge.from === unit.id || edge.to === unit.id)), edges };
}

/**
 * `nilo initiative:priority --initiative ID --priority N|none` (P1, 21.6.0): el
 * propietario fija la prioridad de una initiative, del 1 (lo primero) al 9, o
 * la quita. No es del agente: se niega en una sesión desatendida y una
 * reescritura del árbol no la cambia (`INITIATIVE-PRIORITY-OWNER`); si el
 * orchestrator cree que debe cambiar, se lo pregunta en el Human-Gate.
 */
export async function setInitiativePriority({ project = ".", initiativeId, priority, env = process.env } = {}) {
  assertAttended(env, t("fijar la prioridad de una initiative"));
  const root = await resolveProject(project); const paths = harnessPaths(root);
  assertString(initiativeId, "initiative", { pattern: INITIATIVE_ID });
  const value = String(priority ?? "").trim() === "none" ? null : Number(priority);
  if (value !== null && !isPriority(value)) {
    throw new Error(t`INITIATIVE-PRIORITY-INVALID: --priority es un entero de ${PRIORITY_RANGE.min} (lo primero) a ${PRIORITY_RANGE.max}, o none para quitarla; no ${JSON.stringify(priority ?? null)}`);
  }
  const path = join(paths.queue, initiativeId, "initiative.json");
  if (!(await exists(path))) throw new Error(t`INITIATIVE-UNKNOWN: no hay initiative activa ${initiativeId} en .Nilo/work/queue`);
  const { $schema: _schema, schema_version: _version, priority: previous = null, ...tree } = JSON.parse(await readFile(path, "utf8"));
  await writeTree(root, path, value === null ? tree : { ...tree, priority: value }, { event: "initiative-priority", actor: "owner" });
  await generateWorkIndex(root);
  return { initiative_id: initiativeId, priority: value, previous,
    order: (await activeTrees(paths)).map((entry) => ({ initiative_id: entry.id, priority: entry.priority ?? null })),
    why: t("next trabaja las initiatives en este orden y wake elige entre proyectos con la misma regla") };
}

/** La prioridad de una initiative activa, o null (sin prioridad o sin árbol). */
export async function initiativePriority(project, initiativeId) {
  if (typeof initiativeId !== "string" || !INITIATIVE_ID.test(initiativeId)) return null;
  const root = await resolveProject(project);
  const tree = await readFile(join(harnessPaths(root).queue, initiativeId, "initiative.json"), "utf8").then(JSON.parse).catch(() => null);
  return isPriority(tree?.priority) ? tree.priority : null;
}
