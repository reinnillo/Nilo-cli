import { appendFileSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { redactUntrustedText } from "#core/untrusted-text";

/**
 * El uso real de la memoria (ME5, 1.8.2): un diario por sesión, y por agente, de lo que se pidió, lo que se hizo, las páginas
 * que Nilo entregó y las notas que el agente tuvo que abrir, con si ya las tenía delante. Lo apunta Nilo desde sus hooks, no
 * el agente. De aquí sale qué señal es demasiado común y si la memoria acierta.
 *
 * Se queda en `.Nilo/runtime/memory-use/`, sin secretos reconocibles y con tope: `SESSIONS` diarios de `MAX_BYTES`.
 * Lo carga un hook que corre en cada herramienta: sólo importa lo que necesita para escribir una línea.
 *
 * `t`: `m` un mensaje, `a` una orden, `e` una ruta que se escribe, `l` una que se lee, `p` páginas entregadas (`c`, sus
 * caracteres), `o` notas abiertas (`n`), las que ya tenía (`h`) y, de ésas, las que no trajo una página (`r`), `g` una página pedida, `c` contexto nuevo, `f` un fallo.
 */
export const ACT_CHARS = 600;
const SESSIONS = 100;
const MAX_BYTES = 300_000;

export const useDirectory = (root) => join(root, ".Nilo", "runtime", "memory-use");
/** La clave de quien trabaja: su sesión y, si es un subagente, él dentro de ella. */
export const useKey = (sessionId, agentId = null) => [sessionId, agentId].filter(Boolean).join("~").replace(/[^\w.~-]/g, "_").slice(0, 160);
const journalPath = (root, key) => join(useDirectory(root), `${key}.jsonl`);

/** Un texto tal como se compara con las señales: sin mayúsculas y con las barras de una ruta iguales en todos los sistemas. */
export const comparableText = (text) => String(text ?? "").slice(0, ACT_CHARS).replaceAll("\\", "/").toLowerCase();

/** Apunta sucesos en el diario de `key`. Lo que se hizo deja de apuntarse al llegar al tope; lo que se abrió, no. */
export function recordUse(root, key, events) {
  if (!events.length) return;
  const path = journalPath(root, key);
  let size = 0;
  try { size = statSync(path).size; } catch (error) { if (error.code !== "ENOENT") throw error; mkdirSync(useDirectory(root), { recursive: true }); }
  const kept = size < MAX_BYTES ? events : events.filter((event) => !["m", "a", "e", "l"].includes(event.t));
  if (kept.length) appendFileSync(path, kept.map((event) => `${JSON.stringify(event.x === undefined ? event : { ...event, x: redactUntrustedText(String(event.x).slice(0, ACT_CHARS * 4)).slice(0, ACT_CHARS) })}\n`).join(""), "utf8");
}

/** Los fallos (ME6, 1.8.2): cuándo hubo el último, para no buscar nada que aprender si no hay ninguno nuevo. */
const missedPath = (root) => join(useDirectory(root), "missed");
export const lastMiss = (root) => { try { return statSync(missedPath(root)).mtimeMs; } catch (error) { if (error.code === "ENOENT") return null; throw error; } };
/** Las aperturas por mes: no caducan con los diarios, y dicen si la memoria mejora. */
const monthsPath = (root) => join(useDirectory(root), "opened.log");

/** Apunta que el agente abrió unas notas (`names`): las que ya tenía en una página (`paged`) y las que tenía por la vista de su sesión o un recuerdo (`shown`). */
export function recordOpened(root, key, names, { paged, shown }, now = Date.now()) {
  const given = [...paged, ...shown];
  recordUse(root, key, [{ t: "o", n: names, h: given, ...(shown.length ? { r: shown } : {}) }]);
  appendFileSync(monthsPath(root), `${new Date(now).toISOString().slice(0, 7)} ${names.length} ${given.length}\n`, "utf8");
  if (given.length < names.length) writeFileSync(missedPath(root), "");
}

/** Una búsqueda que no encontró nada: no dice qué nota faltaba, así que de ella no sale una propuesta, pero se cuenta. */
export function recordEmptySearch(root, now = Date.now()) {
  mkdirSync(useDirectory(root), { recursive: true });
  appendFileSync(monthsPath(root), `${new Date(now).toISOString().slice(0, 7)} empty\n`, "utf8");
}

/** Cuántas notas se abrieron cada mes, cuántas estaban ya delante y cuántas búsquedas no dieron nada: `{ "2026-12": { opened, given, empty } }`. */
export function openedByMonth(root) {
  let text;
  try { text = readFileSync(monthsPath(root), "utf8"); } catch (error) { if (error.code === "ENOENT") return {}; throw error; }
  const months = {};
  for (const [, month, opened, given] of text.matchAll(/^(\d{4}-\d{2}) (?:empty|(\d+) (\d+))$/gm)) {
    const own = months[month] ??= { opened: 0, given: 0, empty: 0 };
    if (opened === undefined) own.empty += 1; else { own.opened += Number(opened); own.given += Number(given); }
  }
  return months;
}

/** Los sucesos de un diario; una línea a medias, de un equipo que se apagó, no cuenta. */
export function readUse(root, key) {
  let text;
  try { text = readFileSync(journalPath(root, key), "utf8"); } catch (error) { if (error.code === "ENOENT") return []; throw error; }
  return text.split("\n").flatMap((line) => { try { return line ? [JSON.parse(line)] : []; } catch { return []; } });
}

/** Los diarios, del más reciente al más antiguo; con `prune`, los que pasan de `SESSIONS` se borran con su estado. */
export function useJournals(root, { prune = false } = {}) {
  let names;
  try { names = readdirSync(useDirectory(root)); } catch (error) { if (error.code === "ENOENT") return []; throw error; }
  const listed = names.filter((name) => name.endsWith(".jsonl")).flatMap((name) => {
    try { return [{ key: name.slice(0, -6), at: statSync(join(useDirectory(root), name)).mtimeMs }]; } catch (error) { if (error.code === "ENOENT") return []; throw error; }
  }).sort((left, right) => right.at - left.at || left.key.localeCompare(right.key));
  if (prune) for (const { key } of listed.slice(SESSIONS)) for (const extension of ["jsonl", "json"]) rmSync(join(useDirectory(root), `${key}.${extension}`), { force: true });
  return listed.slice(0, SESSIONS).map(({ key }) => ({ key, events: readUse(root, key) }));
}

const middle = (values) => [...values].sort((left, right) => left - right)[Math.floor((values.length - 1) / 2)] ?? 0;

/** Lo que dice el uso: de las notas que los agentes abrieron, cuántas ya tenían delante, y cuánto ocupó el manual por sesión. */
export function useSummary(journals) {
  const opened = journals.flatMap(({ events }) => events.filter((event) => event.t === "o"));
  const count = (key) => opened.reduce((sum, event) => sum + (event[key]?.length ?? 0), 0);
  const chars = journals.map(({ events }) => events.filter((event) => event.t === "p").reduce((sum, event) => sum + event.c, 0)).filter(Boolean);
  return { sessions: journals.length, notes_opened: count("n"), already_given: count("h"), median_page_chars: middle(chars) };
}

/** Lo que se carga de la sesión: qué páginas tiene, qué señales ya saltaron y qué páginas esperan sitio. */
export const EMPTY_STATE = Object.freeze({ pages: {}, signals: [], pending: null, chars: 0 });

export const signalsPath = (root) => join(useDirectory(root), "signals.json");
export const manualStatePath = (root, key) => join(useDirectory(root), `${key}.json`);
export const optionalJson = (path) => { try { return JSON.parse(readFileSync(path, "utf8")); } catch (error) { if (error.code === "ENOENT" || error instanceof SyntaxError) return null; throw error; } };

/** Las señales que lleva un texto. */
export const firedSignals = (index, text) => Object.keys(index.signals).filter((signal) => text.includes(signal));

/** Las notas de las páginas que ya tiene una sesión: el recuerdo de un mensaje no las repite. */
export const givenNames = (index, state) => new Set(Object.entries(index.notes).filter(([name, page]) => state.pages[page] && !state.pages[page].includes(name)).map(([name]) => name));
