import { readJson, writeJsonAtomic } from "#core/json";
import { exists } from "#core/paths";
import { assertAttended, machinePaths, readMachine, writeMachine } from "#autonomy/machine";

/**
 * El periodo de activación (M2, 21.6.0; H1, 22.7.0): la única fuente del
 * «cuándo» puede trabajar lo desatendido.
 *
 * Con el timer como única condición, cada tick con trabajo ejecutable gastaría
 * cupo de la cuenta sin que el propietario tuviera un dato que dijera hasta
 * cuándo. Por eso la autonomía no está encendida por instalar el timer: la
 * activa él, siempre con final, y la apaga cuando quiera.
 *
 * Desde 22.7.0 el periodo es un horario diario (`kind: daily`, `start`/`end`
 * en `HH:MM`) o una sola vez (`kind: once`, `starts_at`/`ends_at`), siempre en
 * la zona del propietario (`zone`): la máquina puede vivir en UTC y él en
 * Panamá, y no tiene que convertir ni reactivarlo cada noche. Un horario que
 * cruza la medianoche (de 22:00 a 07:00) pertenece al día en que empieza. Una
 * hora que el cambio de horario se salta se corre lo que dura el salto; una que
 * se repite cuenta una vez. `off` cierra la ocurrencia en curso y suspende el
 * horario hasta un `on` o un `setup` nuevos.
 *
 * `NILO_HOME/autonomy-window.json` (2.0.0; el 1.0.0 de 21.6.0 se lee como
 * `once`). Lo leen `wake`, el tope de la sesión desatendida, su Stop, el parte
 * y `status`, todos de aquí.
 */

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME = /^(\d{2}):(\d{2})$/;
export const WINDOW_SCHEMA = "2.0.0";

/** La zona de la máquina con que se interpretan las horas: un servidor suele estar en UTC. */
export const machineZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC";

/** ¿Es una zona IANA que el sistema conoce? */
export function validZone(zone) {
  try { new Intl.DateTimeFormat("en-US", { timeZone: zone }).format(0); return typeof zone === "string" && zone.length > 0; } catch { return false; }
}

const pad = (value) => String(Math.abs(value)).padStart(2, "0");

/** La fecha y la hora de pared de un instante en una zona. */
export function wallClock(at, zone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(at)).filter((part) => part.type !== "literal").map((part) => [part.type, Number(part.value)]));
  return { year: parts.year, month: parts.month, day: parts.day, hour: parts.hour % 24, minute: parts.minute, second: parts.second };
}

/** El desfase de la zona en un instante, en milisegundos (hora de pared menos UTC). */
const offsetAt = (at, zone) => {
  const wall = wallClock(at, zone);
  return Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second) - Math.floor(at / 1000) * 1000;
};

/**
 * El instante de una hora de pared en una zona. Con dos candidatos (una hora
 * repetida) gana el primero; sin ninguno (una hora saltada), el posterior: la
 * hora se corre lo que dura el salto. `exists` dice si la hora de pared existe.
 */
export function zonedInstant({ year, month, day, hour, minute }, zone) {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  const candidates = [...new Set([guess - offsetAt(guess, zone), guess - offsetAt(guess - offsetAt(guess, zone), zone),
    guess - offsetAt(guess - 3_600_000 * 3, zone), guess - offsetAt(guess + 3_600_000 * 3, zone)])].sort((left, right) => left - right);
  const matching = candidates.filter((at) => { const wall = wallClock(at, zone); return wall.year === year && wall.month === month && wall.day === day && wall.hour === hour && wall.minute === minute; });
  return matching.length ? { at: matching[0], exists: true } : { at: candidates.at(-1), exists: false };
}

/** Un instante como ISO con el desfase de la zona (`2026-11-22T22:00:00-05:00`). */
export function isoInZone(at, zone) {
  const wall = wallClock(at, zone);
  const offset = Math.round(offsetAt(at, zone) / 60_000);
  return `${wall.year}-${pad(wall.month)}-${pad(wall.day)}T${pad(wall.hour)}:${pad(wall.minute)}:${pad(wall.second)}${offset >= 0 ? "+" : "-"}${pad(Math.trunc(offset / 60))}:${pad(offset % 60)}`;
}

/** Un instante como ISO con el desfase de la máquina. */
export const localIso = (date) => isoInZone(date.getTime(), machineZone());

/**
 * `AAAA-MM-DD` y `HH:MM` en una zona, como instante. Una fecha o una hora que no
 * existen (`2026-02-30`, `25:00`, o la hora que se salta un cambio de horario)
 * son un error, no otra fecha.
 */
export function parseZonedInstant(day, time, label, zone = machineZone()) {
  const date = DAY.exec(String(day ?? ""));
  const clock = TIME.exec(String(time ?? ""));
  if (!date || !clock) throw new Error(`AUTONOMY-WINDOW-INVALID: el ${label} es AAAA-MM-DD HH:MM en hora de ${zone}, no ${JSON.stringify(`${day ?? ""} ${time ?? ""}`.trim())}`);
  const [year, month, dayOfMonth, hours, minutes] = [...date.slice(1), ...clock.slice(1)].map(Number);
  const calendar = new Date(Date.UTC(year, month - 1, dayOfMonth));
  const real = hours < 24 && minutes < 60 && calendar.getUTCMonth() === month - 1 && calendar.getUTCDate() === dayOfMonth;
  const instant = real ? zonedInstant({ year, month, day: dayOfMonth, hour: hours, minute: minutes }, zone) : null;
  if (!instant?.exists) throw new Error(`AUTONOMY-WINDOW-INVALID: el ${label} ${day} ${time} no existe en la zona ${zone}`);
  return new Date(instant.at);
}

/** La forma de 21.6.0, en la zona de la máquina. */
export const parseLocalInstant = (day, time, label) => parseZonedInstant(day, time, label, machineZone());

/** Una hora diaria `HH:MM`, o el error que dice la forma. */
function parseClock(value, label) {
  const clock = TIME.exec(String(value ?? ""));
  if (!clock || Number(clock[1]) > 23 || Number(clock[2]) > 59) throw new Error(`AUTONOMY-WINDOW-INVALID: la hora de ${label} del horario diario es HH:MM (de 00:00 a 23:59), no ${JSON.stringify(value ?? "")}`);
  return { hour: Number(clock[1]), minute: Number(clock[2]) };
}

export async function readWindow(env = process.env) {
  const path = machinePaths(env).window;
  return (await exists(path)) ? readJson(path) : null;
}

/** Un registro de 21.6.0 (1.0.0) se lee como una sola vez. */
const kindOf = (window) => window?.kind ?? "once";

/** Las horas de una ocurrencia en la zona del propietario y en la de la máquina. */
const shown = (start, end, zone) => ({ starts_at: isoInZone(start, zone), ends_at: isoInZone(end, zone),
  machine: { zone: machineZone(), starts_at: isoInZone(start, machineZone()), ends_at: isoInZone(end, machineZone()) } });

/** La ocurrencia diaria que empieza el día `date` (de la zona). */
function occurrence(window, { year, month, day }, zone) {
  const start = parseClock(window.start, "inicio");
  const end = parseClock(window.end, "final");
  const startAt = zonedInstant({ year, month, day, ...start }, zone).at;
  const crosses = end.hour * 60 + end.minute <= start.hour * 60 + start.minute;
  const next = new Date(Date.UTC(year, month - 1, day + (crosses ? 1 : 0)));
  const endAt = zonedInstant({ year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate(), ...end }, zone).at;
  return { start: startAt, end: endAt };
}

const shiftDay = ({ year, month, day }, delta) => { const date = new Date(Date.UTC(year, month - 1, day + delta)); return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() }; };

/**
 * El estado del periodo en un instante: `off` sin periodo, `pending` antes de su
 * inicio (en un horario, antes de la próxima ocurrencia), `active` dentro,
 * `ended` después del final de una sola vez, `closed` si la cerró
 * `autonomy:off` y `suspended` un horario apagado. Sólo `active` deja trabajar;
 * en el instante del final ya no lo está.
 */
export function windowState(window, now = new Date()) {
  const at = now.getTime();
  if (!window) return { state: "off", active: false, why: "sin periodo de activación: la autonomía está apagada (nilo autonomy:on la activa)" };
  const zone = window.zone && validZone(window.zone) ? window.zone : machineZone();
  if (kindOf(window) === "daily") {
    const base = { kind: "daily", zone, schedule: { start: window.start, end: window.end } };
    if (window.suspended) return { ...base, state: "suspended", active: false, suspended_at: window.suspended.at, why: `el horario lo suspendió autonomy:off el ${window.suspended.at}: nilo autonomy:on lo reactiva` };
    const today = wallClock(at, zone);
    for (const date of [shiftDay(today, -1), today]) {
      const { start, end } = occurrence(window, date, zone);
      if (start <= at && at < end) return { ...base, ...shown(start, end, zone), state: "active", active: true, remaining_minutes: Math.floor((end - at) / 60_000), why: `activa hasta las ${window.end} de ${zone}` };
    }
    const upcoming = [today, shiftDay(today, 1)].map((date) => occurrence(window, date, zone)).find(({ start }) => start > at);
    return { ...base, ...shown(upcoming.start, upcoming.end, zone), state: "pending", active: false, starts_in_minutes: Math.ceil((upcoming.start - at) / 60_000),
      why: `trabaja cada día de ${window.start} a ${window.end} (${zone}); la próxima empieza el ${isoInZone(upcoming.start, zone)}` };
  }
  const start = Date.parse(window.starts_at);
  const end = Date.parse(window.ends_at);
  const base = { kind: "once", starts_at: window.starts_at, ends_at: window.ends_at, zone: window.zone ?? null };
  if (window.closed && at >= end) return { ...base, state: "closed", active: false, closed_at: window.closed.at, why: `la cerró autonomy:off el ${window.closed.at}` };
  if (at >= end) return { ...base, state: "ended", active: false, why: `el periodo terminó el ${window.ends_at}` };
  if (at < start) return { ...base, state: "pending", active: false, starts_in_minutes: Math.ceil((start - at) / 60_000), why: `el periodo empieza el ${window.starts_at}` };
  return { ...base, state: "active", active: true, remaining_minutes: Math.floor((end - at) / 60_000), why: `activa hasta el ${window.ends_at}` };
}

/** El estado vigente del periodo: lo que preguntan `wake`, la sesión desatendida, su Stop y el parte. */
export async function autonomyWindow({ env = process.env, now = new Date() } = {}) {
  return windowState(await readWindow(env), now);
}

/** Cuánto le queda a la ocurrencia activa, en milisegundos; 0 si no lo está. El tope de tiempo de la sesión no pasa de ahí. */
export async function windowRemainingMs({ env = process.env, now = new Date() } = {}) {
  const state = await autonomyWindow({ env, now });
  return state.active ? Math.max(0, Date.parse(state.ends_at) - now.getTime()) : 0;
}

const describeMinutes = (minutes) => (minutes >= 60 ? `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ""}` : `${minutes} min`);

/**
 * La zona con que se activa: la que se pasa, la del propietario guardada en la
 * máquina (`owner_zone`) o la de la máquina. Dice de dónde la tomó.
 */
export async function ownerZone(env, zone) {
  if (zone !== undefined && zone !== null) {
    if (!validZone(zone)) throw new Error(`AUTONOMY-ZONE-INVALID: ${JSON.stringify(zone)} no es una zona horaria (IANA, como America/Panama o Europe/Madrid)`);
    return { zone, source: "given" };
  }
  const saved = (await readMachine(env).catch(() => null))?.owner_zone;
  if (saved && validZone(saved)) return { zone: saved, source: "owner" };
  return { zone: machineZone(), source: "machine" };
}

/** Guarda la zona del propietario en el registro de la máquina, si lo hay (H1, 22.7.0). */
async function rememberZone(env, zone) {
  const machine = await readMachine(env).catch(() => null);
  if (!machine || machine.owner_zone === zone) return;
  const updated = { ...machine, owner_zone: zone };
  delete updated.updated_at;
  await writeMachine(updated, env);
}

/**
 * `nilo autonomy:on --daily HH:MM HH:MM [--zone ZONA]` o
 * `nilo autonomy:on AAAA-MM-DD HH:MM AAAA-MM-DD HH:MM [--zone ZONA]`: fija el
 * horario (o la única vez) en que `wake` puede lanzar, en la zona del
 * propietario. Siempre con final. Un `on` nuevo reemplaza al anterior, reactiva
 * uno suspendido y lo dice.
 */
export async function activateAutonomy({ positionals = [], daily = null, zone, env = process.env, now = new Date() } = {}) {
  assertAttended(env, "activar la autonomía");
  const chosen = await ownerZone(env, zone);
  const previous = await readWindow(env);
  const previousState = windowState(previous, now);
  const replaced = previous && !["ended", "closed", "off"].includes(previousState.state)
    ? (kindOf(previous) === "daily" ? { kind: "daily", start: previous.start, end: previous.end, zone: previous.zone, ...(previous.suspended ? { suspended: true } : {}) }
      : { kind: "once", starts_at: previous.starts_at, ends_at: previous.ends_at }) : null;
  const zoneNote = chosen.source === "machine" ? ` La zona es la de la máquina (${chosen.zone}): si no es la tuya, repítelo con --zone.` : "";
  if (daily) {
    if (positionals.length) throw new Error("AUTONOMY-WINDOW-INVALID: --daily HH:MM HH:MM o las cuatro fechas de una sola vez, no las dos");
    const [startText, endText] = daily;
    const start = parseClock(startText, "inicio");
    const end = parseClock(endText, "final");
    if (start.hour === end.hour && start.minute === end.minute) throw new Error("AUTONOMY-WINDOW-INVALID: el horario diario necesita un inicio y un final distintos");
    const window = { schema_version: WINDOW_SCHEMA, kind: "daily", start: startText, end: endText, zone: chosen.zone, set_by: "owner", set_at: isoInZone(now.getTime(), chosen.zone) };
    await writeJsonAtomic(machinePaths(env).window, window);
    await rememberZone(env, chosen.zone);
    const state = windowState(window, now);
    const minutes = ((end.hour * 60 + end.minute) - (start.hour * 60 + start.minute) + 1440) % 1440;
    return { status: state.active ? "active" : "scheduled", window: { kind: "daily", start: startText, end: endText, zone: chosen.zone, duration: describeMinutes(minutes),
      next: { starts_at: state.starts_at, ends_at: state.ends_at, machine: state.machine } }, ...(replaced ? { replaced } : {}),
      why: `Trabaja cada día de ${startText} a ${endText} en ${chosen.zone} (${describeMinutes(minutes)}); en la máquina (${machineZone()}), de ${state.machine.starts_at.slice(11, 16)} a ${state.machine.ends_at.slice(11, 16)}. `
        + `${state.active ? "Está activa ya." : `La próxima empieza el ${state.starts_at}.`} nilo autonomy:off la apaga hasta que la reactives.${zoneNote}` };
  }
  if (positionals.length !== 4) {
    throw new Error("AUTONOMY-WINDOW-INVALID: nilo autonomy:on --daily HH:MM HH:MM, o una sola vez con AAAA-MM-DD HH:MM AAAA-MM-DD HH:MM; el final es obligatorio");
  }
  const [startDay, startTime, endDay, endTime] = positionals;
  const start = parseZonedInstant(startDay, startTime, "inicio", chosen.zone);
  const end = parseZonedInstant(endDay, endTime, "final", chosen.zone);
  if (end <= start) throw new Error(`AUTONOMY-WINDOW-INVALID: el final (${endDay} ${endTime}) tiene que ser posterior al inicio (${startDay} ${startTime})`);
  if (end <= now) throw new Error(`AUTONOMY-WINDOW-INVALID: el final (${endDay} ${endTime}) ya pasó: son las ${isoInZone(now.getTime(), chosen.zone)}`);
  const window = { schema_version: WINDOW_SCHEMA, kind: "once", starts_at: isoInZone(start.getTime(), chosen.zone), ends_at: isoInZone(end.getTime(), chosen.zone),
    zone: chosen.zone, set_by: "owner", set_at: isoInZone(now.getTime(), chosen.zone) };
  await writeJsonAtomic(machinePaths(env).window, window);
  if (chosen.source === "given") await rememberZone(env, chosen.zone);
  const state = windowState(window, now);
  const minutes = Math.round((end - start) / 60_000);
  return { status: state.active ? "active" : "scheduled", window: { kind: "once", starts_at: window.starts_at, ends_at: window.ends_at, zone: window.zone, duration: describeMinutes(minutes) },
    ...(replaced ? { replaced } : {}),
    why: `${state.active ? "Activa ya" : `Empieza el ${window.starts_at}`} y termina el ${window.ends_at} (hora de ${window.zone}, ${describeMinutes(minutes)}). `
      + `Fuera de ese periodo wake no lanza nada; nilo autonomy:off la apaga antes y termina la sesión desatendida en curso.${zoneNote}` };
}

/**
 * `nilo autonomy:off`: una sola vez, su final pasa a ser ahora; un horario
 * queda suspendido hasta un `on` o un `setup` nuevos. `wake` ya no lanza, y la
 * sesión desatendida en curso termina en el siguiente latido de su supervisor.
 */
export async function deactivateAutonomy({ env = process.env, now = new Date() } = {}) {
  assertAttended(env, "apagar la autonomía");
  const window = await readWindow(env);
  const state = windowState(window, now);
  if (!window || ["ended", "closed", "suspended"].includes(state.state)) return { status: "off", why: state.why };
  const zone = window.zone && validZone(window.zone) ? window.zone : machineZone();
  const stamp = isoInZone(now.getTime(), zone);
  if (kindOf(window) === "daily") {
    await writeJsonAtomic(machinePaths(env).window, { ...window, suspended: { at: stamp, by: "owner" } });
    return { status: "suspended", suspended_at: stamp,
      why: "La autonomía queda apagada: el horario no vuelve a abrirse hasta que la reactives (pídeselo a la sesión, o nilo autonomy:on), y la sesión desatendida en curso termina en el siguiente latido de su supervisor." };
  }
  await writeJsonAtomic(machinePaths(env).window, { ...window, ends_at: stamp, closed: { at: stamp, by: "owner", original_end: window.ends_at } });
  return { status: "closed", closed_at: stamp, original_end: window.ends_at,
    why: "La autonomía queda apagada: wake no lanza y la sesión desatendida en curso termina en el siguiente latido de su supervisor." };
}
