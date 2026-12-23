import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { classifyEnding } from "#agents/external-failures";
import { EXTERNAL_AGENTS } from "#agents/external-agents";
import { accountKey, describePause, freeAccounts, providerPause, recordProviderEnding } from "#agents/external-providers";
import { UNATTENDED_ENV, markedAccount } from "#autonomy/machine";

/**
 * El cupo que se agota en una sesión del propietario (MC3, 1.7.3).
 *
 * Hasta 1.7.2 sólo pausaba una cuenta lo que lanza Nilo (`runs` externos y
 * sesiones desatendidas), y donde más se gasta es en la conversación del
 * propietario: en un mes de un proyecto real se cortaron 25 y ninguna quedó
 * anotada. Aquí el corte de una sesión pasa por la misma taxonomía y la misma
 * pausa que un run, y queda además qué sesión fue, para poder seguirla.
 *
 * Cómo se sabe depende del anfitrión: Claude Code avisa con `StopFailure`, que
 * trae el texto del error; Codex no, y lo dicen las ventanas de su registro al
 * terminar el turno. La cuenta es la de la marca de la sesión: sin ella no se
 * sabe cuál se agotó, así que se avisa y no se pausa ninguna.
 */

const limitsDirectory = (root) => join(harnessPaths(root).runtime, "session-limits");
export const sessionLimitPath = (root, provider) => join(limitsDirectory(root), `${provider}.json`);

/** Anota que la cuenta de una sesión se quedó sin cupo: su pausa y qué sesión fue. Devuelve lo anotado. */
export async function recordSessionLimit(root, { provider, session_id: sessionId, resets_at: resetsAt = null }, { env = process.env, now = Date.now() } = {}) {
  // La desatendida y el run de un rol los cierra quien los lanzó, con la misma pausa.
  if (env[UNATTENDED_ENV]) return null;
  const account = markedAccount(provider, env);
  // El mismo corte se vuelve a ver en cada turno mientras dura: una pausa que ya dice esa hora se queda como está.
  const known = account ? await providerPause(root, provider, { now, account, env }) : null;
  const pause = !account || (known?.reason === "EXHAUSTED" && resetsAt && known.until === resetsAt) ? known
    : await recordProviderEnding(root, { provider, account, session_id: sessionId, status: "EXHAUSTED", resets_at: resetsAt }, { now, env });
  const limit = { schema_version: "1.0.0", provider, account, session_id: sessionId, at: new Date(now).toISOString(), resets_at: pause?.until ?? resetsAt };
  await writeJsonAtomic(sessionLimitPath(root, provider), limit);
  return limit;
}

/** `nilo session:failure:hook`: el turno de Claude Code que terminó en error. Sólo el cupo agotado, reconocido por el catálogo, anota algo. */
export async function sessionFailureHook({ project = ".", host = "claude", input = {}, env = process.env, now = Date.now() } = {}) {
  const agent = EXTERNAL_AGENTS[host];
  if (!agent) throw new Error(`--host debe ser ${Object.keys(EXTERNAL_AGENTS).join(" o ")}`);
  if (input.hook_event_name !== "StopFailure" || typeof input.session_id !== "string" || !input.session_id) return null;
  const message = typeof input.last_assistant_message === "string" ? input.last_assistant_message : "";
  const ending = classifyEnding({ access: "read", result: { code: 1 }, structured: { error: { message, status: null } }, patterns: agent.endings?.patterns, now });
  if (ending.status !== "EXHAUSTED") return null;
  return recordSessionLimit(await resolveProject(project), { provider: host, session_id: input.session_id, resets_at: ending.resets_at }, { env, now });
}

/** El último corte por cupo de cada proveedor en este proyecto que aún no ha vuelto. */
export async function sessionLimits(root, { now = Date.now() } = {}) {
  const directory = limitsDirectory(root);
  if (!(await exists(directory))) return [];
  const limits = [];
  for (const name of (await readdir(directory)).filter((entry) => entry.endsWith(".json")).sort()) limits.push(await readJson(join(directory, name)));
  return limits.filter((limit) => !limit.resets_at || Date.parse(limit.resets_at) > now);
}

/**
 * Lo que una sesión que se abre tiene que saber de los cupos (MC3): qué cuenta
 * de este proyecto se agotó, hasta cuándo y cuáles quedan. null si ninguna.
 */
export async function sessionLimitNotice(root, { env = process.env, now = Date.now() } = {}) {
  const lines = [];
  for (const limit of await sessionLimits(root, { now })) {
    const name = EXTERNAL_AGENTS[limit.provider].name;
    if (limit.account) {
      const pause = await providerPause(root, limit.provider, { now, account: limit.account, env });
      if (pause) lines.push(`${accountKey(limit.provider, limit.account)}: ${describePause(EXTERNAL_AGENTS[limit.provider], pause)}.`);
    } else {
      lines.push(`La sesión ${limit.session_id} de ${name} agotó el cupo de su cuenta${limit.resets_at ? `, que vuelve el ${limit.resets_at}` : ""}. `
        + "Nilo no sabe cuál es, porque esa terminal no dice con qué cuenta se abrió, y no ha pausado ninguna.");
    }
  }
  if (!lines.length) return null;
  const free = await freeAccounts(root, { now, env });
  return ["Cupo agotado:", ...lines, free.length ? `Cuentas con cupo: ${free.join(", ")}.` : "No consta otra cuenta con cupo en esta máquina.",
    "Díselo al propietario en una frase si va a trabajar con la agotada."].join("\n");
}
