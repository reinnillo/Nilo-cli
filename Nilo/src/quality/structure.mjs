import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { readJson } from "#core/json";
import { exists } from "#core/paths";
import { t } from "#core/texts";
import { pathMatchesPattern } from "#execution/code-unit";
import { countLines, fileWeight, versionedFiles } from "#execution/file-weight";
import { scmFor } from "#core/scm";
import { projectTree } from "#core/project-boundary";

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
  if (!value || typeof value !== "object" || Array.isArray(value)) return [t("quality.structure debe ser un objeto")];
  const problems = [];
  for (const key of Object.keys(value)) {
    if (!(key in INTEGER_KEYS) && key !== "exclude") problems.push(t`quality.structure.${key} es una clave desconocida (admite ${[...Object.keys(INTEGER_KEYS), "exclude"].join(", ")})`);
  }
  for (const [key, [minimum, maximum]] of Object.entries(INTEGER_KEYS)) {
    if (value[key] === undefined) continue;
    if (!Number.isInteger(value[key]) || value[key] < minimum || value[key] > maximum) {
      problems.push(t`quality.structure.${key} debe ser un entero entre ${minimum} y ${maximum}`);
    }
  }
  if (value.exclude !== undefined && (!Array.isArray(value.exclude) || value.exclude.some((entry) => typeof entry !== "string" || !entry.trim()))) {
    problems.push(t("quality.structure.exclude debe ser una lista de globs"));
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
 * `nilo structure:check [--base REF]` (E1, 22.8.0): el límite de tamaño con
 * trinquete, sin modelo. Falla si un archivo por encima de `max_file_lines`
 * creció respecto a la base o si uno nuevo nace por encima. Con
 * `adoption.enforce_existing_debt: true` también falla por los que ya estaban
 * por encima; hasta 22.7.0 ese campo se escribía al instalar y nadie lo leía.
 * Lo que el proyecto ignora, excluye o es un bloqueo de dependencias no cuenta.
 * No necesita una instalación: en el árbol de un bloque, sin configuración, rige
 * el umbral por defecto.
 */
export async function structureCheck(root, { base = "HEAD", scm = scmFor(root) } = {}) {
  const configPath = join(root, ".Nilo", "config.json");
  const config = (await exists(configPath)) ? await readJson(configPath) : null;
  const settings = structureSettings(config);
  const enforceExisting = config?.adoption?.enforce_existing_debt === true;
  const revision = scm.available() && await scm.hasRevision(base) ? base : null;
  const files = (await versionedFiles(root, { scm, tree: () => projectTree(root).files })).filter((path) => !path.startsWith(".Nilo/") && !excludedFromStructure(path, settings));
  const weights = fileWeight(root, files, { scm, filtered: true });
  const violations = [];
  let existing = 0;
  for (const { path, lines } of weights) {
    if (lines <= settings.max_file_lines) continue;
    const before = revision && scm.contentId(revision, path) !== null ? countLines(scm.blobAt(revision, path)) : null;
    if (before === null) violations.push({ path, lines, lines_before: null, reason: t("nace por encima del umbral") });
    else if (lines > before) violations.push({ path, lines, lines_before: before, reason: t("creció por encima del umbral") });
    else {
      existing += 1;
      if (enforceExisting) violations.push({ path, lines, lines_before: before, reason: t("ya estaba por encima del umbral (enforce_existing_debt)") });
    }
  }
  return { ok: violations.length === 0, max_file_lines: settings.max_file_lines, base: revision, enforce_existing_debt: enforceExisting,
    violations, existing_over_threshold: existing,
    then: violations.length ? t("reduce o parte esos archivos dentro de tu unit, o planifica su reorganización como unit intent refactor")
      : existing ? t`${existing} archivo(s) ya estaban por encima del umbral: no crecieron (trinquete); su reducción es trabajo de refactor` : t("ningún archivo por encima del umbral creció") };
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
