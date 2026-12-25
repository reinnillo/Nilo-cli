import { randomBytes } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { exists } from "#core/paths";
import { resolveExecutable, systemRun } from "#core/system";
import { DETACHED_UNIT_ENV, detachNilo } from "#agents/external-agents";
import { EXTERNAL_AGENTS } from "#agents/external-catalog";
import { accountEnvironment, machineEnvironment, machinePaths, parseAccount, readMachine } from "#autonomy/machine";
import { t } from "#core/texts";

/**
 * La prueba de instalación de la autonomía (U3, 22.4.1).
 *
 * Instalar el timer no prueba que lo que lanza vaya a trabajar: en el #101 el
 * timer corría, `wake` lanzaba y la sesión moría a los segundos, porque systemd
 * mataba el cgroup del servicio al terminar `wake`; y antes, la CLI de la cuenta
 * no estaba en el PATH del timer. Las dos cosas sólo se ven ejecutando a través
 * del propio timer, con su entorno y su forma de terminar.
 *
 * `nilo wake --probe` corre en la unidad hermana del timer (mismo entorno, mismo
 * ejecutable; `autonomyTimer`). No decide ni lanza trabajo: resuelve la CLI de
 * cada cuenta registrada y `nilo`, y desacopla por el mismo camino que la sesión
 * desatendida (`detachNilo`) un hijo que deja su latido unos segundos después de
 * que `wake` haya terminado. Install arranca esa unidad, espera el resultado y el
 * latido con su límite y lo guarda en el registro de la máquina.
 */

/** Cuánto espera el hijo, tras terminar `wake`, antes de latir: lo que systemd tardó en matarlo en el #101 fue menos de un segundo. */
export const PROBE_BEAT_AFTER_MS = 3_000;
/** Lo que espera install a cada parte de la prueba. */
export const PROBE_TIMEOUT_MS = 60_000;

export const probePaths = (env = process.env) => {
  const directory = join(machinePaths(env).home, "probe");
  return { directory, result: join(directory, "result.json"), beat: join(directory, "beat.json"), log: join(directory, "beat.log") };
};

const pause = (milliseconds) => new Promise((done) => setTimeout(done, milliseconds));

/** ¿Sigue vivo el proceso? Señal 0: no lo toca, sólo pregunta. */
function processAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
}

/** Una comprobación: dónde se encontró, o por qué no. */
async function locate(id, command, env) {
  try { return { id, ok: true, path: await resolveExecutable(command, env) }; } catch {
    return { id, ok: false, why: t`${command} no está en el PATH del timer: reinstala desde una terminal donde \`${command}\` funcione, o pon el PATH en autonomy.env` };
  }
}

/**
 * `nilo wake --probe`: lo que corre la unidad de prueba. Escribe su resultado
 * en `NILO_HOME/probe/result.json` y deja desacoplado el hijo que late.
 */
export async function runWakeProbe({ env: timerEnv = process.env, detach = detachNilo, afterMs = PROBE_BEAT_AFTER_MS, now = () => new Date() } = {}) {
  const env = await machineEnvironment(timerEnv);
  const paths = probePaths(env);
  await mkdir(paths.directory, { recursive: true });
  const machine = await readMachine(env).catch(() => null);
  const checks = [];
  for (const account of [...new Set((machine?.projects ?? []).map((project) => project.account))]) {
    const { provider, name } = parseAccount(account);
    // La sesión de la cuenta corre con su fichero de entorno por encima: si cambia el PATH, es ese el que cuenta.
    const accountEnv = (await accountEnvironment(provider, name, env)).env;
    checks.push(await locate(`cli:${account}`, EXTERNAL_AGENTS[provider].command, accountEnv));
  }
  checks.push(await locate("nilo", "nilo", env));
  const id = `probe-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
  try {
    const started = await detach(["wake:probe-beat", "--wake-pid", String(process.pid), "--after-ms", String(afterMs)], paths.log, env, { unit: `nilo-${id}` });
    checks.push({ id: "detach", ok: true, ...(started?.unit ? { unit: started.unit } : {}) });
  } catch (error) {
    checks.push({ id: "detach", ok: false, why: t`no se pudo desacoplar el hijo de prueba: ${error.message}` });
  }
  const result = { schema_version: "1.0.0", probe_id: id, at: now().toISOString(), wake_pid: process.pid, after_ms: afterMs, checks };
  await writeJsonAtomic(paths.result, result);
  return result;
}

/**
 * `nilo wake:probe-beat` (interno): el hijo de la prueba. Espera a que `wake`
 * termine, deja pasar `afterMs` y escribe su latido. Si lo que lanzó el timer
 * muere con él, nunca late.
 */
export async function probeBeat({ env = process.env, wakePid, afterMs = PROBE_BEAT_AFTER_MS, intervalMs = 100, maxWaitMs = PROBE_TIMEOUT_MS } = {}) {
  const deadline = Date.now() + maxWaitMs;
  while (Number.isInteger(wakePid) && processAlive(wakePid) && Date.now() < deadline) await pause(intervalMs);
  const wakeEnded = !(Number.isInteger(wakePid) && processAlive(wakePid));
  await pause(afterMs);
  const paths = probePaths(env);
  await mkdir(paths.directory, { recursive: true });
  const beat = { at: new Date().toISOString(), pid: process.pid, wake_pid: wakePid ?? null, wake_ended: wakeEnded, ...(env[DETACHED_UNIT_ENV] ? { unit: env[DETACHED_UNIT_ENV] } : {}) };
  await writeJsonAtomic(paths.beat, beat);
  return beat;
}

/** Espera un fichero hasta el límite; null si no llegó. */
async function awaitFile(path, { timeoutMs, intervalMs }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await exists(path)) { const value = await readJson(path).catch(() => null); if (value) return value; }
    if (Date.now() >= deadline) return null;
    await pause(intervalMs);
  }
}

/**
 * La prueba de install: arranca la unidad de prueba del timer, espera su
 * resultado y el latido del hijo, y devuelve `{ at, ok, checks }` con el motivo
 * de cada comprobación que falla. No deja nada vivo: el hijo termina al latir y
 * la unidad de prueba es oneshot.
 */
export async function proveInstallation(timer, { env = process.env, run = systemRun, timeoutMs = PROBE_TIMEOUT_MS, intervalMs = 250, now = () => new Date() } = {}) {
  const paths = probePaths(env);
  await rm(paths.result, { force: true });
  await rm(paths.beat, { force: true });
  const at = now().toISOString();
  for (const [command, args] of timer.probe ?? []) {
    const started = run(command, args);
    if (started.code !== 0) {
      return { at, ok: false, checks: [{ id: "start", ok: false, why: t`\`${[command, ...args].join(" ")}\` salió con ${started.code}: ${String(started.stderr || started.stdout).trim().slice(0, 300)}` }] };
    }
  }
  const result = await awaitFile(paths.result, { timeoutMs, intervalMs });
  if (!result) return { at, ok: false, checks: [{ id: "start", ok: false, why: t`el timer no corrió wake --probe en ${Math.round(timeoutMs / 1000)} s` }] };
  const checks = [...result.checks];
  if (checks.find((check) => check.id === "detach")?.ok) {
    const beat = await awaitFile(paths.beat, { timeoutMs: timeoutMs + result.after_ms, intervalMs });
    checks.push(beat?.wake_ended ? { id: "survives", ok: true, detail: t`el hijo seguía vivo ${Math.round(result.after_ms / 1000)} s después de terminar wake` }
      : { id: "survives", ok: false, why: beat ? t("wake no terminó mientras el hijo esperaba: la prueba no pudo ver su final")
        : t("lo que lanzó wake murió con él: el sistema mata lo que arranca el timer al terminar (en Linux, el cgroup del servicio)") });
  }
  return { at, ok: checks.every((check) => check.ok), checks };
}

/** Las comprobaciones que fallaron, en una línea. */
export const probeFailures = (probe) => probe.checks.filter((check) => !check.ok).map((check) => `${check.id}: ${check.why}`).join("; ");
