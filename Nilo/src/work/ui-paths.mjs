import { readJson, writeJsonAtomic } from "#core/json";
import { harnessPaths, resolveProject } from "#core/paths";
import { pathMatchesPattern, patternsIntersect } from "#execution/code-unit";
import { UI_ROLE } from "#agents/roles";

/**
 * Rutas de interfaz (R2, 14.0.0): `config.ui.paths`.
 *
 * Que el agente UI/UX sea dueño exclusivo de lo que ve el usuario necesita que el
 * arnés sepa qué rutas son de interfaz: sin eso, «exclusivo» sólo lo diría su
 * prompt. Las declara el planner (`nilo ui:paths`) y, desde 18.0.0, también la
 * exploración con lo que prueba. Con ellas, `work:add` y `work:update` rechazan una unit de otro
 * rol que las escribe, y el gate de escritura deniega a quien no trabaja una
 * unit del agente UI/UX.
 */
export async function readUiPaths(root) {
  const config = await readJson(harnessPaths(root).config).catch(() => null);
  const paths = config?.ui?.paths ?? [];
  if (!Array.isArray(paths) || paths.some((entry) => typeof entry !== "string" || !entry.trim())) {
    throw new Error("UI-PATHS-INVALID: config.ui.paths debe ser una lista de patrones de ruta (nilo ui:paths --path PATTERN)");
  }
  return paths;
}

export const isUiPath = (uiPaths, path) => uiPaths.some((pattern) => pathMatchesPattern(path, pattern));

/**
 * Por qué una unit no puede escribir donde declara, o null: escribe rutas de
 * interfaz y no es del agente UI/UX. Se pregunta al crearla y al cambiarla.
 */
export async function uiPathsProblem(root, item, writePaths) {
  if (item.assigned_role === UI_ROLE) return null;
  const uiPaths = await readUiPaths(root);
  const touched = writePaths.filter((path) => uiPaths.some((pattern) => patternsIntersect(path, pattern)));
  if (!touched.length) return null;
  return `UI-PATHS-RESERVED: ${touched.join(", ")} escribe rutas de interfaz (config.ui.paths: ${uiPaths.join(", ")}), `
    + `que sólo escribe el agente UI/UX: asígnale la unit (assigned_role: ${UI_ROLE}) o saca la interfaz de su write-set en una unit suya`;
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
