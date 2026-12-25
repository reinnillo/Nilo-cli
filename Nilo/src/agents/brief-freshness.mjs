import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { readJson, sha256, writeJsonAtomic } from "#core/json";
import { confinedPath, harnessPaths } from "#core/paths";
import { t } from "#core/texts";
import { unitKey } from "#work/unit-ref";

/**
 * Qué cambió desde el encargo anterior del mismo rol en la misma unit (X1, 1.8.0).
 *
 * Un brief se calcula al momento y nunca está desfasado, pero quien vuelve en otra ronda
 * no sabía si lo que ya leyó sigue igual, y lo releía entero. Al entregarlo se guarda la
 * huella de cada ruta que cita y la versión de cada decisión; el siguiente dice cuáles ya
 * no coinciden. Nunca lleva contenido, y las huellas no viajan en el brief: la medida
 * (`docs/reads-baseline.md`) no justifica pagarlas en cada uno.
 */

/** Pasado este tiempo, el encargo anterior ya no sirve de referencia. */
const VALID_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_STAMPED = 60;
const MAX_NAMED = 20;
const MAX_BYTES = 2 * 1024 * 1024;

const memoryPath = (root, role, id) => join(harnessPaths(root).runtime, "context", `brief-${role}-${unitKey(id)}.json`);

/** `{ files: { ruta: huella | null }, decisions: { nombre: versión } }`; null es que no existe. */
export async function stampBrief(root, { paths, decisions }) {
  const files = {};
  for (const path of [...new Set(paths)].slice(0, MAX_STAMPED)) {
    try {
      const bytes = await readFile(await confinedPath(root, path));
      files[path] = bytes.length > MAX_BYTES ? `${bytes.length}` : sha256(bytes).slice(0, 16);
    } catch (error) {
      if (!["ENOENT", "EISDIR", "ENOTDIR"].includes(error.code)) throw error;
      files[path] = null;
    }
  }
  return { files, decisions };
}

/** Lo que cambió, o null si no hay encargo anterior que comparar. */
export async function changesSinceBrief(root, { role, id, stamps, now = Date.now() }) {
  const last = await readJson(memoryPath(root, role, id)).catch(() => null);
  if (!last?.files || now - Date.parse(last.at) > VALID_MS || last.unit !== id) return null;
  const known = Object.entries(stamps.files).filter(([path]) => Object.hasOwn(last.files, path));
  const changed = known.filter(([path, stamp]) => stamp !== null && stamp !== last.files[path]).map(([path]) => path);
  const gone = known.filter(([path, stamp]) => stamp === null && last.files[path] !== null).map(([path]) => path);
  const added = Object.keys(stamps.files).filter((path) => !Object.hasOwn(last.files, path) && stamps.files[path] !== null);
  const decisions = Object.entries(stamps.decisions).filter(([name, version]) => last.decisions[name] !== version).map(([name, version]) => (/^[0-9a-f]{16}$/.test(version) ? name : `${name}: ${version}`))
    .concat(Object.keys(last.decisions).filter((name) => !Object.hasOwn(stamps.decisions, name)).map((name) => t`${name}: ya no rige`));
  const list = (name, paths) => (paths.length ? { [name]: paths.slice(0, MAX_NAMED), ...(paths.length > MAX_NAMED ? { [`${name}_more`]: paths.length - MAX_NAMED } : {}) } : {});
  return { previous_brief: last.at, ...list("changed", changed), ...list("gone", gone), ...list("new", added), ...(decisions.length ? { decisions } : {}),
    unchanged: known.length - changed.length - gone.length,
    means: t("si ya leíste el encargo anterior, relee sólo esto; si es tu primera vez en la unit, no lo tengas en cuenta") };
}

export async function rememberBrief(root, { role, id, stamps, now = Date.now() }) {
  await writeJsonAtomic(memoryPath(root, role, id), { schema_version: "1.0.0", unit: id, role, at: new Date(now).toISOString(), ...stamps });
}
