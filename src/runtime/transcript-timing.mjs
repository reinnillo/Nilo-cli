import { join } from "node:path";
import { sha256, readJson, writeJsonAtomic } from "#core/json";
import { harnessPaths } from "#core/paths";
import { withLock } from "#core/lock";
import { t } from "#core/texts";
import { recordStages } from "#runtime/timing-ledger";

/** Adaptadores de eventos nativos, sin buscar nombres de comandos en texto libre.
 * `model` mide entre fronteras del transcript, incluye latencia del proveedor.
 * No pretende medir CPU del modelo ni separar red de inferencia.
 */
function events(entry, provider) {
  if (provider === "claude") {
    const content = Array.isArray(entry.message?.content) ? entry.message.content : [];
    return [
      ...(entry.type === "assistant" ? [{ type: "response", id: entry.message?.id ?? entry.uuid }] : []),
      ...content.flatMap((block) => block.type === "tool_use" && entry.type === "assistant"
        ? [{ type: "call", id: block.id, name: block.name }]
        : block.type === "tool_result" && entry.type === "user"
          ? [{ type: "result", id: block.tool_use_id, failed: block.is_error === true }] : []),
      ...(entry.type === "user" && !content.some((block) => block.type === "tool_result") ? [{ type: "start" }] : []),
    ];
  }
  if (provider !== "codex") return [];
  const payload = entry.payload;
  if (entry.type === "event_msg" && payload?.type === "task_started") return [{ type: "start" }];
  if (entry.type !== "response_item") return [];
  if (["function_call", "custom_tool_call"].includes(payload?.type)) return [{ type: "response", id: payload.id ?? payload.call_id },
    { type: "call", id: payload.call_id, name: payload.name }];
  if (["function_call_output", "custom_tool_call_output"].includes(payload?.type)) return [{ type: "result", id: payload.call_id, failed: null }];
  if (payload?.type === "message" && payload.role === "user") return [{ type: "start" }];
  if (payload?.type === "message" && payload.role === "assistant") return [{ type: "response", id: payload.id }];
  return [];
}

/** Estado incremental serializable: una herramienta puede terminar en otra lectura. */
export function transcriptStages(lines, { provider, scope, state = {} }) {
  const pending = new Map(state.pending ?? []);
  const seen = new Set(state.seen ?? []);
  let cursor = state.cursor ?? null;
  let position = state.position ?? 0;
  const stages = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    position += 1;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    const at = entry?.timestamp;
    if (typeof at !== "string" || !Number.isFinite(Date.parse(at))) continue;
    for (const event of events(entry, provider)) {
      if (event.type === "start") {
        if (!pending.size) cursor = at;
      } else if (event.type === "response") {
        const key = `response:${event.id ?? position}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (cursor && !pending.size) {
          stages.push({ id: `${scope}:${key}`, kind: "model", source: `${provider}-transcript`,
            started_at: cursor, ended_at: at, detail: t("intervalo entre eventos del transcript; incluye latencia del proveedor") });
        }
        cursor = null;
      } else if (event.type === "call" && event.id) {
        const key = `tool:${event.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const stage = { id: `${scope}:${key}`, kind: "tool", source: `${provider}-transcript`,
          started_at: at, ended_at: null, tool: event.name ?? null, outcome: "RUNNING" };
        pending.set(event.id, stage);
        stages.push(stage);
      } else if (event.type === "result" && pending.has(event.id)) {
        const stage = pending.get(event.id);
        pending.delete(event.id);
        stages.push({ ...stage, ended_at: at, outcome: event.failed === null ? "REPORTED" : event.failed ? "FAILED" : "COMPLETED" });
        if (!pending.size) cursor = at;
      }
    }
  }
  return { stages, state: { pending: [...pending], seen: [...seen], cursor, position } };
}

export const transcriptScope = (provider, identity, path) => `transcript:${provider}:${identity ?? "unknown"}:${sha256(path).slice(0, 16)}`;

export async function recordTranscriptTiming(root, text, { provider, identity, path, ...context }) {
  const scope = transcriptScope(provider, identity, path);
  const key = sha256(scope);
  const cursorPath = join(harnessPaths(root).runtime, "metrics", "transcripts", `${key}.json`);
  return withLock(harnessPaths(root).locks, `transcript-timing-${key}`, async () => {
    const stored = await readJson(cursorPath).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    // El cursor se refiere al texto que ya leyó el dueño; una sustitución o truncado empieza otra pasada.
    const fresh = !stored || !Number.isInteger(stored.offset) || stored.offset > text.length
      || stored.prefix !== sha256(text.slice(0, stored.offset));
    const offset = fresh ? 0 : stored.offset;
    let complete = text.lastIndexOf("\n") + 1;
    // Un JSON completo sin salto es un evento; un fragmento se conserva para la siguiente parada.
    if (text.slice(complete).trim()) {
      try { JSON.parse(text.slice(complete)); complete = text.length; } catch { /* todavía incompleta */ }
    }
    if (complete <= offset) return [];
    const timing = transcriptStages(text.slice(offset, complete).split("\n"), { provider, scope, state: fresh ? undefined : stored.state });
    const recorded = await recordStages(root, timing.stages.map((stage) => ({ ...stage, ...context })));
    await writeJsonAtomic(cursorPath, { offset: complete, prefix: sha256(text.slice(0, complete)), state: timing.state });
    return recorded;
  });
}
