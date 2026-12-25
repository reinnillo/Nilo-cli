import { hostname } from "node:os";
import { readFile, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { withLock } from "#core/lock";
import { exists } from "#core/paths";
import { systemRun } from "#core/system";
import { t } from "#core/texts";
import { VERSION } from "#core/version";
import { machinePaths, wakeSwitch } from "#autonomy/machine";
import { chatTimer, ensureLinger, installTimer, timerInstalled, uninstallTimer } from "#autonomy/timer";
import { connectedChannels } from "#chat/channels";
import { chatPaths } from "#chat/conversation";
import { noticeSettings } from "#chat/notices";
import { openChatProjects } from "#chat/projects";
import { recoverTurns } from "#chat/turn";
import { closeWall } from "#chat/wall";

/**
 * Quien escucha los chats (CH3, 1.7.5): el único proceso de Nilo que se queda
 * encendido, y sólo mientras haya un canal conectado.
 *
 * Levantarlo no es cosa suya: el temporizador `nilo-chat-listen` lo arranca cada minuto y, si
 * ya hay uno, sale. Así vuelve solo tras una caída, un reinicio o una actualización:
 * al cambiar la versión instalada termina, y el minuto siguiente arranca la nueva. Los
 * turnos son procesos aparte (`#chat/turn`) y no se enteran.
 *
 * De cada canal corre dos vueltas: `receive` (espera lo que llega y lo atiende) y
 * `deliver` (manda lo que hay que mandar). Un fallo espera cada vez más, hasta un
 * minuto, y no para a los demás. El último contacto es una respuesta de verdad del
 * canal, no que su fichero exista.
 */

const LOCK = "listen";
const BEAT_MS = 10_000;
/** Un latido más viejo es de uno que ya no está: el sistema se suspendió o el proceso murió. */
const STALE_MS = 45_000;
/** El candado de quien murió caduca a los 30 segundos: quien llega lo espera, en vez de dejarlo para el minuto siguiente. */
const TAKE_OVER_MS = 35_000;
const FIRST_WAIT_MS = 1_000;
const LONGEST_WAIT_MS = 60_000;
const DELIVER_MS = 1_000;
const RECOVER_MS = 60_000;
/** Sin paquete durante tanto tiempo, Nilo no se está actualizando: lo quitaron. */
const REMOVED_MS = 10 * 60_000;
/** Lo que deja un turno que murió a la mitad en `chat/walls`. */
const LEFTOVER_MS = 24 * 60 * 60_000;

const listenerPath = (env) => join(chatPaths(env).home, "listener.json");
const readListener = async (env) => ((await exists(listenerPath(env))) ? readJson(listenerPath(env)).catch(() => null) : null);

/** La versión que hay instalada ahora, o null mientras npm la está cambiando. */
const installedVersion = async () => { try { return JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8")).version; } catch { return null; } };

const pause = (ms, signal) => new Promise((done) => {
  if (signal.aborted) { done(); return; }
  const timer = setTimeout(finish, ms);
  function finish() { clearTimeout(timer); signal.removeEventListener("abort", finish); done(); }
  signal.addEventListener("abort", finish, { once: true });
});

async function sweep(env) {
  const walls = join(chatPaths(env).home, "walls");
  for (const name of (await exists(walls)) ? await readdir(walls) : []) {
    const path = join(walls, name);
    if (Date.now() - (await stat(path)).mtimeMs > LEFTOVER_MS) await closeWall(path);
  }
}

/**
 * `nilo chat:listen` (interno): escucha todos los canales conectados hasta que se le
 * pide parar, cambia la versión instalada o no queda ninguno. Devuelve por qué terminó.
 */
export async function listen({ env = process.env, channels = connectedChannels, signal = null, version = installedVersion, running = VERSION, beatMs = BEAT_MS, deliverMs = DELIVER_MS, firstWaitMs = FIRST_WAIT_MS, longestWaitMs = LONGEST_WAIT_MS, takeOverMs = TAKE_OVER_MS, removedMs = REMOVED_MS } = {}) {
  if ((await wakeSwitch(env)).disabled) return { status: "disabled" };
  if (!(await channels({ env })).length) return { status: "no-channels" };
  if (alive(await readListener(env), Date.now())) return { status: "already-listening" };
  try {
    return await withLock(chatPaths(env).locks, LOCK, () => attend(), { timeoutMs: takeOverMs });
  } catch (error) {
    if (error.code === "LOCK-BUSY") return { status: "already-listening" };
    throw error;
  }

  async function attend() {
    const stop = new AbortController();
    let reason = "stopped";
    const end = (why) => { if (!stop.signal.aborted) { reason = why; stop.abort(); } };
    signal?.addEventListener("abort", () => end("stopped"), { once: true });
    if (signal?.aborted) end("stopped");
    const record = { schema_version: "1.0.0", pid: process.pid, host: hostname(), version: running, started_at: new Date().toISOString(), heartbeat_at: null, channels: {} };
    const save = () => writeJsonAtomic(listenerPath(env), { ...record, heartbeat_at: new Date().toISOString() });
    const loops = new Map();

    /** Una vuelta tras otra de un canal. Lo que falla se dice una vez y se reintenta cada vez más tarde. */
    const loop = async (channel, step, betweenMs, own) => {
      let wait = firstWaitMs;
      while (!own.aborted) {
        const state = record.channels[channel.id];
        try {
          const answered = await channel[step]({ signal: own });
          wait = firstWaitMs;
          if (answered !== false) { state.last_contact_at = new Date().toISOString(); delete state.problem; }
          await pause(betweenMs, own);
        } catch (error) {
          if (own.aborted) return;
          // Lo escribe el latido, que es el único que escribe: aquí sólo queda dicho.
          state.problem = { why: error.message, since: state.problem?.since ?? new Date().toISOString() };
          await pause(Math.max(wait, error.retryAfterMs ?? 0), own);
          wait = Math.min(wait * 2, longestWaitMs);
        }
      }
    };
    /** Conectar o desconectar un canal no pide reiniciar nada: se mira en cada latido. */
    const follow = async () => {
      const connected = await channels({ env });
      for (const [id, { key, control }] of loops) if (!connected.some((channel) => channel.id === id && channel.key === key)) { control.abort(); loops.delete(id); delete record.channels[id]; }
      for (const channel of connected) {
        if (loops.has(channel.id)) continue;
        const control = new AbortController();
        const own = AbortSignal.any([stop.signal, control.signal]);
        record.channels[channel.id] = { name: channel.name, last_contact_at: null };
        loops.set(channel.id, { key: channel.key, control, done: Promise.all([loop(channel, "receive", 0, own), loop(channel, "deliver", deliverMs, own)]) });
      }
      return connected.length;
    };

    await sweep(env);
    let recovered = 0;
    let present = Date.now();
    try {
      while (!stop.signal.aborted) {
        const current = await version();
        if (current) present = Date.now();
        if (current && current !== running) { end("updated"); break; }
        if (Date.now() - present > removedMs) { end("removed"); break; }
        if ((await wakeSwitch(env)).disabled) { end("disabled"); break; }
        if (!(await follow())) { end("no-channels"); break; }
        if (Date.now() - recovered > RECOVER_MS) { recovered = Date.now(); await recoverTurns(env); }
        await save();
        await pause(beatMs, stop.signal);
      }
    } finally {
      stop.abort();
      await Promise.allSettled([...loops.values()].map((entry) => entry.done));
      await rm(listenerPath(env), { force: true });
    }
    return { status: reason };
  }
}

const timerOf = ({ env, platform = process.platform, home }) => chatTimer({ platform, ...(home ? { home } : {}), niloHome: machinePaths(env).home, path: env.PATH ?? env.Path ?? null });

/** Pone el temporizador que mantiene a alguien escuchando. Repetirlo lo pone al día: el PATH y el Node de ahora. */
export async function startListening({ env = process.env, platform = process.platform, home, run = systemRun } = {}) {
  if (platform === "linux") ensureLinger({ env, run });
  await installTimer(timerOf({ env, platform, home }), { run });
}


const alive = (record, now) => {
  if (!record || now - Date.parse(record.heartbeat_at) > STALE_MS) return false;
  if (record.host !== hostname()) return true;
  try { process.kill(record.pid, 0); return true; } catch (error) { return error.code !== "ESRCH"; }
};

/** ¿Hay alguien atendiendo los chats de este equipo? Sólo lee su registro. */
export const isListening = async (env = process.env) => alive(await readListener(env), Date.now());

/**
 * Lo quita: sin canales, Nilo no deja nada encendido. Al que escucha se le para aparte,
 * porque terminar la tarea de Windows sólo cierra la consola que lo lanzó.
 */
export async function stopListening({ env = process.env, platform = process.platform, home, run = systemRun, stop = (pid) => process.kill(pid) } = {}) {
  const commands = await uninstallTimer(timerOf({ env, platform, home }), { run });
  const record = await readListener(env);
  if (record?.host === hostname() && alive(record, Date.now())) try { stop(record.pid); } catch (error) { if (error.code !== "ESRCH") throw error; }
  await rm(listenerPath(env), { force: true });
  return commands;
}

/**
 * `nilo chat:status`: si Nilo escucha, desde cuándo, cuándo contestó cada canal y qué
 * hacer si no. Con un canal conectado y nadie escuchando, repone el temporizador.
 */
export async function chatStatus({ env = process.env, platform = process.platform, home, run = systemRun, channels = connectedChannels, repair = true, now = Date.now() } = {}) {
  const connected = await channels({ env });
  if (!connected.length) return { connected: false, listening: false, channels: [], next: "nilo chat:connect" };
  const record = await readListener(env);
  const listening = alive(record, now);
  const disabled = (await wakeSwitch(env)).disabled;
  const seen = connected.map((channel) => ({ id: channel.id, name: channel.name, ...(listening ? record.channels[channel.id] ?? {} : {}), ...channel.facts }));
  const base = { connected: true, listening, ...(listening ? { since: record.started_at, version: record.version } : {}), channels: seen, projects: await openChatProjects(env), notify: await noticeSettings(env) };
  if (disabled) return { ...base, disabled: true, why: t("el administrador de este equipo apagó lo que Nilo hace solo (NILO_WAKE_DISABLED)") };
  if (listening) return base;
  const installed = await timerInstalled(timerOf({ env, platform, home }), { run });
  if (!repair) return { ...base, timer: installed, why: t("nadie está escuchando tus chats"), next: "nilo chat:status" };
  try {
    await startListening({ env, platform, home, run });
    return { ...base, timer: true, repaired: true, why: t("nadie estaba escuchando; lo volví a poner y tarda hasta un minuto en contestar") };
  } catch (error) {
    return { ...base, timer: installed, why: t`nadie está escuchando tus chats, y no pude volver a ponerlo: ${error.message}` };
  }
}
