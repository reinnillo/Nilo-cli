import { join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { exists, resolveProject } from "#core/paths";
import { CHAT_ENV, UNATTENDED_ENV, assertAttended, machinePaths, machineProject, principalAccount, readRegistry } from "#autonomy/machine";
import { observeMachineType } from "#autonomy/probe";
import { PROVIDER_IDS } from "#agents/roles";
import { either, p, t } from "#core/texts";

/**
 * La propuesta de autonomía (P1, 22.7.0). Hasta 22.6.x ninguna pieza de Nilo la
 * ofrecía: el propietario tenía que saber que existía y escribir los comandos.
 * `next` la propone una vez a la sesión del propietario, sin efectos (V1,
 * 22.4.1): leerla no la consume. Sólo la apagan la instalación o la respuesta
 * registrada en `NILO_HOME/autonomy-offers.json`, por proyecto: «no» hasta que el
 * propietario la pida, «más tarde» durante 7 días.
 */

export const OFFER_LATER_DAYS = 7;
const TIMER_PLATFORMS = Object.freeze(["linux", "darwin", "win32"]);

const offersPath = (env) => join(machinePaths(env).home, "autonomy-offers.json");

async function readOffers(env) {
  const path = offersPath(env);
  return (await exists(path)) ? (await readJson(path).catch(() => null))?.projects ?? {} : {};
}

/** La respuesta vigente del propietario para el proyecto, o null. */
async function standingAnswer(root, env, now) {
  const answer = (await readOffers(env))[root];
  if (!answer) return null;
  if (answer.answer === "declined") return answer;
  if (answer.answer === "later" && now.getTime() - Date.parse(answer.at) < OFFER_LATER_DAYS * 86_400_000) return answer;
  return null;
}

/**
 * La propuesta, si toca: a la sesión de orchestrator del propietario, en una
 * plataforma con timer, con el proyecto sin registrar en esta máquina, con
 * trabajo pendiente y sin una respuesta vigente. Va junto al paso; no lo
 * sustituye. null si no toca, y en un chat: ahí no se pueden correr sus comandos.
 */
export async function autonomyOffer(root, { openUnits, provider = null, env = process.env, platform = process.platform, now = new Date(), observeType = observeMachineType } = {}) {
  if (env[UNATTENDED_ENV] || env[CHAT_ENV] || !TIMER_PLATFORMS.includes(platform) || !openUnits) return null;
  if (await machineProject(root, env)) return null;
  if (await standingAnswer(root, env, now)) return null;
  const type = await observeType({ platform, env });
  const account = PROVIDER_IDS.includes(provider) ? `${provider}:${principalAccount(await readRegistry(env).catch(() => null), provider) ?? "default"}` : null;
  const flags = `--project ${JSON.stringify(root)}`;
  return {
    machine_type: type, account,
    does: t("Trabaja las initiatives que elijas, en orden, con la sesión ya iniciada de tu CLI: en una rama propia (nilo/auto/<initiative>) y cediendo en cuanto escribes."),
    does_not: t("No hace push, despliegues, servicios ni migraciones; lo que es tuyo espera en el Human-Gate."),
    question: t("¿Quieres que Nilo trabaje solo en esta máquina? Si sí, ¿qué initiatives debe hacer y en qué orden?",
      p` Detecté que esta máquina es ${either(type.type === "server", "un servidor", "una PC")} (${type.why}): ¿es correcto?`),
    commands: {
      yes: `nilo autonomy:setup --initiatives ID[,ID…]${type.type ? ` --type ${type.type}` : ""}${account ? ` --account ${account}` : ""} ${flags}`,
      later: `nilo autonomy:offer --later ${flags}`,
      no: `nilo autonomy:offer --decline ${flags}`,
    },
    guide: "autonomy",
    why: t("la autonomía no está instalada en esta máquina y hay trabajo pendiente: pregúntaselo una vez al propietario con tu herramienta de preguntas y corre el comando de su respuesta; él no escribe ninguno"),
  };
}

/**
 * `nilo autonomy:offer --decline|--later [--project PATH]`: registra la
 * respuesta del propietario a la propuesta. Se niega en una sesión desatendida.
 */
export async function answerAutonomyOffer({ project = ".", answer, env = process.env, now = new Date() } = {}) {
  assertAttended(env, t("responder a la propuesta de autonomía"));
  if (!["declined", "later"].includes(answer)) throw new Error(t("AUTONOMY-OFFER-ANSWER: --decline (no la quiere) o --later (más tarde, 7 días)"));
  const root = await resolveProject(project);
  const offers = await readOffers(env);
  await writeJsonAtomic(offersPath(env), { schema_version: "1.0.0", projects: { ...offers, [root]: { answer, at: now.toISOString() } } });
  return { status: answer, project: root,
    why: answer === "declined" ? t("No se vuelve a proponer en este proyecto; si un día la quiere, que se lo pida a la sesión (nilo autonomy:setup).")
      : t`Se vuelve a proponer dentro de ${OFFER_LATER_DAYS} días.` };
}
