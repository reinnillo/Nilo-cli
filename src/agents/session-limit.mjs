import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject } from "#core/paths";
import { classifyEnding } from "#agents/external-failures";
import { EXTERNAL_AGENTS } from "#agents/external-catalog";
import { accountKey, describePause, freeAccounts, providerPause, recordProviderEnding } from "#agents/external-providers";
import { UNATTENDED_ENV, sessionAccount } from "#autonomy/machine";
import { pendingAppointments, resumeEnabled, scheduleResume } from "#autonomy/resume-store";
import { EXTERNAL_ENV } from "#agents/roles";
import { p, t } from "#core/texts";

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
 * terminar el turno. La cuenta es la de la marca de la sesión, o la única que hay;
 * con varias y sin marca no se sabe cuál se agotó, así que se avisa y no se pausa
 * ninguna. Si el propietario lo pidió (`resume:on`, MC7), el corte deja además la
 * cita para seguir a la hora en que vuelve.
 */

const limitsDirectory = (root) => join(harnessPaths(root).runtime, "session-limits");
export const sessionLimitPath = (root, provider) => join(limitsDirectory(root), `${provider}.json`);

/** Anota que la cuenta de una sesión se quedó sin cupo: su pausa y qué sesión fue. Devuelve lo anotado. */
export async function recordSessionLimit(root, { provider, session_id: sessionId, resets_at: resetsAt = null }, { env = process.env, now = Date.now(), ...system } = {}) {
  // La desatendida y el run de un rol los cierra quien los lanzó, con la misma pausa.
  if (env[UNATTENDED_ENV] || env[EXTERNAL_ENV]) return null;
  const account = await sessionAccount(provider, env);
  // El mismo corte se vuelve a ver en cada turno mientras dura: una pausa que ya dice esa hora se queda como está.
  const known = account ? await providerPause(root, provider, { now, account, env }) : null;
  const pause = !account || (known?.reason === "EXHAUSTED" && resetsAt && known.until === resetsAt) ? known
    : await recordProviderEnding(root, { provider, account, session_id: sessionId, status: "EXHAUSTED", resets_at: resetsAt }, { now, env });
  const limit = { schema_version: "1.0.0", provider, account, session_id: sessionId, at: new Date(now).toISOString(), resets_at: pause?.until ?? resetsAt };
  await writeJsonAtomic(sessionLimitPath(root, provider), limit);
  await scheduleResume(root, limit, { env, now, ...system });
  return limit;
}

/** `nilo session:failure:hook`: el turno de Claude Code que terminó en error. Sólo el cupo agotado, reconocido por el catálogo, anota algo. */
export async function sessionFailureHook({ project = ".", host = "claude", input = {}, env = process.env, now = Date.now(), ...system } = {}) {
  const agent = EXTERNAL_AGENTS[host];
  if (!agent) throw new Error(t`--host debe ser ${Object.keys(EXTERNAL_AGENTS).join(t(" o "))}`);
  if (input.hook_event_name !== "StopFailure" || typeof input.session_id !== "string" || !input.session_id) return null;
  const message = typeof input.last_assistant_message === "string" ? input.last_assistant_message : "";
  const ending = classifyEnding({ access: "read", result: { code: 1 }, structured: { error: { message, status: null } }, patterns: agent.endings?.patterns, now });
  if (ending.status !== "EXHAUSTED") return null;
  return recordSessionLimit(await resolveProject(project), { provider: host, session_id: input.session_id, resets_at: ending.resets_at }, { env, now, ...system });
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
      lines.push(t(p`La sesión ${limit.session_id} de ${name} agotó el cupo de su cuenta${limit.resets_at ? t`, que vuelve el ${limit.resets_at}` : ""}. `,
        "Nilo no sabe cuál es, porque esa terminal no dice con qué cuenta se abrió, y no ha pausado ninguna."));
    }
  }
  if (!lines.length) return null;
  // Lo que Nilo hará solo (MC7, 1.7.3), con su hora, para que el propietario pueda anularlo.
  const appointments = await pendingAppointments(root, env);
  for (const entry of appointments) lines.push(t`Nilo reanudará la conversación ${entry.session_id} el ${entry.due_at} para seguir con ${entry.initiative}, salvo que el propietario vuelva antes; se anula con nilo resume:off.${entry.timer_error ? t` No se pudo poner el temporizador: ${entry.timer_error}.` : ""}`);
  if (!appointments.length && !(await resumeEnabled(root, env))) lines.push(t("Si el propietario quiere que Nilo siga solo cuando vuelva el cupo: nilo resume:on."));
  const free = await freeAccounts(root, { now, env });
  return [t("Cupo agotado:"), ...lines, free.length ? t`Cuentas con cupo: ${free.join(", ")}.` : t("No consta otra cuenta con cupo en esta máquina."),
    t("Díselo al propietario en una frase si va a trabajar con la agotada.")].join("\n");
}
