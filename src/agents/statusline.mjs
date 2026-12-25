import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { harnessPaths } from "#core/paths";
import { occupiedTokens, safeSessionName, sessionContextPath } from "#agents/session-context";
import { t, toOwner } from "#core/texts";
import { liveSubagents } from "#runtime/live-subagents";
import { updateSessionUsage } from "#runtime/transcript-usage";
import { subagentSessionTokens } from "#runtime/subagent-metrics";
import { claudeRateLimits } from "#runtime/usage-formats";
import { recordAccountLimits } from "#runtime/account-limits";
import { sessionAccount } from "#autonomy/machine";
import { clip, clipLength, colorAllowed, painter, visible } from "#core/terminal";

/**
 * La statusline de Nilo (SL4, 7.0.0). Este módulo es dueño de la traducción de
 * la entrada de Claude Code y del render; la plantilla sólo lee stdin, lo
 * importa desde el CLI que la generó y escribe. Hasta 6.x la plantilla
 * replicaba la traducción a mano, así que cada dato nuevo era otra copia.
 *
 *   Nilo {planner} • creacion-componente-btnSubmint → P-000/B-009/U-000 · paso
 *   ctx ▓░░░░░░░░░ 7% de 1M · sesión 1.2M tok (sub 340k) · caché 94% · 5h 23% · 7d 41%
 *
 * Un dato que no llega se omite, nunca se inventa.
 */

const positive = (value) => (Number.isFinite(value) && value > 0 ? value : null);

/** Lo que la statusline deja por sesión de su entrada: la medida real del contexto que lee `next`. */
export function statuslineRecord(input, now = new Date()) {
  const window = positive(input?.context_window?.context_window_size);
  const tokens = occupiedTokens(input?.context_window?.current_usage);
  if (!window || !tokens) return null;
  return { window, tokens, pct: Math.round((tokens / window) * 100), model: input?.model?.id ?? null, at: now.toISOString() };
}

export const compactTokens = (value) => (value >= 1_000_000 ? `${Math.round(value / 100_000) / 10}M`
  : value >= 1000 ? `${Math.round(value / 1000)}k` : String(Math.round(value)));

const percent = (value) => (Number.isFinite(value) ? Math.round(value) : null);
/** `prompt_cache.hit_ratio` llega como fracción; uno mayor que 1 ya es un porcentaje. */
const ratioPercent = (value) => (Number.isFinite(value) ? Math.round(value <= 1 ? value * 100 : value) : null);

const ROLE_COLORS = Object.freeze(["\x1b[35m", "\x1b[34m", "\x1b[33m", "\x1b[32m", "\x1b[36m", "\x1b[31m", "\x1b[95m", "\x1b[94m"]);

/** El color de un rol es estable: sale de su nombre, no del orden en que aparece. */
function roleColor(role) {
  let hash = 0;
  for (const char of String(role)) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return ROLE_COLORS[hash % ROLE_COLORS.length];
}

/**
 * Una línea hecha de tramos con color, recortada sobre su texto visible: el
 * corte cae en frontera de palabra y nunca parte un código de color.
 */
function fitSegments(segments, width, paint) {
  const plain = segments.map((segment) => segment.text).join("");
  const keep = plain.length <= width ? plain.length : width <= 1 ? 0 : clipLength(plain, width);
  let left = keep; let out = "";
  for (const segment of segments) {
    if (left <= 0) break;
    const text = segment.text.slice(0, left);
    left -= text.length;
    out += segment.color ? paint(segment.color, text) : text;
  }
  return keep < plain.length ? `${out}…` : out;
}

/** `{planner, developer×2}` o, sin sitio, `{planner +2}`. */
function rolesLabel(roles, compact) {
  const counts = new Map();
  for (const role of roles) counts.set(role, (counts.get(role) ?? 0) + 1);
  const entries = [...counts.entries()];
  if (!compact) return entries.map(([role, count]) => (count > 1 ? `${role}×${count}` : role));
  const rest = roles.length - 1;
  return rest > 0 ? [entries[0][0], `+${rest}`] : [entries[0][0]];
}

/**
 * Desde 15.0.0 (C1) no hay umbral de relevo: la barra es la ventana entera y el
 * color sólo avisa de que se acerca la compactación del proveedor, que conserva
 * el estado porque `next` se reinyecta al compactar.
 */
const CONTEXT_BANDS = Object.freeze({ yellow: 60, red: 80 });

function barFor(pct) {
  const filled = Math.max(0, Math.min(10, Math.round(pct / 10)));
  const color = pct >= CONTEXT_BANDS.red ? "red" : pct >= CONTEXT_BANDS.yellow ? "yellow" : "green";
  return { text: `${"▓".repeat(filled)}${"░".repeat(10 - filled)}`, color };
}

/**
 * Las dos líneas, para un estado ya reunido. Puro: la prueba fija la salida.
 *
 * `state`: `{ roles, placement, unit, step, context: { pct, window }, session_tokens, subagent_tokens, cache_pct,
 * five_hour_pct, seven_day_pct }`. `columns` limita el ancho visible (sin él, no se recorta).
 */
export function renderStatusline(state = {}, { columns = Infinity, color = true } = {}) {
  const paint = painter(color);
  const roles = state.roles?.length ? state.roles : ["orchestrator"];
  const head = (compact) => {
    const labels = rolesLabel(roles, compact);
    const segments = [{ text: "Nilo", color: "brand" }, { text: " {" }];
    labels.forEach((label, index) => {
      if (index) segments.push({ text: compact ? " " : ", " });
      segments.push({ text: label, color: label.startsWith("+") ? null : roleColor(label.replace(/×\d+$/, "")) });
    });
    segments.push({ text: "}" });
    if (state.placement) {
      const { initiative, phase, block, unit } = state.placement;
      segments.push({ text: " • " }, { text: initiative, color: "bold" }, { text: " → " },
        { text: `${phase}/${block}/`, color: "dim" }, { text: unit ?? "?", color: "bold" });
    } else if (state.unit) segments.push({ text: " • " }, { text: state.unit, color: "bold" });
    // Una sesión que no trabaja la cola (SES1, 1.4.0) no tiene unit: se dice a qué viene.
    else if (state.purpose) segments.push({ text: " • " }, { text: state.purpose, color: "dim" });
    return segments;
  };
  const width = (segments) => segments.reduce((sum, segment) => sum + segment.text.length, 0);
  let segments = head(false);
  if (width(segments) > columns) segments = head(true);
  // El paso va detrás, recortado en una palabra; sin sitio para algo legible, no va.
  if (state.step) {
    const room = columns - width(segments) - 3;
    if (columns === Infinity || room >= 8) segments.push({ text: ` · ${columns === Infinity ? state.step : clip(state.step, room)}` });
  }
  const first = fitSegments(segments, columns, paint);

  const fields = [];
  if (state.context && Number.isFinite(state.context.pct)) {
    const bar = barFor(state.context.pct);
    fields.push(t`ctx ${paint(bar.color, bar.text)} ${state.context.pct}% de ${compactTokens(state.context.window)}`);
  } else fields.push(t("ctx sin medir"));
  if (Number.isFinite(state.session_tokens)) {
    fields.push(t`sesión ${compactTokens(state.session_tokens)} tok${Number.isFinite(state.subagent_tokens) && state.subagent_tokens > 0 ? ` (sub ${compactTokens(state.subagent_tokens)})` : ""}`);
  }
  if (Number.isFinite(state.cache_pct)) fields.push(t`caché ${state.cache_pct}%`);
  for (const [label, value] of [["5h", state.five_hour_pct], ["7d", state.seven_day_pct]]) {
    if (Number.isFinite(value)) fields.push(`${label} ${value >= 80 ? paint("red", `${value}%`) : `${value}%`}`);
  }
  // Sin sitio, se caen los campos del final; el contexto siempre queda.
  let second = fields.join(" · ");
  while (visible(second) > columns && fields.length > 1) { fields.pop(); second = fields.join(" · "); }
  return `${first}\n${second}`;
}

/** Lo que el hook de contexto dejó de esta sesión, que es lo que pinta la barra. */
const barPath = (root, sessionId) => { const safe = safeSessionName(sessionId); return safe ? join(harnessPaths(root).runtime, "context", `hook-${safe}.json`) : null; };

/**
 * El paso de la barra al terminar el turno (EI3, 1.8.0). El hook de contexto
 * sólo corre al empezarlo, así que una unit cerrada en él se quedaba pintada.
 * Con la decisión que el fin de turno ya calculó se pone ésa; si no la calculó,
 * se calla el paso de una unit que ya no está abierta (`isOpen`). Sin foto del
 * hook no hay barra que corregir.
 */
export async function settleStatusline(root, sessionId, { payload = null, isOpen }) {
  const path = barPath(root, sessionId);
  const seen = path ? await readJsonFile(path) : null;
  if (!seen) return false;
  if (!payload && (!seen.unit || await isOpen(seen.unit))) return false;
  const active = payload?.active ?? null;
  const next = { ...seen, unit: active?.unit_id ?? null, step: payload?.next?.for_owner ?? payload?.next?.do ?? null, placement: active?.placement ?? null,
    initiative_size: active?.initiative_size ?? null, actor_role: active?.actor_role ?? null };
  await writeFile(`${path}.${process.pid}.tmp`, JSON.stringify(next), "utf8");
  await rename(`${path}.${process.pid}.tmp`, path);
  return true;
}

async function readJsonFile(path) {
  try { return JSON.parse(await readFile(path, "utf8")); } catch { return null; }
}

/**
 * Reúne el estado de la sesión y lo pinta. Deja la medida real del contexto
 * (que lee `next`) y suma lo consumido del transcript; lo demás lo lee de lo
 * que dejaron el hook de contexto y el registro de subagentes, porque la
 * statusline se pinta muy a menudo y no puede recalcular `next`.
 */
export const paintStatusline = (options) => toOwner(() => painted(options));
async function painted({ root, input = {}, env = {}, now = new Date() } = {}) {
  const safe = safeSessionName(input.session_id);
  const measured = statuslineRecord(input, now);
  if (safe && measured) {
    const path = sessionContextPath(root, input.session_id);
    await mkdir(join(path, ".."), { recursive: true });
    // Atómica: el hook puede leer mientras la statusline escribe.
    await writeFile(`${path}.${process.pid}.tmp`, JSON.stringify(measured), "utf8");
    await rename(`${path}.${process.pid}.tmp`, path);
  }
  // Lo que queda de cupo en la cuenta (MC5, 1.7.3): lo enseñan la vista y `account:list`. No poder guardarlo no quita la barra.
  const limits = claudeRateLimits(input.rate_limits);
  if (limits) await sessionAccount("claude", env).then((account) => recordAccountLimits({ provider: "claude", account, windows: limits.windows, source: "statusline" }, { env, now })).catch(() => null);
  const hook = safe ? await readJsonFile(barPath(root, input.session_id)) : null;
  const registry = safe ? await liveSubagents(root, input.session_id) : { agents: [], pending_review: [] };
  // Con un registro antiguo sin revisar, la lista puede estar incompleta: se dice, no se pinta vacía (C3, 21.0.0).
  const live = [...registry.agents, ...registry.pending_review.map(() => ({ role: t("registro por revisar") }))];
  const usage = safe ? await updateSessionUsage(root, input.session_id, input.transcript_path) : null;
  const sub = safe ? await subagentSessionTokens(root, input.session_id) : null;
  const state = {
    roles: live.length ? live.map((agent) => agent.role ?? agent.agent_type ?? t("subagente")) : hook?.actor_role ? [hook.actor_role] : [],
    placement: hook?.placement ?? null, unit: hook?.unit ?? null, step: hook?.step ?? null, purpose: hook?.purpose ?? null,
    context: measured ? { pct: measured.pct, window: measured.window } : null,
    session_tokens: usage?.total ?? null, subagent_tokens: sub?.subagents ? sub.total : null,
    cache_pct: ratioPercent(input.prompt_cache?.hit_ratio),
    five_hour_pct: percent(input.rate_limits?.five_hour?.used_percentage), seven_day_pct: percent(input.rate_limits?.seven_day?.used_percentage),
  };
  const columns = Number.parseInt(env.COLUMNS, 10);
  return renderStatusline(state, { columns: Number.isFinite(columns) && columns > 0 ? columns : Infinity,
    color: colorAllowed(env) });
}
