import { join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { compareReleases } from "#core/release-order";
import { RELEASE_LINE, VERSION } from "#core/version";
import { ownerHome } from "#governance/owner-profile";

/**
 * Lo último que se supo del registro (U3, 1.0.22): `NILO_HOME/update.json`, con
 * `{ latest, checked_at }`. Lo escribe `nilo update --check --save`, que el hook de
 * contexto lanza separado al abrir sesión y que consulta npm como mucho una vez cada
 * 24 h; `next` sólo lo lee, así que nunca sale a la red.
 *
 * El registro sólo tiene releases de la línea en que empezó el canal, así que lo que
 * publica se compara con esta versión dentro de esa línea.
 */

export const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const SEMVER = /^\d+\.\d+\.\d+$/;

export const updateRecordPath = (env = process.env) => join(ownerHome(env), "update.json");

export async function readUpdateRecord(env = process.env) {
  return readJson(updateRecordPath(env)).catch(() => null);
}

export async function writeUpdateRecord(record, env = process.env) {
  await writeJsonAtomic(updateRecordPath(env), record);
}

/** Si toca volver a consultar: sin registro, con una fecha ilegible o futura, o pasadas 24 h. */
export function updateCheckDue(record, now = new Date()) {
  const at = Date.parse(record?.checked_at ?? "");
  return !Number.isFinite(at) || at > now.getTime() || now.getTime() - at >= UPDATE_CHECK_INTERVAL_MS;
}

/** Si `latest`, una versión del registro, es posterior a la instalada. */
export function newerThanInstalled(latest) {
  return SEMVER.test(String(latest ?? "")) && compareReleases({ version: latest, line: RELEASE_LINE }, { version: VERSION, line: RELEASE_LINE }) > 0;
}

/** El aviso para la sesión del propietario si lo último que se supo es una versión nueva; null si no. */
export async function updateNotice(env = process.env) {
  const record = await readUpdateRecord(env);
  return newerThanInstalled(record?.latest) ? { version: record.latest, command: "nilo update --apply" } : null;
}
