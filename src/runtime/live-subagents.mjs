import { readdir, readFile, rename, writeFile, mkdir } from "node:fs/promises";
import { release, uptime } from "node:os";
import { join } from "node:path";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { withLock } from "#core/lock";
import { safeSessionName } from "#agents/session-context";
import { legacySessionName } from "#core/session-key";
import { sessionAccount } from "#autonomy/machine";
import { hostAlive, hostProcess, readOwner } from "#core/process-owners";
import { pidSpace } from "#core/process-records";
import { agentProgram, windowsProcesses } from "#core/process-table";
import { t } from "#core/texts";

/**
 * Subagentes vivos de cada sesión (SL1, 7.0.0).
 *
 * La statusline tiene que decir con quién está el trabajo ahora, también con
 * varios subagentes en background a la vez. Hasta 6.x nada registraba qué
 * subagentes estaban vivos: la métrica de un subagente sólo se escribía al
 * terminar (`SubagentStop`). Aquí `SubagentStart` lo añade, `SubagentStop` lo
 * retira y `SessionStart` conserva el registro de su sesión, en
 * `.Nilo/runtime/context/agents-<session>.json`.
 *
 * `SubagentStop` no llega si la sesión muere, y de este registro se fían la
 * actualización, `nilo top` y las reservas: por eso un subagente vive si vive su
 * sesión (UP1, 1.8.0). Aquí se decide, y nadie más lo decide. Con la duda sigue
 * vivo: darlo por muerto soltaría su reserva a mitad del trabajo. Lo mismo decide de
 * quien lleva un encargo (`delegationLife`), lo anuncie su host o no.
 */

/** ¿Anunció el host al agente de este encargo? Claude Code, a todos; Codex (HK2, 1.8.6), a los que consta que avisó: sus hooks pueden estar sin aprobar. */
const announced = (delegation, owner) => owner.provider === "claude" || (owner.provider === "codex" && delegation.launch_evidence?.source === "host_hook");

export function liveSubagentsPath(root, sessionId) {
  const safe = safeSessionName(sessionId);
  return safe ? join(harnessPaths(root).runtime, "context", `agents-${safe}.json`) : null;
}

/**
 * Un registro con el nombre saneado de hasta 20.x (C3, 21.0.0): ese nombre podía
 * unir dos sesiones, así que no identifica a ninguna. `upgrade` migra los que
 * guardan su `session_id`; los demás quedan pendientes de revisión.
 */
export function isLegacyRegistryName(name) {
  return name.startsWith("agents-") && name.endsWith(".json") && !/^agents-s-[0-9a-f]{64}\.json$/.test(name);
}

const LEGACY_REMEDY = t("ejecuta nilo upgrade --apply y revisa los registros que no puedan verificarse");

async function legacyRegistryOf(root, sessionId) {
  const name = legacySessionName(sessionId);
  const relative = name ? `.Nilo/runtime/context/agents-${name}.json` : null;
  return relative && await exists(join(root, relative)) ? relative : null;
}

/** Las rutas de registros antiguos sin migrar: mientras existan, una lista de vivos puede estar incompleta. */
export async function pendingRegistryReview(root) {
  const directory = join(harnessPaths(root).runtime, "context");
  if (!(await exists(directory))) return [];
  return (await readdir(directory)).filter(isLegacyRegistryName).sort().map((name) => `.Nilo/runtime/context/${name}`);
}

/** El rol de Nilo de un subagente: `nilo-<rol>` es `<rol>`; cualquier otro tipo se muestra tal cual. */
export function subagentRole(agentType) {
  const type = typeof agentType === "string" && agentType.trim() ? agentType.trim() : null;
  if (!type) return null;
  return type.startsWith("nilo-") && type.length > "nilo-".length ? type.slice("nilo-".length) : type;
}

async function readRegistry(path, expectedSessionId) {
  if (!path || !(await exists(path))) return [];
  const value = JSON.parse(await readFile(path, "utf8"));
  if (!Array.isArray(value?.agents)) throw new Error(t`Registro de subagentes inválido: ${path}`);
  if (value.session_id !== expectedSessionId) throw new Error(t`Identidad de registro inválida: ${path}`);
  return value.agents;
}

/** Cuánto pueden separarse la hora de un registro y la que el sistema da a un arranque. */
const CLOCK_MARGIN_MS = 60_000;
/** Cuándo arrancó este equipo. En WSL lo que se sabe es cuándo arrancó WSL, y el registro puede ser de una sesión de Windows. */
const bootedAt = () => (/microsoft/i.test(release()) ? null : Date.now() - uptime() * 1000);

/**
 * `ended` si su sesión ya no puede llevarlo; `live` si sigue o hay duda; `unknown`
 * si lo apuntó un Nilo anterior a 1.8.0, que no guardaba quién lo llevaba.
 */
function lifeOf(agent, owner) {
  if (agent.host && agent.space === pidSpace()) return hostAlive(agent.host) ? "live" : "ended";
  const started = Date.parse(agent.started_at);
  if (started < bootedAt() - CLOCK_MARGIN_MS) return "ended";
  if (owner?.ended_at && !owner.program_open && Date.parse(owner.ended_at) >= started) return "ended";
  return "host" in agent || owner ? "live" : "unknown";
}

/** Los de una sesión que no han terminado; los que no se sabe, con `stale`: se enseñan «sin señal». */
async function standing(agents, sessionId, env) {
  if (!agents.length) return agents;
  const owner = await readOwner(sessionId, env);
  return agents.map((agent) => [agent, lifeOf(agent, owner)]).filter(([, life]) => life !== "ended")
    .map(([agent, life]) => (life === "unknown" ? { ...agent, stale: true } : agent));
}

/**
 * Si el agente de un encargo sigue en ello (VA1, 1.8.2): `live`, `ended` o `unknown`, que se enseña «sin señal». Un
 * encargo sólo prueba que se lanzó; quien da señal es su run, su subagente o su sesión. `registry` es
 * `allLiveSubagents`, `runs` los que están en marcha por su id y `closed`, `closedWork`: leerlo cuesta y sólo hace
 * falta cuando nadie más da señal.
 */
export async function delegationLife(delegation, { registry, runs, closed, env = process.env }) {
  if (delegation.status !== "DISPATCHED" || delegation.agent_ended_at) return "ended";
  if (delegation.external_run) return runs.has(delegation.external_run) ? "live" : "ended";
  const agent = registry.agents.find((entry) => entry.agent_id === delegation.runtime_agent_id);
  if (agent) return agent.stale ? "unknown" : "live";
  if (await closed(delegation)) return "ended";
  const owner = await readOwner(delegation.session_id, env);
  const life = lifeOf({ started_at: delegation.relaunched_at ?? delegation.dispatched_at,
    ...(owner?.host && !owner.ended_at ? { host: owner.host, space: owner.space } : {}) }, owner);
  // Donde el host anuncia a los suyos, uno que no consta ya no se sabe si sigue; en las demás CLI sólo habla la sesión.
  return life === "live" && announced(delegation, owner) ? "unknown" : life;
}

async function writeRegistry(path, sessionId, agents) {
  await mkdir(join(path, ".."), { recursive: true });
  // Atómica: la statusline lee mientras un hook escribe.
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify({ session_id: sessionId, agents }, null, 2)}\n`, "utf8");
  await rename(temporary, path);
}

/**
 * Aplica un evento de hook al registro de su sesión. Varios subagentes pueden
 * arrancar o terminar a la vez, cada uno en su proceso de hook: la lectura y la
 * escritura van bajo un lock por sesión para que ninguno pise al otro.
 * `seen` dice si el registro ya tenía a ese agente (MS1, 1.7.4): el host termina
 * también agentes propios que nunca anunció. Un subagente gasta de la cuenta de su
 * sesión, y sólo el entorno del hook sabe cuál es: se guarda al arrancar (CU3, 1.7.4),
 * con el programa que lo lleva, sin el que no puede seguir (UP1, 1.8.0).
 */
export async function trackSubagent({ project = ".", input = {}, provider = "claude", now = new Date(), env = process.env } = {}) {
  const root = await resolveProject(project);
  const path = liveSubagentsPath(root, input.session_id);
  if (!path) return { tracked: false, reason: t("sin session_id") };
  const event = input.hook_event_name;
  if (!["SessionStart", "SubagentStart", "SubagentStop"].includes(event)) return { tracked: false, reason: t`evento ${event ?? t("ausente")}` };
  // Una máquina cuyas cuentas no se pueden leer no deja al agente sin registrar.
  const account = event === "SubagentStart" ? await sessionAccount(provider, env).catch(() => null) : null;
  const lock = `subagents-${safeSessionName(input.session_id)}`;
  return withLock(harnessPaths(root).locks, lock, async () => {
    // Escribir el registro nuevo junto a uno antiguo partiría el estado de la sesión en dos.
    if (await legacyRegistryOf(root, input.session_id)) throw new Error(t`SESSION-REGISTRY-MIGRATION: hay un registro antiguo cuya identidad debe revisarse; ${LEGACY_REMEDY}`);
    const agents = await readRegistry(path, input.session_id);
    const others = agents.filter((agent) => agent.agent_id !== (input.agent_id ?? null));
    const next = event === "SubagentStart" && input.agent_id
      ? [...others, { agent_id: input.agent_id, agent_type: input.agent_type ?? null, role: subagentRole(input.agent_type),
        provider, account,
        background: typeof input.background === "boolean" ? input.background : null,
        host: hostProcess(provider), space: pidSpace(), started_at: now.toISOString() }]
      : event === "SubagentStop" ? others : agents;
    await writeRegistry(path, input.session_id, next);
    return { tracked: true, event, live: next.length, seen: others.length < agents.length };
  });
}

/**
 * Los subagentes que siguen vivos en la sesión.
 * `pending_review` nombra el registro antiguo que podría ser de esta sesión:
 * mientras exista, la lista no se presenta como completa.
 */
export async function liveSubagents(root, sessionId, { env = process.env } = {}) {
  const legacy = await legacyRegistryOf(root, sessionId);
  return { agents: await standing(await readRegistry(liveSubagentsPath(root, sessionId), sessionId), sessionId, env), pending_review: legacy ? [legacy] : [] };
}

/** Los registros de todas las sesiones, con su sesión, tal como están escritos. */
async function registries(root) {
  const directory = join(harnessPaths(root).runtime, "context");
  const names = await exists(directory) ? await readdir(directory) : [];
  const out = [];
  for (const name of names.filter((entry) => entry.startsWith("agents-") && entry.endsWith(".json") && !isLegacyRegistryName(entry)).sort()) {
    const path = join(directory, name);
    const sessionId = JSON.parse(await readFile(path, "utf8"))?.session_id;
    if (typeof sessionId !== "string" || liveSubagentsPath(root, sessionId) !== path) throw new Error(t`Identidad de registro inválida: ${path}`);
    out.push({ sessionId, agents: await readRegistry(path, sessionId) });
  }
  return out;
}

/**
 * Los subagentes vivos de todas las sesiones del proyecto, cada uno con su
 * `session_id`: lo que ve quien sigue el proyecto, no una sesión concreta.
 */
export async function allLiveSubagents(root, { env = process.env } = {}) {
  const out = [];
  for (const { sessionId, agents } of await registries(root)) for (const agent of await standing(agents, sessionId, env)) out.push({ session_id: sessionId, ...agent });
  return { agents: out, pending_review: await pendingRegistryReview(root) };
}

/**
 * Retira del disco los que ya terminaron, y devuelve cuántos. Escribe, así que lo
 * piden quien abre una sesión y `nilo update`, no quien lee. Sabe además lo que
 * leyendo no se puede: `closed`, los agentes cuyo encargo ya se cerró, y en Windows,
 * donde un proceso no dice quién lo abrió, si queda abierto algún programa que ya lo
 * estaba cuando empezó el agente. Ese listado tarda un segundo: sólo si hay duda.
 */
export async function retireSubagents(root, { closed = new Set(), env = process.env, listing = windowsProcesses, platform = process.platform } = {}) {
  let hosts = null;
  let retired = 0;
  for (const { sessionId, agents: listed } of await registries(root)) {
    if (!listed.length) continue;
    const owner = await readOwner(sessionId, env);
    const gone = new Set();
    for (const agent of listed) {
      const life = lifeOf(agent, owner);
      const certain = agent.host && agent.space === pidSpace();
      let ended = life === "ended" || (!certain && closed.has(agent.agent_id));
      if (!ended && !certain && platform === "win32" && agent.space === pidSpace()) {
        hosts ??= (await listing()).map((entry) => ({ start: entry.start, program: agentProgram(entry) }));
        ended = !hosts.some((host) => host.program === (agent.provider ?? "claude") && host.start <= Date.parse(agent.started_at) + CLOCK_MARGIN_MS);
      }
      if (ended) gone.add(`${agent.agent_id} ${agent.started_at}`);
    }
    if (!gone.size) continue;
    const path = liveSubagentsPath(root, sessionId);
    await withLock(harnessPaths(root).locks, `subagents-${safeSessionName(sessionId)}`, async () => {
      const now = await readRegistry(path, sessionId);
      const left = now.filter((agent) => !gone.has(`${agent.agent_id} ${agent.started_at}`));
      await writeRegistry(path, sessionId, left);
      retired += now.length - left.length;
    });
  }
  return retired;
}

/** La sesión dijo que terminó: sus subagentes acaban con ella. */
export async function endSubagents(root, sessionId) {
  const path = liveSubagentsPath(root, sessionId);
  if (!path || !(await exists(path))) return;
  await withLock(harnessPaths(root).locks, `subagents-${safeSessionName(sessionId)}`, () => writeRegistry(path, sessionId, []));
}
