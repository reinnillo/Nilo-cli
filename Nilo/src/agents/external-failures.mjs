/**
 * Por qué terminó un run de agente externo (K1, 21.3.0): una sola taxonomía.
 *
 * Hasta 21.2.x cualquier final se reducía al código de salida: un cupo
 * agotado, una sesión caducada y un error cualquiera quedaban `FAILED`, y nada
 * impedía relanzar al proveedor agotado. Aquí cada final tiene su clase, y cada
 * clase su consecuencia (la pausa del proveedor, K3; lo que propone `next`, K4):
 *
 * - `COMPLETED`: la CLI terminó bien (y, con `--write`, dejó algo).
 * - `EMPTY`: terminó bien con `--write` sin dejar nada (#97, 21.2.1).
 * - `EXHAUSTED`: el proveedor agotó el cupo de la cuenta; con `resets_at` si lo dice.
 * - `AUTH`: la sesión de la cuenta en esa CLI no está iniciada o caducó.
 * - `UNAVAILABLE`: la CLI no arrancó o el servicio del proveedor no respondió.
 * - `TIMED_OUT`: Nilo lo detuvo al cumplirse su plazo.
 * - `INTERRUPTED`: murió quien lo lanzó (K2).
 * - `FAILED`: cualquier otro error, también un mensaje que no se reconoce.
 *
 * El orden de las fuentes es el de su fiabilidad: la salida estructurada de la
 * CLI (los eventos JSONL de Codex, el resultado JSON de Claude), después el
 * código de salida, y sólo al final los patrones de texto que el catálogo
 * declara por proveedor (con la versión con que se contrastaron). Un texto que
 * no casa con ninguno es `FAILED`: nunca un agotado inventado. Los patrones se
 * aplican al mensaje de error de la CLI y, sólo si no dio ninguno, a su stderr:
 * en un run sano de Codex 0.159.0 el stderr trae un `AuthRequired` de un
 * servidor MCP ajeno a la tarea.
 */
export const RUN_ENDINGS = Object.freeze(["COMPLETED", "EMPTY", "EXHAUSTED", "AUTH", "UNAVAILABLE", "TIMED_OUT", "INTERRUPTED", "FAILED"]);

/** Las clases que el estado de un proveedor recuerda (K3): no se relanza mientras duran. */
export const PAUSING_ENDINGS = Object.freeze(["EXHAUSTED", "AUTH"]);

const json = (text) => { try { return JSON.parse(text); } catch { return null; } };

/**
 * Lo que dice la salida estructurada de una CLI: el id de su sesión (para
 * reanudarla), su último mensaje, si terminó en error y con qué mensaje y
 * estado HTTP. null si la CLI no la da (o no la dio: murió antes).
 */
export function parseStructured(format, stdout) {
  if (format === "codex-jsonl") {
    const events = String(stdout ?? "").split(/\r?\n/).map((line) => line.trim()).filter((line) => line.startsWith("{")).map(json).filter(Boolean);
    if (!events.length) return null;
    const thread = events.find((event) => event.type === "thread.started")?.thread_id ?? null;
    const messages = events.filter((event) => event.type === "item.completed" && event.item?.type === "agent_message").map((event) => event.item.text);
    const failure = [...events].reverse().find((event) => event.type === "turn.failed" || event.type === "error") ?? null;
    const message = failure ? failure.error?.message ?? failure.message ?? null : null;
    return { session_id: thread, last_message: messages.at(-1) ?? null, completed: events.some((event) => event.type === "turn.completed"),
      error: failure ? { message, status: null } : null };
  }
  if (format === "claude-json") {
    const result = json(String(stdout ?? "").trim());
    if (!result || result.type !== "result") return null;
    return { session_id: result.session_id ?? null, last_message: typeof result.result === "string" ? result.result : null,
      completed: result.is_error === false, error: result.is_error ? { message: typeof result.result === "string" ? result.result : result.subtype ?? null,
        status: Number.isInteger(result.api_error_status) ? result.api_error_status : null } : null };
  }
  return null;
}

/** La clase de un estado HTTP del proveedor, si la tiene. */
function statusClass(status) {
  if (status === 429) return "EXHAUSTED";
  if (status === 401 || status === 403) return "AUTH";
  if ([500, 502, 503, 504, 529].includes(status)) return "UNAVAILABLE";
  return null;
}

/** La clase que dicen los patrones del proveedor sobre un texto, en el orden en que los declara; null si ninguno casa. */
function patternClass(patterns, text) {
  if (!text) return null;
  for (const [ending, pattern] of Object.entries(patterns ?? {})) if (pattern.test(text)) return ending;
  return null;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
/** «resets Dec 23, 3pm (UTC)», «try again at Dec 5th, 2026 3:36 PM», «resets 11:40am (UTC)»: fecha opcional, hora y zona opcional. */
const RESET_CLOCK = new RegExp(String.raw`\b(?:resets?|try again)\s+(?:(?:at|on)\s+)?`
  + String.raw`(?:(?<month>${MONTHS.join("|")})[a-z]*\.?\s+(?<day>\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(?<year>\d{4})\b)?(?:\s*,|\s+at)?\s+)?`
  + String.raw`(?<hour>\d{1,2})(?::(?<minute>\d{2}))?\s*(?<meridiem>am|pm)?\b(?:\s*\((?<zone>[A-Za-z_]+(?:\/[A-Za-z_+-]+)*)\))?`, "i");

/**
 * Cuándo vuelve el cupo, si el mensaje lo dice de una forma que no es ambigua:
 * un instante Unix tras `|` (Claude), «in N days/hours/minutes» o una hora de
 * reloj, con su fecha si es otro día (AU3, 1.3.0; MC1, 1.7.3). La zona es la que
 * el mensaje lleva entre paréntesis (Claude) o `zone`, la que el proveedor
 * declara que usa cuando no la escribe (Codex: la de la máquina). Sin ninguna de
 * las dos, o con una abreviatura que no es una zona IANA, UTC o GMT, no se
 * adivina, y la pausa cae a la de por defecto.
 */
export function resetsAt(text, now = Date.now(), { zone = null } = {}) {
  const value = String(text ?? "");
  const epoch = value.match(/\|(\d{10})\b/);
  if (epoch) return new Date(Number(epoch[1]) * 1000).toISOString();
  const clock = value.match(RESET_CLOCK);
  if (clock) return clockReset(clock.groups, zone, now);
  const relative = value.match(/\bin\s+((?:\d+\s*(?:days?|hours?|hrs?|minutes?|mins?)[\s,]*(?:and\s+)?)+)/i);
  if (!relative) return null;
  const units = { d: DAY_MS, h: 3_600_000, m: MINUTE_MS };
  let total = 0;
  for (const [, amount, unit] of relative[1].matchAll(/(\d+)\s*(d|h|m)/gi)) total += Number(amount) * units[unit.toLowerCase()];
  return total ? new Date(now + total).toISOString() : null;
}

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;

/** Las partes de un instante en el reloj de `zone`. */
function wallClock(instant, zone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit" }).formatToParts(new Date(instant)).filter((part) => part.type !== "literal").map((part) => [part.type, Number(part.value)]));
  return { ...parts, hour: parts.hour % 24 };
}

/** El instante en que el reloj de `zone` marca esa fecha y hora, con el desfase de ese momento (también en un cambio de hora). */
function zonedInstant({ year, month, day, hour, minute }, zone) {
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  let instant = wall;
  for (let pass = 0; pass < 2; pass += 1) {
    const seen = wallClock(instant, zone);
    instant = wall - (Date.UTC(seen.year, seen.month - 1, seen.day, seen.hour, seen.minute) - instant);
  }
  return instant;
}

/** El nombre de zona que se puede leer sin adivinar, o null. */
function readableZone(name) {
  if (/^(?:utc|gmt|z)$/i.test(name ?? "")) return "UTC";
  if (!name?.includes("/")) return null;
  try { new Intl.DateTimeFormat("en-US", { timeZone: name }); return name; } catch { return null; }
}

/** La hora que nombra el mensaje, en 24 horas, o null si no es una hora. Un número suelto sólo lo es con su zona al lado. */
function clockTime({ hour: hours, minute: minutes, meridiem, zone }) {
  if (!minutes && !meridiem && !zone) return null;
  let hour = Number(hours);
  const minute = Number(minutes ?? 0);
  if (meridiem) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (meridiem.toLowerCase() === "pm" ? 12 : 0);
  }
  return hour > 23 || minute > 59 ? null : { hour, minute };
}

/**
 * La próxima vez que llega el momento del mensaje en su zona, o null si no se
 * puede leer sin adivinar. Sin fecha, es hoy o mañana; con fecha y sin año, el
 * año que la deja más cerca de ahora, y si ya pasó no dice cuándo vuelve. El
 * mensaje da el minuto y no el segundo: dentro de ese minuto aún no ha llegado.
 */
function clockReset(said, declaredZone, now) {
  const zone = readableZone(said.zone ?? declaredZone);
  const time = clockTime(said);
  if (!zone || !time) return null;
  const upcoming = (instant) => (instant + MINUTE_MS > now ? new Date(instant > now ? instant : instant + MINUTE_MS).toISOString() : null);
  const today = wallClock(now, zone);
  if (!said.month) {
    return upcoming(zonedInstant({ ...today, ...time }, zone)) ?? upcoming(zonedInstant({ ...wallClock(now + DAY_MS, zone), ...time }, zone));
  }
  const month = MONTHS.indexOf(said.month.toLowerCase()) + 1;
  const day = Number(said.day);
  const instants = (said.year ? [Number(said.year)] : [today.year - 1, today.year, today.year + 1])
    .filter((year) => day >= 1 && new Date(Date.UTC(year, month - 1, day)).getUTCDate() === day)
    .map((year) => zonedInstant({ year, month, day, ...time }, zone));
  if (!instants.length) return null;
  return upcoming(instants.reduce((best, instant) => (Math.abs(instant - now) < Math.abs(best - now) ? instant : best)));
}

/**
 * La clase de un run terminado. `result` es lo que devolvió `runCli`,
 * `structured` lo que `parseStructured` sacó de su salida, `patterns` los del
 * catálogo para ese proveedor, `produced` lo que dejó en `out/` y `zone` la de
 * las horas de sus mensajes cuando no la escribe.
 */
export function classifyEnding({ access, result, structured = null, patterns = {}, produced = [], zone = null, now = Date.now() }) {
  if (result.timedOut) return { status: "TIMED_OUT" };
  if (result.error) return { status: "UNAVAILABLE", message: result.error };
  const failed = result.code !== 0 || Boolean(structured?.error);
  if (!failed) return { status: access === "write" && !produced.length ? "EMPTY" : "COMPLETED" };
  const message = structured?.error?.message ?? null;
  const text = message ?? String(result.stderr ?? "");
  const status = statusClass(structured?.error?.status ?? null) ?? patternClass(patterns, text) ?? "FAILED";
  return { status, ...(message ? { message } : {}), ...(status === "EXHAUSTED" ? { resets_at: resetsAt(text, now, { zone }) } : {}) };
}
