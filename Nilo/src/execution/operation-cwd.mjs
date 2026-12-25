import { exists, safeRelativePath, underRoot } from "#core/paths";
import { readJson } from "#core/json";
import { join } from "node:path";
import { t } from "#core/texts";
import { parseCommand } from "#execution/command-line";
import { resolveScopePackage } from "#execution/workspace-graph";

/**
 * Desde dónde corre una validación del proyecto (5.18.0, E1).
 *
 * Una sola regla para quien la ejecuta: el `cwd` declarado manda y, sin él, el
 * scope y el texto del comando lo deciden. Antes se decidía caso a caso, y cada
 * forma nueva de comando pedía otro (#29, #58).
 */

/** Un cwd que no se puede usar: declarado o resuelto, no existe o sale del proyecto. */
export class OperationCwdError extends Error {
  constructor(message) {
    super(message);
    this.name = "OperationCwdError";
    this.code = "QUALITY-VALIDATION-CWD-INVALID";
  }
}

const SCRIPT_RUNNERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const LIFECYCLE_SCRIPTS = new Set(["test", "start", "stop", "restart"]);
// Un flag de directorio elige dónde corre el script, igual que uno de workspace,
// y su valor no es un posicional (#58).
const WORKSPACE_FLAGS = [/^--workspace(=|$)/, /^--workspaces$/, /^-w$/, /^--filter(=|$)/, /^--recursive$/, /^-r$/,
  /^--prefix(=|$)/, /^-C$/, /^--dir(=|$)/, /^--cwd(=|$)/];

function runnerName(executable) {
  const base = executable.split(/[\\/]/).pop() ?? executable;
  return base.toLowerCase().replace(/\.(cmd|bat|exe|ps1)$/, "");
}

export function packageScriptTarget(command) {
  let parsed;
  try { parsed = parseCommand(command); } catch { return null; }
  if (!SCRIPT_RUNNERS.has(runnerName(parsed.executable))) return null;
  if (parsed.args.some((arg) => WORKSPACE_FLAGS.some((pattern) => pattern.test(arg)))) return { workspace_run: true, script: null };
  const positional = parsed.args.filter((arg) => !arg.startsWith("-"));
  if (!positional.length) return null;
  if (positional[0] === "run" || positional[0] === "run-script") {
    return positional[1] ? { workspace_run: false, script: positional[1] } : null;
  }
  if (LIFECYCLE_SCRIPTS.has(positional[0])) return { workspace_run: false, script: positional[0] };
  return null;
}

async function definesScript(root, directory, script) {
  const path = join(underRoot(root, directory), "package.json");
  if (!(await exists(path))) return false;
  try {
    const manifest = await readJson(path);
    return typeof manifest?.scripts?.[script] === "string";
  } catch { return false; }
}

/**
 * ¿Nombra el comando, en alguno de sus argumentos, esta ruta (o algo dentro) o
 * este nombre de paquete? Por argumentos ya separados, nunca buscando en el
 * texto: `node apps/x/run.mjs`, `--workspace=x`, `--filter x`. Si el comando ya
 * nombra el scope desde la raíz, correrlo desde el scope duplicaría la ruta:
 * `apps/x/apps/x/run.mjs` (#58). La revisión del plan lo usa para saber si una
 * aceptación se acota a su paquete (PL1, 1.5.0).
 */
export function commandNames(command, path) {
  let parsed;
  try { parsed = parseCommand(command); } catch { return false; }
  return parsed.args.some((arg) => {
    const value = arg.replace(/^-[^=]*=/, "").replaceAll("\\", "/").replace(/^\.\//, "");
    return value === path || value.startsWith(`${path}/`);
  });
}

export async function resolveOperationCwd(root, workspaceGraph, { id, scope, cwd: declared, command }) {
  if (typeof declared === "string" && declared.trim()) {
    const path = safeRelativePath(declared.trim(), "cwd") || ".";
    if (path !== "." && !(await exists(underRoot(root, path)))) throw new OperationCwdError(t`${id}: cwd declarado no existe (${declared})`);
    return path;
  }
  const scoped = resolveScopePackage(workspaceGraph, scope);
  const raw = scoped?.path ?? (typeof scope === "string" ? scope.trim() : "");
  const candidatePath = raw && !raw.includes(",") ? safeRelativePath(raw, "cwd") || "." : ".";
  if (candidatePath === "." || !(await exists(underRoot(root, candidatePath)))) return ".";
  const target = packageScriptTarget(command);
  if (target?.workspace_run || commandNames(command, candidatePath)) return ".";
  if (!target) return candidatePath;
  if (await definesScript(root, candidatePath, target.script)) return candidatePath;
  if (await definesScript(root, ".", target.script)) return ".";
  return candidatePath;
}
