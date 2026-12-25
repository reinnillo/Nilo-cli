import { join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { exists } from "#core/paths";
import { EXTERNAL_ENV } from "#agents/roles";
import { UNATTENDED_ENV, machinePaths } from "#autonomy/machine";

/**
 * Lo que Nilo ya le propuso al propietario en este equipo, y qué contestó: otra
 * cuenta y repartir los agentes (`#autonomy/account-offer`), y el chat (`#chat/offer`).
 * Es de la máquina, no de un proyecto. El fichero conserva el nombre de cuando sólo
 * eran las cuentas (CU6, 1.7.4).
 */
const offersPath = (env) => join(machinePaths(env).home, "account-offers.json");

export async function readOffers(env) {
  const path = offersPath(env);
  return (await exists(path)) ? (await readJson(path).catch(() => null))?.offers ?? {} : {};
}

/** Anota `change`, `{ tema: respuesta }`, y conserva las demás. */
export const writeOffers = async (env, change) => writeJsonAtomic(offersPath(env), { schema_version: "1.0.0", offers: { ...await readOffers(env), ...change } });

/** Un trabajo que lanzó Nilo no tiene a quién proponerle nada. */
export const nobodyToAsk = (env) => Boolean(env[UNATTENDED_ENV] || env[EXTERNAL_ENV]);
