import { spawn } from "node:child_process";

/**
 * Lo que el entorno trae y le falta a Nilo (R10, 13.0.0). Hasta 12.x lo
 * preguntaba `setup`, un asistente con planes que caducaban y acciones de
 * instalación; ahora `init` lo informa al instalar y no instala nada: lo que
 * falta se dice con lo que hace falta para tenerlo.
 *
 * Los detectores corren sin shell, con un PATH mínimo y sólo `--version`: no
 * disparan el comportamiento del proveedor (p. ej. `gh auth status`).
 */

const TOOLS = Object.freeze({
  node: { command: ["node", ["--version"]], why: "ejecuta Nilo (Node 20 o posterior)",
    remedy: "instala Node.js 20 o posterior (https://nodejs.org) y vuelve a abrir la terminal" },
  git: { command: ["git", ["--version"]], why: "versiona el proyecto y deja un commit por unit (sin git, Nilo usa instantáneas propias)",
    remedy: "instala git (https://git-scm.com) o instala con --scm none" },
  gh: { command: ["gh", ["--version"]], why: "abre los informes de harness:feedback y da la credencial de git:identity:apply",
    remedy: "instala GitHub CLI (https://cli.github.com) y ejecuta ! gh auth login" },
});

export const ENVIRONMENT_TOOLS = Object.freeze(Object.keys(TOOLS));

/** El entorno mínimo para los detectores: el PATH y, en Windows, lo que el sistema necesita para resolverlo. */
export function safeEnvironment(platform = process.platform, env = process.env) {
  const keys = platform === "win32" ? ["SystemRoot", "WINDIR", "PATH", "PATHEXT"] : ["PATH"];
  return Object.fromEntries(keys.filter((key) => typeof env[key] === "string").map((key) => [key, env[key]]));
}

/** Ejecuta un detector fijo y devuelve si respondió y su versión, sin la salida. */
export function fixedCommandRunner(executable, args, { platform = process.platform, env = process.env } = {}) {
  return new Promise((resolveRun) => {
    const child = spawn(executable, args, { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "ignore"], env: safeEnvironment(platform, env) });
    let stdout = "";
    child.stdout?.on("data", (chunk) => { if (stdout.length < 128) stdout += String(chunk).slice(0, 128 - stdout.length); });
    child.once("error", () => resolveRun({ available: false }));
    child.once("exit", (code) => resolveRun({ available: code === 0, version: /v?\d+(?:\.\d+){0,2}/.exec(stdout.trim())?.[0] ?? null }));
  });
}

function nodeSupported(version) {
  const major = /^v?(\d+)/.exec(version ?? "")?.[1];
  return major !== undefined && Number(major) >= 20;
}

/**
 * El estado de cada herramienta y lo que falta, cada cosa con para qué la usa
 * Nilo y cómo tenerla. `scm` dice si el proyecto usa git: sin él, que falte git
 * no es una carencia.
 */
export async function inspectEnvironment({ scm = "git", runner = fixedCommandRunner } = {}) {
  const tools = {};
  const missing = [];
  for (const [id, tool] of Object.entries(TOOLS)) {
    const result = await runner(...tool.command);
    const state = !result?.available ? "missing" : id === "node" && !nodeSupported(result.version) ? "unsupported" : "available";
    tools[id] = { state, version: result?.version ?? null };
    if (state === "available" || (id === "git" && scm === "none")) continue;
    missing.push({ tool: id, state, why: tool.why, remedy: tool.remedy });
  }
  return { schema_version: "1.0.0", tools, missing };
}
