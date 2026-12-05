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
 * `describe(text, file, root)` da lo que el catálogo guarda de una entrada (sin
 * el cuerpo); `accepts(file)` dice qué nombres del directorio son entradas.
 * `onChange(root, delta, records)` recibe, en la misma escritura y bajo el mismo
 * lock, lo que entró o cambió (`updated`, con el texto ya leído) y lo que salió
 * (`removed`); `onRebuild(root, documents)` todo, cuando el catálogo se rehace.
 */
export function entryCatalog({ collection, directory, accepts, describe, onChange = async () => {}, onRebuild = async () => {} }) {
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

  const byFile = (left, right) => (left.file < right.file ? -1 : left.file > right.file ? 1 : 0);

  /** Cada guardado sube la generación: quien guarda lo que leyó sin lock comprueba que nadie guardó entre medias. */
  async function save(root, records, generation, delta) {
    const current = generation ?? (await stored(root))?.generation ?? 0;
    await writeJsonAtomic(catalogPath(root), { version: CATALOG_VERSION, collection, generation: current + 1, entries: records });
    if (delta.updated.length || delta.removed.length) await onChange(root, delta, records);
  }

  /**
   * Las entradas de la colección conciliadas con el directorio, sin guardar: lo
   * nuevo se lee, lo que falta sale, y de la tanda que toca se comprueban tamaño
   * y fecha. `delta` es lo que cambió respecto del catálogo guardado.
   */
  async function reconcile(root, { now = Date.now(), except = new Set() } = {}) {
    const previous = await stored(root);
    const known = new Map((previous?.entries ?? []).map((record) => [record.file, record]));
    const files = await listFiles(root);
    const present = new Set(files);
    const delta = { updated: [], removed: [...known.keys()].filter((file) => !present.has(file) && !except.has(file)) };
    let changed = !previous || delta.removed.length > 0;
    const existing = files.filter((file) => known.has(file));
    const window = new Set(existing.length <= CATALOG_CHECK_BATCH ? existing
      : Array.from({ length: CATALOG_CHECK_BATCH }, (_, index) => existing[(Math.floor(now / 1000) * CATALOG_CHECK_BATCH + index) % existing.length]));
    const records = [];
    for (const file of files) {
      if (except.has(file)) continue;
      const before = known.get(file);
      let record = before;
      if (!before || window.has(file)) {
        let info = null;
        if (before) {
          try { info = await stat(join(directory(root), file)); } catch (error) { if (!missing(error)) throw error; }
        }
        if (!before || !info || !info.isFile() || info.size !== before.size || info.mtimeMs !== before.mtime_ms) {
          const current = await describeFile(root, file);
          if (!current) { if (before) delta.removed.push(file); record = null; }
          else if (before && current.record.sha256 === before.sha256) record = { ...before, size: current.record.size, mtime_ms: current.record.mtime_ms };
          else { record = current.record; delta.updated.push(current); }
          changed = true;
        }
      }
      if (record) records.push(record);
    }
    return { records, changed, generation: previous?.generation ?? 0, delta };
  }

  /**
   * Las entradas de la colección, por fichero. Con `persist`, quien llama tiene
   * el lock de la colección y lo conciliado se guarda; sin él no se escribe nada.
   */
  async function read(root, { persist = false, now } = {}) {
    const { records, changed, generation, delta } = await reconcile(root, { now });
    if (changed && persist) await save(root, records, generation, delta);
    return records;
  }

  /** Lo conciliado sin guardarlo, con la generación de la que partió; para quien lee sin el lock. */
  const inspect = (root, options) => reconcile(root, options);

  /** Guarda lo que se leyó sin lock si nadie guardó desde entonces. Requiere el lock. */
  async function saveIf(root, { records, generation, delta }) {
    if (((await stored(root))?.generation ?? 0) !== generation) return false;
    await save(root, records, generation, delta);
    return true;
  }

  /** Lo que escribió o borró el escritor de la colección, al día en el catálogo. Requiere el lock. */
  async function refresh(root, files) {
    const written = new Set(files);
    const { records, delta } = await reconcile(root, { except: written });
    const byName = new Map(records.map((record) => [record.file, record]));
    for (const file of written) {
      const current = await describeFile(root, file);
      if (current) { byName.set(file, current.record); delta.updated.push(current); }
      else { byName.delete(file); delta.removed.push(file); }
    }
    const sorted = [...byName.values()].sort(byFile);
    await save(root, sorted, null, delta);
    return sorted;
  }

  /** Rehace el catálogo desde los ficheros, sin fiarse del guardado. Requiere el lock. */
  async function rebuild(root) {
    const documents = [];
    for (const file of await listFiles(root)) {
      const current = await describeFile(root, file);
      if (current) documents.push(current);
    }
    const records = documents.map((document) => document.record);
    await save(root, records, null, { updated: [], removed: [] });
    await onRebuild(root, documents);
    return records;
  }

  return { collection, path: catalogPath, read, inspect, saveIf, refresh, rebuild };
}
