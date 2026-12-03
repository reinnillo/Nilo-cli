/**
 * El handler de una entrada de hook, la escriba Nilo como exec form (`command` el Node,
 * `args` el handler: Claude Code desde 1.3.0) o como línea de shell (Codex, o un hook ajeno).
 */
export const handlerOf = (hook) => [hook?.command, ...(Array.isArray(hook?.args) ? hook.args : [])].filter((part) => typeof part === "string").join(" ");
