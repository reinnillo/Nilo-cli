import { shellCommand } from "#agents/tool-input";
import { askedOrderId, noteAsked } from "#execution/asked-order";

/**
 * Codex va a pedir permiso (`PermissionRequest`; CD2, 1.8.6). Nilo sólo contesta por una orden delicada que el propietario ya
 * autorizó y que el encierro no dejó hacer: preguntarla otra vez sería lo mismo. De lo demás no dice nada, y pregunta Codex. Que
 * va a preguntar por una de ésas queda apuntado: sin eso no se hace.
 */
export async function permissionRequest({ input = {}, env = process.env } = {}) {
  const id = askedOrderId(shellCommand(input.tool_name, input.tool_input));
  if (!id || !await noteAsked(id, { env })) return {};
  return { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } };
}
