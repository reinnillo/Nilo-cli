import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { t } from "#core/texts";
import { changedSources } from "#knowledge/entry-files";
import { memoryEntries, memoryPaths, oneLineOf, parseMemoryEntry, saysTerms, withMemoryLock } from "#knowledge/memory";
import { NORMS_MAX_BYTES, NORMS_REST_BYTES, normDepth, normsHeader, renderNorm } from "#knowledge/norm-entries";
import { searchTerms } from "#knowledge/search-index";

/**
 * Las normas que llegan a un encargo (NP1, 1.8.3): las que rigen lo que se va a escribir, enteras, de la general a la
 * concreta. No dependen de cómo se entregue el resto de la memoria: un encargo compacto las lleva igual.
 */

const readEntry = async (root, listed) => ({ ...listed, body: parseMemoryEntry(await readFile(join(memoryPaths(root).directory, listed.file), "utf8"), listed.file).body });
const names = (body, name) => new RegExp(`(?<![\\w-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`).test(body);
const termsOf = (name) => searchTerms(name.replaceAll("-", " "));

/**
 * De las entradas que nombra una norma que rige (la app nombra las de sus marcas), las que nombra también el encargo: con las
 * palabras que distinguen su nombre del de sus hermanas y del de la norma que las nombra.
 */
function namedByWork(governing, entries, text) {
  const says = saysTerms(text);
  const chosen = [];
  for (const norm of governing) {
    const siblings = entries.filter((entry) => entry.name !== norm.name && names(norm.body, entry.name));
    for (const entry of siblings) {
      const shared = new Set([norm, ...siblings.filter((other) => other !== entry)].flatMap((other) => termsOf(other.name)));
      if (says(termsOf(entry.name).filter((term) => !shared.has(term)))) chosen.push(entry);
    }
  }
  return chosen.filter((entry, index) => chosen.indexOf(entry) === index && !governing.some((norm) => norm.name === entry.name));
}

/** Las entradas que rigen lo que se va a escribir, con su cuerpo y en su orden. Requiere el lock. */
async function governingNorms(root, { writePaths, text }) {
  if (!writePaths.length) return [];
  const entries = (await memoryEntries(root, { locked: true })).filter((entry) => !entry.withheld && !entry.closed);
  const ranked = entries.map((entry) => ({ entry, depth: normDepth(entry, writePaths) })).filter(({ depth }) => depth >= 0)
    .sort((left, right) => left.depth - right.depth || left.entry.name.localeCompare(right.entry.name));
  const governing = [];
  for (const { entry } of ranked) governing.push(await readEntry(root, entry));
  const named = [];
  for (const entry of namedByWork(governing, entries, text)) named.push(await readEntry(root, entry));
  return [...governing, ...named];
}

/**
 * Las normas de un encargo: su texto (`context`), sus nombres, los documentos que citan y `delivered` (fichero → sha256), que
 * el recuerdo no repite. Si no caben todas, van enteras las más concretas y las demás se nombran con la orden para leerlas.
 */
export async function normsForWork(root, { writePaths = [], text = "" } = {}) {
  return withMemoryLock(root, async () => {
    const norms = await governingNorms(root, { writePaths, text });
    if (!norms.length) return { context: "", names: [], unplaced: [], documents: [], delivered: {} };
    const size = (part) => Buffer.byteLength(`\n\n${part}`, "utf8");
    const parts = [];
    for (const entry of norms) parts.push({ entry, text: renderNorm(entry, { changed: await changedSources(root, entry) }) });
    const header = normsHeader();
    const whole = Buffer.byteLength(header, "utf8") + parts.reduce((sum, part) => sum + size(part.text), 0);
    let room = whole <= NORMS_MAX_BYTES ? whole : NORMS_MAX_BYTES - NORMS_REST_BYTES;
    room -= Buffer.byteLength(header, "utf8");
    const placed = new Set();
    for (const part of [...parts].reverse()) if (size(part.text) <= room) { room -= size(part.text); placed.add(part); }
    const rest = parts.filter((part) => !placed.has(part)).map((part) => part.entry.name);
    const context = [header, ...parts.filter((part) => placed.has(part)).map((part) => part.text),
      ...(rest.length ? [oneLineOf(t`También rigen, y no caben aquí: léelas antes de empezar con \`nilo memory:show NOMBRE\`: `, rest, NORMS_REST_BYTES - 2)] : [])].join("\n\n");
    return { context, names: norms.map((entry) => entry.name), unplaced: rest, documents: normDocuments(norms),
      delivered: Object.fromEntries(norms.map((entry) => [entry.file, entry.sha256])) };
  });
}

const normDocuments = (norms) => [...new Set(norms.flatMap((entry) => entry.sources.map((source) => source.path)))];

/** Lo que un brief dice de esas normas: cuáles son y qué documentos citan, que se pueden leer aunque la unit no los nombre. */
export async function normReads(root, { writePaths = [], text = "" } = {}) {
  return withMemoryLock(root, async () => (await governingNorms(root, { writePaths, text }))
    .map((entry) => ({ name: entry.name, documents: entry.sources.map((source) => source.path) })));
}
