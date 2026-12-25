import { t } from "#core/texts";
import { guardGitIdentity } from "#install/git-identity";
import { protectionOrder, protectionOrderProblem } from "#governance/host-protection";
import { writeDecision } from "#work/reservations";
import { CLAIM_COMMAND, assertWorkSession } from "#agents/session-purpose";
import { hookAgentId } from "#agents/roles";
import { isShellTool } from "#agents/shell-tools";
import { delicateDecision } from "#execution/delicate-gate";

/**
 * La protección del run de un rol, una sola política para todos los proveedores
 * (K2, 22.8.0). Hasta 22.7.0 se había definido como los hooks de Claude: el gate
 * leía `file_path` de Edit/Write y la guarda de Git el `command` de Bash, y la
 * falta de un hook de Claude en Codex era falta de protección. Aquí se decide,
 * con la entrada de la herramienta de cualquier host, qué rutas escribe y si un
 * comando de shell es Git, y lo deciden las mismas reglas (`writeDecision`,
 * `guardGitIdentity`). Los hooks de cada host son adaptadores de entrada y
 * salida: no hay otra lógica.
 */

const PATCH_HEADER = /^\*\*\* (?:Add|Update|Delete) File: (.+?)\s*$|^\*\*\* Move to: (.+?)\s*$/gm;

/** Las rutas que escribe un parche de `apply_patch` (Codex): cada archivo que añade, cambia, borra o al que mueve. */
export function patchPaths(text) {
  return [...new Set([...String(text ?? "").matchAll(PATCH_HEADER)].map((match) => (match[1] ?? match[2]).trim()).filter(Boolean))];
}

/** El texto de un parche en la entrada de una herramienta, en el campo que lo traiga. */
function patchText(input) {
  return [input?.command, input?.input, input?.patch].find((value) => typeof value === "string" && value.includes("*** Begin Patch")) ?? null;
}

/**
 * Las rutas que escribe una herramienta: Edit, Write y NotebookEdit (Claude) por
 * su `file_path`/`notebook_path`; `apply_patch` (Codex) por las cabeceras de su
 * parche. Lo demás no escribe por esta vía.
 */
export function toolWrites(toolName, input) {
  const patch = patchText(input);
  if (patch) return patchPaths(patch);
  if (["Edit", "Write", "NotebookEdit", "MultiEdit"].includes(toolName)) return [input?.file_path ?? input?.notebook_path].filter((value) => typeof value === "string" && value);
  return [];
}

/** El comando de shell de una herramienta (Bash o PowerShell, o la shell de Codex), como texto o como lista de argumentos. */
export function shellCommand(toolName, input) {
  if (!isShellTool(toolName)) return null;
  const command = input?.command ?? input?.cmd;
  if (Array.isArray(command)) return command.map(String).join(" ");
  return typeof command === "string" && !command.includes("*** Begin Patch") ? command : null;
}

/**
 * La decisión del host para una herramienta (`nilo tool:gate`): `{ decision: "deny", reason }`
 * con lo primero que se deniega, o `{ decision: "allow", notices }`. Escrituras: cada
 * ruta por el gate de reservas con el agente que escribe (el del host o, en un run
 * de rol, el de su entorno). Shell: la guarda de Git (identidad, y en el run de un
 * rol, Git que muta).
 */
export async function toolDecision(root, input, { env = process.env, host = "claude" } = {}) {
  const agentId = hookAgentId(input, env);
  const notices = [];
  for (const path of toolWrites(input?.tool_name, input?.tool_input)) {
    const verdict = await writeDecision(root, path, { agentId, sessionId: input?.session_id ?? null, record: true });
    if (verdict.decision === "deny") return { decision: "deny", reason: `Nilo: ${verdict.reason}` };
    if (verdict.extension) notices.push(`Nilo: ${verdict.reason}`);
  }
  const command = shellCommand(input?.tool_name, input?.tool_input);
  // Ni reinstala o quita sus protecciones con un comando de Nilo (PX2, 1.8.0).
  const order = command && agentId ? protectionOrder(command) : null;
  if (order) return { decision: "deny", reason: `Nilo: ${protectionOrderProblem(order)}` };
  // Una consulta no reclama units (SES1, 1.4.0): en Codex la sesión llega en la entrada del hook, no en el entorno.
  if (command && CLAIM_COMMAND.test(command) && input?.session_id) {
    try { await assertWorkSession(root, String(input.session_id)); } catch (error) { if (error.code !== "SESSION-CONSULT") throw error; return { decision: "deny", reason: `Nilo: ${error.message}` }; }
  }
  if (command) {
    const verdict = await guardGitIdentity({ project: root, hook: "claude", command, agentId: input?.agent_id ?? null, sessionId: input?.session_id ?? null, env });
    if (verdict.ok === false) return { decision: "deny", reason: verdict.message ?? t`Nilo: ${verdict.reasons.join("; ")}. Arréglalo con \`${verdict.fix}\`.` };
  }
  // Lo que no tiene vuelta atrás (PX1, 1.8.0), al final: una negativa pesa más que una pregunta.
  const delicate = command ? await delicateDecision(root, { host, command, cwd: input?.cwd, env }) : null;
  if (delicate) return { ...delicate, reason: `Nilo: ${delicate.reason}` };
  return { decision: "allow", notices };
}

/**
 * La salida del PreToolUse de cada host para una decisión. Codex 0.159.0 sólo
 * admite `permissionDecision: deny` con su motivo (contrastado en el binario:
 * rechaza allow, ask, updatedInput y un deny sin motivo); permitir es callar.
 * Claude además recibe los avisos como contexto.
 */
export function hostOutput(host, verdict) {
  if (verdict.decision === "deny") {
    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: verdict.reason } };
  }
  // Sólo Claude Code sabe preguntar desde un hook.
  if (host === "claude" && verdict.decision === "ask") {
    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: verdict.reason } };
  }
  if (host === "claude" && verdict.notices?.length) return { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: verdict.notices.join(" ") } };
  return null;
}
