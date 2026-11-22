import { randomBytes } from "node:crypto";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { containingProject, exists } from "#core/paths";
import { withLock } from "#core/lock";
import { machineEnvironment, machinePaths, parseAccount, readMachine, sameRoot, wakeSwitch } from "#autonomy/machine";
import { autonomyWindow } from "#autonomy/window";
import { probeMachine } from "#autonomy/probe";
import { describePause, providerPause } from "#agents/external-providers";
import { EXTERNAL_AGENTS } from "#agents/external-agents";
import { ownerPresence } from "#agents/relay-state";
import { executableStep } from "#agents/relay";
import { nextAction } from "#work/next";

/**
 * `nilo wake` (W1, 21.6.0): el tick que corre el timer del sistema. No llama a
 * ningún modelo: decide con el estado de Nilo si hay trabajo que una sesión
 * desatendida pueda hacer y, si lo hay, la lanza. Termina en cada tick.
 *
 * Por qué no lanza se pregunta en orden, del más barato al más caro: el apagado
 * de administrador, el periodo de activación (M2), en una PC la inactividad y la
 * corriente, y por proyecto quién tiene el mando, la presencia del propietario,
 * la pausa de su cuenta y lo ejecutable de `next`. Cada tick deja un registro en
 * `NILO_HOME/wake/` con su resultado (`skipped`, `launched`, `failed`) y el
 * motivo, también cuando no hace nada: así se sabe qué pasó mientras nadie
 * miraba.
 *
 * Un candado de máquina impide que dos ticks a la vez lancen dos sesiones.
 */

const KEEP_RECORDS = 500;
export const newWakeId = () => `wake-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
const WAKE_ID = /^wake-[a-z0-9]+-[a-f0-9]+$/;

const outcomeOf = (projects) => (projects.some((entry) => entry.outcome === "launched") ? "launched"
  : projects.some((entry) => entry.outcome === "failed") ? "failed" : "skipped");

async function writeWakeRecord(env, record) {
  const directory = machinePaths(env).wake;
  await writeJsonAtomic(join(directory, `${record.wake_id}.json`), record);
  // Sólo los últimos: el registro es para saber qué pasó, no un archivo que crece sin fin.
  const names = (await readdir(directory)).filter((name) => WAKE_ID.test(name.replace(/\.json$/, ""))).sort();
  for (const name of names.slice(0, Math.max(0, names.length - KEEP_RECORDS))) await rm(join(directory, name), { force: true });
  return record;
}

/** Reescribe la entrada de un proyecto en el registro de un despertar: lo usa el supervisor para dejar el final de la sesión. */
export async function updateWakeProject(env, wakeId, root, patch) {
  const path = join(machinePaths(env).wake, `${wakeId}.json`);
  if (!(await exists(path))) return null;
  const record = await readJson(path);
  const projects = record.projects.map((entry) => (sameRoot(entry.root, root) ? { ...entry, ...patch } : entry));
  return writeJsonAtomic(path, { ...record, projects }).then(() => ({ ...record, projects }));
}

/** La pausa de una cuenta vista desde todos los proyectos de la máquina que la usan: una cuenta agotada lo está en todos. */
async function accountPause(machine, account, now) {
  const { provider, name } = parseAccount(account);
  for (const project of machine.projects.filter((entry) => entry.account === account)) {
    const pause = await providerPause(project.root, provider, { now: now.getTime(), account: name }).catch(() => null);
    if (pause) return { ...pause, project: project.root, why: describePause(EXTERNAL_AGENTS[provider], pause) };
  }
  return null;
}

const skip = (reason, why, extra = {}) => ({ outcome: "skipped", reason, why, ...extra });

/** Lo que decide un proyecto en este tick, sin lanzar nada todavía. */
async function decideProject(machine, project, { now }) {
  const base = { root: project.root, account: project.account };
  const root = await containingProject(project.root).catch(() => null);
  if (!root || !sameRoot(root, project.root)) return { ...base, ...skip("missing", `${project.root} ya no es un proyecto de Nilo: quítalo con nilo autonomy:uninstall --project ${project.root}`) };
  const presence = await ownerPresence(root, { now });
  if (presence.present) return { ...base, ...skip("owner-present", `el propietario escribió el ${presence.last_prompt_at}: él tiene el mando`) };
  const pause = await accountPause(machine, project.account, now);
  if (pause) return { ...base, ...skip("account-paused", `la cuenta ${project.account} está en pausa: ${pause.why}`, { pause: { reason: pause.reason, until: pause.until } }) };
  let payload;
  try { payload = await nextAction({ project: root }); } catch (error) {
    return { ...base, outcome: "failed", reason: "next-failed", why: `next no respondió: ${error.message}` };
  }
  const executable = executableStep(payload);
  if (!executable.ok) return { ...base, ...skip("nothing-executable", `next no tiene nada ejecutable sin el propietario: ${executable.reason}`) };
  return { ...base, outcome: "ready", step: { do: payload.next.do, command: payload.next.command, initiative: payload.active?.initiative_id ?? null } };
}

/** En una PC, ¿está inactiva y enchufada? null si se puede seguir; si no, el motivo. */
async function pcReason(machine, probe) {
  if (machine.type !== "pc") return null;
  const observed = await probe();
  if (observed.on_ac === false) return skip("on-battery", "la PC funciona con batería: sólo se trabaja enchufada", { probe: observed });
  if (observed.on_ac === null) return skip("pc-unknown", "no se pudo saber si la PC está enchufada: sin saberlo no se trabaja", { probe: observed });
  if (observed.idle_minutes === null) return skip("pc-unknown", "no se pudo leer la inactividad de la PC: sin saberlo no se trabaja", { probe: observed });
  if (observed.idle_minutes < machine.idle_minutes) {
    return skip("pc-busy", `alguien usó la PC hace ${observed.idle_minutes} min: sólo se trabaja tras ${machine.idle_minutes} min inactiva`, { probe: observed });
  }
  return null;
}

/**
 * Un tick. `launch` abre la sesión desatendida de un proyecto (W2) y devuelve su
 * resumen; `probe` lee la PC. Los dos se sustituyen en las pruebas.
 */
export async function runWake({ env: timerEnv = process.env, now = () => new Date(), launch, probe = () => probeMachine() } = {}) {
  if (typeof launch !== "function") throw new Error("WAKE-LAUNCHER-REQUIRED: wake necesita con qué lanzar la sesión desatendida");
  const env = await machineEnvironment(timerEnv);
  const wakeId = newWakeId();
  const at = now();
  const record = (outcome, reason, why, projects = []) => writeWakeRecord(env, { schema_version: "1.0.0", wake_id: wakeId, at: at.toISOString(),
    outcome, reason, why, projects });
  const switched = await wakeSwitch(timerEnv);
  if (switched.disabled) return record("skipped", "disabled", `el apagado de administrador está puesto (${switched.source})`);
  const machine = await readMachine(env).catch((error) => ({ invalid: error.message }));
  if (!machine) return record("skipped", "not-installed", "esta máquina no tiene proyectos registrados: nilo autonomy:install");
  if (machine.invalid) return record("failed", "machine-invalid", machine.invalid);
  try {
    return await withLock(machinePaths(env).locks, "wake", async () => {
      const window = await autonomyWindow({ env, now: at });
      if (!window.active) return record("skipped", "inactive", window.why);
      const pc = await pcReason(machine, probe);
      if (pc) return record("skipped", pc.reason, pc.why);
      const projects = [];
      for (const project of machine.projects) {
        const decision = await decideProject(machine, project, { now: at });
        if (decision.outcome !== "ready") { projects.push(decision); continue; }
        try {
          const session = await launch({ root: decision.root, account: decision.account, step: decision.step, wakeId, env, machine, now: at });
          projects.push({ ...decision, outcome: "launched", reason: "launched", why: `next tiene trabajo ejecutable: ${decision.step.do}`, session });
        } catch (error) {
          projects.push({ ...decision, outcome: "failed", reason: "launch-failed", why: `no se pudo lanzar la sesión desatendida: ${error.message}` });
        }
      }
      const outcome = outcomeOf(projects);
      return record(outcome, outcome === "skipped" ? "no-work" : null, outcome === "skipped" ? "ningún proyecto tenía trabajo que lanzar" : null, projects);
    }, { timeoutMs: 0, staleMs: 10 * 60_000 });
  } catch (error) {
    if (error.code === "LOCK-BUSY") return record("skipped", "locked", "otro wake está decidiendo en esta máquina: dos ticks a la vez no lanzan dos sesiones");
    throw error;
  }
}

/** `nilo wake:runs`: los despertares, del más reciente al más antiguo, con su resultado y su motivo. */
export async function wakeRuns({ env = process.env, since, project } = {}) {
  const directory = machinePaths(env).wake;
  if (!(await exists(directory))) return { wakes: [] };
  const names = (await readdir(directory)).filter((name) => WAKE_ID.test(name.replace(/\.json$/, ""))).sort().reverse();
  const limit = since === undefined ? 20 : Infinity;
  const wakes = [];
  for (const name of names) {
    const record = await readJson(join(directory, name)).catch(() => null);
    if (!record) continue;
    if (since !== undefined && Date.parse(record.at) < Date.parse(since)) continue;
    if (project !== undefined && !record.projects.some((entry) => sameRoot(entry.root, project))) continue;
    wakes.push(record);
    if (wakes.length >= limit) break;
  }
  return { wakes };
}
