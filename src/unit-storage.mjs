import { mkdir, readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { sha256 } from "./json.mjs";
import { exists, harnessPaths } from "./paths.mjs";

/**
 * Almacenamiento de units.
 *
 * Hasta 2.1.9 la unit vivia en `.harness/queue/<ID>.json` y `.harness/work/`
 * era un espejo generado en Markdown. Dos copias del mismo dato con una sola
 * autoridad: el espejo se pudria en silencio —medido, un proyecto tenia 1 unit
 * en el indice contra 7 en el queue— porque solo se regeneraba al migrar.
 *
 * Desde 2.2.0 hay una sola copia y vive dentro de la jerarquia:
 *
 *   .harness/work/queue/<INITIATIVE>/initiative.json
 *   .harness/work/queue/<INITIATIVE>/units/<slug>.json
 *
 * El nombre del fichero es una etiqueta legible, no la identidad: la identidad
 * es el campo `id` de dentro. Por eso el listado escanea el arbol y lee el id de
 * cada fichero en vez de construir la ruta a partir del id. Un renombrado no
 * pierde la unit, y el indice vuelve a ser una vista derivada que no puede
 * desincronizarse de la fuente porque ya no hay dos fuentes.
 */

const MAX_SLUG = 40;

/**
 * Nombre de fichero: literal pero resumido. Se conserva el id reconocible en
 * minusculas y se corta en frontera de segmento; si el corte o una colision
 * hacen ambiguo el nombre, se desambigua con un sufijo estable derivado del id.
 */
export function unitFileName(id, taken = new Set()) {
  const literal = String(id).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  let slug = literal;
  if (slug.length > MAX_SLUG) {
    const segments = literal.split("-");
    slug = "";
    for (const segment of segments) {
      const next = slug ? `${slug}-${segment}` : segment;
      if (next.length > MAX_SLUG) break;
      slug = next;
    }
    if (!slug) slug = literal.slice(0, MAX_SLUG);
  }
  let candidate = slug;
  if (taken.has(candidate) || slug !== literal) {
    const suffix = sha256(String(id)).slice(0, 6);
    candidate = `${slug}-${suffix}`;
  }
  while (taken.has(candidate)) candidate = `${candidate}-x`;
  return `${candidate}.json`;
}

export function initiativeDirectory(root, initiativeId) {
  return join(harnessPaths(root).queue, initiativeId);
}

/** Todos los ficheros de unit del arbol, con su iniciativa y su ruta. */
export async function unitFiles(root) {
  const base = harnessPaths(root).queue;
  if (!(await exists(base))) return [];
  const found = [];
  for (const entry of await readdir(base, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const units = join(base, entry.name, "units");
    if (!(await exists(units))) continue;
    for (const name of (await readdir(units)).filter((file) => file.endsWith(".json")).sort()) {
      found.push({ initiative_id: entry.name, file: name, path: join(units, name) });
    }
  }
  return found.sort((left, right) => left.path.localeCompare(right.path));
}

/** Mapa id -> ubicacion, leyendo la identidad de dentro de cada fichero. */
export async function unitLocations(root) {
  const locations = new Map();
  for (const entry of await unitFiles(root)) {
    let item;
    try { item = JSON.parse(await readFile(entry.path, "utf8")); } catch { continue; }
    if (typeof item?.id !== "string") continue;
    if (locations.has(item.id)) throw new Error(`Dos ficheros declaran la misma unit: ${item.id}`);
    locations.set(item.id, { ...entry, item, relative_path: relative(harnessPaths(root).work, entry.path).replaceAll("\\", "/") });
  }
  return locations;
}

export async function ensureInitiative(root, initiativeId) {
  const directory = join(initiativeDirectory(root, initiativeId), "units");
  await mkdir(directory, { recursive: true });
  return directory;
}
