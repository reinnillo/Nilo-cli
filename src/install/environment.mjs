import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { t } from "#core/texts";

export const NODE_REQUIREMENT = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).engines.node;
const minimumNode = /^>=(\d+)\.(\d+)\.(\d+)$/.exec(NODE_REQUIREMENT)?.slice(1).map(Number);
if (!minimumNode) throw new Error(t`Requisito de Node no compatible: ${NODE_REQUIREMENT}`);

/**
 * Lo que el entorno trae y le falta a Nilo (R10, 13.0.0). Hasta 12.x lo
 * preguntaba `setup`, un asistente con planes que caducaban y acciones de
 * instalación; ahora `init` lo informa al instalar y no instala nada: lo que
 * falta se dice con lo que hace falta para tenerlo.
 *
 * Los detectores corren sin shell, con un entorno mínimo y sólo `--version`. Aun
 * así un programa puede guardar algo suyo (`gh` escribe su identificador hasta con
 * `--version`): por eso saben cuál es su carpeta personal y no corren en la del
 * proyecto, donde lo dejaban (GT2, 1.8.0).
 */

const TOOLS = Object.freeze({
  node: { command: ["node", ["--version"]], why: t`ejecuta Nilo (Node ${NODE_REQUIREMENT})`,
    remedy: t`instala Node.js ${NODE_REQUIREMENT} (https://nodejs.org) y vuelve a abrir la terminal` },
  git: { command: ["git", ["--version"]], why: t("versiona el proyecto y deja un commit por unit (sin git, Nilo usa instantáneas propias)"),
    remedy: t("instala git (https://git-scm.com) o instala con --scm none") },
  gh: { command: ["gh", ["--version"]], why: t("sube cada repositorio con su cuenta de GitHub y te avisa allí si algo urgente pasa mientras no estás. Si no usas GitHub no la necesitas: lo demás funciona igual"),
    remedy: t("instala GitHub CLI (https://cli.github.com) y ejecuta ! gh auth login") },
});

export const ENVIRONMENT_TOOLS = Object.freeze(Object.keys(TOOLS));

/** Dónde guarda lo suyo un programa: su carpeta personal y las que se derivan de ella. */
const PERSONAL = Object.freeze({ win32: ["USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "ProgramData", "TEMP", "TMP"],
  other: ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "TMPDIR"] });

/** El entorno mínimo para los detectores: el PATH, lo que el sistema necesita para resolverlo y la carpeta personal. */
export function safeEnvironment(platform = process.platform, env = process.env) {
  const keys = platform === "win32" ? ["SystemRoot", "WINDIR", "PATH", "PATHEXT", ...PERSONAL.win32] : ["PATH", ...PERSONAL.other];
  const safe = Object.fromEntries(keys.filter((key) => typeof env[key] === "string").map((key) => [key, env[key]]));
  // Un servicio puede correr sin HOME: el sistema sabe cuál es.
  return platform === "win32" ? safe : { ...safe, HOME: env.HOME || homedir() };
}

/**
 * Ejecuta un detector fijo y devuelve si respondió y su versión, sin la salida. Uno que está pero no arranca (el Node
 * de nvm sin una biblioteca del sistema) no es uno que falta: `failure` trae lo último que dijo (LNX1, 1.8.0).
 */
export function fixedCommandRunner(executable, args, { platform = process.platform, env = process.env } = {}) {
  return new Promise((resolveRun) => {
    const child = spawn(executable, args, { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: safeEnvironment(platform, env), cwd: tmpdir() });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk) => { if (stdout.length < 128) stdout += String(chunk).slice(0, 128 - stdout.length); });
    child.stderr?.on("data", (chunk) => { stderr = (stderr + chunk).slice(-2_000); });
    child.once("error", () => resolveRun({ available: false }));
    child.once("close", (code) => resolveRun({ available: code === 0, ...(code === 0 ? {} : { failure: stderr.trim().split("\n").at(-1).trim().slice(-200) || t`código ${code}` }), version: /v?\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.-]+)?/.exec(stdout.trim())?.[0] ?? null }));
  });
}

function nodeSupported(version) {
  const parts = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version ?? "")?.slice(1).map(Number);
  if (!parts) return false;
  for (let i = 0; i < minimumNode.length; i++) {
    if (parts[i] !== minimumNode[i]) return parts[i] > minimumNode[i];
  }
  return true;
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
    const state = !result?.available ? (result?.failure ? "broken" : "missing") : id === "node" && !nodeSupported(result.version) ? "unsupported" : "available";
    tools[id] = { state, version: result?.version ?? null, ...(state === "broken" ? { failure: result.failure } : {}) };
    if (state === "available" || (id === "git" && scm === "none")) continue;
    missing.push({ tool: id, state, why: tool.why, remedy: state === "broken" ? t`está instalada, pero no arranca. El sistema dice: ${result.failure}` : tool.remedy });
  }
  return { schema_version: "1.0.0", tools, missing };
}
