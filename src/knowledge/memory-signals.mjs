import { groupPages, renderPage } from "#knowledge/memory-pages";
import { comparableText } from "#knowledge/memory-use";

/**
 * Qué página llama cada señal y cuáles van siempre (ME5, 1.8.2), calculado desde las notas y el uso. Es puro: lo usan la
 * entrega (`#agents/memory-manual`) y el examen que repite sesiones pasadas (`#knowledge/memory-exam`), así que lo que se
 * examina es lo mismo que se entrega.
 *
 * `reply` es lo que cabe en la respuesta de un hook (Claude la corta a los 10.000 caracteres y Codex hacia los 2.500 tokens);
 * `session`, lo que ocupa el manual en una conversación: después sólo se nombra la página. `fixed` son las páginas que van
 * siempre por lo que dicen las notas, y `always`, las que se añaden porque el uso lo demostró (ME6).
 */
export const MANUAL = Object.freeze({ reply: 8_000, session: 24_000, fixed: 2, always: 1 });
/** Una señal que salta en más de una de cada diez sesiones no avisa de nada; con menos sesiones que éstas no se sabe. */
const COMMON = Object.freeze({ share: 0.1, sessions: 20 });

export const usableCard = (entry) => entry.card_state === "valid";
/** Las señales de una nota: las que le puso quien la escribió y las que aprendió del uso. */
export const callsOf = (entry) => [...(entry.signals ?? []), ...(entry.learned ?? [])].map(comparableText);

/**
 * Las que van siempre: la que más reglas tiene (cómo se trabaja aquí) y la que más pasos (cómo se hace lo de siempre). Sale de
 * lo que dicen las notas, igual en cualquier equipo.
 */
function fixedPages(pages) {
  const chosen = [];
  for (const kind of ["rule", "procedure"]) {
    const count = (entries) => entries.filter((entry) => usableCard(entry) && entry.class === kind).length;
    const [best] = [...pages].filter(([page, entries]) => !chosen.includes(page) && count(entries)).sort((left, right) => count(right[1]) - count(left[1]) || left[0].localeCompare(right[0]));
    if (best) chosen.push(best[0]);
  }
  const learned = [...pages].filter(([page, entries]) => !chosen.includes(page) && entries.some((entry) => entry.always)).map(([page]) => page).sort();
  return [...chosen.slice(0, MANUAL.fixed), ...learned.slice(0, MANUAL.always)];
}

/** Un diario listo para comparar: cada suceso con su texto y todo junto, para saber de una vez si una señal sale en él. */
export function prepareJournal({ key, events }) {
  const own = events.map((event) => (["m", "a", "e", "l"].includes(event.t) ? { ...event, x: comparableText(event.x) } : event));
  return { key, main: !key.includes("~"), events: own, text: own.filter((event) => ["m", "a", "e", "l"].includes(event.t)).map((event) => event.x).join("\n") };
}

/** El índice de unas notas y unos diarios preparados. `seen` guarda en cuántos sale cada señal, para no contarlo otra vez. */
export function buildIndex(entries, journals, { seen = new Map() } = {}) {
  const pages = new Map([...groupPages(entries)].filter(([, own]) => own.some(usableCard)));
  const signals = {};
  for (const [page, own] of pages) for (const entry of own) for (const signal of callsOf(entry)) (signals[signal] ??= new Set()).add(page);
  const inJournals = (signal) => { if (!seen.has(signal)) seen.set(signal, journals.filter(({ text }) => text.includes(signal)).length); return seen.get(signal); };
  const common = journals.length < COMMON.sessions ? [] : Object.keys(signals).filter((signal) => inJournals(signal) > COMMON.share * journals.length);
  const rendered = new Map([...pages].map(([page, own]) => [page, renderPage(page, own)]));
  return { pages: Object.fromEntries([...pages].map(([page, own]) => [page, own.length])),
    chars: Object.fromEntries([...rendered].map(([page, { chars }]) => [page, chars])), hidden: Object.fromEntries([...rendered].filter(([, { named }]) => named.length).map(([page, { named }]) => [page, named])),
    notes: Object.fromEntries([...pages].flatMap(([page, own]) => own.map((entry) => [entry.name, page]))),
    signals: Object.fromEntries(Object.entries(signals).map(([signal, called]) => [signal, [...called].sort()])), common, fixed: fixedPages(pages) };
}
