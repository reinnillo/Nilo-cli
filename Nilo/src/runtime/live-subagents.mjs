import { readdir, readFile, rename, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { withLock } from "#core/lock";
import { safeSessionName } from "#agents/session-context";

/**
 * Subagentes vivos de cada sesión (SL1, 7.0.0).
 *
 * La statusline tiene que decir con quién está el trabajo ahora, también con
 * varios subagentes en background a la vez. Hasta 6.x nada registraba qué
 * subagentes estaban vivos: la métrica de un subagente sólo se escribía al
 * terminar (`SubagentStop`). Aquí `SubagentStart` lo añade, `SubagentStop` lo
 * retira y `SessionStart` vacía el registro de su sesión, en
 * `.Nilo/runtime/context/agents-<session>.json`.
 */

export function liveSubagentsPath(root, sessionId) {
  const safe = safeSessionName(sessionId);
  return safe ? join(harnessPaths(root).runtime, "context", `agents-${safe}.json`) : null;
}

/** El rol de Nilo de un subagente: `nilo-<rol>` es `<rol>`; cualquier otro tipo se muestra tal cual. */
export function subagentRole(agentType) {
  const type = typeof agentType === "string" && agentType.trim() ? agentType.trim() : null;
  if (!type) return null;
  return type.startsWith("nilo-") && type.length > "nilo-".length ? type.slice("nilo-".length) : type;
}

async function readRegistry(path) {
  if (!path || !(await exists(path))) return [];
  try {
    const value = JSON.parse(await readFile(path, "utf8"));
    return Array.isArray(value?.agents) ? value.agents : [];
  } catch { return []; }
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
 */
export async function trackSubagent({ project = ".", input = {}, now = new Date() } = {}) {
  const root = await resolveProject(project);
  const path = liveSubagentsPath(root, input.session_id);
  if (!path) return { tracked: false, reason: "sin session_id" };
  const event = input.hook_event_name;
  if (!["SessionStart", "SubagentStart", "SubagentStop"].includes(event)) return { tracked: false, reason: `evento ${event ?? "ausente"}` };
  const lock = `subagents-${safeSessionName(input.session_id)}`;
  return withLock(harnessPaths(root).locks, lock, async () => {
    const agents = event === "SessionStart" ? [] : await readRegistry(path);
    const others = agents.filter((agent) => agent.agent_id !== (input.agent_id ?? null));
    const next = event === "SubagentStart" && input.agent_id
      ? [...others, { agent_id: input.agent_id, agent_type: input.agent_type ?? null, role: subagentRole(input.agent_type),
        background: typeof input.background === "boolean" ? input.background : null,
        transcript: input.agent_transcript_path ?? null, started_at: now.toISOString() }]
      : event === "SubagentStop" ? others : agents;
    await writeRegistry(path, input.session_id, next);
    return { tracked: true, event, live: next.length };
  });
}

/**
 * Los subagentes que siguen vivos en la sesión. Uno cuyo transcript declarado
 * ya no existe se cayó sin `SubagentStop`: se marca `stale`, no se esconde.
 */
export async function liveSubagents(root, sessionId) {
  return withStaleness(await readRegistry(liveSubagentsPath(root, sessionId)));
}

async function withStaleness(agents) {
  const out = [];
  for (const agent of agents) out.push(agent.transcript && !(await exists(agent.transcript)) ? { ...agent, stale: true } : agent);
  return out;
}

/**
 * Los subagentes vivos de todas las sesiones del proyecto, cada uno con su
 * `session_id`: lo que ve quien sigue el proyecto, no una sesión concreta.
 */
export async function allLiveSubagents(root) {
  const directory = join(harnessPaths(root).runtime, "context");
  if (!(await exists(directory))) return [];
  const out = [];
  for (const name of (await readdir(directory)).filter((entry) => /^agents-.+\.json$/.test(entry)).sort()) {
    const path = join(directory, name);
    let sessionId;
    try { sessionId = JSON.parse(await readFile(path, "utf8"))?.session_id ?? null; } catch { sessionId = null; }
    for (const agent of await withStaleness(await readRegistry(path))) out.push({ session_id: sessionId, ...agent });
  }
  return out;
}
