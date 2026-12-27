import { rm, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { readJson, writeTextAtomic } from "#core/json";
import { harnessPaths } from "#core/paths";
import { t } from "#core/texts";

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
 * Cada entrada tiene un número, y la tabla `docs.json` da, por número, su
 * fichero, su longitud y sus facetas: así la lista de un término es sólo
 * `[número, peso, …]`, y la de uno que dicen miles de entradas se lee en poco
 * (NT1, 1.4.0: con 20.000 notas, repetir el nombre y las facetas en cada lista
 * era la mitad de una búsqueda).
 *
 * No es la fuente: lo actualiza el catálogo cuando ve un cambio, y lo que no
 * cuadre con él (falta, otra versión) se rehace desde los ficheros.
 */

const INDEX_VERSION = 2;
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

const STOPWORDS = new Set(("a al algo como con de del el en es esa ese eso esta este esto la las lo los mas o para pero por que se sin " +
  "su sus un una uno y ya and are as at be by for from in is it of on or that the this to with").split(" "));

/** Términos de un texto: sin mayúsculas ni acentos, letras y cifras de dos o más caracteres, sin palabras vacías. */
export function searchTerms(text) {
  return (String(text ?? "").toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").match(/[\p{L}\p{N}]{2,}/gu) ?? [])
    .filter((term) => !STOPWORDS.has(term));
}

/** Un término distingue si su rareza (con al menos 100 entradas, como el parecido) pasa de esto: unas 4 de cada 100. */
const DISTINGUISHING_IDF = 3;

/**
 * Los términos de una búsqueda (`search`) que distinguen, y cuántos tiene que
 * decir el título de un resultado para contar como relacionado: dos si la
 * consulta tiene más de tres, uno si no (MEM3; las notas lo usan en NT2). Un
 * término que dice media colección encuentra mucho y no relaciona nada.
 */
export function distinguishingTerms(found) {
  const rare = found.terms.filter((term) => (found.frequency[term] ?? 0) > 0
    && Math.log(1 + (Math.max(found.documents, SIMILAR_MIN_DOCUMENTS) - found.frequency[term] + 0.5) / (found.frequency[term] + 0.5)) >= DISTINGUISHING_IDF);
  return { rare, need: rare.length > 3 ? 2 : 1 };
}

/** Los términos que distinguen que dice `text`, si son los que hacen falta; si no, `null`. */
export function saysDistinguishing(text, { rare, need }) {
  const said = new Set(searchTerms(text));
  const hits = rare.filter((term) => said.has(term));
  return hits.length >= need ? hits : null;
}

/** Cuántos ficheros por lado: unas doce entradas por fichero, entre 16 y 4096. */
export function shardsFor(documents) {
  return Math.min(4096, Math.max(16, 2 ** Math.ceil(Math.log2(Math.max(1, documents) / 12))));
}

/** Lo raro que es un término que dicen `count` de `documents` entradas, y lo que suma a una de esta longitud que lo dice con ese peso. */
const rarity = (documents, count) => Math.log(1 + (documents - count + 0.5) / (count + 0.5));
const bm25 = (weight, length, average, idf) => idf * (weight * (K1 + 1)) / (weight + K1 * (1 - B + B * length / average));

const shardOf = (key, shards) => createHash("sha1").update(key).digest().readUInt32BE(0) % shards;
/** El índice va sin sangrar: nadie lo lee a mano, y sangrado pesa casi el doble. */
const writeDerived = (path, value) => writeTextAtomic(path, `${JSON.stringify(value)}\n`);
const shardName = (prefix, shard) => `${prefix}-${String(shard).padStart(4, "0")}.json`;

/**
 * `fields(document)` da, por campo, su texto y su peso: `{ name: [texto, peso], … }`;
 * `display(document)` lo que un resultado enseña; `facets(document)` el tema, el
 * tipo y, si la colección lo tiene, el estado (`state`) con que se filtra y se
 * cuenta: un filtro se aplica en el índice, antes de leer lo que se enseña.
 */
export function searchIndex({ collection, fields, display, facets }) {
  const directory = (root) => join(harnessPaths(root).runtime, collection, "search");
  const metaPath = (root) => join(directory(root), "meta.json");
  const tablePath = (root) => join(directory(root), "docs.json");
  /** La última tabla que escribió este proceso, con el tamaño y la fecha de su fichero. */
  let written = null;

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

  /** La tabla de entradas: por número, `[fichero, longitud, tema, tipo, estado]`, o `null` si el número está libre. */
  async function readTable(root, cache = null) {
    if (cache?.table) return cache.table;
    const path = tablePath(root);
    // Quien acaba de escribir una entrada busca sus vecinas con la misma tabla (AL1, 1.8.0): si nadie la cambió, no se relee.
    const info = await stat(path).catch((error) => { if (error.code === "ENOENT") return null; throw error; });
    const same = info && written?.path === path && written.size === info.size && written.mtimeMs === info.mtimeMs;
    const table = same ? written.table : (await readOptional(path)) ?? [];
    if (cache) cache.table = table;
    return table;
  }

  async function writeTable(root, table) {
    const path = tablePath(root);
    await writeDerived(path, table);
    const { size, mtimeMs } = await stat(path);
    written = { path, size, mtimeMs, table };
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
          if (Object.keys(data).length) await writeDerived(path, data); else await rm(path, { force: true });
        }
      },
    };
  }

  /**
   * Aplica un cambio: `updated` son documentos completos (con su cuerpo) que
   * entran o se reescriben, `removed` los ficheros que salen. Requiere el lock
   * de la colección.
   */
  async function apply(root, { updated = [], removed = [] }, { building = false } = {}) {
    let current = building ? await readOptional(metaPath(root)) : await meta(root);
    if (!current) return false;
    const docs = shardSet(root, "d", current.shards);
    const postings = shardSet(root, "t", current.shards);
    const table = await readTable(root);
    // Se va a cambiar en el sitio: hasta escribirla, no es la del disco.
    written = null;
    // Los números libres, del menor al mayor: una entrada nueva toma el primero.
    const free = [];
    for (let id = table.length - 1; id >= 0; id -= 1) if (!table[id]) free.push(id);
    let { documents, total_length: totalLength } = current;
    const replace = async (file, next) => {
      const { shard, data } = await docs.get(file);
      const previous = data[file];
      let id = null;
      if (previous) {
        id = previous.id;
        for (const term of previous.terms) {
          const slot = await postings.get(term);
          const list = slot.data[term];
          if (list) {
            for (let index = 0; index < list.length; index += 2) {
              if (list[index] === id) { list.splice(index, 2); break; }
            }
            if (!list.length) delete slot.data[term];
          }
          postings.touch(slot.shard);
        }
        documents -= 1; totalLength -= previous.length;
        table[id] = null;
        delete data[file];
      }
      if (next) {
        id ??= free.length ? free.pop() : table.length;
        for (const [term, weight] of next.terms) {
          const slot = await postings.get(term);
          (slot.data[term] ??= []).push(id, weight);
          postings.touch(slot.shard);
        }
        table[id] = [file, next.length, next.topic ?? null, next.type ?? null, next.state ?? null];
        data[file] = { id, terms: [...next.terms.keys()], length: next.length, display: next.display };
        documents += 1; totalLength += next.length;
      } else if (id !== null) free.push(id);
      docs.touch(shard);
    };
    for (const file of removed) await replace(file, null);
    for (const document of updated) await replace(document.file, analyse(document));
    await postings.save();
    await docs.save();
    while (table.length && !table.at(-1)) table.pop();
    await writeTable(root, table);
    const { building: _building, ...finished } = current;
    current = { ...finished, documents, total_length: totalLength };
    await writeDerived(metaPath(root), current);
    return true;
  }

  /** Rehace el índice entero desde los documentos (con su cuerpo). Requiere el lock de la colección. */
  async function rebuild(root, documents) {
    await rm(directory(root), { recursive: true, force: true });
    const shards = shardsFor(documents.length);
    await writeDerived(metaPath(root), { version: INDEX_VERSION, collection, shards, documents: 0, total_length: 0, building: true });
    await apply(root, { updated: documents }, { building: true });
  }

  /** Si el índice existe con esta versión y su tamaño de reparto sigue valiendo para `documents` entradas. */
  async function usable(root, documents) {
    const current = await meta(root);
    if (!current) return null;
    if (current.documents && !(await stat(tablePath(root)).then((info) => info.isFile(), () => false))) return null;
    const target = shardsFor(documents);
    if (target >= current.shards * 4 || target * 4 <= current.shards) return null;
    return current;
  }

  /**
   * Puntuación BM25 de cada entrada que dice alguno de `terms`, con cuántos
   * coinciden; `type`, `state` e `include(fichero)` filtran (salvo a `keep`) y `maxShare` salta los términos que dice más de esa
   * parte de la colección (y de `SIMILAR_MIN_SKIPPED` entradas). `minDocuments`
   * calcula la rareza de cada término como si la colección tuviera al menos esas.
   */
  async function score(root, current, terms, { type = null, state = null, include = null, keep = null, cache = null, maxShare = 1, minDocuments = 0, frequency = null } = {}) {
    const postings = shardSet(root, "t", current.shards, cache);
    const table = await readTable(root, cache);
    const average = current.documents ? current.total_length / current.documents : 1;
    const scores = new Map();
    for (const term of terms) {
      const { data } = await postings.get(term);
      const list = data[term];
      const count = list ? list.length / 2 : 0;
      if (frequency) frequency[term] = count;
      if (!list) continue;
      if (maxShare < 1 && count > Math.max(SIMILAR_MIN_SKIPPED, current.documents * maxShare)) continue;
      const idf = rarity(Math.max(current.documents, minDocuments), count);
      for (let index = 0; index < list.length; index += 2) {
        const document = table[list[index]];
        if (!document) continue;
        const [file, length, docTopic, docType, docState] = document;
        if (file !== keep && ((type && docType !== type) || (state && docState !== state) || (include && !include(file)))) continue;
        const value = bm25(list[index + 1], length, average, idf);
        const entry = scores.get(file) ?? { file, score: 0, matched: 0, topic: docTopic, type: docType };
        entry.score += value; entry.matched += 1;
        scores.set(file, entry);
      }
    }
    return scores;
  }

  /** La puntuación que tendría con sus propios términos un documento que no está en la colección. */
  function ownScore({ terms: weights, length }, terms, current, frequency) {
    const documents = current.documents + 1;
    const average = (current.total_length + length) / documents;
    return terms.filter((term) => frequency[term] <= Math.max(SIMILAR_MIN_SKIPPED, documents * SIMILAR_MAX_SHARE))
      .reduce((total, term) => total + bm25(weights.get(term), length, average, rarity(Math.max(documents, SIMILAR_MIN_DOCUMENTS), frequency[term] + 1)), 0);
  }

  async function required(root) {
    const current = await meta(root);
    if (!current) throw Object.assign(new Error(t`SEARCH-INDEX-MISSING: falta el índice de ${collection}`), { code: "SEARCH-INDEX-MISSING" });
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
   * filtradas por `topic`, `type`, `state` e `include(fichero)` y, de todas las que coinciden sin
   * filtrar por tema, cuántas hay de cada tema; y en cuántas entradas sale cada término
   * de la consulta (`frequency`, de `documents`).
   */
  async function search(root, query, { topic = null, type = null, state = null, include = null, max = 10 } = {}) {
    const current = await required(root);
    const terms = [...new Set(searchTerms(query))];
    const frequency = {};
    const all = [...(await score(root, current, terms, { type, state, include, frequency })).values()];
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
   * `SIMILAR_MAX_SHARE` de la colección) dividida por la de la propia entrada;
   * `state` deja sólo las vecinas en ese estado. Un parecido no demuestra que
   * digan lo mismo.
   *
   * Con `document` en vez de `file`, de una que aún no está en la colección (ME2, 1.8.2): su
   * propia puntuación es la que tendría si entrara, así que un término suyo que nadie dice la separa de todas.
   */
  async function similar(root, file, { max = 5, min = 0, state = null, cache = null, document = null } = {}) {
    const current = cache?.meta ?? await required(root);
    if (cache) cache.meta = current;
    const incoming = document ? analyse(document) : null;
    const { data } = incoming ? { data: {} } : await shardSet(root, "d", current.shards, cache).get(file);
    if (!incoming && !data[file]) return [];
    const terms = (incoming ? [...incoming.terms.keys()] : data[file].terms).slice(0, SIMILAR_TERMS);
    const frequency = {};
    const scores = await score(root, current, terms, { state, keep: file, cache, maxShare: SIMILAR_MAX_SHARE, minDocuments: SIMILAR_MIN_DOCUMENTS, frequency });
    const own = incoming ? ownScore(incoming, terms, current, frequency) : scores.get(file)?.score ?? 0;
    if (!own) return [];
    const ranked = [...scores.values()].filter((entry) => entry.file !== file)
      .map((entry) => ({ file: entry.file, similarity: Math.min(1, entry.score / own) }))
      .filter((entry) => entry.similarity >= min)
      .sort((left, right) => right.similarity - left.similarity || (left.file < right.file ? -1 : 1));
    return (await shown(root, current, ranked.slice(0, max), cache))
      .map(({ entry, display }) => ({ file: entry.file, similarity: Number(entry.similarity.toFixed(3)), ...display }));
  }

  /** Una caché de ficheros para varias consultas seguidas sin escrituras entre ellas (las vecinas de una revisión). */
  function readCache() { return { meta: null, table: null, shards: new Map() }; }

  return { collection, meta, usable, apply, rebuild, search, similar, readCache };
}

/**
 * Deja al día el índice de una colección antes de consultarlo (requiere el lock
 * de la colección): si falta, es de otra versión o su reparto ya no sirve, se
 * rehace desde los ficheros, salvo con `build: false`, que entonces devuelve
 * `false`; si no, el catálogo concilia (lo que entró, salió o cambió fuera de
 * Nilo, con su tanda de comprobaciones) y le pasa el cambio. Devuelve la
 * colección abierta y ya conciliada, para no leerla otra vez.
 */
export async function freshIndex(index, catalog, root, { build = true } = {}) {
  const current = await index.meta(root);
  if (!current || !(await index.usable(root, current.documents))) {
    if (!build) return false;
    return catalog.rebuild(root);
  }
  return catalog.open(root, { persist: true });
}
