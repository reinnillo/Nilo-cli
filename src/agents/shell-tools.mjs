/**
 * Las herramientas de shell de Claude Code (1.3.0). En Windows sin Git Bash, Claude
 * Code ejecuta los comandos con su herramienta `PowerShell`, no con `Bash`. Lo que
 * Nilo vigila o autoriza en la shell (matchers de hooks, reglas de permiso, la guarda
 * de herramientas, las credenciales) sale de aquí, para que ninguna parte dé por hecho
 * que la shell es Bash.
 */
export const CLAUDE_SHELL_TOOLS = Object.freeze(["Bash", "PowerShell"]);

/** El matcher de un hook que debe ver cada comando de shell. */
export const SHELL_MATCHER = CLAUDE_SHELL_TOOLS.join("|");

/** ¿Es una herramienta de shell? Las de Claude Code y las de Codex (`shell`, `exec_command`). */
export const isShellTool = (toolName) => CLAUDE_SHELL_TOOLS.includes(toolName) || toolName === "shell" || toolName === "exec_command";

/**
 * Las reglas de permiso de unos prefijos de comando, una por herramienta de shell. Bash
 * conserva la forma `prefijo:*` que Nilo escribe desde 8.0.0; PowerShell usa
 * `prefijo *`, la que Claude Code da a sus propias reglas de PowerShell.
 */
export const shellRules = (...prefixes) => prefixes.flatMap((prefix) => [`Bash(${prefix}:*)`, `PowerShell(${prefix} *)`]);
