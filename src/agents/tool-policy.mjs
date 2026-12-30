import { t } from "#core/texts";
import { guardGitIdentity } from "#install/git-identity";
import { protectionOrder, protectionOrderProblem } from "#governance/host-protection";
import { writeDecision } from "#work/reservations";
import { resumeIdleAgent } from "#work/claims";
import { CLAIM_COMMAND, assertWorkSession } from "#agents/session-purpose";
import { hookAgentId } from "#agents/roles";
import { shellCommand, toolWrites } from "#agents/tool-input";
import { delicateDecision } from "#execution/delicate-gate";
import { namesAskedOrder } from "#execution/asked-order";
import { completeCredentials, quotedIds } from "#agents/caller-identity";
import { codexRewrites } from "#agents/codex-host";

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

/**
 * La decisión del host para una herramienta (`nilo tool:gate`): `{ decision: "deny", reason }`
 * con lo primero que se deniega, `{ decision: "ask" | "rewrite", … }` con lo que decide el
 * propietario, o `{ decision: "allow", notices }`. Escrituras: cada
 * ruta por el gate de reservas con el agente que escribe (el del host o, en un run
 * de rol, el de su entorno). Shell: la guarda de Git (identidad, y en el run de un
 * rol, Git que muta).
 */
export async function toolDecision(root, input, { env = process.env, host = "claude" } = {}) {
  const agentId = hookAgentId(input, env);
  const notices = [];
  const written = toolWrites(input?.tool_name, input?.tool_input);
  // Un agente que paró y sigue escribe en la unit que tenía (DG2, 1.8.2).
  if (written.length) await resumeIdleAgent(root, agentId);
  for (const path of written) {
    const verdict = await writeDecision(root, path, { agentId, sessionId: input?.session_id ?? null, record: true });
    if (verdict.decision === "deny") return { decision: "deny", reason: `Nilo: ${verdict.reason}` };
    if (verdict.extension) notices.push(`Nilo: ${verdict.reason}`);
  }
  const command = shellCommand(input?.tool_name, input?.tool_input);
  // La que pregunta por una orden delicada la pone Nilo en su lugar: escrita a mano se saltaría la pregunta (CD2, 1.8.6).
  if (command && namesAskedOrder(command)) return { decision: "deny", reason: `Nilo: ${t("DELICATE-HANDWRITTEN: delicate:run la escribe Nilo cuando Codex pregunta por una orden delicada. Lanza la orden original")}` };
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
  const delicate = command ? await delicateDecision(root, { host, command, cwd: input?.cwd, input, env }) : null;
  if (delicate?.decision === "rewrite") return delicate;
  if (delicate) return { ...delicate, reason: `Nilo: ${delicate.reason}` };
  return { decision: "allow", notices };
}

/**
 * La respuesta de `nilo tool:gate` a una herramienta: la decisión en la forma de su host. En Codex, donde un hook puede cambiar
 * la orden, completa además las credenciales de una de Nilo (CD2, 1.8.6), que en Claude Code tiene su propio hook.
 */
export async function gateOutput(root, input, { env = process.env, host = "claude", accepts = () => [] } = {}) {
  const verdict = await toolDecision(root, input, { env, host });
  const command = host === "codex" && verdict.decision === "allow" ? shellCommand(input?.tool_name, input?.tool_input) : null;
  if (command && /(?:^|\s)nilo\s/.test(command) && await codexRewrites(input)) {
    const completed = await completeCredentials({ project: root, command, agentId: hookAgentId(input, env), sessionId: input.session_id ?? null, accepts });
    const readable = process.platform === "win32" ? quotedIds(completed?.command ?? command) : null;
    if (completed || readable) return hostOutput(host, { decision: "rewrite", command: readable ?? completed.command });
  }
  return hostOutput(host, verdict);
}

/**
 * La salida del PreToolUse de cada host para una decisión. Codex admite
 * `permissionDecision: deny` con su motivo y, para cambiar la orden, `allow` con
 * `updatedInput`; `allow` sin ella y `ask` no valen (contrastado en 0.159.0 y
 * 0.180.0), y permitir es callar. Claude además recibe los avisos como contexto.
 */
export function hostOutput(host, verdict) {
  if (verdict.decision === "deny") {
    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: verdict.reason } };
  }
  // La orden cambiada no va autorizada: Codex la mira contra sus reglas y su modo como si la hubiera escrito el modelo.
  if (host === "codex" && verdict.decision === "rewrite") {
    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { command: verdict.command } } };
  }
  // Sólo Claude Code sabe preguntar desde un hook.
  if (host === "claude" && verdict.decision === "ask") {
    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: verdict.reason } };
  }
  if (host === "claude" && verdict.notices?.length) return { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: verdict.notices.join(" ") } };
  return null;
}
