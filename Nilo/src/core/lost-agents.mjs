import { rm } from "node:fs/promises";
import { writeJsonAtomic } from "#core/json";
import { abandonedFamily, closeFound } from "#core/owned-command";
import { ownerAlive, pidSpace, records } from "#core/process-records";
import { processIdentity, windowsFamily, windowsProcesses } from "#core/process-table";

/**
 * Los agentes que lanzó Nilo y perdieron a quien los llevaba (AG1, 1.8.0).
 *
 * Un run externo, una sesión desatendida o un turno del chat los cierra su
 * supervisor (`superviseProcess`). Si ése muere de golpe, el agente seguía abierto
 * gastando memoria: Nilo sólo anotaba su número, que se reutiliza. Ahora el
 * supervisor deja una ficha (`kind: "agent"`) con quién es cada uno, y cualquier
 * Nilo del equipo lo cierra cuando el supervisor ya no existe. Un latido parado no
 * basta: un equipo saturado también lo retrasa.
 */

/** Cuánto se guarda cómo acabó, para que lo cuente su registro aunque lo cerrara otro proyecto. */
const OUTCOME_KEPT_MS = 7 * 24 * 60 * 60_000;

/** Lo que tarda como mucho en arrancar un agente desde la shell con que se lanza en Windows. */
const SHELL_START_MS = 10_000;

/**
 * Lo que sigue vivo del agente de la ficha, si es el mismo proceso y no otro con su
 * número. En Windows se lanza con una shell que muere con el supervisor, y él queda:
 * es lo que esa shell arrancó nada más empezar, cuando su número aún era suyo.
 */
export async function lostFamily(record, listing) {
  const { child } = record;
  if (process.platform !== "win32") return child.identity && processIdentity(child.pid) === child.identity ? abandonedFamily(record, listing) : [];
  const own = await abandonedFamily({ child }, listing);
  return own.length ? own : windowsFamily(await listing(), { pid: child.pid, from: child.started_at, to: child.started_at + SHELL_START_MS });
}

/** Las fichas de agentes de este equipo, cada una con `alive`: si vive quien lo lleva. */
export async function agentRecords(env, listing) {
  const found = [];
  for (const record of (await records(env)).filter(({ kind }) => kind === "agent")) {
    // Desde otro espacio de procesos (un contenedor) no se ve ni al agente ni a su supervisor.
    if (record.owner.space !== pidSpace()) continue;
    found.push({ ...record, alive: !record.outcome && await ownerAlive(record, listing) });
  }
  return found;
}

/**
 * Cierra los agentes cuyo supervisor ya no existe, con todo lo suyo: con aviso y, a
 * los segundos, a la fuerza. Con `run`, sólo el de ese run, sesión o turno. Devuelve
 * cada uno con su `outcome`: `closed`, `gone` (ya había terminado) o `supervised`
 * (su supervisor vive: no se toca).
 */
export async function closeLostAgents({ run = null, env = process.env } = {}) {
  let listed = null;
  const listing = () => (listed ??= windowsProcesses());
  const results = [];
  for (const { path, alive, ...record } of await agentRecords(env, listing)) {
    if (run && record.run !== run) continue;
    const told = ({ outcome }) => ({ run: record.run, provider: record.provider, root: record.root, pid: record.child.pid, outcome });
    if (alive) { if (run) results.push(told({ outcome: "supervised" })); continue; }
    if (record.outcome) {
      if (run) results.push(told(record));
      if (run || Date.now() - Date.parse(record.ended_at) > OUTCOME_KEPT_MS) await rm(path, { force: true });
      continue;
    }
    const outcome = (await lostFamily(record, listing)).length ? "closed" : "gone";
    if (outcome === "closed") { await closeFound(() => lostFamily(record, listing)); listed = null; }
    if (run) await rm(path, { force: true });
    else await writeJsonAtomic(path, { ...record, outcome, ended_at: new Date().toISOString() });
    results.push(told({ outcome }));
  }
  return results;
}
