import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { CHAT_ENV } from "#autonomy/machine";
import { readJson } from "#core/json";
import { EXTERNAL_ENV } from "#agents/roles";
import { MEMORY_DIRECTORY } from "#knowledge/memory";

/**
 * La memoria oficial de Claude Code, apuntada a la del proyecto (ME1, 1.8.2): una sola memoria, que Claude lee y
 * escribe con lo suyo y Nilo gestiona. Hasta 1.1.0 ya fue así; se quitó para no cargar el índice dos veces, y Claude
 * volvió a guardar en su carpeta, que Nilo no ve. Aquí se dice a dónde apunta y si Claude la carga de verdad: quien
 * abre una sesión no repite lo que ya le llega por esa vía.
 */

/** El ajuste de Claude Code que dice dónde guarda su memoria. */
export const memorySettings = (root) => ({ autoMemoryDirectory: join(root, ...MEMORY_DIRECTORY.split("/")) });

const comparable = (path) => (process.platform === "win32" ? path.toLowerCase() : path);
const real = (path) => realpath(path).catch((error) => { if (error.code === "ENOENT") return resolve(path); throw error; });

/** ¿Es `configured` la carpeta de la memoria de este proyecto? Vale por cualquier camino que lleve a ella. */
export async function pointsToProjectMemory(root, configured) {
  if (typeof configured !== "string" || !configured) return false;
  const expanded = configured === "~" ? homedir() : /^~[\\/]/.test(configured) ? join(homedir(), configured.slice(2)) : configured;
  if (!isAbsolute(expanded)) return false;
  const [actual, project] = await Promise.all([real(expanded), real(memorySettings(root).autoMemoryDirectory)]);
  return comparable(actual) === comparable(project);
}

const optional = async (path) => readJson(path).catch((error) => { if (error.code === "ENOENT" || error instanceof SyntaxError) return null; throw error; });

/** Los ajustes de Claude Code que valen en este proyecto, del que más manda al que menos. */
export async function claudeSettings(root, env) {
  const home = env.CLAUDE_CONFIG_DIR ?? join(env.USERPROFILE ?? env.HOME ?? homedir(), ".claude");
  return Promise.all([join(root, ".claude", "settings.local.json"), join(root, ".claude", "settings.json"), join(home, "settings.json")].map(optional));
}

/**
 * Si una sesión de Claude Code de este proyecto carga sola su memoria: `{ active, off }`. `off` es que el propietario
 * apagó la memoria automática: se respeta, y el índice le llega por el hook, como a Codex. El chat y los roles que lanza
 * Nilo en su propio proceso la llevan apagada: ya reciben la memoria en lo que se les pide.
 */
export async function claudeMemory(root, env = process.env) {
  const settings = await claudeSettings(root, env);
  const enabled = settings.map((document) => document?.autoMemoryEnabled).find((value) => typeof value === "boolean") ?? true;
  const off = !enabled || /^(?:1|true|yes|on)$/i.test(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY ?? "");
  const directed = await pointsToProjectMemory(root, settings.map((document) => document?.autoMemoryDirectory).find((value) => value !== undefined));
  return { active: directed && !off && !env[CHAT_ENV] && !env[EXTERNAL_ENV], directed, off };
}
