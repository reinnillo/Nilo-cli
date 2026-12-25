import { appendFile, mkdir, readFile, rm, stat } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { freemem, loadavg, totalmem } from "node:os";
import { join } from "node:path";
import { writeTextAtomic } from "#core/json";
import { withLock } from "#core/lock";
import { runOwned } from "#core/owned-command";
import { ownerHome } from "#core/paths";
import { newMark, ownerAlive, records, track } from "#core/process-records";
import { RUN_MARK, windowsProcesses } from "#core/process-table";
import { t } from "#core/texts";

/**
 * Lo que cabe en esta máquina (RC2, 1.8.0): cuánta memoria queda y qué tareas
 * pesadas de Nilo hay en marcha, de todos los proyectos y sesiones.
 *
 * Los topes de la admisión cuidan la cuenta de IA y cuentan núcleos; ninguno
 * miraba la memoria, y las pruebas que corre Nilo no pedían sitio a nadie. Una
 * tarea pesada (una suite, una compilación, un agente de otra CLI) deja su turno
 * escrito mientras dura, en las fichas de `#core/process-records`, y una suite
 * espera el suyo por orden de llegada mientras no quede la memoria mínima. Sólo
 * espera a otras suites (`work: "command"`), no a un agente: podría ser el que la
 * pidió. Sin otra en marcha entra siempre una: con poca memoria se va despacio, no
 * se para.
 *
 * Lo que un agente lanza por su terminal no pide turno; sólo se nota en la
 * memoria que ya ocupa.
 */

const MB = 1024 * 1024;
export const DEFAULT_MIN_FREE_MEMORY_MB = 1024;
/** Lo que tarda una tarea recién empezada en ocupar su memoria: hasta entonces se descuenta el mínimo por ella. */
const WARM_UP_MS = 30_000;
const TURN_LIFE_MS = 24 * 60 * 60_000;
const POLL_MS = 1_000;
const TELL_EVERY_MS = 60_000;
const LOG_LIMIT = 2 * MB;

/** El mínimo de un proyecto: el que diga, o 1 GB, menos en una máquina de menos de 8. 0 lo desactiva. */
export function minFreeMemoryMb(configured, total = totalmem()) {
  return Number.isInteger(configured) && configured >= 0 ? configured : Math.min(DEFAULT_MIN_FREE_MEMORY_MB, Math.floor(total / MB / 8));
}

function swapFreeMb() {
  if (process.platform !== "linux") return null;
  const found = /^SwapFree:\s+(\d+) kB/m.exec(readFileSync("/proc/meminfo", "utf8"));
  return found ? Math.round(Number(found[1]) / 1024) : null;
}

/**
 * La memoria que queda. `os.freemem()` no ve el límite de un contenedor y
 * `process.availableMemory()` sí: vale la menor. En macOS no está comprobado qué
 * cuentan, así que allí se enseña y no decide (`decides: false`).
 * `NILO_FREE_MEMORY_MB` la da por sabida, para probar.
 */
export function machineMemory(env = process.env) {
  const told = /^\d+$/.test(env.NILO_FREE_MEMORY_MB ?? "") ? Number(env.NILO_FREE_MEMORY_MB) : null;
  const free = told ?? Math.round(Math.min(freemem(), process.availableMemory?.() ?? Infinity) / MB);
  return { free_mb: free, total_mb: Math.round(totalmem() / MB), swap_free_mb: swapFreeMb(), load: process.platform === "win32" ? null : Number(loadavg()[0].toFixed(2)),
    decides: told !== null || process.platform !== "darwin" };
}

/** Las tareas pesadas de Nilo en marcha en la máquina, y las que esperan su turno (`waiting`), por orden de llegada. */
export async function heavyTasks({ env = process.env } = {}) {
  let listed = null;
  const listing = () => (listed ??= windowsProcesses());
  // La que contiene a ésta no compite con ella: esperarla sería esperarse.
  const around = new Set((env[RUN_MARK] ?? "").split(",").filter(Boolean));
  const live = [];
  for (const record of await records(env)) {
    if (record.kind === "turn" && !around.has(record.mark) && await ownerAlive(record, listing)) live.push(record);
  }
  live.sort((left, right) => left.asked_at - right.asked_at || (left.mark < right.mark ? -1 : 1));
  return { running: live.filter((record) => record.running_at), waiting: live.filter((record) => !record.running_at) };
}

const describe = ({ program, root, running_at: at }) => t`${program}${root ? t` de ${root}` : ""}, desde las ${new Date(at).toTimeString().slice(0, 5)}`;
export const describeTasks = (tasks) => tasks.map(describe).join("; ");

/**
 * Si cabe otra tarea pesada: por qué no, o `null`. `running` son las que hay en
 * marcha; con cero cabe siempre.
 */
export function memoryRefusal({ memory, minimum, running, now = Date.now() }) {
  if (!minimum || !memory.decides || !running.length) return null;
  const warming = running.filter((task) => now - task.running_at < WARM_UP_MS).length;
  const free = memory.free_mb - warming * minimum;
  if (free >= minimum) return null;
  return t`quedan ${memory.free_mb} MB de memoria${warming ? t`, con ${warming} tareas recién empezadas que aún no han ocupado la suya` : ""}, y Nilo deja libres ${minimum} (agent_runtime.limits.min_free_memory_mb)`;
}

const logPath = (env) => join(ownerHome(env), "machine-load.jsonl");

/** Apunta cómo está la máquina al empezar y al acabar algo pesado: es lo que hace falta para saber después qué la llenó. */
async function note(event, { program, root }, running, env = process.env) {
  const path = logPath(env);
  const { decides: _decides, total_mb: _total, ...memory } = machineMemory(env);
  const size = await stat(path).then((info) => info.size, (error) => { if (error.code === "ENOENT") return 0; throw error; });
  if (size > LOG_LIMIT) {
    const lines = (await readFile(path, "utf8")).split("\n");
    await writeTextAtomic(path, lines.slice(lines.length >> 1).join("\n"));
  }
  await appendFile(path, `${JSON.stringify({ at: new Date().toISOString(), event, program, root, ...memory, running })}\n`);
}

/**
 * Pide turno para una tarea pesada. Con `wait` espera el suyo, y lo dice por
 * stderr (a quién, por qué y desde cuándo); sin él, entra ya: quien la lanza pasó
 * por la admisión. Devuelve cómo soltarlo y cuánto esperó. Donde Nilo no puede
 * escribir su carpeta no hay turnos: entra y lo dice en `problem`.
 */
export async function takeTurn({ program, work = "command", root = null, minimum, wait = true, mark = newMark(), env = process.env, tell = (text) => process.stderr.write(`${text}\n`), pollMs = POLL_MS }) {
  const asked = Date.now();
  const turn = { kind: "turn", work, mark, program, root, asked_at: asked, running_at: wait ? null : asked, expires_at: asked + TURN_LIFE_MS };
  const record = await track(turn);
  if (record.problem) return { mark, waited_ms: 0, problem: record.problem, release: async () => {} };
  let running = [];
  try {
    for (let told = 0; ;) {
      const refusal = await withLock(join(ownerHome(env), "locks"), "machine", async () => {
        const tasks = await heavyTasks({ env });
        const ahead = tasks.waiting.filter((task) => task.mark !== mark && (task.asked_at < asked || (task.asked_at === asked && task.mark < mark)));
        running = tasks.running.filter((task) => task.mark !== mark && task.work === "command");
        const why = !wait ? null : memoryRefusal({ memory: machineMemory(env), minimum, running }) ?? (minimum && running.length && ahead.length ? t`hay ${ahead.length} esperando antes` : null);
        if (!why && wait) await track({ ...turn, running_at: Date.now() });
        return why;
      });
      if (!refusal) break;
      if (Date.now() - told >= TELL_EVERY_MS) {
        told = Date.now();
        tell(t`NILO-WAITING: ${program} espera su turno desde las ${new Date(asked).toTimeString().slice(0, 5)}: ${refusal}. En marcha: ${describeTasks(running)}`);
      }
      await new Promise((resolve) => { setTimeout(resolve, pollMs); });
    }
    await note("start", turn, running.length + 1, env);
  } catch (error) { await record.release(); throw error; }
  return { mark, waited_ms: Date.now() - asked, release: async () => { await record.release(); await note("end", turn, (await heavyTasks({ env })).running.length, env); } };
}

/** `runOwned` con su turno: el comando empieza a contar su tiempo cuando le toca. */
export async function runHeavy({ minimum, program, ...options }) {
  const turn = await takeTurn({ program, root: options.root ?? null, minimum });
  try {
    const result = await runOwned({ ...options, ...(turn.problem ? {} : { mark: turn.mark }) });
    return { ...result, waited_ms: turn.waited_ms };
  } finally { await turn.release(); }
}
