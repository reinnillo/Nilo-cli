import { rmSync, statSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { t } from "#core/texts";
import { shellCommand, toolWrites } from "#agents/tool-input";
import { EXTERNAL_ENV, hookAgentId } from "#agents/role-env";
import { EMPTY_STATE, comparableText, firedSignals, givenNames, manualStatePath, optionalJson, readUse, recordOpened, recordUse, signalsPath, useKey } from "#knowledge/memory-use";

/**
 * El manual llega solo (ME5, 1.8.2): cuando el agente ejecuta una orden o toca un fichero que lleva la señal de una nota, su
 * página entra en la conversación con el resultado de esa herramienta. Es un programa: no pregunta a ningún modelo.
 *
 * Corre en cada herramienta, así que aquí sólo se mira un índice pequeño (`signals.json`) y el estado de la sesión; la memoria
 * se carga (`#agents/memory-manual`) la primera vez que salta cada señal. Nunca decide sobre la herramienta: si falla o tarda,
 * la orden sigue y se dice una vez.
 */
const BUDGET_MS = 6_000;
const INDEX_MAX_AGE_MS = 24 * 3_600_000;
const modified = (path) => { try { return statSync(path).mtimeMs; } catch (error) { if (error.code === "ENOENT") return null; throw error; } };

/** El índice de señales, rehecho si la memoria cambió o si es de otro día; `null` si no hay manual que entregar. */
export async function signalIndex(root, { now = Date.now() } = {}) {
  const view = modified(join(root, ".Nilo", "memory", "MEMORY.md"));
  if (view === null) return null;
  let index = optionalJson(signalsPath(root));
  if (index?.view !== view || now - index.built > INDEX_MAX_AGE_MS) index = await (await import("#agents/memory-manual")).refreshSignals(root, { view, now });
  return Object.keys(index.pages).length ? index : null;
}

const NOTE_FILE = /\.nilo\/memory\/([a-z0-9][a-z0-9-]{1,79})\.md/g;
const SHOWN = /\bnilo(?:\.mjs)?["']?\s+memory:show((?:\s+[a-z0-9][a-z0-9-]*)+)/g;
const PAGED = /\bnilo(?:\.mjs)?["']?\s+memory:page\s+["']?([a-z0-9][\w./-]*)/g;

/** Lo que hace una herramienta: una orden, o las rutas que escribe o lee, relativas al proyecto. */
export function toolActs(root, { tool_name: name, tool_input: given } = {}) {
  const local = (path) => { const inside = isAbsolute(path) ? relative(root, path) : path; return inside && !inside.startsWith("..") && !isAbsolute(inside) ? inside.replaceAll("\\", "/") : path; };
  const written = toolWrites(name, given);
  if (written.length) return written.map((path) => ({ t: "e", x: local(path) }));
  if (name === "Read" && typeof given?.file_path === "string") return [{ t: "l", x: local(given.file_path) }];
  const command = shellCommand(name, given);
  return command ? [{ t: "a", x: command }] : [];
}

/** Las notas y las páginas que el agente pide por su cuenta con una herramienta que lee. */
function askedFor(index, acts) {
  const text = acts.filter((act) => act.t !== "e").map((act) => comparableText(act.x)).join("\n");
  const names = [...text.matchAll(NOTE_FILE)].map(([, name]) => name).concat([...text.matchAll(SHOWN)].flatMap(([, list]) => list.trim().split(/\s+/)));
  return { notes: [...new Set(names)].filter((name) => Object.hasOwn(index.notes, name)), pages: [...new Set([...text.matchAll(PAGED)].map(([, page]) => page))].filter((page) => Object.hasOwn(index.pages, page)) };
}

/** Cuáles de esas notas ya tenía delante: en una página entregada (`paged`), o en la vista de su sesión o un recuerdo (`shown`). */
function alreadyGiven(root, who, index, state, names) {
  const record = who.agentId ? null : optionalJson(join(root, ".Nilo", "runtime", "agents", "memory-context", `${who.sessionId}.json`));
  const paged = names.filter((name) => state.pages[index.notes[name]] && !state.pages[index.notes[name]].includes(name));
  return { paged, shown: names.filter((name) => !paged.includes(name) && (record?.kinds?.[`${name}.md`] === "line" || Object.hasOwn(record?.recalled ?? {}, `${name}.md`))) };
}

/**
 * Las páginas que llaman unos actos de `who` (`{ sessionId, agentId, main }`), con lo que ocupan, y sus notas en `names`.
 * Apunta en el diario lo que se hizo y lo que el agente tuvo que abrir. Sin manual no hace nada.
 */
export async function manualFor(root, who, acts, { limit, now } = {}) {
  const index = await signalIndex(root, now === undefined ? {} : { now });
  if (!index) return { text: "", names: new Set() };
  const key = useKey(who.sessionId, who.agentId);
  const state = optionalJson(manualStatePath(root, key)) ?? EMPTY_STATE;
  const asked = askedFor(index, acts);
  recordUse(root, key, [...acts, ...asked.pages.map((page) => ({ t: "g", x: page }))]);
  if (asked.notes.length) recordOpened(root, key, asked.notes, alreadyGiven(root, who, index, state, asked.notes), now);
  const text = acts.map((act) => (act.t === "m" ? String(act.x).replaceAll("\\", "/").toLowerCase() : comparableText(act.x))).join("\n");
  const fired = firedSignals(index, text).filter((signal) => !state.signals.includes(signal));
  const waiting = state.pending ?? (who.main ? index.fixed : []);
  if (!fired.length && !waiting.length && !asked.pages.length) return { text: "", names: givenNames(index, state) };
  const { deliverManual } = await import("#agents/memory-manual");
  return deliverManual(root, who, { index, fired, asked: asked.pages, ...(limit ? { limit } : {}) });
}

/** Una conversación que empieza o se compactó no tiene ninguna página: las que van siempre vuelven a esperar su sitio. */
export async function resetManual(root, sessionId) {
  const key = useKey(sessionId);
  rmSync(manualStatePath(root, key), { force: true });
  if (await signalIndex(root)) recordUse(root, key, [{ t: "c" }]);
}

/** El hook (`claude-page-hook.mjs`): PreToolUse en Claude, PostToolUse en Codex; en los dos llega con el resultado de la herramienta. */
export async function touchHook({ root, input = {}, env = process.env, budgetMs = BUDGET_MS } = {}) {
  if (!input.session_id) return {};
  const acts = toolActs(root, input);
  if (!acts.length) return {};
  const agentId = hookAgentId(input, env);
  const who = { sessionId: String(input.session_id), agentId, main: !agentId && !env[EXTERNAL_ENV] };
  const say = (additionalContext) => ({ hookSpecificOutput: { hookEventName: input.hook_event_name ?? "PreToolUse", additionalContext } });
  let timer;
  try {
    const { text } = await Promise.race([manualFor(root, who, acts),
      new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error(t`no respondió en ${budgetMs / 1000} s`)), budgetMs); })]);
    return text ? say(text) : {};
  } catch (error) {
    // La memoria ocupada no es un fallo: la señal sigue sin contar y saltará con la siguiente orden.
    if (error.code === "LOCK-BUSY" || error.code === "MEMORY-TRANSACTION-PENDING") return {};
    const key = useKey(who.sessionId, agentId);
    if (readUse(root, key).some((event) => event.t === "f")) return { failure: error };
    recordUse(root, key, [{ t: "f", x: error.message }]);
    return { ...say(t`Nilo no pudo mirar qué dice la memoria de lo que estás haciendo: ${error.message}. Tu orden no se vio afectada; búscalo con \`nilo memory:search "consulta"\` si lo necesitas.`), failure: error };
  } finally { clearTimeout(timer); }
}
