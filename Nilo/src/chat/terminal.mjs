import { copyFile, mkdir, readdir, rename, rm, stat, utimes } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { readJson, sha256, writeJsonAtomic } from "#core/json";
import { ownerAlive, ownerRecord } from "#core/process-records";
import { windowsProcesses } from "#core/process-table";
import { ACCOUNT_CREDENTIALS, accountEnvironment, parseAccount } from "#autonomy/machine";
import { chatPaths, conversationDirectory } from "#chat/conversation";

/**
 * Una conversación del chat abierta en la terminal (TQ1, 1.8.0). Dos procesos en la
 * misma sesión pueden perder mensajes, así que mientras dura el chat espera. Lo dice
 * una ficha junto a la conversación, con quién es su proceso: si muere, no retiene nada.
 *
 * En Linux, el encierro guarda aparte las sesiones de Codex del chat (`#chat/wall`): la
 * suya se lleva a donde la busca la terminal, y vuelve. Es un fichero al que Codex sólo
 * añade, y retoma uno copiado de otra carpeta (contrastado con 0.178.0 el 2026-12-25).
 */
const heldPath = (id, env) => join(conversationDirectory(id, env), "terminal.json");
/** En Windows saber quién es un proceso cuesta un listado: se le cree este rato. */
const TRUSTED_MS = 15 * 60_000;

export const holdInTerminal = (id, env) => writeJsonAtomic(heldPath(id, env), { owner: ownerRecord(), expires_at: Date.now() + TRUSTED_MS });
export const leaveTerminal = (id, env) => rm(heldPath(id, env), { force: true });

let listed = { at: 0, found: null };
const listing = () => (Date.now() - listed.at < 30_000 ? listed.found : (listed = { at: Date.now(), found: windowsProcesses() }).found);

/** ¿Está abierta en una terminal? La de una que murió se recoge aquí. */
export async function heldInTerminal({ id, project, provider, account, provider_session: session }, env) {
  const held = await readJson(heldPath(id, env)).catch((error) => { if (error.code === "ENOENT") return null; throw error; });
  if (!held) return false;
  if (await ownerAlive(held, listing)) return true;
  await matchCodexSession({ project, provider, account, session }, env);
  await leaveTerminal(id, env);
  return false;
}

async function sessionFile(folder, session) {
  const name = (await readdir(folder, { recursive: true }).catch((error) => { if (error.code === "ENOENT") return []; throw error; })).find((path) => path.includes(session));
  return name ? { name, path: join(folder, name), at: (await stat(join(folder, name))).mtimeMs } : null;
}

/** Deja la sesión de Codex igual en la carpeta del chat y en la de la cuenta: vale la que más se movió. Devuelve si está. */
export async function matchCodexSession({ project, provider, account, session }, env, { platform = process.platform } = {}) {
  if (provider !== "codex" || platform !== "linux" || !session) return true;
  const own = await accountEnvironment(provider, parseAccount(account).name, env);
  const folders = [join(chatPaths(env).home, "codex", sha256(project).slice(0, 16), "sessions"), join(own.env[ACCOUNT_CREDENTIALS.codex.folder] ?? join(env.HOME || homedir(), ".codex"), "sessions")];
  const found = await Promise.all(folders.map((folder) => sessionFile(folder, session)));
  if (!found.some(Boolean)) return false;
  const from = (found[0]?.at ?? 0) >= (found[1]?.at ?? 0) ? 0 : 1;
  if (found[0]?.at === found[1]?.at) return true;
  const target = join(folders[1 - from], found[1 - from]?.name ?? found[from].name);
  await mkdir(dirname(target), { recursive: true });
  await copyFile(found[from].path, `${target}.nilo`);
  const { atime, mtime } = await stat(found[from].path);
  await utimes(`${target}.nilo`, atime, mtime);
  await rename(`${target}.nilo`, target);
  return true;
}
