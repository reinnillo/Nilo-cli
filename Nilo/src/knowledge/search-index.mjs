import { readdir, rm, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { harnessPaths } from "#core/paths";

/**
 * Índice de búsqueda derivado de una colección del catálogo (MEM1, 1.4.0).
 *
 * Es un índice invertido con puntuación BM25: cada término apunta a las
 * entradas que lo dicen, con su peso. Vive en `.Nilo/runtime/<colección>/search/`
 * repartido en ficheros por término (`t-NNNN.json`) y por entrada (`d-NNNN.json`),
 * así una consulta sólo lee los ficheros de sus términos y de sus resultados, y
 * una escritura sólo los de la entrada que cambia. El número de ficheros crece
 * con la colección (`shardsFor`), y cuando se queda corto o largo se rehace.
 *
 * No es la fuente: lo actualiza el catálogo cuando ve un cambio, y lo que no
 * cuadre con él (falta, otra versión) se rehace desde los ficheros.
 */

const INDEX_VERSION = 1;
const K1 = 1.2;
const B = 0.75;
/** Cuántos términos de una entrada, en su orden, buscan sus vecinas: lo que dice su nombre y su descripción y el principio del cuerpo. */
const SIMILAR_TERMS = 64;
/** Un término que dice más de esta parte de la colección no distingue vecinas y es el más caro de puntuar. */
const SIMILAR_MAX_SHARE = 0.2;
/** En una colección pequeña ningún término es caro: sólo se salta uno que dicen más de estas entradas. */
const SIMILAR_MIN_SKIPPED = 50;
/**
 * En una colección pequeña, un término que dicen dos de dos entradas no es
 * común: la rareza del parecido se calcula como si hubiera al menos estas.
 */
const SIMILAR_MIN_DOCUMENTS = 100;
/** Cuántos ficheros del índice guarda en memoria una caché de lectura: los más antiguos salen primero. */
const CACHE_SHARDS = 1024;

const STOPWORDS = new Set(("a al algo como con de del el en es esa ese eso esta este esto la las lo los mas o para pero por que se sin "
  + "su sus un una uno y ya and are as at be by for from in is it of on or that the this to with").split(" "));

/** Términos de un texto: sin mayúsculas ni acentos, letras y cifras de dos o más caracteres, sin palabras vacías. */
export function searchTerms(text) {
  return (String(text ?? "").toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").match(/[\p{L}\p{N}]{2,}/gu) ?? [])
    .filter((term) => !STOPWORDS.has(term));
}

/** Cuántos ficheros por lado: unas doce entradas por fichero, entre 16 y 4096. */
export function shardsFor(documents) {
  return Math.min(4096, Math.max(16, 2 ** Math.ceil(Math.log2(Math.max(1, documents) / 12))));
}

const shardOf = (key, shards) => createHash("sha1").update(key).digest().readUInt32BE(0) % shards;
const shardName = (prefix, shard) => `${prefix}-${String(shard).padStart(4, "0")}.json`;

/**
 * `fields(document)` da, por campo, su texto y su peso: `{ name: [texto, peso], … }`;
 * `display(document)` lo que un resultado enseña; `facets(document)` el tema y el
 * tipo con que se filtra y se cuenta.
 */
export function searchIndex({ collection, fields, display, facets }) {
  const directory = (root) => join(harnessPaths(root).runtime, collection, "search");
  const metaPath = (root) => join(directory(root), "meta.json");

  async function readOptional(path) {
    try { return await readJson(path); }
    catch (error) { if (error.code === "ENOENT" || error instanceof SyntaxError) return null; throw error; }
  }

  async function meta(root) {
    const value = await readOptional(metaPath(root));
    // Un índice a medio construir no es un índice: si el proceso muere, la siguiente lectura lo rehace.
    return value?.version === INDEX_VERSION && value.collection === collection && !value.building ? value : null;
  }

  /** Lo que el índice guarda de una entrada: sus términos con su peso, su longitud ponderada, lo que enseña y sus facetas. */
  function analyse(document) {
    const weights = new Map();
    let length = 0;
    for (const [text, weight] of Object.values(fields(document))) {
      for (const term of searchTerms(text)) {
        weights.set(term, (weights.get(term) ?? 0) + weight);
        length += weight;
      }
    }
    return { terms: weights, length, display: display(document), ...facets(document) };
  }

  /**
   * Carga perezosa de ficheros de un lado, con lo modificado para guardarlo al
   * final. Una lectura puede compartir `cache` (de `readCache`) entre consultas.
   */
  function shardSet(root, prefix, shards, cache = null) {
    const loaded = new Map();
    const dirty = new Set();
    return {
      async get(key) {
        const shard = shardOf(key, shards);
        if (!loaded.has(shard)) {
          const name = shardName(prefix, shard);
          let data = cache?.shards.get(name);
          if (!data) {
            data = (await readOptional(join(directory(root), name))) ?? {};
            if (cache) {
              if (cache.shards.size >= CACHE_SHARDS) cache.shards.delete(cache.shards.keys().next().value);
              cache.shards.set(name, data);
            }
          }
          loaded.set(shard, data);
        }
        return { shard, data: loaded.get(shard) };
      },
      touch(shard) { dirty.add(shard); },
      async save() {
        for (const shard of dirty) {
          const data = loaded.get(shard);
          const path = join(directory(root), shardName(prefix, shard));
          if (Object.keys(data).length) await writeJsonAtomic(path, data); else await rm(path, { force: true });
        }
      },
    };
  }

  async function directoryStamp(source) {
    try { return (await stat(source)).mtimeMs; } catch (error) { if (error.code === "ENOENT") return null; throw error; }
  }

  /**
   * Aplica un cambio: `updated` son documentos completos (con su cuerpo) que
   * entran o se reescriben, `removed` los ficheros que salen. `stamp` es la fecha
   * del directorio de la colección tras el cambio. Requiere el lock de la colección.
   */
  async function apply(root, { updated = [], removed = [] }, { stamp = null, building = false } = {}) {
    let current = building ? await readOptional(metaPath(root)) : await meta(root);
    if (!current) return false;
    const docs = shardSet(root, "d", current.shards);
    const postings = shardSet(root, "t", current.shards);
    let { documents, total_length: totalLength } = current;
    const replace = async (file, next) => {
      const { shard, data } = await docs.get(file);
      const previous = data[file];
      if (previous) {
        for (const term of previous.terms) {
          const slot = await postings.get(term);
          delete slot.data[term]?.[file];
          if (slot.data[term] && !Object.keys(slot.data[term]).length) delete slot.data[term];
          postings.touch(slot.shard);
        }
        documents -= 1; totalLength -= previous.length;
        delete data[file];
      }
      if (next) {
        for (const [term, weight] of next.terms) {
          const slot = await postings.get(term);
          (slot.data[term] ??= {})[file] = [weight, next.length, next.topic ?? null, next.type ?? null];
          postings.touch(slot.shard);
        }
        data[file] = { terms: [...next.terms.keys()], length: next.length, topic: next.topic ?? null, type: next.type ?? null, display: next.display };
        documents += 1; totalLength += next.length;
      }
      docs.touch(shard);
    };
    for (const file of removed) await replace(file, null);
    for (const document of updated) await replace(document.file, analyse(document));
    await postings.save();
    await docs.save();
    const { building: _building, ...finished } = current;
    current = { ...finished, documents, total_length: totalLength, stamp };
    await writeJsonAtomic(metaPath(root), current);
    return true;
  }

  /** Rehace el índice entero desde los documentos (con su cuerpo). Requiere el lock de la colección. */
  async function rebuild(root, documents, { stamp = null } = {}) {
    await rm(directory(root), { recursive: true, force: true });
    const shards = shardsFor(documents.length);
    await writeJsonAtomic(metaPath(root), { version: INDEX_VERSION, collection, shards, documents: 0, total_length: 0, stamp: null, building: true });
    await apply(root, { updated: documents }, { stamp, building: true });
  }

  /** Si el índice existe con esta versión y su tamaño de reparto sigue valiendo para `documents` entradas. */
  async function usable(root, documents) {
    const current = await meta(root);
    if (!current) return null;
    const target = shardsFor(documents);
    if (target >= current.shards * 4 || target * 4 <= current.shards) return null;
    return current;
  }

  /**
   * Puntuación BM25 de cada entrada que dice alguno de `terms`, con cuántos
   * coinciden; `type` filtra y `maxShare` salta los términos que dice más de esa
   * parte de la colección (y de `SIMILAR_MIN_SKIPPED` entradas). `minDocuments`
   * calcula la rareza de cada término como si la colección tuviera al menos esas.
   */
  async function score(root, current, terms, { type = null, cache = null, maxShare = 1, minDocuments = 0, frequency = null } = {}) {
    const postings = shardSet(root, "t", current.shards, cache);
    const average = current.documents ? current.total_length / current.documents : 1;
    const scores = new Map();
    for (const term of terms) {
      const { data } = await postings.get(term);
      const list = data[term];
      if (frequency) frequency[term] = list ? Object.keys(list).length : 0;
      if (!list) continue;
      if (maxShare < 1 && Object.keys(list).length > Math.max(SIMILAR_MIN_SKIPPED, current.documents * maxShare)) continue;
      const matches = Object.entries(list);
      const idf = Math.log(1 + (Math.max(current.documents, minDocuments) - matches.length + 0.5) / (matches.length + 0.5));
      for (const [file, [weight, length, docTopic, docType]] of matches) {
        if (type && docType !== type) continue;
        const value = idf * (weight * (K1 + 1)) / (weight + K1 * (1 - B + B * length / average));
        const entry = scores.get(file) ?? { file, score: 0, matched: 0, topic: docTopic, type: docType };
        entry.score += value; entry.matched += 1;
        scores.set(file, entry);
      }
    }
    return scores;
  }

  async function required(root) {
    const current = await meta(root);
    if (!current) throw Object.assign(new Error(`SEARCH-INDEX-MISSING: falta el índice de ${collection}`), { code: "SEARCH-INDEX-MISSING" });
    return current;
  }

  async function shown(root, current, ranked, cache = null) {
    const docs = shardSet(root, "d", current.shards, cache);
    const results = [];
    for (const entry of ranked) {
      const { data } = await docs.get(entry.file);
      if (data[entry.file]) results.push({ entry, display: data[entry.file].display });
    }
    return results;
  }

  /**
   * Las entradas que mejor responden a `query`, de mayor a menor puntuación,
   * con `filter` (`{ topic, type }`) y, de todas las que coinciden sin filtrar
   * por tema, cuántas hay de cada tema; y en cuántas entradas sale cada término
   * de la consulta (`frequency`, de `documents`).
   */
  async function search(root, query, { topic = null, type = null, max = 10 } = {}) {
    const current = await required(root);
    const terms = [...new Set(searchTerms(query))];
    const frequency = {};
    const all = [...(await score(root, current, terms, { type, frequency })).values()];
    const topics = {};
    for (const entry of all) topics[entry.topic ?? "general"] = (topics[entry.topic ?? "general"] ?? 0) + 1;
    const ranked = all.filter((entry) => !topic || entry.topic === topic)
      .sort((left, right) => right.matched - left.matched || right.score - left.score || (left.file < right.file ? -1 : 1));
    const results = (await shown(root, current, ranked.slice(0, max)))
      .map(({ entry, display }) => ({ file: entry.file, score: Number(entry.score.toFixed(4)), ...display }));
    return { terms, total: ranked.length, topics, results, documents: current.documents, frequency };
  }

  /**
   * Las vecinas de una entrada ya indexada (MEM4, 1.4.0): las que más se le
   * parecen, con `similarity` entre 0 y 1, que es su puntuación con los términos
   * de la entrada (los primeros `SIMILAR_TERMS`: nombre, descripción, tema,
   * rutas y el principio del cuerpo, sin los que dice más de
   * `SIMILAR_MAX_SHARE` de la colección) dividida por la de la propia entrada.
   * Un parecido no demuestra que digan lo mismo.
   */
  async function similar(root, file, { max = 5, min = 0, cache = null } = {}) {
    const current = cache?.meta ?? await required(root);
    if (cache) cache.meta = current;
    const { data } = await shardSet(root, "d", current.shards, cache).get(file);
    if (!data[file]) return [];
    const scores = await score(root, current, data[file].terms.slice(0, SIMILAR_TERMS), { cache, maxShare: SIMILAR_MAX_SHARE, minDocuments: SIMILAR_MIN_DOCUMENTS });
    const own = scores.get(file)?.score ?? 0;
    if (!own) return [];
    const ranked = [...scores.values()].filter((entry) => entry.file !== file)
      .map((entry) => ({ file: entry.file, similarity: Math.min(1, entry.score / own) }))
      .filter((entry) => entry.similarity >= min)
      .sort((left, right) => right.similarity - left.similarity || (left.file < right.file ? -1 : 1));
    return (await shown(root, current, ranked.slice(0, max), cache))
      .map(({ entry, display }) => ({ file: entry.file, similarity: Number(entry.similarity.toFixed(3)), ...display }));
  }

  /** Una caché de ficheros para varias consultas seguidas sin escrituras entre ellas (las vecinas de una revisión). */
  function readCache() { return { meta: null, shards: new Map() }; }

  /** Las facetas de todas las entradas, sin leer ningún fichero de la colección: para el mapa de temas. */
  async function facetCounts(root) {
    const current = await meta(root);
    if (!current) return null;
    const counts = {};
    const names = await readdir(directory(root)).catch((error) => { if (error.code === "ENOENT") return []; throw error; });
    for (const name of names.filter((file) => /^d-\d{4}\.json$/.test(file))) {
      for (const document of Object.values((await readOptional(join(directory(root), name))) ?? {})) {
        const key = document.topic ?? "general";
        counts[key] = (counts[key] ?? 0) + 1;
      }
    }
    return counts;
  }

  return { collection, meta, usable, apply, rebuild, search, similar, readCache, facetCounts, directoryStamp };
}
