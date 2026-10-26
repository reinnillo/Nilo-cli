import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { readJson } from "#core/json";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { listDelegations } from "#agents/delegation-store";
import { delegationCovers } from "#agents/delegation-scope";

/**
 * Credenciales resueltas (S2, 14.0.0).
 *
 * Cada comando del ciclo pide `--agent-id`, `--claim-id`, `--delegation-id` y, al
 * planificar, `--planning-context`, y el modelo los copiaba a mano en cada
 * llamada aunque el arnés ya supiera quién es: el claim que el subagente tomó
 * quedó ligado a su `agent_id` (el hook PostToolUse de `nilo claim` y
 * `nilo claim:planning`). Un PreToolUse sobre Bash completa con ese claim, y la
 * delegación DISPATCHED de su dueño, los flags que faltan de un comando de Nilo.
 * En la sesión principal (sin `agent_id`) completa el `--session-id` de los
 * comandos donde la sesión es la autoridad del orchestrator (`SESSION_AUTHORITY`),
 * que es el de la sesión que abrió el hook de SessionStart.
 *
 * Nunca toca un comando que no es de Nilo, uno compuesto (con `&&`, `|`, `;`,
 * redirecciones o sustituciones), ni un flag que el modelo ya pasó con un valor
 * real. Los marcadores que escribe `next` cuando no conoce un valor (`ID`,
 * `UUID`, …) cuentan como ausentes: son el hueco que el hook rellena.
 */
export const CREDENTIAL_FLAGS = Object.freeze(["--agent-id", "--claim-id", "--delegation-id", "--planning-context"]);

/** Los marcadores de `next` para un valor que todavía no conoce. */
const PLACEHOLDERS = new Set(["ID", "UUID", "CONTEXT", "INITIATIVE", "SESSION", "OWNER", "PLANNER"]);

/**
 * Comandos cuyos flags de credencial no nombran a quien llama: el delegado de
 * `delegation:add`, el contexto que se reclama en `claim:planning`, y el agente
 * de la escritura que consultan el gate y `next --write-path`. Esos no se completan.
 */
const NOT_THE_CALLER = new Set(["delegation:add", "claim:planning", "write:gate", "next"]);

/**
 * Comandos que el orchestrator firma con su sesión: delega con ella y, desde
 * 15.0.0 (F1), escribe, cambia o retira la unit de un pedido suelto; desde 18.0.0
 * abre la exploración (`explore`), cuyo árbol compone Nilo. Uno que ya
 * trae credenciales del planner no se completa: tiene su autor.
 */
const SESSION_AUTHORITY = new Set(["delegation:add", "work:add", "work:update", "work:remove", "explore"]);

/**
 * Las palabras de un comando de shell simple con su posición, o null si no lo
 * es: comillas simples y dobles agrupan, y un operador fuera de ellas lo hace
 * compuesto.
 */
export function shellWords(command) {
  const words = [];
  let index = 0;
  const text = String(command);
  while (index < text.length) {
    while (index < text.length && /\s/.test(text[index])) index += 1;
    if (index >= text.length) break;
    const start = index;
    let value = "";
    while (index < text.length && !/\s/.test(text[index])) {
      const char = text[index];
      if (char === "'" || char === "\"") {
        const close = text.indexOf(char, index + 1);
        if (close === -1) return null;
        value += text.slice(index + 1, close);
        index = close + 1;
      } else if (/[;&|<>`$()]/.test(char)) {
        return null;
      } else {
        value += char;
        index += 1;
      }
    }
    words.push({ value, start, end: index });
  }
  return words;
}

/** El subcomando de Nilo de un comando simple (`nilo work:add ...`), o null. */
export function niloCommand(command) {
  const words = shellWords(command);
  if (!words || words.length < 2 || words[0].value !== "nilo" || !/^[a-z][a-z0-9:-]*$/.test(words[1].value)) return null;
  return { name: words[1].value, words };
}

/** El valor de un flag en las palabras del comando, o undefined si no está. */
function flagValue(words, flag) {
  const at = words.findIndex((word) => word.value === flag);
  return at === -1 ? undefined : words[at + 1]?.value ?? null;
}

const missing = (words, flag) => {
  const value = flagValue(words, flag);
  return value === undefined || value === null || PLACEHOLDERS.has(value);
};

const live = (claim) => Number.isFinite(Date.parse(claim?.expires_at)) && Date.parse(claim.expires_at) > Date.now();

async function boundClaims(root, agentId) {
  const directory = harnessPaths(root).claims;
  if (!(await exists(directory))) return [];
  const claims = [];
  for (const name of (await readdir(directory)).filter((entry) => entry.endsWith(".json"))) {
    const claim = await readJson(join(directory, name)).catch(() => null);
    if (claim?.agent_id === agentId && live(claim)) claims.push(claim);
  }
  return claims;
}

/**
 * El claim al que se refiere el comando. Un claim de bloque son varios
 * documentos, uno por unit, con el mismo `claim_id`: cuentan como uno. Con
 * varios claims distintos decide el `--id`, `--block` o `--planning-context`
 * del comando; si ninguno lo deja en uno, no se completa nada.
 */
function claimFor(claims, words) {
  const distinct = [...new Map(claims.map((claim) => [claim.claim_id, claim])).values()];
  if (distinct.length <= 1) return distinct[0] ?? null;
  const id = flagValue(words, "--id");
  const block = flagValue(words, "--block");
  const context = flagValue(words, "--planning-context");
  const matches = new Map();
  for (const claim of claims) {
    if ((block && claim.block === block) || (id && claim.work_item_id === id)
      || (context && !PLACEHOLDERS.has(context) && claim.planning_context === context)) matches.set(claim.claim_id, claim);
  }
  return matches.size === 1 ? [...matches.values()][0] : null;
}

function delegationFor(delegations, claim) {
  return delegations.filter((entry) => entry.status === "DISPATCHED" && entry.agent_id === claim.owner
    && (claim.planning_context ? entry.planning_context === claim.planning_context
      : claim.block ? entry.block === claim.block : delegationCovers(entry, claim.work_item_id)))
    .sort((left, right) => Date.parse(left.dispatched_at ?? 0) - Date.parse(right.dispatched_at ?? 0)).at(-1) ?? null;
}

/** Lo que el arnés sabe de quien llama: los valores de cada flag de credencial. */
async function knownValues(root, { agentId, sessionId }, name, words) {
  if (!agentId) {
    // El --agent-id de delegation:add es el delegado, no un autor.
    const planner = name !== "delegation:add" && ["--agent-id", "--claim-id", "--delegation-id"].some((flag) => !missing(words, flag));
    if (!SESSION_AUTHORITY.has(name) || !sessionId || planner) return {};
    const session = join(harnessPaths(root).runtime, "agents", "sessions", `${sessionId}.json`);
    return (await exists(session)) ? { "--session-id": sessionId } : {};
  }
  const claim = claimFor(await boundClaims(root, agentId), words);
  if (!claim) return {};
  const delegation = delegationFor(await listDelegations(root), claim);
  return { "--agent-id": claim.owner, "--claim-id": claim.claim_id,
    ...(delegation ? { "--delegation-id": delegation.delegation_id } : {}),
    ...(claim.planning_context ? { "--planning-context": claim.planning_context } : {}) };
}

/**
 * El comando con las credenciales que le faltan, o null si no hay nada que
 * completar. `accepts(name)` dice qué flags documenta el uso del comando: sólo
 * esos se completan.
 */
export async function completeCredentials({ project = ".", command, agentId = null, sessionId = null, accepts }) {
  const parsed = niloCommand(command);
  if (!parsed || (agentId && NOT_THE_CALLER.has(parsed.name))) return null;
  const { name, words } = parsed;
  const flags = (agentId ? CREDENTIAL_FLAGS : ["--session-id"]).filter((flag) => accepts(name).includes(flag) && missing(words, flag));
  if (!flags.length) return null;
  const root = await resolveProject(project);
  const known = await knownValues(root, { agentId, sessionId }, name, words);
  const filled = flags.filter((flag) => known[flag]);
  if (!filled.length) return null;
  let next = String(command);
  // De atrás hacia delante, para que las posiciones de lo que queda sigan valiendo.
  const replacements = [];
  for (const flag of filled) {
    const at = words.findIndex((word) => word.value === flag);
    if (at !== -1 && words[at + 1]) replacements.push({ start: words[at + 1].start, end: words[at + 1].end, text: known[flag] });
  }
  for (const entry of replacements.sort((left, right) => right.start - left.start)) {
    next = `${next.slice(0, entry.start)}${entry.text}${next.slice(entry.end)}`;
  }
  const appended = filled.filter((flag) => words.findIndex((word) => word.value === flag) === -1);
  if (appended.length) next = `${next.trimEnd()} ${appended.map((flag) => `${flag} ${known[flag]}`).join(" ")}`;
  return { command: next, filled };
}

/**
 * `nilo credentials:hook`: el PreToolUse de Bash. Si completa algo, devuelve el
 * comando entero en `updatedInput` (el proveedor reemplaza toda la entrada de la
 * herramienta) y lo autoriza: es un comando de Nilo, que la integración ya
 * autoriza con `Bash(nilo:*)`. Si no, no dice nada.
 */
export async function credentialsHook({ project = ".", input = {}, accepts }) {
  if ((input.hook_event_name ?? "PreToolUse") !== "PreToolUse" || input.tool_name !== "Bash") return {};
  const command = input.tool_input?.command;
  if (typeof command !== "string") return {};
  const completed = await completeCredentials({ project, command, agentId: input.agent_id ?? null, sessionId: input.session_id ?? null, accepts });
  if (!completed) return {};
  return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow",
    permissionDecisionReason: `Nilo completó ${completed.filled.join(", ")} con lo que ya sabe de quien llama`,
    updatedInput: { ...input.tool_input, command: completed.command } } };
}
