import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { readJson, sha256, writeTextAtomic } from "#core/json";
import { harnessPaths } from "#core/paths";

/**
 * Catálogo derivado de una colección de entradas (MEM0, 1.4.0).
 *
 * Una colección es un directorio con un fichero por entrada, un escritor que
 * pasa por su dueño y una forma de describir cada fichero sin su cuerpo. Leer
 * la lista de una colección ya no abre todos sus ficheros: el catálogo guarda,
 * por fichero, su tamaño, su fecha, su sha256 y lo que su dueño extrae de él,
 * en `.Nilo/runtime/<colección>/`, que se puede borrar y se rehace.
 *
 * Va repartido (AL1, 1.8.0): las entradas, en grupos de unas `CATALOG_CHECK_BATCH`
 * (`catalog/NNNN.json`), y `catalog.json` es la cabecera, con lo mínimo de cada
 * una (`brief`) y entero lo que su dueño destaca (`highlights`). Así escribir una
 * entrada lee y escribe la cabecera y su grupo, no la colección. Cada grupo lleva
 * un sello que la cabecera repite: si no coinciden, una escritura se cortó entre
 * los dos y las entradas de ese grupo se vuelven a leer de sus ficheros.
 *
 * Los ficheros siguen siendo la fuente de verdad. En cada lectura se lista el
 * directorio (lo añadido, borrado o renombrado fuera de Nilo se ve siempre) y se
 * comprueban tamaño y fecha de un grupo, que rota con el tiempo: en una colección
 * de uno solo se comprueban todos en cada lectura, y en una mayor una edición en
 * el sitio se ve en cuanto le toca. El escritor de la colección, además, refresca
 * lo que escribe.
 */

const CATALOG_VERSION = 2;
export const CATALOG_CHECK_BATCH = 256;

const missing = (error) => error.code === "ENOENT";
const byFile = (left, right) => (left.file < right.file ? -1 : left.file > right.file ? 1 : 0);
/** Las vistas derivadas van sin sangrar: nadie las lee a mano, y sangradas pesan un tercio más. */
const writeDerived = (path, value) => writeTextAtomic(path, `${JSON.stringify(value)}\n`);
/** Cuántos grupos para `count` entradas: potencias de dos, para que un fichero sólo cambie de grupo al rehacerlos. */
const groupsFor = (count) => 2 ** Math.max(0, Math.ceil(Math.log2(Math.max(1, count) / CATALOG_CHECK_BATCH)));

/**
 * `describe(text, file, root)` da lo que el catálogo guarda de una entrada (sin
 * el cuerpo); `accepts(file)` dice qué nombres del directorio son entradas;
 * `brief(record)`, lo que se sabe de cada una sin abrir su grupo, y
 * `highlights(briefs)`, los ficheros cuyo registro entero va en la cabecera.
 * `onChange(root, delta)` recibe, en la misma escritura y bajo el mismo lock, lo
 * que entró o cambió (`updated`, con el texto ya leído) y lo que salió
 * (`removed`); `onRebuild(root, documents)` todo, cuando el catálogo se rehace.
 */
export function entryCatalog({ collection, directory, accepts, describe, brief = () => null, highlights = () => [], onChange = async () => {}, onRebuild = async () => {} }) {
  const catalogPath = (root) => join(harnessPaths(root).runtime, collection, "catalog.json");
  const groupsDirectory = (root) => join(harnessPaths(root).runtime, collection, "catalog");
  const groupPath = (root, group) => join(groupsDirectory(root), `${String(group).padStart(4, "0")}.json`);

  async function derived(path) {
    // Una vista derivada ilegible está rota: se rehace desde los ficheros.
    try { return await readJson(path); }
    catch (error) { if (missing(error) || error instanceof SyntaxError) return null; throw error; }
  }

  async function storedHeader(root) {
    const value = await derived(catalogPath(root));
    return value?.version === CATALOG_VERSION && value.collection === collection && Array.isArray(value.files) && Array.isArray(value.seals) ? value : null;
  }

  /** El fichero leído: su registro y su texto. `null` si ya no está. */
  async function describeFile(root, file) {
    const path = join(directory(root), file);
    let info; let bytes;
    try {
      info = await stat(path);
      if (!info.isFile()) return null;
      bytes = await readFile(path);
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
    const text = bytes.toString("utf8");
    return { record: { file, size: info.size, mtime_ms: info.mtimeMs, sha256: sha256(bytes), ...describe(text, file, root) }, text };
  }

  async function listFiles(root) {
    const names = await readdir(directory(root)).catch((error) => { if (missing(error)) return []; throw error; });
    return names.filter(accepts).sort();
  }

  /**
   * La colección abierta: `briefs` (fichero → lo mínimo), los grupos que hagan
   * falta y lo que cambió (`delta`) frente a lo guardado. `header: null` es una
   * colección sin catálogo: todos sus ficheros son nuevos.
   */
  function collectionView(root, header, count = 0) {
    const groups = header?.seals.length ?? groupsFor(count);
    const seals = header ? [...header.seals] : Array(groups).fill(null);
    const briefs = new Map(header?.files ?? []);
    let highlighted = new Map(header?.highlights ?? []);
    const loaded = new Map();
    const dirty = new Set();
    const delta = { updated: [], removed: [] };
    const groupOf = (file) => (groups === 1 ? 0 : createHash("sha1").update(file).digest().readUInt32BE(0) % groups);
    const view = { briefs, delta, changed: !header };

    async function load(group) {
      if (seals[group] === null) return new Map();
      const value = await derived(groupPath(root, group));
      if (value?.seal === seals[group] && Array.isArray(value.entries)) return new Map(value.entries.map((record) => [record.file, record]));
      // Sin su grupo, las entradas que la cabecera le conoce se leen otra vez.
      const entries = new Map();
      for (const file of [...briefs.keys()].filter((name) => groupOf(name) === group)) {
        const current = await describeFile(root, file);
        if (!current) { forget(file); continue; }
        entries.set(file, current.record);
        briefs.set(file, brief(current.record));
        highlighted.delete(file);
        delta.updated.push(current);
      }
      dirty.add(group); view.changed = true;
      return entries;
    }
    const entriesOf = (group) => {
      if (!loaded.has(group)) loaded.set(group, load(group));
      return loaded.get(group);
    };
    const forget = (file) => { briefs.delete(file); highlighted.delete(file); delta.removed.push(file); view.changed = true; };

    /** El registro de una entrada, o `null` si no está. */
    view.record = async (file) => (briefs.has(file) ? (await entriesOf(groupOf(file))).get(file) ?? null : null);
    /** Todas las entradas, por fichero. */
    view.all = async () => {
      const every = await Promise.all(seals.map((_, group) => entriesOf(group)));
      return every.flatMap((entries) => [...entries.values()]).sort(byFile);
    };
    /** Los registros enteros que la colección destaca, por fichero. */
    view.highlighted = async () => {
      const wanted = new Map();
      for (const file of highlights(briefs)) wanted.set(file, highlighted.get(file) ?? await view.record(file));
      return wanted;
    };
    /** Vuelve a leer `file`: entra, cambia o sale. Con el mismo contenido, sólo se pone al día su fecha. */
    view.refresh = async (file, { always = false } = {}) => {
      const group = groupOf(file);
      const entries = await entriesOf(group);
      const before = entries.get(file);
      const current = await describeFile(root, file);
      dirty.add(group); view.changed = true;
      if (!current) { entries.delete(file); if (before || briefs.has(file) || always) forget(file); return; }
      highlighted.delete(file);
      if (before && !always && current.record.sha256 === before.sha256) {
        entries.set(file, { ...before, size: current.record.size, mtime_ms: current.record.mtime_ms });
        return;
      }
      entries.set(file, current.record);
      briefs.set(file, brief(current.record));
      delta.updated.push(current);
    };
    /** Comprueba tamaño y fecha de las entradas de un grupo, de una vez: de una en una, sus `stat` son la mitad de una lectura. */
    view.check = async (group, except) => {
      const entries = await entriesOf(group);
      const moved = await Promise.all([...entries.values()].filter((record) => !except.has(record.file)).map(async (record) => {
        const info = await stat(join(directory(root), record.file)).catch((error) => { if (!missing(error)) throw error; return null; });
        return info?.isFile() && info.size === record.size && info.mtimeMs === record.mtime_ms ? null : record.file;
      }));
      for (const file of moved.filter(Boolean)) await view.refresh(file);
    };
    /** Guarda los grupos tocados y la cabecera, pasa a `onChange` lo que cambió y devuelve la colección al día. Requiere su lock. */
    view.save = async () => {
      if (!view.changed) return view;
      // Un reparto que se quedó corto o largo se rehace entero, desde los registros que ya se conocen.
      if (groupsFor(briefs.size) > groups || groupsFor(briefs.size) * 4 <= groups) return saveAll(root, await view.all(), delta);
      for (const group of dirty) {
        const entries = [...(await entriesOf(group)).values()].sort(byFile);
        seals[group] = entries.length ? randomUUID() : null;
        if (entries.length) await writeDerived(groupPath(root, group), { seal: seals[group], entries }); else await rm(groupPath(root, group), { force: true });
      }
      highlighted = await view.highlighted();
      await writeHeader(root, { seals, briefs, highlighted });
      await notify(root, delta);
      dirty.clear(); delta.updated.length = 0; delta.removed.length = 0; view.changed = false;
      return view;
    };
    return Object.assign(view, { groups });
  }

  const writeHeader = (root, { seals, briefs, highlighted }) => writeDerived(catalogPath(root), { version: CATALOG_VERSION, collection, seals, files: [...briefs], highlights: [...highlighted] });
  const notify = async (root, delta) => { if (delta.updated.length || delta.removed.length) await onChange(root, delta); };

  /** Reparte y guarda `records` desde cero, y devuelve la colección abierta. Requiere el lock. */
  async function saveAll(root, records, delta) {
    await rm(groupsDirectory(root), { recursive: true, force: true });
    const groups = groupsFor(records.length);
    const buckets = Array.from({ length: groups }, () => []);
    for (const record of records) buckets[groups === 1 ? 0 : createHash("sha1").update(record.file).digest().readUInt32BE(0) % groups].push(record);
    const seals = [];
    for (const [group, entries] of buckets.entries()) {
      seals.push(entries.length ? randomUUID() : null);
      if (entries.length) await writeDerived(groupPath(root, group), { seal: seals[group], entries });
    }
    const briefs = new Map(records.map((record) => [record.file, brief(record)]));
    const known = new Map(records.map((record) => [record.file, record]));
    const highlighted = new Map([...highlights(briefs)].map((file) => [file, known.get(file)]));
    await writeHeader(root, { seals, briefs, highlighted });
    await notify(root, delta);
    return collectionView(root, { seals, files: [...briefs], highlights: [...highlighted] });
  }

  /**
   * La colección conciliada con el directorio: lo nuevo se lee, lo que falta sale,
   * y del grupo que toca se comprueban tamaño y fecha. Con `persist`, quien llama
   * tiene el lock de la colección y lo conciliado se guarda; sin él no se escribe
   * nada: así leen quienes prometen no escribir (la decisión de `next`, la vista).
   */
  async function open(root, { persist = false, now = Date.now(), except = new Set() } = {}) {
    const header = await storedHeader(root);
    // Sin catálogo (perdido, roto o de otra versión) todo es nuevo: se rehace de una vez, no entrada a entrada.
    if (!header && persist) return rebuild(root);
    const files = await listFiles(root);
    const view = collectionView(root, header, files.length);
    const present = new Set(files);
    if (header) await view.check(Math.floor(now / 1000) % view.groups, except);
    for (const file of [...view.briefs.keys()]) if (!present.has(file) && !except.has(file)) await view.refresh(file);
    for (const file of files) if (!view.briefs.has(file) && !except.has(file)) await view.refresh(file);
    return persist ? view.save() : view;
  }

  /** Las entradas de la colección, por fichero. `persist`: ver `open`. */
  async function read(root, options) {
    const view = await open(root, options);
    const records = await view.all();
    // Un grupo ilegible sólo se ve al cargarlo: lo que se rehízo se guarda también.
    if (options?.persist) await view.save();
    return records;
  }

  /**
   * Lo que escribió o borró el escritor de la colección, al día en el catálogo.
   * Requiere el lock. `view` es la colección que ya se concilió en esta misma
   * operación (AL1, 1.8.0): con ella no se vuelve a comprobar. Devuelve la que queda.
   */
  async function refresh(root, files, { view = null } = {}) {
    const written = new Set(files);
    if (!view && !(await storedHeader(root))) return rebuild(root);
    const current = view ?? await open(root, { except: written });
    for (const file of written) await current.refresh(file, { always: true });
    return current.save();
  }

  /** Rehace el catálogo desde los ficheros, sin fiarse del guardado. Requiere el lock. */
  async function rebuild(root) {
    const documents = [];
    for (const file of await listFiles(root)) {
      const current = await describeFile(root, file);
      if (current) documents.push(current);
    }
    const view = await saveAll(root, documents.map((document) => document.record), { updated: [], removed: [] });
    await onRebuild(root, documents);
    return view;
  }

  return { collection, path: catalogPath, open, read, refresh, rebuild };
}
