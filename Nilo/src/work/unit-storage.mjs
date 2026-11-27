import { mkdir, readdir, readFile, rename, rm } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { INITIATIVE_ID, INITIATIVE_SLUG, assertString, describePattern, sha256, writeTextAtomic } from "#core/json";
import { exists, harnessPaths, writeManagedJson } from "#core/paths";
import { scopedText } from "#core/read-scope";
import { assertInitiativeTree, initiativeTreeFor, placeUnitInTree, readArchivedTree, requiredPlacementError } from "#work/unit-placement";
import { isClosed } from "#work/unit-states";
import { STORE_FILE, assertUnchanged, journalRecord, recordStoreWrite } from "#work/store-journal";

/**
 * Almacenamiento de units.
 *
 * Hasta 2.1.9 la unit vivia en `.Nilo/queue/<ID>.json` y `.Nilo/work/`
 * era un espejo generado en Markdown. Dos copias del mismo dato con una sola
 * autoridad: el espejo se pudria en silencio —medido, un proyecto tenia 1 unit
 * en el indice contra 7 en el queue— porque solo se regeneraba al migrar.
 *
 * Desde 2.2.0 hay una sola copia y vive dentro de la jerarquia:
 *
 *   .Nilo/work/queue/<INITIATIVE>/initiative.json
 *   .Nilo/work/queue/<INITIATIVE>/units/<slug>.json
 *
 * El nombre del fichero es una etiqueta legible, no la identidad: la identidad
 * es el campo `id` de dentro. Por eso el listado escanea el arbol y lee el id de
 * cada fichero en vez de construir la ruta a partir del id. Un renombrado no
 * pierde la unit, y el indice vuelve a ser una vista derivada que no puede
 * desincronizarse de la fuente porque ya no hay dos fuentes.
 */

/**
 * Único escritor del almacén de trabajo: el fichero de cada unit y el árbol de
 * cada initiative, en `queue/` y en `history/`. Hasta 10.0.0 seis módulos los
 * escribían con `writeJsonAtomic`, así que nada sabía cuándo cambiaban; quien
 * escriba aquí lo hace por estas funciones. Cada escritura queda en el diario
 * (`store-journal`) con `event`, el comando que la hace, y `actor`, el agente
 * por el que la hace (null si es de Nilo sin agente: archivar, reconciliar), y
 * antes comprueba que el fichero es lo que escribió el último comando.
 * La migración escribe con su propio paso transaccional, pero los bytes salen de
 * `storeContent`.
 */
const STORE_DIRECTORY = /^queue\/[^/]+$/;

function storePath(root, path, pattern = STORE_FILE) {
  const relativePath = relative(harnessPaths(root).work, path).replaceAll("\\", "/");
  if (!pattern.test(relativePath)) throw new Error(`WORK-STORE-PATH: ${relativePath} no es un fichero del almacén de trabajo`);
  return relativePath;
}

/** Los bytes de un documento del almacén. */
export const storeContent = (document) => `${JSON.stringify(document, null, 2)}\n`;

/** El árbol de una initiative con la cabecera de su schema. */
export function treeDocument(tree) {
  const { $schema, schema_version: version, ...rest } = tree;
  return { $schema: "../../../schema/initiative-plan.schema.json", schema_version: "1.0.0", ...rest };
}

/** Escribe un documento del almacén y lo registra en el diario. */
async function writeDocument(root, path, document, record) {
  const relativePath = storePath(root, path);
  journalRecord(relativePath, record);
  await assertUnchanged(root, relativePath);
  const content = storeContent(document);
  await writeTextAtomic(path, content);
  await recordStoreWrite(root, relativePath, sha256(content), record);
}

/** Escribe el fichero de una unit, viva (`queue/`) o archivada (`history/`). */
export async function writeUnit(root, path, item, { event, actor = null } = {}) {
  await writeDocument(root, path, item, { event, actor });
}

/** Escribe el árbol de una initiative, vivo o archivado. */
export async function writeTree(root, path, tree, { event, actor = null } = {}) {
  await writeDocument(root, path, treeDocument(tree), { event, actor });
}

/** Mueve el fichero de una unit tal cual, sin reescribirlo (el archivado). */
export async function moveUnit(root, from, to, { event, actor = null } = {}) {
  const source = storePath(root, from); const destination = storePath(root, to);
  journalRecord(source, { event, actor });
  await assertUnchanged(root, source); await assertUnchanged(root, destination);
  const digest = sha256(await readFile(from));
  await mkdir(dirname(to), { recursive: true });
  await rename(from, to);
  await recordStoreWrite(root, source, null, { event, actor });
  await recordStoreWrite(root, destination, digest, { event, actor });
}

/** Quita el fichero de una unit. */
export async function removeUnitFile(root, path, { event, actor = null } = {}) {
  const relativePath = storePath(root, path);
  journalRecord(relativePath, { event, actor });
  await assertUnchanged(root, relativePath);
  await rm(path, { force: true });
  await recordStoreWrite(root, relativePath, null, { event, actor });
}

/**
 * Quita un directorio de `queue/` (una initiative archivada entera, o uno vacío
 * que reconciliar descarta aunque su nombre no sea un id); con `mustExist`,
 * falla si no está. Lo que había del almacén dentro queda quitado en el diario.
 */
export async function removeQueueInitiative(root, initiativeId, { event, actor = null, mustExist = false } = {}) {
  const path = initiativeDirectory(root, initiativeId);
  const relativePath = storePath(root, path, STORE_DIRECTORY);
  journalRecord(relativePath, { event, actor });
  const files = [];
  if (await exists(join(path, "initiative.json"))) files.push(`${relativePath}/initiative.json`);
  if (await exists(join(path, "units"))) files.push(...(await readdir(join(path, "units"))).map((file) => `${relativePath}/units/${file}`));
  const stored = files.filter((file) => STORE_FILE.test(file));
  for (const file of stored) await assertUnchanged(root, file);
  await rm(path, { recursive: true, force: !mustExist });
  for (const file of stored) await recordStoreWrite(root, file, null, { event, actor });
}

const MAX_SLUG = 40;

function assertInitiativeId(value) {
  return assertString(value, "initiative", { pattern: INITIATIVE_ID });
}

/** Initiatives que ya existen, activas (manifiesto) o archivadas (`history/`). */
async function knownInitiatives(root, manifest = null) {
  const paths = harnessPaths(root); const known = new Set();
  let entries = manifest?.initiatives;
  if (!entries && await exists(paths.workPlan)) entries = JSON.parse(await readFile(paths.workPlan, "utf8")).initiatives;
  for (const entry of entries ?? []) if (typeof (entry?.id ?? entry) === "string") known.add(entry?.id ?? entry);
  const history = join(paths.work, "history");
  if (await exists(history)) {
    for (const entry of await readdir(history, { withFileTypes: true })) if (entry.isDirectory() && entry.name !== "events") known.add(entry.name);
  }
  return known;
}

/**
 * Lo que se exige para abrir una initiative nueva: un slug que diga qué es, y
 * que no coincida con otra —activa o archivada— sin distinguir mayúsculas. En
 * Windows `btnSubmit` y `btnsubmit` son el mismo directorio, así que dos
 * initiatives así compartirían árbol y units. Continuar una que ya existe (el
 * mismo id exacto, legado o no) no abre nada y no pasa por aquí.
 */
export async function assertInitiativeAvailable(root, id, manifest = null) {
  const known = await knownInitiatives(root, manifest);
  if (known.has(id)) return id;
  if (typeof id !== "string" || !INITIATIVE_SLUG.test(id)) {
    throw new Error(`INITIATIVE-SLUG-REQUIRED: una initiative nueva se nombra con un slug que dice qué es: ${JSON.stringify(id)} `
      + `(esperado: ${describePattern(INITIATIVE_SLUG)})`);
  }
  const clash = [...known].find((existing) => existing.toLowerCase() === id.toLowerCase());
  if (clash) throw new Error(`INITIATIVE-SLUG-TAKEN: ${id} coincide sin distinguir mayúsculas con la initiative ${clash}; usa ${clash} o elige otro nombre`);
  return id;
}

/**
 * Nombre de fichero: literal pero resumido. Se conserva el id reconocible en
 * minusculas y se corta en frontera de segmento; si el corte o una colision
 * hacen ambiguo el nombre, se desambigua con un sufijo estable derivado del id.
 */
export function unitFileName(id, taken = new Set()) {
  const literal = String(id).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  let slug = literal;
  if (slug.length > MAX_SLUG) {
    const segments = literal.split("-");
    slug = "";
    for (const segment of segments) {
      const next = slug ? `${slug}-${segment}` : segment;
      if (next.length > MAX_SLUG) break;
      slug = next;
    }
    if (!slug) slug = literal.slice(0, MAX_SLUG);
  }
  let candidate = slug;
  if (taken.has(candidate) || slug !== literal) {
    const suffix = sha256(String(id)).slice(0, 6);
    candidate = `${slug}-${suffix}`;
  }
  while (taken.has(candidate)) candidate = `${candidate}-x`;
  return `${candidate}.json`;
}

export function initiativeDirectory(root, initiativeId) {
  return join(harnessPaths(root).queue, initiativeId);
}

/**
 * Registra una iniciativa y ubica la unit en su árbol, en la fase y el
 * bloque declarados: los nodos existentes se referencian por su número y los
 * nuevos se crean y se numeran. No hay ubicación por defecto.
 */
export async function registerInitiativeUnit(root, initiativeId, item, placement, { event = "work-add", actor = null } = {}) {
  const id = assertInitiativeId(initiativeId); const paths = harnessPaths(root);
  if (!placement) throw new Error(requiredPlacementError(id));
  let manifest = { $schema: "../schema/work-plan.schema.json", schema_version: "3.0.0", initiatives: [] };
  if (await exists(paths.workPlan)) manifest = JSON.parse(await readFile(paths.workPlan, "utf8"));
  if (manifest.$schema !== "../schema/work-plan.schema.json" || manifest.schema_version !== "3.0.0" || !Array.isArray(manifest.initiatives)) {
    throw new Error("work:add requiere work-plan schema 3.0.0 para registrar --initiative");
  }
  const path = join(initiativeDirectory(root, id), "initiative.json");
  let initiative;
  // El árbol archivado cuenta para numerar: un número archivado no se reutiliza.
  const archived = await readArchivedTree(root, id);
  if (manifest.initiatives.includes(id)) {
    if (!(await exists(path))) throw new Error(`initiative registrada sin initiative.json: ${id}`);
    initiative = initiativeTreeFor(id, JSON.parse(await readFile(path, "utf8")), archived, placement);
  } else {
    await assertInitiativeAvailable(root, id, manifest);
    initiative = initiativeTreeFor(id, null, archived, placement);
    manifest = { ...manifest, initiatives: [...manifest.initiatives, id].sort() };
  }
  const node = await placeValidated(root, initiative, item, placement, archived);
  await writeTree(root, path, initiative, { event, actor });
  // `work-plan.json` esta en `managed` y crece en cada `work:add`: la via comun
  // lo reestampa para que `validate` no avise deriva de lo que Nilo escribio.
  await writeManagedJson(paths.workPlan, manifest);
  return { initiative_id: id, node };
}

/**
 * Coloca la unit y valida el árbol entero con ella dentro, antes de escribir:
 * el estándar (tipos, declaraciones, topes y ámbitos) es del árbol, no de la
 * unit que se añade, así que se comprueba con todas las units de la initiative.
 */
async function placeValidated(root, tree, item, placement, archived) {
  const node = placeUnitInTree(tree, item, placement, { archived });
  const items = new Map([...(await unitLocations(root)).values()].filter((entry) => entry.initiative_id === tree.id).map((entry) => [entry.item.id, entry.item]));
  items.set(node.work_item_id, { ...item, id: node.work_item_id });
  assertInitiativeTree(tree, items);
  return node;
}

/**
 * La ubicación que `work:add` tendría ahora, sin escribir nada: el árbol
 * actual (o uno vacío si la initiative es nueva) con la unit colocada y
 * numerada. Sirve para validar la unit con su referencia y para `--dry-run`;
 * la asignación definitiva se repite bajo el lock.
 */
export async function previewInitiativeUnit(root, initiativeId, item, placement) {
  const id = assertInitiativeId(initiativeId);
  const path = join(initiativeDirectory(root, id), "initiative.json");
  const archived = await readArchivedTree(root, id);
  const tree = initiativeTreeFor(id, (await exists(path)) ? JSON.parse(await readFile(path, "utf8")) : null, archived, placement);
  const node = await placeValidated(root, tree, item, placement, archived);
  return { tree, node };
}

/** Iniciativas de directorio que no están registradas por el manifiesto. */
export async function unregisteredInitiatives(root) {
  const paths = harnessPaths(root); const registered = new Set(); const errors = [];
  try {
    const manifest = JSON.parse(await readFile(paths.workPlan, "utf8"));
    if (manifest.schema_version === "3.0.0" && Array.isArray(manifest.initiatives)) {
      for (const id of manifest.initiatives) if (typeof id === "string" && INITIATIVE_ID.test(id)) registered.add(id);
    } else if (manifest.schema_version === "2.0.0" && Array.isArray(manifest.initiatives)) {
      for (const entry of manifest.initiatives) if (INITIATIVE_ID.test(entry?.id ?? "")) registered.add(entry.id);
    } else errors.push("work-plan inválido o con schema no soportado");
  } catch (error) { errors.push(`work-plan ilegible: ${error.message}`); }
  const found = new Set((await unitFiles(root)).map((entry) => entry.initiative_id));
  const unregistered = [...found].filter((id) => !registered.has(id)).sort();
  return { registered: [...registered].sort(), unregistered, errors };
}

/** Todos los ficheros de unit del arbol, con su iniciativa y su ruta. */
export async function unitFiles(root) {
  const base = harnessPaths(root).queue;
  if (!(await exists(base))) return [];
  const found = [];
  for (const entry of await readdir(base, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const units = join(base, entry.name, "units");
    if (!(await exists(units))) continue;
    for (const name of (await readdir(units)).filter((file) => file.endsWith(".json")).sort()) {
      found.push({ initiative_id: entry.name, file: name, path: join(units, name) });
    }
  }
  return found.sort((left, right) => left.path.localeCompare(right.path));
}

/**
 * Mapa id -> ubicacion, leyendo la identidad de dentro de cada fichero. En un
 * ámbito de lectura (N2, 1.0.24) cada fichero se lee una vez: una decisión de
 * `next` lista las units varias veces.
 */
export async function unitLocations(root) {
  const locations = new Map();
  for (const entry of await unitFiles(root)) {
    let item;
    try { item = JSON.parse(await scopedText(entry.path)); } catch { continue; }
    if (typeof item?.id !== "string") continue;
    if (locations.has(item.id)) throw new Error(`Dos ficheros declaran la misma unit: ${item.id}`);
    locations.set(item.id, { ...entry, item, relative_path: relative(harnessPaths(root).work, entry.path).replaceAll("\\", "/") });
  }
  return locations;
}

/** La ubicación de un fichero de unit si declara `id`, con la forma de `unitLocations`. */
async function locationAt(root, initiativeId, directory, file, id, { archived = false } = {}) {
  const path = join(directory, file);
  let item;
  try { item = JSON.parse(await scopedText(path)); } catch { return null; }
  if (item?.id !== id || (archived && !isClosed(item.status))) return null;
  return { initiative_id: initiativeId, file, path, item, relative_path: relative(harnessPaths(root).work, path).replaceAll("\\", "/"),
    ...(archived ? { archived: true } : {}) };
}

/**
 * La ubicación de una unit por su id (S2, 9.0.0), viva o, con `archived`,
 * también archivada. Una referencia `<initiative>/U-000` se lee de su fichero
 * canónico, el que escribe `work:add`; la identidad sigue siendo el `id` de
 * dentro, así que sólo vale si lo declara. Un id legado, o una unit que ya no
 * está en su fichero canónico (renombrada o movida), se busca entre todas.
 *
 * Buscar una unit leía y parseaba todas: quien resolvía varias (la auditoría de
 * cada bloque en `next`, los claims) multiplicaba por el tamaño del proyecto, y
 * con 200 units `next` tardaba unos 30 s.
 */
export async function unitLocation(root, id, { archived = false } = {}) {
  const at = typeof id === "string" ? id.lastIndexOf("/") : -1;
  const initiativeId = at > 0 ? id.slice(0, at) : null;
  if (initiativeId && INITIATIVE_ID.test(initiativeId)) {
    const file = unitFileName(id);
    const live = await locationAt(root, initiativeId, join(initiativeDirectory(root, initiativeId), "units"), file, id);
    if (live) return live;
    const done = archived ? await locationAt(root, initiativeId, join(harnessPaths(root).work, "history", initiativeId, "units"), file, id, { archived }) : null;
    if (done) return done;
  }
  return (await unitLocations(root)).get(id) ?? (archived ? (await archivedUnitLocations(root)).get(id) : undefined) ?? null;
}

/** Units terminales archivadas: siguen siendo identidad canónica consultable. */
export async function archivedUnitLocations(root) {
  const history = join(harnessPaths(root).work, "history");
  if (!(await exists(history))) return new Map();
  const locations = new Map();
  for (const initiative of await readdir(history, { withFileTypes: true })) {
    if (!initiative.isDirectory()) continue;
    const units = join(history, initiative.name, "units");
    if (!(await exists(units))) continue;
    for (const file of (await readdir(units)).filter((entry) => entry.endsWith(".json")).sort()) {
      const path = join(units, file);
      let item;
      try { item = JSON.parse(await readFile(path, "utf8")); } catch { continue; }
      if (typeof item?.id !== "string" || !isClosed(item.status)) continue;
      if (locations.has(item.id)) throw new Error(`Dos archivos históricos declaran la misma unit: ${item.id}`);
      locations.set(item.id, { initiative_id: initiative.name, file, path, item,
        relative_path: relative(harnessPaths(root).work, path).replaceAll("\\", "/"), archived: true });
    }
  }
  return locations;
}

export async function ensureInitiative(root, initiativeId) {
  const directory = join(initiativeDirectory(root, assertInitiativeId(initiativeId)), "units");
  await mkdir(directory, { recursive: true });
  return directory;
}
