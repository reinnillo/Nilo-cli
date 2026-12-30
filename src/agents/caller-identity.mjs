import { readLiveClaims } from "#work/claim-liveness";
import { resumeClaim, resumeIdleAgent } from "#work/claims";
import { join } from "node:path";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { listDelegations } from "#agents/delegation-store";
import { delegationCovers } from "#agents/delegation-scope";
import { EXTERNAL_ENV, ROLE_AGENT_ENV, hookAgentId } from "#agents/roles";
import { CLAUDE_SHELL_TOOLS } from "#agents/shell-tools";

/**
 * Credenciales resueltas (S2, 14.0.0).
 *
 * Cada comando del ciclo pide `--agent-id`, `--claim-id` y `--delegation-id`, y el
 * modelo los copiaba a mano en cada llamada aunque el arnés ya supiera quién es:
 * el claim que el subagente tomó quedó ligado a su `agent_id` (el hook
 * PostToolUse de `nilo claim`). Un PreToolUse sobre Bash completa con ese claim, y la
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
export const CREDENTIAL_FLAGS = Object.freeze(["--agent-id", "--claim-id", "--delegation-id"]);

/** Los marcadores de `next` para un valor que todavía no conoce. */
const PLACEHOLDERS = new Set(["ID", "UUID", "INITIATIVE", "SESSION", "OWNER"]);

/**
 * Comandos cuyos flags de credencial no nombran a quien llama: el delegado de
 * `delegation:add` y el agente de la escritura que consultan el gate y
 * `next --write-path`. Esos no se completan.
 */
const NOT_THE_CALLER = new Set(["delegation:add", "write:gate", "next"]);

/**
 * Comandos que el orchestrator firma con su sesión: delega con ella, abre la
 * exploración (`explore`, 18.0.0) y, desde 20.0.0 (P1), planifica: escribe,
 * cambia o retira units, escribe árboles, el Human-Gate y las decisiones. Uno que ya trae
 * credenciales de un subagente no se completa: tiene su autor.
 */
const SESSION_AUTHORITY = new Set(["session:purpose", "delegation:add", "work:add", "work:quick", "work:update", "work:remove", "work:interface", "work:plan:write", "human-gate:add", "decision:record", "explore", "explore:classify", "explore:apply", "code:block:accept", "failures:dismiss", "failures:check"]);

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

/**
 * Una orden de Nilo como Codex la entiende en Windows (CD2, 1.8.6): con una palabra que empieza por cifra y sigue con letras,
 * como un id de sesión, no le aplica ninguna regla y la corre encerrada. Entre comillas simples sí. `null` si ya va bien.
 */
export function quotedIds(command) {
  const parsed = niloCommand(command);
  let next = String(command);
  for (const { start, end } of parsed ? [...parsed.words].reverse() : []) {
    const word = next.slice(start, end);
    if (/^\d[\w.:-]*[a-z_][\w.:-]*$/i.test(word)) next = `${next.slice(0, start)}'${word}'${next.slice(end)}`;
  }
  return next === String(command) ? null : next;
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

async function boundClaims(root, agentId) {
  return (await readLiveClaims(root)).filter((claim) => claim.agent_id === agentId);
}

/**
 * El claim al que se refiere el comando. Un claim de bloque son varios
 * documentos, uno por unit, con el mismo `claim_id`: cuentan como uno. Con
 * varios claims distintos decide el `--id` o el `--block` del comando; si
 * ninguno lo deja en uno, no se completa nada.
 */
function claimFor(claims, { id = null, block = null } = {}) {
  const distinct = [...new Map(claims.map((claim) => [claim.claim_id, claim])).values()];
  if (distinct.length <= 1) return distinct[0] ?? null;
  const matches = new Map();
  for (const claim of claims) {
    if ((block && claim.block === block) || (id && claim.work_item_id === id)) matches.set(claim.claim_id, claim);
  }
  return matches.size === 1 ? [...matches.values()][0] : null;
}

function delegationFor(delegations, claim) {
  return delegations.filter((entry) => entry.status === "DISPATCHED" && entry.agent_id === claim.owner
    && (!claim.block || entry.block === claim.block) && delegationCovers(entry, claim.work_item_id))
    .sort((left, right) => Date.parse(left.dispatched_at ?? 0) - Date.parse(right.dispatched_at ?? 0)).at(-1) ?? null;
}

/** Lo que el arnés sabe de quien llama: los valores de cada flag de credencial. */
async function knownValues(root, { agentId, sessionId }, name, words) {
  if (!agentId) {
    // El --agent-id de delegation:add es el delegado, no un autor.
    const credentialed = name !== "delegation:add" && CREDENTIAL_FLAGS.some((flag) => !missing(words, flag));
    if (!SESSION_AUTHORITY.has(name) || !sessionId || credentialed) return {};
    const session = join(harnessPaths(root).runtime, "agents", "sessions", `${sessionId}.json`);
    return (await exists(session)) ? { "--session-id": sessionId } : {};
  }
  const known = await agentCredentials(root, agentId, { id: flagValue(words, "--id"), block: flagValue(words, "--block") });
  return known ? { "--agent-id": known.agentId, "--claim-id": known.claimId, ...(known.delegationId ? { "--delegation-id": known.delegationId } : {}) } : {};
}

/**
 * Las credenciales de `agentId` que el arnés ya conoce: su claim vivo (el de la
 * unit o el bloque de `id`/`block` si tiene varios) y la delegación DISPATCHED de
 * su dueño. La única resolución: la usan el hook de Claude (que reescribe el
 * comando) y la CLI en el run de un rol de cualquier proveedor (K2, 22.8.0).
 */
async function agentCredentials(root, agentId, { id = null, block = null } = {}) {
  // Si paró y sigue, su claim vuelve con él (DG2, 1.8.2): el de lo que nombra la orden o, sin nombrarlo, el único que dejó.
  if (id || block) await resumeClaim({ project: root, agentId, unit: id, block }); else await resumeIdleAgent(root, agentId);
  const claim = claimFor(await boundClaims(root, agentId), { id, block });
  if (!claim) return null;
  const delegation = delegationFor(await listDelegations(root, { includeArchived: false }), claim);
  return { agentId: claim.owner, claimId: claim.claim_id, delegationId: delegation?.delegation_id ?? null };
}

/**
 * Las credenciales de un comando de Nilo que corre dentro del run de un rol (K2,
 * 22.8.0): el run lleva `NILO_EXTERNAL_RUN` y el `agent_id` de su delegación
 * (`NILO_ROLE_AGENT`), y de ahí salen agente, claim y delegación, sea cual sea
 * el proveedor, sin depender de que su CLI corra los hooks. Fuera de un run,
 * o para un comando cuyos flags no nombran a quien llama, nada.
 */
export async function runCredentials(project, { command, id = null, block = null, env = process.env } = {}) {
  const agentId = env?.[EXTERNAL_ENV] ? env?.[ROLE_AGENT_ENV] : null;
  if (!agentId || NOT_THE_CALLER.has(command)) return {};
  const known = await agentCredentials(await resolveProject(project), agentId, { id, block });
  return known ? Object.fromEntries(Object.entries(known).filter(([, value]) => value)) : {};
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
  // Los valores se insertan sin comillas, en Bash o en PowerShell. No convertir datos persistidos
  // en operadores ni expandirlos; si alguno no es una palabra segura en las dos (una `@` inicial
  // es splatting en PowerShell), no reescribir.
  if (filled.some((flag) => typeof known[flag] !== "string" || !/^[A-Za-z0-9._:/-][A-Za-z0-9._:@/-]*$/.test(known[flag]))) return null;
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
 * `nilo credentials:hook`: el PreToolUse de la shell (Bash o PowerShell). Si completa algo, devuelve el
 * comando entero en `updatedInput` (el proveedor reemplaza toda la entrada de la
 * herramienta). La autorización corresponde al host y sigue su flujo normal.
 * Si no completa nada, no dice nada.
 */
export async function credentialsHook({ project = ".", input = {}, accepts, env = process.env }) {
  if ((input.hook_event_name ?? "PreToolUse") !== "PreToolUse" || !CLAUDE_SHELL_TOOLS.includes(input.tool_name)) return {};
  const command = input.tool_input?.command;
  if (typeof command !== "string") return {};
  const completed = await completeCredentials({ project, command, agentId: hookAgentId(input, env), sessionId: input.session_id ?? null, accepts });
  if (!completed) return {};
  return { hookSpecificOutput: { hookEventName: "PreToolUse",
    updatedInput: { ...input.tool_input, command: completed.command } } };
}
