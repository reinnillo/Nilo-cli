import { harnessPaths, ownerHome } from "#core/paths";
import { join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { compareReleases, releaseOfProduct } from "#core/release-order";
import { t } from "#core/texts";
import { RELEASE_LINE, VERSION } from "#core/version";

/**
 * Lo último que se supo del registro (U3, 1.0.22): `NILO_HOME/update.json`, con
 * `{ latest, checked_at }`. Lo escribe `nilo update --check --save`, que abrir una
 * sesión lanza separado (`launchUpdateCheck`) y que consulta npm como mucho una vez
 * cada 6 h. La apertura (`updateMessage`, a la persona) y `next` sólo lo leen, así que
 * nunca salen a la red.
 *
 * El registro sólo tiene releases de la línea en que empezó el canal, así que lo que
 * publica se compara con esta versión dentro de esa línea.
 */

export const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const SEMVER = /^\d+\.\d+\.\d+$/;

export const updateRecordPath = (env = process.env) => join(ownerHome(env), "update.json");

export async function readUpdateRecord(env = process.env) {
  return readJson(updateRecordPath(env)).catch(() => null);
}

export async function writeUpdateRecord(record, env = process.env) {
  await writeJsonAtomic(updateRecordPath(env), record);
}

/** Si toca volver a consultar: sin registro, con una fecha ilegible o futura, o pasadas 6 h. */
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

/** La orden de una persona: pregunta antes de cada paso y pone al día también el proyecto. */
const HOW = t("En la terminal, en la carpeta del proyecto: nilo update\nDespués cierra esta sesión y ábrela de nuevo.");

/**
 * Lo que ve la persona al abrir una sesión (AV1, 1.8.0): que hay una versión nueva,
 * o que su proyecto se quedó en una anterior a la de su programa, y qué hacer. `null`
 * si está al día o si no se sabe.
 */
export async function updateMessage(root, env = process.env) {
  const record = await readUpdateRecord(env);
  if (newerThanInstalled(record?.latest)) return t`Hay una versión nueva de Nilo: ${record.latest} (tienes ${VERSION}).\n${HOW}`;
  const manifest = await readJson(harnessPaths(root).manifest).catch(() => null);
  const project = manifest?.product ? releaseOfProduct(manifest.product) : null;
  return project && compareReleases(project, { version: VERSION, line: RELEASE_LINE }) < 0
    ? t`Tu Nilo es ${VERSION}, pero este proyecto sigue en ${project.version}.\n${HOW}` : null;
}
