import { usageError } from "#core/error-class";
import { readJson, writeJsonAtomic } from "#core/json";
import { harnessPaths, resolveProject } from "#core/paths";
import { p, t } from "#core/texts";
import { pathMatchesPattern, patternsIntersect } from "#execution/code-unit";
import { UI_ROLE } from "#agents/roles";

/**
 * Rutas de interfaz (R2, 14.0.0): `config.ui.paths`.
 *
 * Las rutas son un indicio, no la naturaleza del trabajo. Una unit `visual:
 * false` puede escribir lógica en ellas; las señales evitan que esa declaración
 * oculte estilos, componentes o textos. Registro y gate consultan esta regla.
 */
export async function readUiPaths(root) {
  const config = await readJson(harnessPaths(root).config).catch(() => null);
  const paths = config?.ui?.paths ?? [];
  if (!Array.isArray(paths) || paths.some((entry) => typeof entry !== "string" || !entry.trim())) {
    throw usageError(t("UI-PATHS-INVALID: config.ui.paths debe ser una lista de patrones de ruta (nilo ui:paths --path PATTERN)"));
  }
  return paths;
}

export const isUiPath = (uiPaths, path) => uiPaths.some((pattern) => pathMatchesPattern(path, pattern));

// Las señales del proyecto amplían estas rutas: los estilos no dejan de ser
// visuales por configurar componentes de otro framework o textos propios.
const VISUAL_SIGNALS = Object.freeze(["**/*.css", "**/*.scss", "**/*.sass", "**/*.less",
  "**/*.jsx", "**/*.tsx", "**/*.vue", "**/*.svelte", "**/*.html",
  "**/*.svg", "**/*.png", "**/*.jpg", "**/*.jpeg", "**/*.webp", "**/*.gif", "**/*.avif", "**/*.ico",
  "**/locales/**", "**/i18n/**"]);

async function visualSignals(root) {
  const config = await readJson(harnessPaths(root).config);
  const signals = config.ui?.visual_signals ?? [];
  if (!Array.isArray(signals) || signals.some((entry) => typeof entry !== "string" || !entry.trim())) {
    throw usageError(t("UI-VISUAL-SIGNALS-INVALID: config.ui.visual_signals debe ser una lista de patrones de ruta"));
  }
  return [...VISUAL_SIGNALS, ...signals];
}

/**
 * Por qué una unit no puede escribir donde declara ({ code, message }), o null.
 * La clasificación y el motivo pertenecen a la misma decisión, también en el gate.
 */
export async function uiPathsProblem(root, item, writePaths) {
  if (item.visual === false) {
    const signals = await visualSignals(root);
    const visual = writePaths.filter((path) => signals.some((pattern) => /[*?]/.test(path)
      ? patternsIntersect(path, pattern) : pathMatchesPattern(path, pattern)));
    if (visual.length) return { code: "UI-VISUAL-MISMATCH",
      message: t(p`UI-VISUAL-MISMATCH: visual: false contradice las señales visuales de ${visual.join(", ")}; `,
        "separa lo visual en una unit visual: true del agente UI/UX o precisa el write-set de la lógica") };
    if (item.assigned_role === "developer" || item.assigned_role === UI_ROLE) return null;
  }
  if (item.assigned_role === UI_ROLE) return null;
  const uiPaths = await readUiPaths(root);
  const touched = writePaths.filter((path) => uiPaths.some((pattern) => patternsIntersect(path, pattern)));
  if (!touched.length && item.visual !== true) return null;
  const subject = touched.length ? t`${touched.join(", ")} escribe rutas de interfaz (config.ui.paths: ${uiPaths.join(", ")})` : t("la unit declara visual: true");
  return { code: "UI-PATHS-RESERVED", message: t(p`UI-PATHS-RESERVED: ${subject}, `,
    p`que sólo escribe el agente UI/UX: asígnale la unit (assigned_role: ${UI_ROLE}) o saca la interfaz de su write-set en una unit suya`) };
}

/** `nilo ui:paths [--path PATTERN ...]`: sin --path las lee; con --path las fija, deduplicadas y ordenadas. */
export async function uiPathsCommand({ project = ".", paths } = {}) {
  const root = await resolveProject(project);
  if (!paths?.length) return { paths: await readUiPaths(root) };
  const next = [...new Set(paths.map((entry) => String(entry).trim().replaceAll("\\", "/")))].filter(Boolean).sort();
  const file = harnessPaths(root).config;
  const config = await readJson(file);
  await writeJsonAtomic(file, { ...config, ui: { ...(config.ui ?? {}), paths: next } });
  return { paths: next, previous: config.ui?.paths ?? [] };
}
