import { join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { exists } from "#core/paths";
import { EXTERNAL_ENV } from "#agents/roles";
import { UNATTENDED_ENV, assertAttended, machinePaths, namedAccounts } from "#autonomy/machine";

/**
 * Si toca proponer algo sobre las cuentas y qué contestó el propietario (CU6,
 * 1.7.4). Es de la máquina, no de un proyecto: vive en
 * `NILO_HOME/account-offers.json`. «Nunca» vale hasta que él lo pida, y «más
 * tarde», los días que dijo. Sólo lee y anota: quien pregunta es la guía
 * (`#autonomy/account-guide`).
 */

const DAY = 86_400_000;
const offersPath = (env) => join(machinePaths(env).home, "account-offers.json");

async function readOffers(env) {
  const path = offersPath(env);
  return (await exists(path)) ? (await readJson(path).catch(() => null))?.offers ?? {} : {};
}

/** Lo que se le puede proponer a esta máquina: conectar una cuenta (`connect`), o nada. */
export async function pendingOffer(env = process.env) {
  return (await namedAccounts(env)).length ? null : "connect";
}

/** ¿Toca proponer `topic` ahora? No, a un trabajo que lanzó Nilo, ni con una respuesta vigente. */
export async function offerDue(topic, { env = process.env, now = new Date() } = {}) {
  if (env[UNATTENDED_ENV] || env[EXTERNAL_ENV] || (await pendingOffer(env)) !== topic) return false;
  const answer = (await readOffers(env))[topic];
  if (!answer) return true;
  return answer.answer === "later" && now.getTime() >= Date.parse(answer.until);
}

/**
 * `nilo account:offer --later DIAS | --decline`: la respuesta a la propuesta que
 * esté pendiente. Después de contestar, `nilo account:connect` sigue sirviendo.
 */
export async function answerAccountOffer({ later = null, decline = false, topic = null, env = process.env, now = new Date() } = {}) {
  assertAttended(env, "responder a la propuesta sobre tus cuentas");
  const days = later === null ? null : Number(later);
  if ((days === null) === !decline || (days !== null && !(Number.isInteger(days) && days >= 1 && days <= 365))) {
    throw new Error("ACCOUNT-OFFER-ANSWER: --later DIAS (de 1 a 365) para que vuelva a preguntar entonces, o --decline para que no pregunte más");
  }
  const about = topic ?? await pendingOffer(env) ?? "connect";
  const until = days === null ? null : new Date(now.getTime() + days * DAY).toISOString();
  const answer = { answer: days === null ? "declined" : "later", at: now.toISOString(), ...(until ? { until } : {}) };
  await writeJsonAtomic(offersPath(env), { schema_version: "1.0.0", offers: { ...await readOffers(env), [about]: answer } });
  return { status: answer.answer, about, ...(until ? { until } : {}) };
}
