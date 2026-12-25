import { spawn } from "node:child_process";
import { newMark, track } from "#core/process-records";
import { processIdentity } from "#core/process-table";
import { t } from "#core/texts";

/**
 * El dueño de la vida de un proceso que Nilo arranca (RC1, 1.8.0): cómo se
 * termina con todo lo que lanzó y cómo lo vigila quien lo arrancó mientras dura.
 */

/** Cuánto dura como mucho la ficha de un agente antes de volver a preguntar quién la escribió: más que cualquier límite de un run. */
const AGENT_LIFE_MS = 24 * 60 * 60_000;

/** Cada cuánto late quien vigila un proceso. */
export const HEARTBEAT_MS = 15_000;

/**
 * Termina el árbol y espera el cierre del proceso; si el sistema lo rechaza y el proceso sigue vivo, informa el error.
 * Si ya había terminado por su cuenta no hay nada que rechazar (RN1, 1.7.4): `taskkill` sale con error y en POSIX es
 * `ESRCH`. En Windows se pregunta por el proceso que Nilo arrancó, no por su número, que el sistema reutiliza.
 */
export async function killTree(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise((resolve) => child.once("close", resolve));
  if (process.platform === "win32") {
    const rejected = await new Promise((resolve) => {
      let stderr = "";
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
      killer.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
      killer.once("error", (error) => resolve(t`taskkill: ${error.message}`));
      killer.once("close", (code) => resolve(code === 0 ? null : t`taskkill salió ${code}: ${stderr.trim()}`));
    });
    if (rejected && child.kill(0)) throw new Error(`EXTERNAL-STOP-FAILED: ${rejected}`);
  } else {
    try { process.kill(-child.pid, "SIGKILL"); } catch (error) {
      if (error.code !== "ESRCH") throw error;
      try { process.kill(child.pid, 0); } catch (probe) { if (probe.code === "ESRCH") return; throw probe; }
      throw new Error(t`EXTERNAL-STOP-FAILED: el grupo de ${child.pid} no existe y el proceso sigue vivo`);
    }
  }
  await closed;
}

/** Las señales con que muere quien lanza un run: Ctrl+C, la terminación, la consola o la sesión que se cierra (y Ctrl+Break en Windows). */
const RUNNER_SIGNALS = Object.freeze(["SIGINT", "SIGTERM", "SIGHUP", ...(process.platform === "win32" ? ["SIGBREAK"] : [])]);

const terminations = new Set();
let ending = null;

/**
 * Lo que hay que cerrar si una señal mata a Nilo. Hay un solo gestor para todo el
 * proceso (RC1, 1.8.0): con uno por cada cosa abierta, el primero que terminaba
 * salía y dejaba a medias a los demás. Corren a la vez los de cada fase (primero
 * los procesos, después las carpetas donde trabajaban) y Nilo sale al acabar,
 * salvo que alguno diga `false`: lo suyo sigue vivo y él sigue vigilándolo.
 * Devuelve cómo darlo de baja.
 */
export function onTermination(close, { phase = 1 } = {}) {
  const entry = { close, phase };
  if (!terminations.size) for (const signal of RUNNER_SIGNALS) process.on(signal, terminate);
  terminations.add(entry);
  return () => {
    if (terminations.delete(entry) && !terminations.size) for (const signal of RUNNER_SIGNALS) process.off(signal, terminate);
  };
}

function terminate(signal) {
  ending ??= (async () => {
    let done = true;
    for (const phase of [...new Set([...terminations].map((entry) => entry.phase))].sort()) {
      const results = await Promise.allSettled([...terminations].filter((entry) => entry.phase === phase).map((entry) => entry.close(signal)));
      for (const result of results) {
        if (result.status === "rejected") process.stderr.write(`${result.reason?.message ?? result.reason}\n`);
        if (result.value === false) done = false;
      }
    }
    if (done) process.exit(signal === "SIGINT" ? 130 : 143);
    ending = null;
  })();
}

/**
 * Quien lanza un run lo vigila mientras dura (K2, 21.3.0): lo reescribe con un
 * latido, guarda el pid de la CLI y, si recibe una señal que lo mata, mata
 * antes el árbol de la CLI y registra `INTERRUPTED`. Si muere sin poder hacerlo
 * (`kill -9`, `taskkill /F`, un corte de luz), el latido deja de avanzar, el
 * primer lector lo marca (`markStaleRuns`) y la ficha del agente deja cerrarlo a
 * cualquier Nilo del equipo (`#core/lost-agents`; AG1, 1.8.0). Las escrituras van en cola: el
 * latido nunca pisa el final. Un latido que no se pudo escribir no detiene el
 * run: queda en el registro (`heartbeat_error`) y, si no vuelve a escribirse,
 * el lector lo trata como muerto, que es lo prudente.
 *
 * Es el supervisor de cualquier proceso que Nilo deja corriendo solo: un run
 * externo y, desde 21.6.0 (W2), la sesión desatendida. `persist` escribe su
 * registro; `onBeat`, si lo hay, decide en cada latido si el proceso debe
 * terminar (el periodo de activación se cerró, el propietario entró): devuelve
 * la causa y el supervisor termina el árbol antes de registrar `INTERRUPTED`.
 * Si el sistema lo rechaza, registra `heartbeat_error`, mantiene el latido y no
 * declara interrumpido el proceso que sigue vivo.
 */
export function superviseProcess(record, { root = null, persist, onBeat = null, beatMs = HEARTBEAT_MS, terminate = killTree }) {
  let current = record;
  let child = null;
  let queue = Promise.resolve();
  let stopped = false;
  let interrupting = null;
  let terminationFailed = false;
  let beating = false;
  // La ficha con que otro Nilo reconoce al agente si éste muere sin poder cerrarlo.
  let card = Promise.resolve(null);
  const uncard = () => (card = card.then(async (kept) => { await kept?.release(); return null; }));
  const enlist = ({ pid }) => {
    uncard();
    const startedAt = Date.now();
    const child = { pid, identity: processIdentity(pid), started_at: startedAt };
    card = card.then(() => track({ kind: "agent", mark: newMark(), run: record.run_id ?? record.session_id ?? record.turn_id ?? null, provider: record.provider ?? null, root: record.project ?? root,
      started_at: new Date(startedAt).toISOString(), child, expires_at: startedAt + AGENT_LIFE_MS }));
  };
  const write = (patch) => {
    current = { ...current, ...patch };
    const snapshot = current;
    queue = queue.then(() => persist(snapshot)).catch((error) => { current = { ...current, heartbeat_error: error.message }; });
    return queue;
  };
  const interrupt = (interruption) => {
    if (stopped || interrupting || terminationFailed) return interrupting;
    interrupting = (async () => {
      try {
        if (child) await terminate(child);
        await uncard();
      } catch (error) {
        terminationFailed = true;
        await write({ heartbeat_error: error.message });
        return false;
      }
      stopped = true;
      clearInterval(timer);
      await write({ status: "INTERRUPTED", finished_at: new Date().toISOString(), interrupted: { ...interruption, at: new Date().toISOString() } });
      return true;
    })();
    return interrupting;
  };
  const beat = async () => {
    if (stopped || beating) return;
    beating = true;
    try {
      const cause = onBeat && !terminationFailed ? await onBeat(current) : null;
      if (cause) await interrupt(cause);
      else if (!stopped) await write({ heartbeat_at: new Date().toISOString() });
    } catch (error) { current = { ...current, heartbeat_error: error.message }; } finally { beating = false; }
  };
  const timer = setInterval(beat, beatMs);
  timer.unref?.();
  // `false` si ya está escribiendo su final, que se deja acabar, o si no se pudo detener, que se sigue vigilando.
  const unwatch = onTermination(async (signal) => !stopped && await interrupt({ by: "signal", signal }) === true);
  return {
    attach(spawned) { child = spawned; if (spawned.pid) { enlist(spawned); write({ child_pid: spawned.pid }); } },
    async stop() {
      // Matar el árbol hace terminar a la CLI: el final lo escribe quien la interrumpió, no quien esperaba a la CLI.
      if (interrupting) await interrupting;
      stopped = true;
      clearInterval(timer);
      unwatch();
      await uncard();
      await queue;
      return current;
    },
  };
}
