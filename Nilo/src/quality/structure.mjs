import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { readJson } from "#core/json";
import { exists } from "#core/paths";
import { pathMatchesPattern } from "#execution/code-unit";
import { fileWeight } from "#execution/file-weight";

/**
 * Los umbrales de estructura del proyecto (`quality.structure`, 22.8.0): cuándo
 * un archivo pesa (`max_file_lines`), cuándo uno acumula (`hotspot_units` units
 * en `hotspot_window_days` días) y qué no se mide (`exclude`, globs). Un solo
 * sitio que leen la talla de la unit (T1), la inspección (C1) y
 * `structure:check` (E1). Sin la sección, los valores por defecto.
 */
export const STRUCTURE_DEFAULTS = Object.freeze({ max_file_lines: 400, hotspot_units: 5, hotspot_window_days: 30, exclude: Object.freeze([]) });

const INTEGER_KEYS = Object.freeze({ max_file_lines: [50, 100_000], hotspot_units: [2, 1000], hotspot_window_days: [1, 3650] });

/** Lo que está mal en `quality.structure`, en palabras de quien lo corrige. Lo usa `validate`. */
export function structureConfigProblems(value) {
  if (value === undefined) return [];
  if (!value || typeof value !== "object" || Array.isArray(value)) return ["quality.structure debe ser un objeto"];
  const problems = [];
  for (const key of Object.keys(value)) {
    if (!(key in INTEGER_KEYS) && key !== "exclude") problems.push(`quality.structure.${key} es una clave desconocida (admite ${[...Object.keys(INTEGER_KEYS), "exclude"].join(", ")})`);
  }
  for (const [key, [minimum, maximum]] of Object.entries(INTEGER_KEYS)) {
    if (value[key] === undefined) continue;
    if (!Number.isInteger(value[key]) || value[key] < minimum || value[key] > maximum) {
      problems.push(`quality.structure.${key} debe ser un entero entre ${minimum} y ${maximum}`);
    }
  }
  if (value.exclude !== undefined && (!Array.isArray(value.exclude) || value.exclude.some((entry) => typeof entry !== "string" || !entry.trim()))) {
    problems.push("quality.structure.exclude debe ser una lista de globs");
  }
  return problems;
}

/** Los umbrales de una configuración ya leída, con los valores por defecto donde no declara nada. */
export function structureSettings(config) {
  const declared = config?.quality?.structure ?? {};
  return { ...STRUCTURE_DEFAULTS, ...declared, exclude: [...(declared.exclude ?? STRUCTURE_DEFAULTS.exclude)] };
}

/** Los umbrales del proyecto de `root`: los de su `.Nilo/config.json`, o los de por defecto sin configuración. */
export async function readStructureSettings(root) {
  const path = join(root, ".Nilo", "config.json");
  return structureSettings((await exists(path)) ? await readJson(path) : null);
}

/**
 * ¿Creció pesado este archivo en la entrega? Por encima del umbral y con más
 * líneas que antes (un archivo nuevo parte de cero). Es la medida que leen C1 y
 * E1; no reprueba.
 */
export function grewHeavy(file, settings) {
  return !excludedFromStructure(file.path, settings) && Number.isInteger(file.lines_after)
    && file.lines_after > settings.max_file_lines && file.lines_after > (file.lines_before ?? 0);
}

/**
 * Lo que un write-set planifica (T1, 22.8.0), por sus rutas literales: las que
 * todavía no existen (`created`, que no agrandan la unit) y las existentes que
 * pesan más que el umbral (`heavy_files`, la señal del perfil). Un glob no dice
 * qué archivo va a cambiar: no se pesa.
 */
export async function plannedWeight(root, writePaths) {
  const settings = await readStructureSettings(root);
  // Sólo rutas relativas dentro del proyecto: lo que no lo es lo rechaza la validación de la unit, no esta medida.
  const literal = [...new Set(writePaths)].filter((path) => typeof path === "string" && path.trim() && !/[*?]/.test(path)
    && !isAbsolute(path) && !path.split(/[\\/]/).includes(".."));
  const created = literal.filter((path) => !existsSync(join(root, path)));
  const existing = literal.filter((path) => !created.includes(path));
  const heavy = (existing.length ? fileWeight(root, existing) : [])
    .filter((file) => file.lines > settings.max_file_lines && !excludedFromStructure(file.path, settings));
  return { created, heavy_files: heavy };
}

/**
 * Los bloqueos de dependencias los escribe el gestor de paquetes en cada cambio
 * de dependencias: crecen y se tocan siempre, y nadie los reorganiza. No son
 * estructura del código.
 */
const LOCKFILES = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|go\.sum|poetry\.lock|Pipfile\.lock|uv\.lock|composer\.lock|Gemfile\.lock)$/;

/** ¿Lo deja fuera de la medida el proyecto (`quality.structure.exclude`) o es un bloqueo de dependencias? Lo que git ignora ya no se pesa. */
export function excludedFromStructure(path, { exclude = [] }) {
  return LOCKFILES.test(path) || exclude.some((pattern) => pathMatchesPattern(path, pattern));
}
