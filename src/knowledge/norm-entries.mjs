import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { t } from "#core/texts";
import { compilePathPattern, isWholeProjectPattern, patternsIntersect } from "#execution/code-unit";

/**
 * Las normas de una app o una marca (NP1, 1.8.3): una entrada de la memoria que dice qué rutas rige (`metadata.applies_to`).
 * Sus fuentes dicen de dónde sale; esto, sobre qué manda. Quien va a escribir en esas rutas la recibe entera, porque una
 * norma de diseño cita su documento, que nadie escribe al hacer una pantalla. Aquí está su forma; buscarlas y entregarlas es
 * de `#knowledge/memory-norms`.
 */

/** Lo que ocupan, como mucho, todas las normas de un encargo. */
export const NORMS_MAX_BYTES = 4_096;
/** El sitio que se guarda para nombrar las que no caben. */
export const NORMS_REST_BYTES = 400;
/** Con `--applies-to none`, una entrada deja de regir rutas. */
export const NO_PATHS = "none";
const WILDCARD = /[*?]/;
const IGNORED = new Set([".git", "node_modules"]);
/** Cuántas entradas de disco se miran buscando un fichero regido; pasadas, se da por vivo: ante la duda no se avisa. */
const LOOK_LIMIT = 20_000;

/** La ruta como la guarda Nilo: con `/`, sin `./` ni barra final. El proyecto entero es `**`. */
export function normPath(value) {
  const path = String(value).trim().replaceAll("\\", "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  return path === "" || path === "." ? "**" : path;
}

/** Las rutas que rige una entrada, desde el `metadata` de su fichero, donde una sola puede venir sin lista. */
export function parseAppliesTo(metadata) {
  const paths = (key) => {
    const value = metadata[key];
    const list = (Array.isArray(value) ? value : [value]).filter((path) => typeof path === "string" && path.trim());
    return list.length ? { [key]: [...new Set(list.map(normPath))] } : {};
  };
  return { ...paths("applies_to"), ...paths("applies_pending") };
}

/** Qué le pasa a una ruta que no puede regir una norma, o `null`. */
export function appliesToProblem(paths) {
  const wrong = paths.find((path) => /^(?:\/|[A-Za-z]:)/.test(path) || /[\r\n]/.test(path) || path.length > 200
    || path.split("/").some((segment) => segment === ".." || segment === "") || path === ".Nilo" || path.startsWith(".Nilo/"));
  return wrong === undefined ? null : t`--applies-to es una carpeta, un fichero o un patrón del proyecto, relativo a su raíz: ${wrong}`;
}

/** ¿Vale sólo en unas rutas? La que rige el proyecto entero es de todas las sesiones. */
export const isLocalNorm = (entry) => Boolean(entry.applies_to?.length) && !entry.applies_to.some(isWholeProjectPattern);

const literalSegments = (pattern) => {
  const segments = pattern.split("/");
  const wild = segments.findIndex((segment) => WILDCARD.test(segment));
  return wild === -1 ? segments : segments.slice(0, wild);
};

/** Cuánto concreta una entrada sobre lo que se escribe (los tramos fijos de su ruta), o -1 si no lo rige. */
export function normDepth(entry, writePaths) {
  return Math.max(-1, ...(entry.applies_to ?? []).filter((pattern) => writePaths.some((path) => patternsIntersect(path, pattern)))
    .map((pattern) => literalSegments(pattern).length));
}

/** ¿Hay algún fichero que rija este patrón? */
async function governsFiles(root, pattern) {
  const matches = compilePathPattern(pattern);
  const pending = [literalSegments(pattern).join("/")];
  let seen = 0;
  while (pending.length) {
    const folder = pending.pop();
    let entries;
    try { entries = await readdir(join(root, folder), { withFileTypes: true }); }
    catch (error) {
      if (error.code === "ENOTDIR") return matches(folder);
      if (error.code === "ENOENT") continue;
      throw error;
    }
    for (const entry of entries) {
      if ((seen += 1) > LOOK_LIMIT) return true;
      const path = folder ? `${folder}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { if (!IGNORED.has(entry.name)) pending.push(path); }
      else if (matches(path)) return true;
    }
  }
  return false;
}

/** De unos patrones, los que ya no rigen ningún fichero: la carpeta se movió, se borró o está mal escrita. */
export async function deadPaths(root, patterns = []) {
  const dead = [];
  for (const pattern of patterns) if (!await governsFiles(root, pattern)) dead.push(pattern);
  return dead;
}

/** Una norma entera, como la recibe quien escribe en sus rutas. `changed`: los documentos que cita y ya no son los de entonces. */
export function renderNorm(entry, { changed = [] } = {}) {
  const documents = entry.sources.map((source) => source.path);
  return [`### [${entry.name}](${entry.file}) — ${entry.description.replace(/\s+/g, " ").trim()}`,
    ...(entry.applies_to?.length ? [t`Rige: ${entry.applies_to.join(", ")}.`] : []),
    ...(documents.length ? [t`Sale de ${documents.join(", ")}, que puedes leer.`] : []),
    ...(changed.length || entry.stale ? [t`OJO: ${[...new Set([...changed, ...(entry.stale?.sources ?? [])])].join(", ")} cambió desde que se escribió: míralo, y si ya no dice lo mismo manda el documento y avísalo en tu entrega.`] : []),
    entry.body.trim()].join("\n");
}

export const normsHeader = () => t("## Normas de lo que vas a escribir\nLas puso el propietario, de la general a la concreta: si dos chocan, manda la última. El contrato de arquitectura y los límites de tu encargo mandan sobre todas, y ninguna amplía tu alcance.");

/** ¿Cabe sola en un encargo, con sitio para nombrar otras? Una que no cabe nunca llegaría entera. */
export const normFits = (entry) => Buffer.byteLength(`${normsHeader()}\n\n${renderNorm(entry)}`, "utf8") <= NORMS_MAX_BYTES - NORMS_REST_BYTES;
