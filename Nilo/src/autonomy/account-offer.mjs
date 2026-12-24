import { join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { exists } from "#core/paths";
import { EXTERNAL_ENV } from "#agents/roles";
import { CHAT_ENV, CLAUDE_LIMITS_NOTICE, DEFAULT_ACCOUNT, UNATTENDED_ENV, assertAttended, canonicalAccount, machinePaths, markedAccount, namedAccounts, readRegistry, sharedAccounts } from "#autonomy/machine";

/**
 * Si toca proponer algo sobre las cuentas y qué contestó el propietario (CU6 y
 * CU5, 1.7.4): conectar otra (`connect`) o repartir los agentes entre las que ya
 * tiene (`share`). Es de la máquina, no de un proyecto: vive en
 * `NILO_HOME/account-offers.json`. «Nunca» vale hasta que él lo pida, y «más
 * tarde», los días que dijo. En la terminal pregunta la guía
 * (`#autonomy/account-guide`); quien no pasa por ella lo oye de su sesión
 * (`accountProposal`), una vez.
 */

const DAY = 86_400_000;
const offersPath = (env) => join(machinePaths(env).home, "account-offers.json");

async function readOffers(env) {
  const path = offersPath(env);
  return (await exists(path)) ? (await readJson(path).catch(() => null))?.offers ?? {} : {};
}

const writeOffers = async (env, change) => writeJsonAtomic(offersPath(env), { schema_version: "1.0.0", offers: { ...await readOffers(env), ...change } });

/** Lo que se le puede proponer a esta máquina: conectar una cuenta, repartir entre las que hay, o nada (null). */
export async function pendingOffer(env = process.env) {
  const named = await namedAccounts(env);
  if (!named.length) return "connect";
  const registry = await readRegistry(env).catch(() => null);
  if (sharedAccounts(registry).length) return null;
  if (named.length > 1) return "share";
  // Una conectada y la sesión de su CLI son dos, salvo que sean la misma.
  const [{ provider, name, key }] = named;
  return canonicalAccount(registry, `${provider}:${DEFAULT_ACCOUNT}`) === key || markedAccount(provider, env) === name ? null : "share";
}

const reached = (answer, now) => answer.answer === "later" && now.getTime() >= Date.parse(answer.until);

/** ¿Toca preguntar `topic` en la terminal? No, a un trabajo que lanzó Nilo, ni con una respuesta vigente. */
export async function offerDue(topic, { env = process.env, now = new Date() } = {}) {
  if (env[UNATTENDED_ENV] || env[EXTERNAL_ENV] || (await pendingOffer(env)) !== topic) return false;
  const answer = (await readOffers(env))[topic];
  return !answer || answer.answer === "proposed" || reached(answer, now);
}

const ANSWERS = "Si no quiere, nilo account:offer --decline; si prefiere que se le recuerde, nilo account:offer --later 30.";
const PROPOSALS = Object.freeze({
  connect: async () => "Díselo al propietario una vez, en una frase: si tiene otra cuenta de Claude o de Codex, Nilo puede usar las dos. La conecta él en su terminal, con una guía: nilo account:connect.",
  exhausted: async () => "Díselo también: si tiene otra cuenta, puede seguir sin esperar. La conecta él en su terminal, con una guía: nilo account:connect.",
  share: async (env) => `Díselo al propietario una vez, en una frase: tiene conectadas ${(await namedAccounts(env)).map((account) => account.key).join(", ")}, y Nilo puede repartir los agentes entre sus cuentas con nilo account:share --all. ${CLAUDE_LIMITS_NOTICE}`,
});

/**
 * Lo que la sesión que se abre le propone al propietario (CU5, 1.7.4), o null. Una
 * vez en cada caso, y se anota al decirlo; con el cupo agotado y una sola
 * cuenta (`exhausted`) es cuando más sirve, así que se dice aunque ya se propusiera.
 * En un chat no: la respuesta es suya en la terminal, y el encierro no deja anotar
 * que se dijo, así que cada conversación lo repetiría.
 */
export async function accountProposal({ env = process.env, now = new Date(), exhausted = false } = {}) {
  if (env[UNATTENDED_ENV] || env[EXTERNAL_ENV] || env[CHAT_ENV]) return null;
  const pending = await pendingOffer(env);
  if (!pending) return null;
  const offers = await readOffers(env);
  if (offers[pending]?.answer === "declined") return null;
  const topic = pending === "connect" && exhausted && !offers.exhausted ? "exhausted" : pending;
  if (offers[topic] && !reached(offers[topic], now)) return null;
  const said = { answer: "proposed", at: now.toISOString() };
  // Dicho con el cupo agotado, no se repite al abrir la siguiente; una fecha que él pidió se respeta.
  await writeOffers(env, { [topic]: said, ...(topic === "exhausted" && !offers.connect ? { connect: said } : {}) });
  return `${await PROPOSALS[topic](env)}\n${ANSWERS}`;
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
  await writeOffers(env, { [about]: answer });
  return { status: answer.answer, about, ...(until ? { until } : {}) };
}
