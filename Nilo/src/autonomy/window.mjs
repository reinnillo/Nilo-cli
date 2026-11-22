import { readJson, writeJsonAtomic } from "#core/json";
import { exists } from "#core/paths";
import { assertAttended, machinePaths } from "#autonomy/machine";

/**
 * El periodo de activación (M2, 21.6.0): la única fuente del «cuándo» puede
 * trabajar lo desatendido.
 *
 * Con el timer como única condición, cada tick con trabajo ejecutable gastaría
 * cupo de la cuenta sin que el propietario tuviera un dato que dijera hasta
 * cuándo, y lo descubriría al entrar. Por eso la autonomía no está encendida
 * por defecto ni por instalar el timer: la activa él con un solo comando, por
 * un único periodo que siempre tiene final, y la apaga cuando quiera.
 *
 * `NILO_HOME/autonomy-window.json` guarda ese periodo con sus instantes ISO y el
 * desfase de la zona de la máquina: un cambio de hora no lo desplaza. Sin
 * fichero, o con el final pasado, está apagada. Lo leen `wake`, el tope de la
 * sesión desatendida, su Stop y el parte, todos de aquí.
 */

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME = /^(\d{2}):(\d{2})$/;

/** La zona de la máquina con que se interpretan las horas: un servidor suele estar en UTC. */
export const machineZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone ?? "local";

const pad = (value) => String(Math.abs(value)).padStart(2, "0");

/** Un instante como ISO con el desfase local (`2026-11-22T22:00:00-05:00`). */
export function localIso(date) {
  const offset = -date.getTimezoneOffset();
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
    + `${offset >= 0 ? "+" : "-"}${pad(Math.trunc(offset / 60))}:${pad(offset % 60)}`;
}

/**
 * `AAAA-MM-DD` y `HH:MM` en hora local de la máquina, como instante. Una fecha
 * o una hora que no existen (`2026-02-30`, `25:00`, o la hora que se salta un
 * cambio de horario) son un error, no otra fecha.
 */
export function parseLocalInstant(day, time, label) {
  const date = DAY.exec(String(day ?? ""));
  const clock = TIME.exec(String(time ?? ""));
  if (!date || !clock) throw new Error(`AUTONOMY-WINDOW-INVALID: el ${label} es AAAA-MM-DD HH:MM en hora local, no ${JSON.stringify(`${day ?? ""} ${time ?? ""}`.trim())}`);
  const [year, month, dayOfMonth, hours, minutes] = [...date.slice(1), ...clock.slice(1)].map(Number);
  const instant = new Date(year, month - 1, dayOfMonth, hours, minutes, 0, 0);
  const real = instant.getFullYear() === year && instant.getMonth() === month - 1 && instant.getDate() === dayOfMonth
    && instant.getHours() === hours && instant.getMinutes() === minutes;
  if (!real) throw new Error(`AUTONOMY-WINDOW-INVALID: el ${label} ${day} ${time} no existe en la zona ${machineZone()}`);
  return instant;
}

export async function readWindow(env = process.env) {
  const path = machinePaths(env).window;
  return (await exists(path)) ? readJson(path) : null;
}

/**
 * El estado del periodo en un instante: `off` sin periodo, `pending` antes de
 * su inicio, `active` dentro, `ended` después de su final y `closed` si lo
 * cerró `autonomy:off`. Sólo `active` deja trabajar. En el instante del final
 * ya no lo está.
 */
export function windowState(window, now = new Date()) {
  const at = now.getTime();
  if (!window) return { state: "off", active: false, why: "sin periodo de activación: la autonomía está apagada (nilo autonomy:on la activa)" };
  const start = Date.parse(window.starts_at);
  const end = Date.parse(window.ends_at);
  const base = { starts_at: window.starts_at, ends_at: window.ends_at, zone: window.zone ?? null };
  if (window.closed && at >= end) return { ...base, state: "closed", active: false, closed_at: window.closed.at, why: `la cerró autonomy:off el ${window.closed.at}` };
  if (at >= end) return { ...base, state: "ended", active: false, why: `el periodo terminó el ${window.ends_at}` };
  if (at < start) return { ...base, state: "pending", active: false, starts_in_minutes: Math.ceil((start - at) / 60_000), why: `el periodo empieza el ${window.starts_at}` };
  return { ...base, state: "active", active: true, remaining_minutes: Math.floor((end - at) / 60_000), why: `activa hasta el ${window.ends_at}` };
}

/** El estado vigente del periodo: lo que preguntan `wake`, la sesión desatendida, su Stop y el parte. */
export async function autonomyWindow({ env = process.env, now = new Date() } = {}) {
  return windowState(await readWindow(env), now);
}

/** Cuánto le queda al periodo activo, en milisegundos; 0 si no lo está. El tope de tiempo de la sesión no pasa de ahí. */
export async function windowRemainingMs({ env = process.env, now = new Date() } = {}) {
  const state = await autonomyWindow({ env, now });
  return state.active ? Math.max(0, Date.parse(state.ends_at) - now.getTime()) : 0;
}

const describeMinutes = (minutes) => (minutes >= 60 ? `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ""}` : `${minutes} min`);

/**
 * `nilo autonomy:on <día-inicio> <hora-inicio> <día-final> <hora-final>`: fija
 * el único periodo en que `wake` puede lanzar. Los cuatro son obligatorios: sin
 * final, olvidar el `off` sería el mismo fallo. Un inicio pasado activa en el
 * acto; un `on` nuevo reemplaza al anterior y lo dice.
 */
export async function activateAutonomy({ positionals = [], env = process.env, now = new Date() } = {}) {
  assertAttended(env, "activar la autonomía");
  if (positionals.length !== 4) {
    throw new Error("AUTONOMY-WINDOW-INVALID: nilo autonomy:on AAAA-MM-DD HH:MM AAAA-MM-DD HH:MM: día y hora de inicio y día y hora de final, en hora local de la máquina; el final es obligatorio");
  }
  const [startDay, startTime, endDay, endTime] = positionals;
  const start = parseLocalInstant(startDay, startTime, "inicio");
  const end = parseLocalInstant(endDay, endTime, "final");
  if (end <= start) throw new Error(`AUTONOMY-WINDOW-INVALID: el final (${endDay} ${endTime}) tiene que ser posterior al inicio (${startDay} ${startTime})`);
  if (end <= now) throw new Error(`AUTONOMY-WINDOW-INVALID: el final (${endDay} ${endTime}) ya pasó: son las ${localIso(now)}`);
  const previous = await readWindow(env);
  const replaced = previous && windowState(previous, now).state !== "ended" && windowState(previous, now).state !== "closed"
    ? { starts_at: previous.starts_at, ends_at: previous.ends_at } : null;
  const window = { schema_version: "1.0.0", starts_at: localIso(start), ends_at: localIso(end), zone: machineZone(), set_by: "owner", set_at: localIso(now) };
  await writeJsonAtomic(machinePaths(env).window, window);
  const state = windowState(window, now);
  const minutes = Math.round((end - start) / 60_000);
  return { status: state.active ? "active" : "scheduled", window: { starts_at: window.starts_at, ends_at: window.ends_at, zone: window.zone, duration: describeMinutes(minutes) },
    ...(replaced ? { replaced } : {}),
    why: `${state.active ? "Activa ya" : `Empieza el ${window.starts_at}`} y termina el ${window.ends_at} (hora de ${window.zone}, ${describeMinutes(minutes)}). `
      + "Fuera de ese periodo wake no lanza nada; nilo autonomy:off la apaga antes y termina la sesión desatendida en curso." };
}

/**
 * `nilo autonomy:off`: el final del periodo pasa a ser ahora. `wake` ya no lanza,
 * y la sesión desatendida en curso termina en el siguiente latido de su
 * supervisor, que relee el periodo.
 */
export async function deactivateAutonomy({ env = process.env, now = new Date() } = {}) {
  assertAttended(env, "apagar la autonomía");
  const window = await readWindow(env);
  const state = windowState(window, now);
  if (!window || state.state === "ended" || state.state === "closed") return { status: "off", why: state.why };
  await writeJsonAtomic(machinePaths(env).window, { ...window, ends_at: localIso(now), closed: { at: localIso(now), by: "owner", original_end: window.ends_at } });
  return { status: "closed", closed_at: localIso(now), original_end: window.ends_at,
    why: "La autonomía queda apagada: wake no lanza y la sesión desatendida en curso termina en el siguiente latido de su supervisor." };
}
