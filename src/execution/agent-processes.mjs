import { EXTERNAL_ENV } from "#agents/roles";
import { UNATTENDED_ENV } from "#autonomy/machine";
import { agentRecords, lostFamily } from "#core/lost-agents";
import { closeFound } from "#core/owned-command";
import { readOwners } from "#core/process-owners";
import { agentProgram, ancestors, processDetail, userProcesses, windowsProcesses } from "#core/process-table";
import { t } from "#core/texts";

/**
 * Los agentes de Claude y de Codex abiertos en el equipo (AG1, 1.8.0): los que lanzó
 * Nilo y los que no, con lo que ocupan y desde cuándo. Nilo sólo cierra solo los
 * suyos que perdieron a quien los llevaba (`#core/lost-agents`); una sesión olvidada
 * del propietario la decide él. Lo que el sistema no dice se nombra como tal.
 *
 * Un subagente de Claude vive dentro del proceso de su sesión: no aparece aparte.
 */

/** Los procesos del equipo con la misma forma en los dos sistemas; `null` donde no está comprobado (macOS). */
async function processes() {
  if (process.platform === "win32") {
    return (await windowsProcesses()).map((entry) => ({ ...entry, env: {}, age_seconds: Math.round((Date.now() - entry.start) / 1000), same: (other) => other.start === entry.start }));
  }
  return userProcesses([EXTERNAL_ENV, UNATTENDED_ENV])?.map((entry) => ({ ...entry, same: (other) => other.identity === entry.identity })) ?? null;
}

/** Cada agente que no cuelga de otro, con todo lo que cuelga de él. */
export function agentTrees(all) {
  const byPid = new Map(all.map((entry) => [entry.pid, { ...entry, provider: agentProgram(entry), children: [] }]));
  // En Windows el número del padre puede ser ya de otro: un padre no empieza después que su hijo.
  const parentOf = (entry) => { const parent = byPid.get(entry.ppid); return parent && parent !== entry && !(parent.start > entry.start) ? parent : null; };
  for (const entry of byPid.values()) parentOf(entry)?.children.push(entry);
  const under = (entry) => { for (let parent = parentOf(entry); parent; parent = parentOf(parent)) if (parent.provider) return true; return false; };
  const flatten = (entry) => [entry, ...entry.children.flatMap(flatten)];
  return [...byPid.values()].filter((entry) => entry.provider && !under(entry)).map((entry) => ({ ...entry, parent: parentOf(entry), members: flatten(entry) }));
}

/** El programa de Codex que se queda de fondo a propósito para la conexión remota y el editor. */
const isService = ({ provider, argv }) => provider === "codex" && argv.includes("app-server");

/**
 * La lista. `closable` es lo que Nilo cierra solo; `why`, quién lo lleva o por qué no.
 * `list` y `self` son los procesos y el que pregunta: las pruebas ponen los suyos.
 */
export async function agentProcesses({ env = process.env, list = processes, self = process.pid } = {}) {
  const all = await list();
  if (!all) return null;
  let listed = null;
  const listing = () => (listed ??= windowsProcesses());
  const records = await agentRecords(env, listing);
  const lost = new Set();
  for (const record of records.filter(({ alive, outcome }) => !alive && !outcome)) for (const { pid } of await lostFamily(record, listing)) lost.add(pid);
  const owners = [...(await readOwners(env)).values()].filter((owner) => owner.kind === "session" && owner.host_alive);
  const asking = new Set([self, ...(process.platform === "linux" ? ancestors(self).map(({ pid }) => pid) : [])]);
  return agentTrees(all).map((entry) => {
    const pids = new Set(entry.members.map(({ pid }) => pid));
    // El de Nilo puede colgar de la shell con que lo lanzó: la ficha es de ella.
    const record = records.find(({ alive, child }) => pids.has(child.pid) || (child.pid === entry.ppid && (alive || lost.has(entry.pid))));
    const marked = entry.env[EXTERNAL_ENV] ?? entry.env[UNATTENDED_ENV] ?? null;
    const session = owners.find((owner) => pids.has(owner.host.pid)) ?? null;
    const own = entry.members.some(({ pid }) => asking.has(pid));
    const kind = record || marked ? "nilo" : isService(entry) ? "service" : "other";
    const closable = lost.has(entry.pid);
    const loose = !entry.parent || entry.ppid === 1;
    const why = own ? t("es el que está preguntando")
      : record?.alive ? t("lo lanzó Nilo y quien lo lleva sigue vivo")
        : closable ? t("lo lanzó Nilo y quien lo llevaba ya no existe: Nilo lo cierra solo")
          : kind === "nilo" ? t("lo lanzó Nilo, pero no consta quién lo lleva: con la duda no lo cierra")
            : kind === "service" ? t("es el servicio de fondo de Codex para la conexión remota y el editor: no es un huérfano y no se cierra solo")
              : t`no lo lanzó Nilo; ${loose ? t("quien lo abrió ya no está") : t`cuelga de ${entry.parent.name}`}. No se puede saber si alguien lo usa`;
    const details = process.platform === "linux" ? entry.members.map(({ pid }) => processDetail(pid)) : null;
    const memory = details ? details.reduce((sum, detail) => sum + detail.memory_mb, 0) : entry.members.reduce((sum, member) => sum + (member.memory_mb ?? 0), 0);
    return { tree: entry, provider: entry.provider, pid: entry.pid, launched_by: kind === "nilo" ? "nilo" : "other", ...(kind === "service" ? { service: true } : {}),
      run: record?.run ?? marked, session: session?.id ?? null, project: record?.root ?? session?.root ?? null, cwd: details?.[0].cwd ?? null,
      processes: entry.members.length, memory_mb: memory, age_minutes: Math.round(entry.age_seconds / 60), closable, why,
      ...(own || closable || record?.alive ? {} : { close: `nilo processes:clean --pid ${entry.pid} --apply` }) };
  });
}

/** Lo que se enseña: sin el árbol de procesos y sin lo que no se sabe. */
export const showAgent = ({ tree: _tree, ...entry }) => Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== null));

/** Cierra los agentes de `chosen`, con todo lo que cuelga de ellos, si siguen siendo los mismos. */
export async function closeAgents(chosen, { list = processes } = {}) {
  const wanted = chosen.flatMap(({ tree }) => tree.members);
  await closeFound(async () => {
    const now = new Map((await list()).map((entry) => [entry.pid, entry]));
    return wanted.filter((entry) => now.has(entry.pid) && entry.same(now.get(entry.pid))).map(({ pid, name }) => ({ pid, name }));
  });
}
