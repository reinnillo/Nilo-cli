import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { readJson, sha256, writeJsonAtomic } from "#core/json";
import { harnessPaths } from "#core/paths";

/**
 * Catálogo derivado de una colección de entradas (MEM0, 1.4.0).
 *
 * Una colección es un directorio con un fichero por entrada, un escritor que
 * pasa por su dueño y una forma de describir cada fichero sin su cuerpo. Leer
 * la lista de una colección ya no abre todos sus ficheros: el catálogo guarda,
 * por fichero, su tamaño, su fecha, su sha256 y lo que su dueño extrae de él,
 * en `.Nilo/runtime/<colección>/catalog.json`, que se puede borrar y se rehace.
 *
 * Los ficheros siguen siendo la fuente de verdad. En cada lectura se lista el
 * directorio (lo añadido, borrado o renombrado fuera de Nilo se ve siempre) y se
 * comprueban tamaño y fecha de una tanda de `CATALOG_CHECK_BATCH` ficheros, que
 * rota con el tiempo: en una colección de hasta ese tamaño se comprueban todos
 * en cada lectura, y en una mayor una edición en el sitio se ve en cuanto le
 * toca su tanda. El escritor de la colección, además, refresca lo que escribe.
 */

const CATALOG_VERSION = 1;
export const CATALOG_CHECK_BATCH = 256;

const missing = (error) => error.code === "ENOENT";

/**
 * `describe(text, file)` da lo que el catálogo guarda de una entrada (sin el
 * cuerpo); `accepts(file)` dice qué nombres del directorio son entradas.
 */
export function entryCatalog({ collection, directory, accepts, describe }) {
  const catalogPath = (root) => join(harnessPaths(root).runtime, collection, "catalog.json");

  async function stored(root) {
    try {
      const value = await readJson(catalogPath(root));
      return value?.version === CATALOG_VERSION && value.collection === collection && Array.isArray(value.entries) ? value : null;
    } catch (error) {
      // Un catálogo ilegible es una vista derivada rota: se rehace desde los ficheros.
      if (missing(error) || error instanceof SyntaxError) return null;
      throw error;
    }
  }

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
    return { file, size: info.size, mtime_ms: info.mtimeMs, sha256: sha256(bytes), ...describe(bytes.toString("utf8"), file) };
  }

  async function listFiles(root) {
    const names = await readdir(directory(root)).catch((error) => { if (missing(error)) return []; throw error; });
    return names.filter(accepts).sort();
  }

  /** Comprueba un fichero conocido por tamaño y fecha, y lo vuelve a leer sólo si cambió. */
  async function verified(root, record) {
    let info;
    try { info = await stat(join(directory(root), record.file)); }
    catch (error) { if (missing(error)) return null; throw error; }
    if (info.isFile() && info.size === record.size && info.mtimeMs === record.mtime_ms) return record;
    const current = await describeFile(root, record.file);
    if (current && current.sha256 === record.sha256) return { ...record, size: current.size, mtime_ms: current.mtime_ms };
    return current;
  }

  /** Cada guardado sube la generación: quien guarda lo que leyó sin lock comprueba que nadie guardó entre medias. */
  async function save(root, records, generation = null) {
    const current = generation ?? (await stored(root))?.generation ?? 0;
    await writeJsonAtomic(catalogPath(root), { version: CATALOG_VERSION, collection, generation: current + 1, entries: records });
  }

  /**
   * Las entradas de la colección, por fichero. Con `persist`, quien llama tiene
   * el lock de la colección y lo reconciliado se guarda; sin él no se escribe nada.
   */
  async function reconcile(root, { now = Date.now(), except = new Set() } = {}) {
    const previous = await stored(root);
    const known = new Map((previous?.entries ?? []).map((record) => [record.file, record]));
    const files = await listFiles(root);
    let changed = !previous || files.length !== known.size;
    const existing = files.filter((file) => known.has(file));
    const window = new Set(existing.length <= CATALOG_CHECK_BATCH ? existing
      : Array.from({ length: CATALOG_CHECK_BATCH }, (_, index) => existing[(Math.floor(now / 1000) * CATALOG_CHECK_BATCH + index) % existing.length]));
    const records = [];
    for (const file of files) {
      if (except.has(file)) continue;
      const before = known.get(file);
      const record = !before ? await describeFile(root, file) : window.has(file) ? await verified(root, before) : before;
      if (record !== before) changed = true;
      if (record) records.push(record);
    }
    return { records, changed, generation: previous?.generation ?? 0 };
  }

  async function read(root, { persist = false, now, except } = {}) {
    const { records, changed, generation } = await reconcile(root, { now, except });
    if (changed && persist) await save(root, records, generation);
    return records;
  }

  /** Lo reconciliado sin guardarlo, con la generación de la que partió; para quien lee sin el lock. */
  const inspect = (root, options) => reconcile(root, options);

  /** Guarda lo que se leyó sin lock si nadie guardó desde entonces. Requiere el lock. */
  async function saveIf(root, records, generation) {
    if (((await stored(root))?.generation ?? 0) !== generation) return false;
    await save(root, records, generation);
    return true;
  }

  /** Lo que escribió o borró el escritor de la colección, al día en el catálogo. Requiere el lock. */
  async function refresh(root, files) {
    const written = new Set(files);
    const records = new Map((await read(root, { except: written })).map((record) => [record.file, record]));
    for (const file of written) {
      const current = await describeFile(root, file);
      if (current) records.set(file, current); else records.delete(file);
    }
    const sorted = [...records.values()].sort((left, right) => (left.file < right.file ? -1 : left.file > right.file ? 1 : 0));
    await save(root, sorted);
    return sorted;
  }

  /** Rehace el catálogo desde los ficheros, sin fiarse del guardado. Requiere el lock. */
  async function rebuild(root) {
    const records = [];
    for (const file of await listFiles(root)) {
      const record = await describeFile(root, file);
      if (record) records.push(record);
    }
    await save(root, records);
    return records;
  }

  return { collection, path: catalogPath, read, inspect, saveIf, refresh, rebuild };
}
