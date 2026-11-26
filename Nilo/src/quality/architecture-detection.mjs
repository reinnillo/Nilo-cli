import { readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import { ARCHITECTURES, ARCHITECTURE_TOOLS as TOOLS, NOT_UNITS, appPath as at, ecosystemApps } from "#quality/architecture";

/**
 * Qué arquitectura tiene hoy cada app (A2, 22.8.0), sin modelo y con evidencia
 * `ruta:línea`: su forma, las carpetas que mezclan de todo, las importaciones
 * entre funcionalidades y las que salen hacia otra app (`ARQ-PRI-1` a
 * `ARQ-PRI-5`). Hasta 22.7.0 la exploración no miraba la organización del
 * código y nadie preguntaba al propietario qué arquitectura quería. Con esto,
 * `architecture:propose` le pregunta con alternativas reales del catálogo.
 */



const FSD_LAYERS = ["app", "pages", "widgets", "features", "entities", "shared"];
const BY_TYPE = ["components", "hooks", "utils", "helpers", "lib", "services", "containers", "models", "controllers", "routes", "views", "pages", "api", "store", "stores"];
const CATCH_ALL = new Set(["lib", "utils", "helpers", "common", "misc", "shared"]);
const CATCH_ALL_FILES = 10;
const SOURCE = /\.(?:[cm]?[jt]sx?)$/;
const IMPORT = /(?:import\s[^'"]*?from\s*|import\s*\(\s*|require\s*\(\s*|export\s[^'"]*?from\s*)['"]([^'"]+)['"]/g;
const MAX_SCANNED = 2000;
const MAX_BYTES = 256 * 1024;

/** El directorio de código de la app: su `src/` si lo tiene. */
const codeBase = (app) => (app.files.some((path) => path.startsWith(at(app.directory, "src/"))) ? at(app.directory, "src") : app.directory);

/** Las carpetas de primer nivel del código de la app, con cuántos archivos tiene cada una dentro (directos y en total). */
function topFolders(app) {
  const base = codeBase(app);
  const prefix = base === "." ? "" : `${base}/`;
  const folders = new Map();
  for (const path of app.files) {
    if (!path.startsWith(prefix)) continue;
    const rest = path.slice(prefix.length).split("/");
    if (rest.length < 2 || NOT_UNITS.has(rest[0])) continue;
    const entry = folders.get(rest[0]) ?? { name: rest[0], path: `${prefix}${rest[0]}`, direct: 0, total: 0 };
    entry.total += 1;
    if (rest.length === 2) entry.direct += 1;
    folders.set(rest[0], entry);
  }
  return [...folders.values()];
}

/** La forma de la organización de hoy: `fsd`, `hexagonal`, `capas`, `por-funcionalidad`, `por-tipo` o `ninguna`. */
function detectShape(names) {
  const has = (name) => names.includes(name);
  const fsd = FSD_LAYERS.filter(has).length;
  if (fsd >= 4 || (fsd >= 3 && (has("entities") || has("widgets")))) return { shape: "fsd", partial: fsd < FSD_LAYERS.length };
  if (has("domain") && (has("adapters") || has("ports"))) return { shape: "hexagonal" };
  if (has("domain") && (has("infrastructure") || has("application"))) return { shape: "capas" };
  if (has("features") || has("modules")) return { shape: "por-funcionalidad" };
  if (BY_TYPE.filter(has).length >= 2) return { shape: "por-tipo" };
  return { shape: "ninguna" };
}

/** Las importaciones relativas o con alias de un archivo, con su línea. */
function importsOf(root, path) {
  const absolute = join(root, path);
  const stat = statSync(absolute, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > MAX_BYTES) return [];
  const lines = readFileSync(absolute, "utf8").split(/\r?\n/);
  const found = [];
  lines.forEach((line, index) => { for (const match of line.matchAll(IMPORT)) found.push({ specifier: match[1], line: index + 1 }); });
  return found;
}

/** La ruta del proyecto a la que apunta un especificador relativo, o null si no es relativo. */
const resolveRelative = (from, specifier) => (specifier.startsWith(".") ? posix.normalize(posix.join(posix.dirname(from), specifier)) : null);

/**
 * La forma de una app y lo que ya la rompe (A2): las carpetas que mezclan de
 * todo, las importaciones entre funcionalidades y las que salen hacia otra app.
 * Todo con evidencia `ruta:línea`.
 */
export function detectAppArchitecture(root, app, apps = ecosystemApps(root)) {
  const folders = topFolders(app);
  const { shape, partial = false } = detectShape(folders.map((folder) => folder.name));
  const catchAll = folders.filter((folder) => CATCH_ALL.has(folder.name) && folder.direct >= CATCH_ALL_FILES)
    .map((folder) => ({ folder: folder.path, files: folder.direct, evidence: `${app.files.find((path) => path.startsWith(`${folder.path}/`))}:1` }));
  const base = codeBase(app);
  const featureRoot = ["features", "modules"].map((name) => (base === "." ? name : `${base}/${name}`)).find((path) => app.files.some((file) => file.startsWith(`${path}/`)));
  const featureOf = (path) => (featureRoot && path.startsWith(`${featureRoot}/`) ? path.slice(featureRoot.length + 1).split("/")[0] : null);
  const crossFeature = [];
  const crossApp = [];
  const others = apps.filter((other) => other.directory !== app.directory);
  for (const path of app.files.filter((file) => SOURCE.test(file)).slice(0, MAX_SCANNED)) {
    const own = featureOf(path);
    for (const { specifier, line } of importsOf(root, path)) {
      const alias = /^(?:@|~|src)\/(?:features|modules)\/([^/]+)/.exec(specifier);
      const target = resolveRelative(path, specifier);
      const theirs = alias ? alias[1] : target ? featureOf(target) : null;
      if (own && theirs && theirs !== own) crossFeature.push({ from: own, to: theirs, evidence: `${path}:${line}` });
      const outside = target && app.directory !== "." && !target.startsWith(`${app.directory}/`) && target !== app.directory;
      const into = outside ? others.find((other) => other.directory === "." || target === other.directory || target.startsWith(`${other.directory}/`)) : null;
      if (into) crossApp.push({ from: app.directory, to: into.directory, evidence: `${path}:${line}` });
    }
  }
  return { app: app.directory, ecosystem: app.ecosystem, kind: appKind(root, app), shape, partial, folders: folders.map(({ name, path, total }) => ({ name, path, files: total })),
    catch_all: catchAll, cross_feature: crossFeature, cross_app: crossApp };
}

/** ¿Es una app web o un servicio? Lo dicen sus dependencias, o sus carpetas si no las declara. */
function appKind(root, app) {
  if (app.ecosystem !== "npm") return "servicio";
  const manifest = (() => { try { return JSON.parse(readFileSync(join(root, at(app.directory, "package.json")), "utf8")); } catch { return {}; } })();
  const names = Object.keys({ ...(manifest.dependencies ?? {}), ...(manifest.devDependencies ?? {}) });
  if (names.some((name) => ["react", "vue", "svelte", "@angular/core", "vite", "next", "nuxt", "solid-js", "preact"].includes(name))) return "web";
  return topFolders(app).some((folder) => ["components", "pages", "widgets", "views"].includes(folder.name)) ? "web" : "servicio";
}

/**
 * Las alternativas que se le proponen al propietario para una app (`ARQ-ADO-2`,
 * `ARQ-ADO-3`): la recomendada primero, «fijar la actual» siempre, y como mucho
 * cuatro (lo que admite la pregunta). Una sola opción sería una decisión disfrazada.
 */
export function architectureAlternatives(detection) {
  const web = detection.kind === "web";
  let ordered;
  if (web) ordered = detection.shape === "fsd" ? ["fsd@2.1", "bulletproof-react"] : ["bulletproof-react", "fsd@2.1"];
  else if (detection.shape === "hexagonal") ordered = ["hexagonal", "clean"];
  else if (detection.shape === "capas") ordered = ["clean", "onion"];
  else if (detection.shape === "por-funcionalidad") ordered = ["vertical-slice", "modular-monolith"];
  else ordered = ["hexagonal", "modular-monolith"];
  return [...ordered, "current"];
}

/** Lo que entra al registro de lo existente si se elige `architecture`: lo que hoy ya la rompe, en palabras del propietario. */
export function baselineSummary(detection, architecture) {
  if (architecture === "current") return "nada: lo que hay queda como está";
  const count = detection.cross_feature.length + detection.catch_all.length;
  return count ? `lo que hoy no cumple (${count} cruces o carpetas mezcladas) queda registrado y sólo puede bajar` : "lo que hoy no cumple queda registrado y sólo puede bajar";
}

/** Lo que tiene que instalar y ejecutar la arquitectura en el ecosistema de la app, o null si no hay herramienta para él. */
export function toolFor(architecture, ecosystem) {
  const entry = ARCHITECTURES[architecture];
  const tool = entry?.tool ? TOOLS[entry.tool] : null;
  return tool && tool.ecosystems.includes(ecosystem) ? tool : null;
}


/** Las importaciones de una app a otra en todo el ecosistema: lo que fija «fijar la actual» del ecosistema. */
export function ecosystemCrossings(root) {
  const apps = ecosystemApps(root);
  return apps.flatMap((app) => detectAppArchitecture(root, app, apps).cross_app);
}
