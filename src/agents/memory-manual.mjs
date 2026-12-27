import { writeJsonAtomic } from "#core/json";
import { withLock } from "#core/lock";
import { harnessPaths } from "#core/paths";
import { t } from "#core/texts";
import { listDelegations } from "#agents/delegation-store";
import { pathMatchesPattern } from "#execution/code-unit";
import { MEMORY_RECALL, memoryEntries, withMemoryLock } from "#knowledge/memory";
import { groupPages, renderPage } from "#knowledge/memory-pages";
import { MANUAL, buildIndex, prepareJournal } from "#knowledge/memory-signals";
import { EMPTY_STATE, firedSignals, givenNames, manualStatePath, optionalJson, recordUse, signalsPath, useJournals, useKey } from "#knowledge/memory-use";

/**
 * Las páginas del manual en la conversación (ME5, 1.8.2): qué ha recibido ya cada sesión y qué se le entrega. Una página llega
 * entera, una vez hasta que la conversación se compacta. Lo que mira cada herramienta es `#agents/memory-touch`; esto se carga
 * cuando hay algo que entregar o el índice cambió.
 */

/** Rehace el índice de señales desde las notas y el uso. `view` es la fecha de `MEMORY.md` que lo invalida al cambiar. */
export async function refreshSignals(root, { view, now = Date.now() }) {
  const entries = await withMemoryLock(root, () => memoryEntries(root, { locked: true }), { timeoutMs: MEMORY_RECALL.lockMs });
  const index = { view, built: now, ...buildIndex(entries, useJournals(root, { prune: true }).map(prepareJournal)) };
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
    let state = optionalJson(manualStatePath(root, key));
    if (!state) {
      state = await firstState(root, who, index);
      // Las que trajo su encargo no pasaron por aquí: sin apuntarlas, el examen creería que le faltaron.
      recordUse(root, key, Object.keys(state.pages).map((page) => ({ t: "g", x: page })));
    }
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
