import { writeJsonAtomic } from "#core/json";
import { withLock } from "#core/lock";
import { harnessPaths } from "#core/paths";
import { t } from "#core/texts";
import { listDelegations } from "#agents/delegation-store";
import { pathMatchesPattern } from "#execution/code-unit";
import { MEMORY_RECALL, memoryEntries, withMemoryLock } from "#knowledge/memory";
import { groupPages, renderPage } from "#knowledge/memory-pages";
import { EMPTY_STATE, comparableText, firedSignals, givenNames, manualStatePath, optionalJson, recordUse, signalsPath, useJournals, useKey } from "#knowledge/memory-use";

/**
 * Las páginas del manual en la conversación (ME5, 1.8.2). Qué página llama cada señal, cuáles van siempre y qué ha recibido ya
 * cada sesión. Una página llega entera, una vez hasta que la conversación se compacta. Lo que mira cada herramienta es
 * `#agents/memory-touch`; esto se carga cuando hay algo que entregar o el índice cambió.
 *
 * `reply` es lo que cabe en la respuesta de un hook (Claude la corta a los 10.000 caracteres y Codex hacia los 2.500 tokens);
 * `session`, lo que ocupa el manual en una conversación: después sólo se nombra la página.
 */
export const MANUAL = Object.freeze({ reply: 8_000, session: 24_000, fixed: 2 });
/** Una señal que salta en más de una de cada diez sesiones no avisa de nada; con menos sesiones que éstas no se sabe. */
const COMMON = Object.freeze({ share: 0.1, sessions: 20 });

const usable = (entry) => entry.card_state === "valid";
/**
 * Las que van siempre: la que más reglas tiene (cómo se trabaja aquí) y la que más pasos (cómo se hace lo de siempre). Sale de
 * lo que dicen las notas, igual en cualquier equipo.
 */
function fixedPages(pages) {
  const chosen = [];
  for (const classes of [["rule"], ["procedure"]]) {
    const count = ([, entries]) => entries.filter((entry) => usable(entry) && classes.includes(entry.class)).length;
    const [best] = [...pages].filter(([page, entries]) => !chosen.includes(page) && count([page, entries])).sort((left, right) => count(right) - count(left) || left[0].localeCompare(right[0]));
    if (best) chosen.push(best[0]);
  }
  return chosen.slice(0, MANUAL.fixed);
}

/** Las señales que salen en demasiadas sesiones, contadas en los diarios. */
function commonSignals(signals, journals) {
  if (journals.length < COMMON.sessions) return [];
  const texts = journals.map(({ events }) => events.filter((event) => ["m", "a", "e", "l"].includes(event.t)).map((event) => comparableText(event.x)).join("\n"));
  return signals.filter((signal) => texts.filter((text) => text.includes(signal)).length > COMMON.share * journals.length);
}

/** Rehace el índice de señales desde las notas y el uso. `view` es la fecha de `MEMORY.md` que lo invalida al cambiar. */
export async function refreshSignals(root, { view, now = Date.now() }) {
  const entries = await withMemoryLock(root, () => memoryEntries(root, { locked: true }), { timeoutMs: MEMORY_RECALL.lockMs });
  const pages = new Map([...groupPages(entries)].filter(([, own]) => own.some(usable)));
  const signals = {};
  for (const [page, own] of pages) for (const entry of own) for (const signal of entry.signals ?? []) (signals[comparableText(signal)] ??= new Set()).add(page);
  const common = commonSignals(Object.keys(signals), useJournals(root, { prune: true }));
  const index = { view, built: now, pages: Object.fromEntries([...pages].map(([page, own]) => [page, own.length])),
    notes: Object.fromEntries([...pages].flatMap(([page, own]) => own.map((entry) => [entry.name, page]))),
    signals: Object.fromEntries(Object.entries(signals).map(([signal, called]) => [signal, [...called].sort()])), common, fixed: fixedPages(pages) };
  await writeJsonAtomic(signalsPath(root), index);
  return index;
}

const calledPages = (index, fired) => [...new Set(fired.filter((signal) => !index.common.includes(signal)).flatMap((signal) => index.signals[signal] ?? []))];

/** El estado con que empieza quien trabaja: las páginas que van siempre esperan su sitio, y las que ya trajo su encargo cuentan. */
async function firstState(root, who, index) {
  if (who.main) return { ...EMPTY_STATE, pending: index.fixed };
  const own = who.agentId ? (await listDelegations(root, { includeArchived: false })).filter((entry) => entry.runtime_agent_id === who.agentId || entry.agent_id === who.agentId).at(-1) : null;
  return { ...EMPTY_STATE, pending: [], pages: Object.fromEntries((own?.memory_delivery?.pages ?? []).map((page) => [page, []])) };
}

const pointer = (pages, index) => t`El manual del proyecto también habla de esto en ${pages.map((page) => `${page} (${index.pages[page]})`).join(", ")}: \`nilo memory:page NOMBRE\`.`;

/** Las páginas `wanted` que caben: su texto, lo que ocupan y las que se quedan esperando. */
async function placePages(root, wanted, { limit, room }) {
  const groups = groupPages(await withMemoryLock(root, () => memoryEntries(root, { locked: true }), { timeoutMs: MEMORY_RECALL.lockMs }));
  const placed = []; const waiting = []; const named = [];
  let chars = 0; let spent = 0;
  for (const page of wanted.filter((name) => groups.has(name))) {
    const rendered = renderPage(page, groups.get(page));
    if (spent + rendered.chars > room) { named.push(page); continue; }
    if (chars + rendered.chars + 2 > limit) { waiting.push(page); continue; }
    placed.push(rendered); chars += rendered.chars + 2; spent += rendered.chars;
  }
  return { placed, waiting, named };
}

/** Entrega a `who` las páginas que llaman las señales `fired` y las que esperaban sitio. */
export async function deliverManual(root, who, { index, fired, asked = [], limit = MANUAL.reply }) {
  const key = useKey(who.sessionId, who.agentId);
  return withLock(harnessPaths(root).locks, "memory-use", async () => {
    // Otra herramienta de la misma tanda pudo entregar mientras se esperaba.
    const state = optionalJson(manualStatePath(root, key)) ?? await firstState(root, who, index);
    const fresh = fired.filter((signal) => !state.signals.includes(signal));
    const pages = { ...state.pages, ...Object.fromEntries(asked.map((page) => [page, state.pages[page] ?? []])) };
    const wanted = [...new Set([...calledPages(index, fresh), ...(state.pending ?? [])])].filter((page) => !Object.hasOwn(pages, page));
    const { placed, waiting, named } = wanted.length ? await placePages(root, wanted, { limit, room: MANUAL.session - state.chars }) : { placed: [], waiting: [], named: [] };
    for (const page of placed) pages[page.page] = page.named;
    // La que ya no cabe en la conversación se nombra una vez; sus notas no cuentan como entregadas.
    for (const page of named) pages[page] = Object.keys(index.notes).filter((name) => index.notes[name] === page);
    const chars = placed.reduce((sum, page) => sum + page.chars, 0);
    const next = { pages, signals: [...state.signals, ...fresh], pending: waiting, chars: state.chars + chars };
    await writeJsonAtomic(manualStatePath(root, key), next);
    if (placed.length) recordUse(root, key, [{ t: "p", p: placed.map((page) => page.page), c: chars }]);
    return { text: [...placed.map((page) => page.text), ...(named.length ? [pointer(named, index)] : [])].join("\n\n"), names: givenNames(index, next) };
  }, { timeoutMs: MEMORY_RECALL.lockMs });
}

/** Las páginas que llama el encargo de un agente, que abre con ellas: por su texto y por lo que va a escribir. */
export async function manualForLaunch(root, index, { text, writePaths }) {
  const said = [text, ...writePaths].join("\n").replaceAll("\\", "/").toLowerCase();
  const fired = new Set([...firedSignals(index, said), ...Object.keys(index.signals).filter((signal) => signal.includes("/") && !/\s/.test(signal) && writePaths.some((pattern) => pathMatchesPattern(signal, pattern.toLowerCase())))]);
  const { placed, waiting, named } = await placePages(root, calledPages(index, [...fired]), { limit: MANUAL.reply, room: MANUAL.session });
  const left = [...waiting, ...named];
  return { text: [...placed.map((page) => page.text), ...(left.length ? [pointer(left, index)] : [])].join("\n\n"), pages: placed.map((page) => page.page),
    names: givenNames(index, { pages: Object.fromEntries(placed.map((page) => [page.page, page.named])) }) };
}
