import { readFile } from "node:fs/promises";
import { resolveProject } from "#core/paths";
import { delegationOfPrompt, listDelegations } from "#agents/delegation-store";
import { modelMismatch } from "#agents/roles";
import { t } from "#core/texts";
import { lastModel, responseUsage } from "#runtime/transcript-usage";
import { addTokens, codexRolloutUsage, contextTokens, emptyTokens, totalTokens } from "#runtime/usage-formats";
import { readUsage, recordUsage } from "#runtime/usage-ledger";
import { getWorkItem } from "#work/work-items";
import { recordReads, summarizeReads, transcriptReads, withReadFiles } from "#runtime/transcript-reads";
import { recordTranscriptTiming } from "#runtime/transcript-timing";
import { sessionAccount } from "#autonomy/machine";

/**
 * Métricas de cada subagente (S1, 6.0.0).
 *
 * Los subagentes tienen su propia ventana y hacen el trabajo pesado, pero de
 * lo que gastaban no quedaba nada: ni duración, ni turnos, ni herramientas, ni
 * contexto pico. Sin datos no se puede decidir qué rol o qué brief optimizar.
 * Aquí sólo se mide: ningún límite ni bloqueo.
 *
 * El hook SubagentStop de Claude Code, y el de Codex (HK2, 1.8.6), da el transcript del subagente y cada
 * parada deja una medición en el registro de consumo (`#runtime/usage-ledger`,
 * L2, 22.1.0) con `source: subagent`. Un subagente que se detiene y se reanuda
 * para varias veces, y cada parada trae su transcript acumulado: el registro se
 * queda con la última de su `agent_id` (M1, 20.1.0). Hasta 22.0.0 escribía su
 * propio `subagents.jsonl`; `upgrade` a 22.1.0 lo pasa al registro.
 */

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
  for (const line of lines) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry?.timestamp && !Number.isNaN(Date.parse(entry.timestamp))) {
      first ??= entry.timestamp;
      last = entry.timestamp;
    }
    if (entry?.type === "user" && prompt === null) prompt = promptText(entry.message);
    if (entry?.type !== "assistant" || !entry.message) continue;
    for (const block of Array.isArray(entry.message.content) ? entry.message.content : []) {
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
    tokens: totals, peak_context: peak, model: lastModel(lines) };
}

/**
 * Lo mismo de un subagente de Codex (HK2, 1.8.6), desde el registro que da su aviso de fin (contrastado con 0.180.0): los tokens
 * son los acumulados de su conversación, que empieza con él. Sin turnos medidos, `tokens` es null.
 */
export function codexTranscriptMetrics(text) {
  const tools = {};
  let first = null;
  let last = null;
  let peak = 0;
  for (const line of String(text).split("\n")) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry?.timestamp && !Number.isNaN(Date.parse(entry.timestamp))) { first ??= entry.timestamp; last = entry.timestamp; }
    const { type, name, info } = entry?.payload ?? {};
    if (entry?.type === "response_item" && ["function_call", "custom_tool_call"].includes(type) && name) tools[name] = (tools[name] ?? 0) + 1;
    if (entry?.type === "event_msg" && type === "token_count") peak = Math.max(peak, info?.last_token_usage?.input_tokens ?? 0);
  }
  const usage = codexRolloutUsage(text);
  return { started_at: first, ended_at: last, duration_ms: first && last ? Date.parse(last) - Date.parse(first) : null, turns: usage?.turns ?? null,
    tools: Object.fromEntries(Object.entries(tools).sort(([left], [right]) => left.localeCompare(right))), tokens: usage?.tokens ?? null, peak_context: peak, model: usage?.model ?? null };
}

/**
 * El fin de un subagente cuyo transcript no existe (MS1, 1.7.4). Claude Code
 * termina también agentes suyos, que ni anuncia al arrancar ni dejan transcript:
 * de ésos no hay nada que medir. Uno que Nilo conoce (`known`, o el de una
 * delegación) queda sin medir, con su motivo, y cuenta en la cobertura.
 */
async function recordWithoutTranscript(root, input, { known, provider, env }) {
  const agentId = input.agent_id ?? null;
  const delegation = agentId ? (await listDelegations(root)).find((entry) => entry.runtime_agent_id === agentId) ?? null : null;
  if (!known && !delegation) return { recorded: false, reason: t("un agente del host que Nilo no lanzó, sin transcript") };
  // Una parada anterior sí se midió: sus tokens son lo último que se sabe, y no se borran.
  const previous = agentId ? (await readSubagentMetrics(root)).find((entry) => entry.agent_id === agentId) ?? null : null;
  if (previous?.tokens) return { recorded: false, reason: t("su última parada ya está medida") };
  const line = await recordUsage(root, { source: "subagent", provider, account: await sessionAccount(provider, env), agent_id: agentId,
    agent_type: input.agent_type ?? null, session_id: input.session_id ?? null, delegation_id: delegation?.delegation_id ?? null,
    role: delegation?.to_role ?? null, unit: delegation?.work_item_id ?? null, stops: (previous?.stops ?? 0) + 1,
    unmeasured: t`el transcript del subagente no existe: ${input.agent_transcript_path}` });
  return { recorded: true, line };
}

/**
 * `nilo metrics:subagent:hook`: registra el subagente que terminó. La respuesta
 * del hook es siempre vacía. `known` dice si Nilo lo vio arrancar o le soltó un claim.
 */
export async function recordSubagentMetrics({ project = ".", input = {}, known = false, provider = "claude", env = process.env } = {}) {
  const root = await resolveProject(project);
  if (!input.agent_transcript_path) return { recorded: false, reason: t("sin agent_transcript_path") };
  let transcript;
  try { transcript = await readFile(input.agent_transcript_path, "utf8"); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    return recordWithoutTranscript(root, input, { known, provider, env });
  }
  const { prompt = null, ...measured } = provider === "codex" ? codexTranscriptMetrics(transcript) : transcriptMetrics(transcript);
  const agentId = input.agent_id ?? null;
  // En Codex la delegación ya consta por su id desde que arrancó.
  const delegation = prompt ? delegationOfPrompt(await listDelegations(root), prompt)
    : provider === "codex" && agentId ? (await listDelegations(root)).filter((entry) => entry.runtime_agent_id === agentId).at(-1) ?? null : null;
  await recordTranscriptTiming(root, transcript, { provider, identity: agentId, path: input.agent_transcript_path,
    session_id: input.session_id ?? null, unit: delegation?.work_item_id ?? null, delegation: delegation?.delegation_id ?? null });
  const previous = agentId === null ? null : (await readSubagentMetrics(root)).find((entry) => entry.agent_id === agentId) ?? null;
  // Una delegación de bloque no tiene `work_item_id`: lleva su bloque y las units que cubre.
  const units = delegation?.work_item_id ? [delegation.work_item_id] : delegation?.work_item_ids ?? [];
  const initiative = units.length ? (await getWorkItem(root, units[0]).catch(() => null))?.initiative_id ?? null : null;
  const line = await recordUsage(root, { source: "subagent", provider, account: await sessionAccount(provider, env), agent_id: agentId, agent_type: input.agent_type ?? null,
    session_id: input.session_id ?? null, delegation_id: delegation?.delegation_id ?? null, role: delegation?.to_role ?? null, initiative,
    unit: delegation?.work_item_id ?? null, ...(delegation?.block ? { block: delegation.block, units: delegation.work_item_ids ?? [] } : {}),
    // Perfil, esfuerzo y ejecutor de su delegación (M0, 22.5.0): sin delegación, sin ellos.
    ...(delegation ? { profile: delegation.role_profile?.profile ?? null, effort: delegation.effort ?? null,
      executor: `${delegation.executor?.provider ?? provider}:${delegation.executor?.surface ?? "subagent"}` } : {}),
    expected_model: delegation?.model ?? null, model_source: delegation?.model_source ?? null,
    model_mismatch: modelMismatch(provider, delegation?.model, measured.model),
    stops: (previous?.stops ?? 0) + 1, ...measured, ...(agentId ? { reads: await recordReads(root, `agent:${agentId}`, transcriptReads(transcript.split("\n"), { provider, root })) } : {}) });
  return { recorded: true, line };
}

/** Lo que consumieron los subagentes ya detenidos de una sesión: cada uno una vez, con su última parada. */
export async function subagentSessionTokens(root, sessionId) {
  const tokens = emptyTokens();
  const lines = sessionId ? await readSubagentMetrics(root, { session: sessionId }) : [];
  for (const line of lines) addTokens(tokens, line.tokens);
  return { tokens, total: totalTokens(tokens), subagents: lines.length };
}

/**
 * Un subagente por línea: de las paradas de un mismo `agent_id` gana la última,
 * que trae el transcript acumulado; una sin `agent_id` cuenta sola. La regla es
 * la del registro de consumo (`readUsage`), no una copia.
 */
export async function readSubagentMetrics(root, filter = {}) {
  return readUsage(root, { ...filter, source: "subagent" });
}

/** La última medición de cada ejecución es la autoridad del aviso; no hay un segundo registro que pueda quedar obsoleto. */
export async function subagentModelWarnings(root) {
  return (await readSubagentMetrics(root)).filter((entry) => entry.model_mismatch === true).map((entry) => ({
    agent_id: entry.agent_id, delegation_id: entry.delegation_id, role: entry.role,
    expected_model: entry.expected_model, model: entry.model, model_source: entry.model_source,
    detail: t`la delegación esperaba ${entry.expected_model}, pero el subagente corrió ${entry.model}`,
  }));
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
  const lines = await readSubagentMetrics(root, { since, role });
  // Lo que se relee (X0, 1.8.0) se ve también entre la sesión y los agentes que lanza.
  const reads = summarizeReads(await withReadFiles(root, [...lines, ...(role ? [] : await readUsage(root, { since, source: "session" }))]));
  const group = (key) => {
    const groups = new Map();
    for (const line of lines) {
      const name = line[key] ?? "sin-delegacion";
      if (groups.has(name)) groups.get(name).push(line); else groups.set(name, [line]);
    }
    return Object.fromEntries([...groups.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([name, entries]) => [name, aggregate(entries)]));
  };
  return { source: ".Nilo/runtime/metrics/usage.jsonl", ...(since ? { since } : {}), ...(role ? { role } : {}),
    total: aggregate(lines), by_role: group("role"), by_type: group("agent_type"), ...(reads.agents ? { reads } : {}) };
}
