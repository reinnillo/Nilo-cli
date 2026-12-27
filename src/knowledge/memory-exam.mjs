import { sha256 } from "#core/json";
import { containsSensitiveMaterial } from "#core/untrusted-text";
import { PAGE_CHARS } from "#knowledge/memory-pages";
import { SIGNAL_LENGTH } from "#knowledge/memory-cards";
import { MANUAL, usableCard } from "#knowledge/memory-signals";
import { comparableText } from "#knowledge/memory-use";

/**
 * El examen de la memoria (ME6, 1.8.2): se repiten las sesiones de verdad que guardan los diarios con el índice de señales que
 * se le dé, y se cuenta si la página de cada nota que el agente tuvo que abrir ya estaba delante. Es puro y no llama a ningún
 * modelo: la misma memoria y los mismos diarios dan siempre la misma nota.
 *
 * La mitad de las sesiones se reserva (`reserved`): no se miran al proponer, sólo al decidir.
 */
export const reserved = (key) => Number.parseInt(sha256(key.split("~")[0]).slice(0, 8), 16) % 2 === 1;

/** Dónde salta una señal en un diario; se recuerda en `cache`, porque cada propuesta repite casi todas. */
function firesAt(journal, signal, cache) {
  const key = `${journal.key}\n${signal}`;
  if (!cache.has(key)) cache.set(key, journal.text.includes(signal) ? journal.events.flatMap((event, at) => (typeof event.x === "string" && event.t !== "g" && event.x.includes(signal) ? [at] : [])) : []);
  return cache.get(key);
}

/** Repite los diarios con `index`: qué notas abiertas ya estaban delante (`hits`), cuáles no (`misses`) y lo entregado. */
export function examine(index, journals, { cache = new Map() } = {}) {
  const hits = new Set(); const misses = new Map();
  const common = new Set(index.common);
  const useful = Object.keys(index.signals).filter((signal) => !common.has(signal));
  let chars = 0;
  for (const journal of journals) {
    const called = new Map();
    for (const signal of useful) for (const at of firesAt(journal, signal, cache)) called.set(at, [...(called.get(at) ?? []), ...index.signals[signal]]);
    let given = new Set(); let asked = new Set(); let spent = 0; let started = false;
    const give = (page) => {
      if (given.has(page) || !Object.hasOwn(index.pages, page) || spent + index.chars[page] > MANUAL.session) return;
      given.add(page); spent += index.chars[page]; chars += index.chars[page];
    };
    journal.events.forEach((event, at) => {
      if (event.t === "c") { given = new Set(); asked = new Set(); spent = 0; started = false; return; }
      if (event.t === "g") { given.add(event.x); return; }
      if (event.t === "o") {
        for (const name of event.n) {
          // La que ya tenía por la vista o un recuerdo no depende de ninguna página.
          if (asked.has(name) || event.r?.includes(name) || !Object.hasOwn(index.notes, name)) continue;
          asked.add(name);
          const page = index.notes[name];
          const id = `${journal.key}#${at}#${name}`;
          if (given.has(page) && !index.hidden[page]?.includes(name)) hits.add(id); else misses.set(id, { journal, at, name, given: [...given] });
        }
        return;
      }
      if (!["m", "a", "e", "l"].includes(event.t)) return;
      for (const page of called.get(at) ?? []) give(page);
      if (!started && journal.main) for (const page of index.fixed) give(page);
      started = true;
    });
  }
  return { hits, misses, chars };
}

/**
 * ¿Mide de verdad el examen? Uno que debe fallar (nadie llama a la nota) y otro que debe acertar (su señal salta antes). Si
 * alguno sale al revés, no se decide nada con él.
 */
export function examWorks(index, exam = examine) {
  const [signal] = Object.keys(index.signals);
  const page = signal ? index.signals[signal][0] : Object.keys(index.pages)[0];
  const name = Object.keys(index.notes).find((note) => index.notes[note] === page && !index.hidden[page]?.includes(note));
  if (!name) return false;
  const journal = (x) => ({ key: "~examen", main: false, text: x, events: [{ t: "a", x }, { t: "o", n: [name] }] });
  const silent = exam({ ...index, common: [] }, [journal("\u0000")]);
  if (silent.hits.size || silent.misses.size !== 1) return false;
  return !signal || exam({ ...index, common: [] }, [journal(signal)]).hits.size === 1;
}

/** Cuántos actos anteriores a abrir una nota se miran para saber qué la anunciaba. */
const WINDOW = 12;
const MAX_LEARNED = 4;
const PER_NOTE = 3;
/** De cada diez sesiones en que sale una frase, en al menos tres hizo falta la nota: si no, no la anuncia. */
const PRECISION = 0.3;
/** Un número largo o un identificador no vuelve a salir igual, un secreto borrado no sale en la orden de verdad y lo de la propia memoria no anuncia nada. */
const ONE_OFF = /\d{5,}|[0-9a-f]{10,}|\[redac|\.nilo\/|\bnilo memory/;

/** Una ruta y sus carpetas, sin la primera: `apps/` no anuncia nada y `apps/facturas/`, sí. */
const folders = (path) => { const parts = path.split("/"); return [...parts.map((_part, at) => `${parts.slice(0, at + 1).join("/")}/`).slice(1, -1).filter((folder) => folder.length > 3), path]; };
/** Los trozos de un acto que podrían ser una señal: sus carpetas y ficheros, y dos o tres palabras seguidas. */
export function phrasesOf(event) {
  if (event.t === "e" || event.t === "l") return folders(event.x);
  const words = event.x.split(event.t === "m" ? /[^\p{L}\p{N}._/-]+/u : /[\s"'`|;&()<>=]+/).filter(Boolean).slice(0, 40);
  const runs = words.flatMap((_word, at) => [2, 3].map((size) => words.slice(at, at + size)).filter((run, size) => run.length === size + 2 && run.some((word) => word.length > 4)).map((run) => run.join(" ")));
  return [...runs, ...words.filter((word) => word.includes("/")).flatMap(folders)].filter((phrase) => event.x.includes(phrase));
}
const usablePhrase = (phrase) => phrase.length >= SIGNAL_LENGTH.min && phrase.length <= SIGNAL_LENGTH.max && !ONE_OFF.test(phrase) && !containsSensitiveMaterial(phrase);

/** Lo que pasó justo antes de abrir la nota, en la misma conversación. */
function before({ journal, at }) {
  const events = [];
  for (let index = at - 1; index >= 0 && events.length < WINDOW; index -= 1) {
    if (journal.events[index].t === "c") break;
    if (["m", "a", "e", "l"].includes(journal.events[index].t)) events.push(journal.events[index]);
  }
  return events;
}

const counted = (values) => values.reduce((counts, value) => counts.set(value, (counts.get(value) ?? 0) + 1), new Map());

/** La señal que habría anunciado una nota: la que más fallos cubre y menos sale sin que haga falta. */
function signalChanges(entry, misses, journals) {
  if ((entry.learned?.length ?? 0) >= MAX_LEARNED) return [];
  const own = new Set([...(entry.signals ?? []), ...(entry.learned ?? [])].map(comparableText));
  const needed = new Set(misses.map(({ journal }) => journal.key));
  const covers = counted(misses.flatMap((miss) => [...new Set(before(miss).flatMap(phrasesOf))].filter((phrase) => usablePhrase(phrase) && !own.has(phrase))));
  const ranked = [...covers].sort((left, right) => right[1] - left[1] || right[0].length - left[0].length || left[0].localeCompare(right[0])).slice(0, 200)
    .map(([phrase, cover]) => ({ phrase, cover, vain: journals.filter((journal) => !needed.has(journal.key) && journal.text.includes(phrase)).length }))
    .filter(({ cover, vain }) => cover / (cover + vain) >= PRECISION).sort((left, right) => right.cover - right.vain - (left.cover - left.vain) || right.phrase.length - left.phrase.length || left.phrase.localeCompare(right.phrase));
  const chosen = [];
  // Una frase dentro de otra que ya se propone dice lo mismo.
  for (const { phrase } of ranked) { if (chosen.length === PER_NOTE) break; if (!chosen.some((other) => other.includes(phrase) || phrase.includes(other))) chosen.push(phrase); }
  return chosen.map((phrase) => ({ kind: "signal", note: entry.name, value: phrase }));
}

/**
 * Los cambios que se proponen desde los fallos de las sesiones sin reservar, los de las notas que más fallan primero: otra señal,
 * otra página o que su página vaya siempre. Nunca lo que dice la nota.
 */
export function proposeChanges(entries, index, misses, journals) {
  const byNote = new Map();
  for (const miss of misses.values()) byNote.set(miss.name, [...(byNote.get(miss.name) ?? []), miss]);
  const byName = new Map(entries.map((entry) => [entry.name, entry]));
  const changes = [];
  const often = [...byNote].filter(([name]) => usableCard(byName.get(name))).sort((left, right) => right[1].length - left[1].length || left[0].localeCompare(right[0]));
  for (const [name, own] of often) {
    const entry = byName.get(name);
    changes.push(...signalChanges(entry, own, journals));
    // La página que ya tenía delante cuando le hizo falta: si es casi siempre la misma, la nota va en ella. La que tiene tema dado, no se mueve.
    const [near] = [...counted(own.flatMap(({ given }) => given))].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]));
    if (entry.page && near && near[1] >= 2 && near[1] > own.length / 2 && near[0] !== index.notes[name]) changes.push({ kind: "page", note: name, value: near[0], from: entry.page });
  }
  // Una página que hace falta en más de la mitad de las sesiones no necesita que nada la llame; va la última, porque una señal entrega menos.
  const sessions = journals.filter((journal) => journal.main).length;
  if (!entries.some((entry) => entry.always) && sessions >= 4) {
    const pages = counted([...new Set([...misses.values()].filter(({ journal }) => journal.main).map(({ journal, name }) => `${index.notes[name]}\n${journal.key}`))].map((pair) => pair.split("\n")[0]));
    for (const [page, count] of pages) {
      const note = often.find(([name]) => index.notes[name] === page)?.[0];
      if (note && count > sessions / 2) changes.push({ kind: "always", note, value: page });
    }
  }
  return changes;
}

/** Una nota con un cambio puesto; lo que dice no cambia. Una nota sin tema dado toma el de su página. */
export function changedEntry(entry, { kind, value }) {
  if (kind === "signal") return { ...entry, learned: [...(entry.learned ?? []), value] };
  if (kind === "always") return { ...entry, always: true };
  return { ...entry, page: value };
}

/** Lo que cuesta un acierto, como mucho, en caracteres entregados: una página en vano por cada una que sirvió. */
const COST_PER_HIT = PAGE_CHARS * 2;
/**
 * ¿Se queda un cambio? Tiene que acertar más en las dos mitades, la que se usó para proponerlo y la reservada, sin perder ni un
 * caso y sin entregar de más. `null` si se queda; si no, por qué.
 */
export function rejection(before, after) {
  const gained = [...after.hits].filter((id) => !before.hits.has(id));
  if ([...before.hits].some((id) => !after.hits.has(id))) return "loses";
  const kept = gained.filter((id) => reserved(id.split("#")[0])).length;
  if (!kept || kept === gained.length) return "unproven";
  return after.chars - before.chars > COST_PER_HIT * gained.length ? "wasteful" : null;
}
