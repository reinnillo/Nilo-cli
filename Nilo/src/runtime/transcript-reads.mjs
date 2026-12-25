import { isAbsolute, join, relative, resolve } from "node:path";
import { readJson, sha256, writeJsonAtomic } from "#core/json";
import { harnessPaths } from "#core/paths";
import { anthropicTokens, contextTokens } from "#runtime/usage-formats";

/**
 * Qué ficheros lee un agente y cuáles relee (X0, 1.8.0), sacado de su transcript.
 * Hasta 1.7.5 se contaban herramientas, no rutas: que los agentes releen mucho era
 * una suposición. Aquí sólo se mide.
 *
 * - Una lectura es la herramienta de leer del anfitrión o la parte de una orden que
 *   enseña un fichero (`cat`, `sed -n`, `head`, `tail`, `nl`, `Get-Content`). Si la orden
 *   hace algo más cuenta en `commands` y su lectura en `unsized`: no se sabe qué parte de
 *   la salida es suya. Lo que lea un programa por dentro no se ve.
 * - Su rango son las líneas que devolvió. Releer es volver a pedir líneas ya leídas sin
 *   haber cambiado el fichero entre medias; de una lectura que sólo se solapa cuenta su parte.
 * - `tokens` se mide donde se puede: lo que creció el contexto en los turnos que sólo
 *   leyeron, y `tokens_bytes`, lo que leyeron esos turnos. Lo demás no se estima.
 * - Un fichero de fuera del proyecto cuenta en `outside` y no se nombra.
 */

/** Los ficheros que se guardan por agente, los que más ocupan. */
const MAX_FILES = 60;
const EDITS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const SHELLS = new Set(["Bash", "PowerShell", "exec_command", "shell", "shell_command", "local_shell"]);
const UNCHANGED = /^File unchanged since last read/;

const empty = () => ({ calls: 0, rereads: 0, bytes: 0, reread_bytes: 0, duration_ms: 0, tokens: 0, tokens_bytes: 0, outside: 0, unsized: 0, commands: 0 });
const text = (content) => typeof content === "string" ? content
  : Array.isArray(content) ? content.map((block) => (typeof block === "string" ? block : block?.text ?? "")).join("") : "";
const lineCount = (value) => (value ? value.replace(/\n$/, "").split("\n").length : 0);

/** Los segmentos de una orden de shell, cada uno con sus palabras y si lo sigue una tubería. Null si lleva algo que no se sabe leer. */
function segments(command) {
  if (/[<>`]|\$\(/.test(command.replace(/2>(&1|\/dev\/null|\$null)/g, ""))) return null;
  const found = []; let words = []; let word = null;
  const close = (piped) => { if (word !== null) words.push(word); if (words.length) found.push({ words, piped }); words = []; word = null; };
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index];
    if (char === "'" || char === '"') {
      const end = command.indexOf(char, index + 1);
      if (end === -1) return null;
      word = (word ?? "") + command.slice(index + 1, end); index = end;
    } else if (char === ";" || char === "\n" || char === "&" || char === "|") {
      const double = command[index + 1] === char;
      if (double) index += 1;
      close(char === "|" && !double);
    } else if (/\s/.test(char)) { if (word !== null) { words.push(word); word = null; } } else word = (word ?? "") + char;
  }
  close(false);
  return found;
}

/** Lo que enseña un segmento: `{ paths, from }` (`from` null si no se sabe la primera línea), o null si no es una lectura. */
function shownBy(words) {
  const [name, ...rest] = words; const command = name.toLowerCase();
  if (command === "sed") {
    const range = /^(\d+)(?:,(\d+|\$))?p$/.exec(rest[1] ?? "");
    return rest[0] === "-n" && range && rest.length > 2 ? { paths: rest.slice(2), from: Number(range[1]) } : null;
  }
  if (!["cat", "nl", "head", "tail", "get-content", "gc", "type"].includes(command)) return null;
  const paths = [];
  for (let index = 0; index < rest.length; index += 1) {
    const word = rest[index];
    if (/^-(n|c|totalcount|tail|first|last|head|encoding)$/i.test(word)) { index += 1; continue; }
    if (/^-(path|literalpath)$/i.test(word) || word.startsWith("-") || /^2>/.test(word)) continue;
    paths.push(word);
  }
  const fromEnd = command === "tail" || rest.some((word) => /^-(tail|last)$/i.test(word));
  return paths.length ? { paths, from: fromEnd ? null : 1 } : null;
}

/**
 * Lo que lee una orden: `{ reads, only }`. `only` dice que no hace nada más, y entonces
 * su salida entera es de esas lecturas. `cat F | head -40` es leer; `cat F | grep X`, leer
 * una parte que no se sabe cuál es.
 */
function shellReads(command, cwd) {
  const reads = []; let base = cwd; let only = true;
  const parts = segments(command);
  if (!parts) return { reads, only: false };
  for (let index = 0; index < parts.length; index += 1) {
    const { words } = parts[index];
    if (words[0] === "cd" && words.length === 2) { base = resolve(base, words[1]); continue; }
    const shown = shownBy(words);
    let whole = true;
    while (parts[index].piped && index + 1 < parts.length) { index += 1; whole &&= ["head", "nl", "cat"].includes(parts[index].words[0]); }
    // Una variable o un patrón no dicen qué fichero es.
    const paths = (shown?.paths ?? []).filter((path) => !/[$*?{]/.test(path));
    if (!paths.length || paths.length !== shown.paths.length || !whole) only = false;
    for (const path of paths) reads.push({ path: resolve(base, path), from: shown.from });
  }
  // Con varios ficheros, o con algo más, no se sabe qué parte de la salida es de cada uno.
  return { reads: reads.map((read) => ({ ...read, alone: only && reads.length === 1 })), only: only && reads.length > 0 };
}

/** Lo que hace una llamada: `{ reads }`, `{ edits }` o nada que cuente. */
function callOf(name, input, cwd) {
  if (name === "Read" && input?.file_path) return { reads: [{ path: resolve(cwd, input.file_path), from: Number(input.offset) || 1, alone: true }] };
  if (EDITS.has(name)) return { edits: [resolve(cwd, input?.file_path ?? input?.notebook_path ?? ".")] };
  if (name === "apply_patch") return { edits: [...String(input ?? "").matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)].map(([, path]) => resolve(cwd, path.trim())) };
  if (!SHELLS.has(name)) return {};
  const raw = input?.command ?? input?.cmd;
  // Codex lanza `["bash", "-lc", "orden"]`.
  const command = Array.isArray(raw) ? raw.at(-1) : raw;
  const { reads, only } = typeof command === "string" ? shellReads(command, input?.workdir ? resolve(cwd, input.workdir) : cwd) : { reads: [], only: false };
  return { ...(reads.length ? { reads } : {}), command: !only };
}

/** Los sucesos de una línea, sin distinguir de qué anfitrión es. */
function eventsOf(entry, provider) {
  if (provider === "claude") {
    const { message } = entry; const content = Array.isArray(message?.content) ? message.content : [];
    if (entry.type === "assistant") return [...(message?.usage ? [{ type: "response", id: message.id, usage: anthropicTokens(message.usage) }] : []),
      ...content.filter((block) => block.type === "tool_use").map((block) => ({ type: "call", id: block.id, name: block.name, input: block.input }))];
    if (entry.type !== "user") return [];
    const results = content.filter((block) => block.type === "tool_result").map((block) => ({ type: "result", id: block.tool_use_id, failed: block.is_error === true, text: text(block.content) }));
    // Lo que escribe una persona también hace crecer el contexto.
    return results.length ? results : [{ type: "message" }];
  }
  const payload = entry.type === "response_item" ? entry.payload : null;
  if (payload?.type === "function_call") { let input = null; try { input = JSON.parse(payload.arguments); } catch { /* argumentos a medias: no se sabe qué leyó */ } return [{ type: "call", id: payload.call_id, name: payload.name, input }]; }
  if (payload?.type === "custom_tool_call") return [{ type: "call", id: payload.call_id, name: payload.name, input: payload.input }];
  if (["function_call_output", "custom_tool_call_output"].includes(payload?.type)) return [{ type: "result", id: payload.call_id, failed: false, text: text(payload.output) }];
  return [];
}

/** Cuántas líneas de [from, to] están ya en `ranges`, disjuntos y en orden. */
const covered = (ranges, from, to) => ranges.reduce((sum, [start, end]) => sum + Math.max(0, Math.min(to, end) - Math.max(from, start) + 1), 0);

/** `ranges` con [from, to] añadido. */
function joined(ranges, from, to) {
  const result = [];
  for (const range of [...ranges, [from, to]].sort(([left], [right]) => left - right)) {
    const last = result.at(-1);
    if (last && range[0] <= last[1] + 1) last[1] = Math.max(last[1], range[1]); else result.push([...range]);
  }
  return result;
}

/**
 * Las lecturas de unas líneas de transcript sumadas a `state`, que se puede guardar y
 * continuar: `{ totals, files, … }`. `root` es el proyecto.
 */
export function transcriptReads(lines, { provider, root, state = null }) {
  const current = state ?? { totals: empty(), files: {}, pending: {}, seen: [], turn: null, cwd: null };
  const { totals, files, pending } = current; const seen = new Set(current.seen);
  for (const line of lines) {
    let entry; try { entry = JSON.parse(line); } catch { continue; }
    if (!entry || typeof entry !== "object") continue;
    current.cwd = entry.cwd ?? entry.payload?.cwd ?? current.cwd;
    const at = Date.parse(entry.timestamp ?? "");
    for (const event of eventsOf(entry, provider)) {
      if (event.type === "message") { if (current.turn) current.turn.only = false; }
      if (event.type === "response" && current.turn?.id !== event.id) {
        const context = contextTokens(event.usage); const { turn } = current;
        const grown = turn ? context - turn.context - (turn.output ?? 0) : 0;
        if (turn?.only && turn.bytes && grown > 0) { totals.tokens += grown; totals.tokens_bytes += turn.bytes; }
        current.turn = { id: event.id, context, output: event.usage.output, only: true, bytes: 0 };
      }
      if (event.type === "call" && event.id && !seen.has(event.id)) {
        seen.add(event.id);
        const call = callOf(event.name, event.input, current.cwd ?? root);
        if ((!call.reads || call.command) && current.turn) current.turn.only = false;
        if (call.command) totals.commands += 1;
        for (const path of call.edits ?? []) { const own = files[inside(root, path)]; if (own) { own.lines = []; own.known = false; } }
        if (call.reads) pending[event.id] = { reads: call.reads, only: !call.command, at: Number.isFinite(at) ? at : null };
      }
      if (event.type !== "result" || !pending[event.id]) continue;
      const { reads, only, at: started } = pending[event.id]; delete pending[event.id];
      if (event.failed) { if (current.turn) current.turn.only = false; continue; }
      const bytes = Buffer.byteLength(event.text); const count = lineCount(event.text);
      if (only) {
        totals.bytes += bytes; totals.duration_ms += started !== null && at > started ? at - started : 0;
        if (current.turn) current.turn.bytes += bytes;
      }
      for (const read of reads) {
        totals.calls += 1;
        const path = inside(root, read.path);
        if (path === null) { totals.outside += 1; continue; }
        const file = files[path] ??= { calls: 0, rereads: 0, bytes: 0, reread_bytes: 0, lines: [], known: false };
        file.calls += 1; const { known } = file; file.known = true;
        // El anfitrión ya sabía que no cambió y no lo volvió a dar.
        if (UNCHANGED.test(event.text)) { file.rereads += 1; totals.rereads += 1; continue; }
        if (!read.alone) { totals.unsized += 1; if (known) { file.rereads += 1; totals.rereads += 1; } continue; }
        file.bytes += bytes;
        if (read.from === null || !count) continue;
        const to = read.from + count - 1; const again = covered(file.lines, read.from, to);
        if (again) { const share = Math.round(bytes * again / count); file.rereads += 1; file.reread_bytes += share; totals.rereads += 1; totals.reread_bytes += share; }
        file.lines = joined(file.lines, read.from, to);
      }
    }
  }
  current.seen = [...seen];
  return current;
}

/** La ruta dentro del proyecto, con `/`, o null si está fuera. */
function inside(root, path) {
  const child = relative(root, path);
  return child && !child.startsWith("..") && !isAbsolute(child) ? child.replaceAll("\\", "/") : null;
}

/** El detalle de un agente, por la clave de su medición (`agent:…`, `session:…`). */
const readsPath = (root, key) => join(harnessPaths(root).runtime, "metrics", "reads", `${sha256(key).slice(0, 24)}.json`);

/**
 * Guarda lo leído por un agente y devuelve sus totales, para su medición. El detalle va
 * aparte y se sustituye: una sesión se mide en cada turno y su lista de ficheros en el
 * registro de consumo lo multiplicaría.
 */
export async function recordReads(root, key, reads) {
  const { files, files_omitted: omitted, ...totals } = readsSummary(reads);
  if (files.length) await writeJsonAtomic(readsPath(root, key), { schema_version: "1.0.0", key, files, ...(omitted ? { files_omitted: omitted } : {}) });
  return totals;
}

/** Las mediciones con su detalle de lecturas; una sin él se queda con sus totales. */
export async function withReadFiles(root, entries) {
  return Promise.all(entries.filter((entry) => entry.reads && entry.key).map(async (entry) => {
    const { files } = await readJson(readsPath(root, entry.key)).catch((error) => { if (error.code === "ENOENT") return { files: [] }; throw error; });
    return { ...entry, reads: { ...entry.reads, files } };
  }));
}

/** Totales y ficheros de una medida. */
export function readsSummary({ totals, files }) {
  const all = Object.entries(files).sort(([, left], [, right]) => right.bytes - left.bytes);
  return { ...totals, files: all.slice(0, MAX_FILES).map(([path, { known: _known, ...file }]) => ({ path, ...file })), ...(all.length > MAX_FILES ? { files_omitted: all.length - MAX_FILES } : {}) };
}

const percent = (part, whole) => (whole ? Math.round((part / whole) * 1000) / 10 : null);

/**
 * Lecturas por rol y por unit, de las mediciones que las traen. `reread` es lo que un agente
 * pidió dos veces; `known`, lo que ya había leído otro agente de su misma unit o la sesión
 * que lo lanzó (en bytes, donde se sabe el tamaño, y en ficheros). `tokens_per_kb` es lo medido; los tokens de lo repetido no se miden aparte.
 */
export function summarizeReads(entries) {
  const measured = entries.filter((entry) => entry.reads).sort((left, right) => String(left.started_at ?? "").localeCompare(String(right.started_at ?? "")));
  const groups = { by_role: new Map(), by_unit: new Map() }; const paths = new Map(); const total = [];
  for (const [index, entry] of measured.entries()) {
    const units = entry.unit ? [entry.unit] : entry.units ?? [];
    // La sesión empezó antes que los agentes que lanza, aunque su medición no lo diga.
    const before = measured.filter((other, position) => (position < index && units.length && [other.unit, ...other.units ?? []].some((unit) => units.includes(unit)))
      || (other.source === "session" && entry.source !== "session" && other.session_id && other.session_id === entry.session_id));
    let known = 0; let knownFiles = 0;
    for (const file of entry.reads.files) {
      const others = before.flatMap((other) => other.reads.files.filter((candidate) => candidate.path === file.path));
      if (others.length) knownFiles += 1;
      const lines = others.flatMap((candidate) => candidate.lines).reduce((ranges, [from, to]) => joined(ranges, from, to), []);
      const own = file.lines.reduce((sum, [from, to]) => sum + to - from + 1, 0);
      if (own) known += (file.bytes - file.reread_bytes) * (file.lines.reduce((sum, [from, to]) => sum + covered(lines, from, to), 0) / own);
      const seen = paths.get(file.path) ?? { path: file.path, agents: 0, calls: 0, rereads: 0, bytes: 0 };
      seen.agents += 1; seen.calls += file.calls; seen.rereads += file.rereads; seen.bytes += file.bytes; paths.set(file.path, seen);
    }
    const row = { ...entry.reads, known_bytes: Math.round(known), files: entry.reads.files.length, known_files: knownFiles };
    total.push(row);
    for (const [kind, key] of [["by_role", entry.role ?? "sin-delegacion"], ...units.map((unit) => ["by_unit", unit])]) groups[kind].set(key, [...groups[kind].get(key) ?? [], row]);
  }
  const add = (rows) => {
    const sum = Object.fromEntries([...Object.keys(empty()), "known_bytes", "files", "known_files"].map((key) => [key, rows.reduce((value, row) => value + (row[key] ?? 0), 0)]));
    const { tokens, tokens_bytes: measuredBytes, ...rest } = sum;
    return { agents: rows.length, ...rest, reread_percent: percent(sum.reread_bytes, sum.bytes), known_percent: percent(sum.known_bytes, sum.bytes), known_files_percent: percent(sum.known_files, sum.files), tokens_per_kb: measuredBytes ? Math.round(tokens / (measuredBytes / 1024)) : null };
  };
  const table = (map) => Object.fromEntries([...map].sort(([left], [right]) => left.localeCompare(right)).map(([key, rows]) => [key, add(rows)]));
  return { ...add(total), by_role: table(groups.by_role), by_unit: table(groups.by_unit), top_files: [...paths.values()].sort((left, right) => right.agents - left.agents || right.bytes - left.bytes).slice(0, 10) };
}
