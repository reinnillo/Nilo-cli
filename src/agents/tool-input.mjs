import { isShellTool } from "#agents/shell-tools";

/**
 * Qué va a hacer una herramienta, leído de su entrada en Claude y en Codex: las rutas que escribe y el comando que
 * ejecuta. Lo usan la política de protección (`#agents/tool-policy`) y la entrega del manual (`#agents/memory-touch`),
 * que corre en cada herramienta: por eso no carga nada más.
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
