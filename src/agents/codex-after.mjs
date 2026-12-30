import { t } from "#core/texts";
import { shellCommand } from "#agents/tool-input";
import { touchHook } from "#agents/memory-touch";
import { noteOutcome } from "#execution/asked-order";

/** Lo que Nilo añade tras cada herramienta de Codex, en su propio proceso: aquí no se arranca la CLI. */

const DENIED = "permission denied|operation not permitted|read-only file system|permiso denegado|operaci[oó]n no permitida|solo lectura|s[oó]lo lectura";
/** Git que no pudo escribir en su carpeta: la nombra y dice por qué. Un candado que ya existe es de otro git, y no cuenta. */
const GIT_FOLDER = "(?:^|[\\s'\"/\\\\])\\.git(?:[/\\\\'\"]|\\s|$)";
const GIT_CONFINED = new RegExp(`${GIT_FOLDER}[^\\n]*(?:${DENIED})|(?:${DENIED})[^\\n]*${GIT_FOLDER}`, "im");

const outputOf = (input) => (typeof input?.tool_response === "string" ? input.tool_response : JSON.stringify(input?.tool_response ?? ""));

/**
 * Codex deja `.git` fuera de lo que una orden encerrada puede escribir. Un hook no puede pedir la salida del encierro, el
 * modelo sí: se le dice cómo, y es Codex quien se lo pregunta al propietario con la orden a la vista (CD3, 1.8.6).
 */
export function confinedGit(input) {
  const command = shellCommand(input?.tool_name, input?.tool_input);
  if (!command || !/\bgit\b/.test(command) || !GIT_CONFINED.test(outputOf(input))) return null;
  return input.permission_mode === "bypassPermissions"
    ? t("Nilo: el encierro de Codex no deja escribir en .git, y en este modo Codex no puede preguntar. Enséñale al propietario la orden exacta: la lanza él, o cambia en /permissions a un modo que pregunte.")
    : t("Nilo: el encierro de Codex no deja escribir en .git. Repite la misma orden con sandbox_permissions \"require_escalated\" y una justificación de una línea: Codex se lo preguntará al propietario y, con su sí, se hace.");
}

/** El hook de después de cada herramienta: lo que dice la memoria de lo que hizo y, si el encierro frenó a git, cómo seguir. */
export async function afterTool({ root, input = {}, env = process.env } = {}) {
  await noteOutcome(shellCommand(input.tool_name, input.tool_input), outputOf(input), { env });
  const touched = await touchHook({ root, input, env });
  const confined = confinedGit(input);
  if (!confined) return touched;
  const said = [touched.hookSpecificOutput?.additionalContext, confined].filter(Boolean).join("\n\n");
  return { ...touched, hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: said } };
}
