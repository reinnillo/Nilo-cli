import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { listDelegations } from "#agents/delegation-store";
import { responseUsage } from "#runtime/transcript-usage";
import { addTokens, contextTokens, emptyTokens, totalTokens } from "#runtime/usage-formats";

/**
 * Métricas de cada subagente (S1, 6.0.0).
 *
 * Los subagentes tienen su propia ventana y hacen el trabajo pesado, pero de
 * lo que gastaban no quedaba nada: ni duración, ni turnos, ni herramientas, ni
 * contexto pico. Sin datos no se puede decidir qué rol o qué brief optimizar.
 * Aquí sólo se mide: ningún límite ni bloqueo.
 *
 * El hook SubagentStop de Claude Code da el transcript del subagente y cada
 * parada deja una línea en `.Nilo/runtime/metrics/subagents.jsonl`. Es un log
 * de eventos, no de lanzamientos: un subagente que se detiene y se reanuda para
 * varias veces, y cada parada trae su transcript acumulado. Quien lo lee lo hace
 * por `readSubagentMetrics`, que da una línea por subagente (20.1.0, M1).
 */

export function subagentMetricsPath(root) {
  return join(harnessPaths(root).runtime, "metrics", "subagents.jsonl");
}

/** Texto del primer mensaje: el prompt con que se lanzó el subagente. */
function promptText(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.filter((block) => block?.type === "text").map((block) => block.text).join("\n") : "";
}

/**
 * Lo que dice el transcript de un subagente. Claude Code escribe una respuesta
 * del modelo en varias líneas (una por bloque) con el mismo `message.id` y el
 * mismo `usage`: los turnos y los tokens se cuentan por respuesta, las
 * herramientas por bloque.
 */
export function transcriptMetrics(text) {
  const lines = String(text).split("\n");
  // Los tokens, con el mismo sumador que la sesión principal.
  const responses = responseUsage(lines);
  const tools = {};
  let prompt = null;
  let first = null;
  let last = null;
  let model = null;
  for (const line of lines) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry?.timestamp && !Number.isNaN(Date.parse(entry.timestamp))) {
      first ??= entry.timestamp;
      last = entry.timestamp;
    }
    if (entry?.type === "user" && prompt === null) prompt = promptText(entry.message);
    if (entry?.type !== "assistant" || !entry.message) continue;
    const message = entry.message;
    model = message.model && message.model !== "<synthetic>" ? message.model : model;
    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (block?.type === "tool_use" && block.name) tools[block.name] = (tools[block.name] ?? 0) + 1;
    }
  }
  const totals = emptyTokens();
  let peak = 0;
  for (const usage of responses.values()) {
    addTokens(totals, usage);
    peak = Math.max(peak, contextTokens(usage));
  }
  return { prompt, started_at: first, ended_at: last,
    duration_ms: first && last ? Date.parse(last) - Date.parse(first) : null,
    turns: responses.size, tools: Object.fromEntries(Object.entries(tools).sort(([left], [right]) => left.localeCompare(right))),
    tokens: totals, peak_context: peak, model };
}

/**
 * La delegación de Nilo que lanzó al subagente: el `launch_prompt` lleva su
 * `delegation_id`, así que se busca ese identificador en el prompt, no se
 * deduce el rol del texto.
 */
async function delegationFor(root, prompt) {
  if (!prompt) return null;
  const delegations = await listDelegations(root);
  return delegations.find((delegation) => delegation.delegation_id && prompt.includes(delegation.delegation_id)) ?? null;
}

/** `nilo metrics:subagent:hook`: registra el subagente que terminó. La respuesta del hook es siempre vacía. */
export async function recordSubagentMetrics({ project = ".", input = {} } = {}) {
  const root = await resolveProject(project);
  if (!input.agent_transcript_path) return { recorded: false, reason: "sin agent_transcript_path" };
  const metrics = transcriptMetrics(await readFile(input.agent_transcript_path, "utf8"));
  const delegation = await delegationFor(root, metrics.prompt);
  const { prompt: _prompt, ...measured } = metrics;
  const agentId = input.agent_id ?? null;
  const previous = agentId === null ? 0 : (await readMetricEvents(root)).filter((event) => event.agent_id === agentId).length;
  // Una delegación de bloque no tiene `work_item_id`: lleva su bloque y las units que cubre.
  const line = { agent_id: agentId, agent_type: input.agent_type ?? null, session_id: input.session_id ?? null,
    delegation_id: delegation?.delegation_id ?? null, role: delegation?.to_role ?? null, unit: delegation?.work_item_id ?? null,
    ...(delegation?.block ? { block: delegation.block, units: delegation.work_item_ids ?? [] } : {}),
    stops: previous + 1, ...measured, recorded_at: new Date().toISOString() };
  await mkdir(join(harnessPaths(root).runtime, "metrics"), { recursive: true });
  await appendFile(subagentMetricsPath(root), `${JSON.stringify(line)}\n`, "utf8");
  return { recorded: true, line };
}

/** Lo que consumieron los subagentes ya detenidos de una sesión: cada uno una vez, con su última parada. */
export async function subagentSessionTokens(root, sessionId) {
  const tokens = emptyTokens();
  const lines = (await readSubagentMetrics(root)).filter((line) => sessionId && line.session_id === sessionId);
  for (const line of lines) addTokens(tokens, line.tokens);
  return { tokens, total: totalTokens(tokens), subagents: lines.length };
}

/** Las paradas tal como quedaron en el log, una por SubagentStop. */
async function readMetricEvents(root) {
  const path = subagentMetricsPath(root);
  if (!(await exists(path))) return [];
  return (await readFile(path, "utf8")).split("\n").filter(Boolean).flatMap((line) => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
}

/**
 * Un subagente por línea: de las paradas de un mismo `agent_id` gana la última,
 * que trae el transcript acumulado. Una línea sin `agent_id` no se puede unir a
 * otra y cuenta sola.
 */
export async function readSubagentMetrics(root) {
  const agents = new Map();
  for (const [index, event] of (await readMetricEvents(root)).entries()) {
    const key = event.agent_id ? `agent:${event.agent_id}` : `line:${index}`;
    agents.delete(key);
    agents.set(key, event);
  }
  return [...agents.values()];
}

function aggregate(lines) {
  const numbers = (key) => lines.map((line) => line[key]).filter(Number.isFinite);
  const average = (values) => (values.length ? Math.round(values.reduce((sum, value) => sum + value, 0) / values.length) : null);
  const tools = {};
  for (const line of lines) for (const [name, count] of Object.entries(line.tools ?? {})) tools[name] = (tools[name] ?? 0) + count;
  const tokens = emptyTokens();
  for (const line of lines) addTokens(tokens, line.tokens);
  return { runs: lines.length, avg_duration_ms: average(numbers("duration_ms")), avg_turns: average(numbers("turns")),
    avg_peak_context: average(numbers("peak_context")), max_peak_context: numbers("peak_context").reduce((max, value) => Math.max(max, value), 0),
    tokens, top_tools: Object.entries(tools).sort(([, left], [, right]) => right - left).slice(0, 5).map(([name, count]) => ({ name, count })) };
}

/** `nilo metrics:subagents [--since ISO] [--role ROL]`: resumen por rol de Nilo y por tipo de subagente. */
export async function summarizeSubagentMetrics({ project = ".", since, role } = {}) {
  const root = await resolveProject(project);
  if (since !== undefined && Number.isNaN(Date.parse(since))) throw new Error("--since debe ser una fecha ISO");
  const lines = (await readSubagentMetrics(root))
    .filter((line) => since === undefined || Date.parse(line.recorded_at) >= Date.parse(since))
    .filter((line) => role === undefined || line.role === role);
  const group = (key) => {
    const groups = new Map();
    for (const line of lines) groups.set(line[key] ?? "sin-delegacion", [...(groups.get(line[key] ?? "sin-delegacion") ?? []), line]);
    return Object.fromEntries([...groups.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([name, entries]) => [name, aggregate(entries)]));
  };
  return { source: ".Nilo/runtime/metrics/subagents.jsonl", ...(since ? { since } : {}), ...(role ? { role } : {}),
    total: aggregate(lines), by_role: group("role"), by_type: group("agent_type") };
}
