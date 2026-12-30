import { readFile, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/** La carpeta de Codex de quien lo lanza: `CODEX_HOME` o la del usuario. */
export const codexHome = (env = process.env) => env?.CODEX_HOME || join(homedir(), ".codex");

/**
 * Dónde está el registro de una sesión de Codex por su id (MC1, 1.7.3; contrastado
 * con 0.178.0): `sessions/AAAA/MM/DD/rollout-<fecha>-<id>.jsonl`, en la carpeta del
 * día en que nació. Una reanudada sigue escribiendo en la suya, así que se
 * busca del día más reciente hacia atrás. `null` si no está.
 */
export async function findCodexRollout(sessionId, env = process.env) {
  const suffix = `-${sessionId}.jsonl`;
  const find = async (path, depth) => {
    const entries = (await readdir(path, { withFileTypes: true }).catch(() => [])).sort((left, right) => right.name.localeCompare(left.name));
    for (const entry of entries) {
      if (depth && entry.isDirectory()) {
        const found = await find(join(path, entry.name), depth - 1);
        if (found) return found;
      } else if (!depth && entry.name.endsWith(suffix)) return join(path, entry.name);
    }
    return null;
  };
  return find(join(codexHome(env), "sessions"), 3);
}

/** El texto de ese registro, o null si no está. */
export async function readCodexRollout(sessionId, env = process.env) {
  const file = await findCodexRollout(sessionId, env);
  return file ? readFile(file, "utf8").catch(() => null) : null;
}
