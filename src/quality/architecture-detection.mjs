import { readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import { projectTree } from "#core/project-boundary";
import { t } from "#core/texts";
import { appPath as at, ARCHITECTURES, declarationBases, ecosystemApps, NOT_UNITS, placementOf, titlesOf, toolConfigs } from "#quality/architecture";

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

/**
 * Lo planificado como si fuera un archivo (AQ1, 1.4.1): un literal es su ruta, y
 * un patrón, un archivo dentro de su parte fija (`src/features/fotos/**` →
 * `src/features/fotos/*`). Sólo dice qué carpetas va a tener la app.
 */
const plannedEntry = (path) => {
  if (!/[*?]/.test(path)) return path;
  const fixed = [];
  for (const segment of path.split("/")) { if (/[*?]/.test(segment)) break; fixed.push(segment); }
  return fixed.length ? `${fixed.join("/")}/*` : null;
};

/** El directorio de código de la app: su `src/` si lo tiene, o si lo planificado lo crea. */
const codeBase = (app, planned = []) => ([...app.files, ...planned].some((path) => path.startsWith(at(app.directory, "src/"))) ? at(app.directory, "src") : app.directory);

/**
 * Las carpetas de primer nivel del código de la app, con cuántos archivos tiene
 * cada una dentro (directos y en total) y cuántas rutas planificadas caen en ella
 * (AQ1, 1.4.1): una carpeta sólo planificada cuenta para la forma, no como código.
 */
function topFolders(app, planned = []) {
  const base = codeBase(app, planned);
  const prefix = base === "." ? "" : `${base}/`;
  const folders = new Map();
  const count = (path, field) => {
    if (!path.startsWith(prefix)) return;
    const rest = path.slice(prefix.length).split("/");
    if (rest.length < 2 || NOT_UNITS.has(rest[0])) return;
    const entry = folders.get(rest[0]) ?? { name: rest[0], path: `${prefix}${rest[0]}`, direct: 0, total: 0, planned: 0 };
    entry[field] += 1;
    if (field === "total" && rest.length === 2) entry.direct += 1;
    folders.set(rest[0], entry);
  };
  for (const path of app.files) count(path, "total");
  for (const path of planned) count(path, "planned");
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

const DOCUMENT = /\.(?:md|mdx|markdown|txt|rst|adoc)$/i;
const STRUCTURE_HEADING = /arquitectura|architecture|estructura|structure|carpetas|folders|directorios|directories|organizaci[oó]n del c[oó]digo|project layout/i;
const HEADING = /^(#{1,6})\s+(.*)$/;
// Una ubicación de código: una ruta con un tramo `src/` y algo detrás.
const LOCATION = /(?<![\w@.\/-])((?:\.\/)?(?:[\w@.-]+\/)*src(?:\/[\w@.[\]-]+)+)\/?/g;
const KIND_ORDER = ["arquitectura", "adr", "readme", "contribucion"];

/**
 * Qué clase de documento declarado es `relative` (relativa a su base), o null:
 * `arquitectura` y `adr` se leen enteros; `readme` y `contribucion`, sólo por sus
 * secciones de estructura.
 */
function documentKind(relative) {
  if (!DOCUMENT.test(relative)) return null;
  if (/^architecture\.md$/i.test(relative) || /^docs\/architecture/i.test(relative)) return "arquitectura";
  if (/^(?:docs\/adr|doc\/adr|adr)\//i.test(relative)) return "adr";
  if (/^readme\.md$/i.test(relative)) return "readme";
  if (/^contributing\.md$/i.test(relative)) return "contribucion";
  return null;
}

/** Las líneas que se leen de un documento: todas, o las de sus secciones de estructura. Cada una con su número. */
function declaredLines(text, kind) {
  const lines = text.split(/\r?\n/).map((line, index) => ({ line, number: index + 1 }));
  if (kind === "arquitectura" || kind === "adr") return lines;
  const read = [];
  let within = null;
  for (const entry of lines) {
    const heading = HEADING.exec(entry.line);
    if (heading && (within === null || heading[1].length <= within)) within = STRUCTURE_HEADING.test(heading[2]) ? heading[1].length : null;
    if (within !== null) read.push(entry);
  }
  return read;
}

/** La ruta del proyecto de una ubicación que describe un documento, o null si no se sabe de qué app es. */
function locationPath(token, app, inApp) {
  const value = posix.normalize(token.replace(/^\.\//, ""));
  if (app.directory !== "." && value.startsWith(`${app.directory}/`)) return value;
  if (value.startsWith("src/") && (inApp || app.directory === ".")) return at(app.directory, value);
  return null;
}

/**
 * Lo que los documentos del proyecto declaran sobre la arquitectura de una app
 * (P1, 1.0.23): de la app y de la raíz, cada arquitectura del catálogo que
 * nombran (por su título o sus nombres conocidos, la primera mención de cada
 * una) y las ubicaciones de código que describen, todo con `ruta:línea`. Un
 * documento de estructura que no nombra ninguna es «organización propia»
 * (`own`, su `ruta:línea`). Casar nombres en prosa es adivinar por strings: se
 * acepta porque no hay modelo estructurado que lo sepa, y el resultado es
 * evidencia que ve el propietario, nunca una decisión.
 */
export function declaredDocuments(root, app, files = projectTree(root).files) {
  const documents = [];
  for (const base of declarationBases(app.directory)) {
    const prefix = base === "." ? "" : `${base}/`;
    const candidates = files.filter((path) => path.startsWith(prefix)).map((path) => ({ path, kind: documentKind(path.slice(prefix.length)) }))
      .filter((entry) => entry.kind).sort((left, right) => KIND_ORDER.indexOf(left.kind) - KIND_ORDER.indexOf(right.kind) || left.path.localeCompare(right.path));
    for (const { path, kind } of candidates) {
      const stat = statSync(join(root, path), { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.size > MAX_BYTES) continue;
      const lines = declaredLines(readFileSync(join(root, path), "utf8"), kind);
      if (!lines.length) continue;
      const architectures = [];
      const locations = [];
      for (const { line, number } of lines) {
        for (const [id, entry] of Object.entries(ARCHITECTURES)) {
          // «Fijar la actual» no es una arquitectura que un documento pueda nombrar.
          if (id === "current") continue;
          if (!architectures.some((known) => known.architecture === id) && [...titlesOf(id), ...entry.known_as].some((name) => (typeof name === "string" ? line.includes(name) : name.test(line)))) {
            architectures.push({ architecture: id, evidence: `${path}:${number}` });
          }
        }
        for (const match of line.matchAll(LOCATION)) {
          const located = locationPath(match[1], app, base !== ".");
          if (located && !locations.some((known) => known.path === located)) locations.push({ path: located, evidence: `${path}:${number}` });
        }
      }
      // Un ADR que no nombra ninguna es otra decisión del equipo, no una descripción de la estructura.
      if (!architectures.length && kind === "adr") continue;
      documents.push({ path, kind, architectures, own: architectures.length ? null : `${path}:${lines[0].number}`, locations });
    }
  }
  return documents;
}

/** ¿Cabe una ubicación descrita en el contrato? Un fichero, si tiene sitio; una carpeta, si un sitio la contiene o está dentro de ella. */
function locationFits(contract, path) {
  if (/\.[\w]+$/.test(path.split("/").at(-1))) return placementOf(contract, path) !== null;
  return placementOf(contract, `${path}/**`) !== null || Object.values(contract.placement ?? {}).flat().some((glob) => glob.startsWith(`${path}/`));
}

/**
 * Lo que un documento declarado contradice del contrato de su app (P3, 1.0.23):
 * que nombre otra arquitectura (y no la elegida), o que describa un sitio para el
 * código que el contrato no tiene. Un ADR no se compara: registra una decisión
 * pasada y no se reescribe. «Fijar la actual» no nombra arquitectura: con ella
 * sólo cuentan las ubicaciones.
 */
export function documentContradictions(contract, document) {
  if (document.kind === "adr") return [];
  const contradictions = [];
  const named = document.architectures.map((entry) => entry.architecture);
  if (contract.architecture !== "current" && named.length && !named.includes(contract.architecture)) {
    contradictions.push({ kind: "arquitectura", architectures: named, evidence: document.architectures[0].evidence });
  }
  for (const location of document.locations) if (!locationFits(contract, location.path)) contradictions.push({ kind: "ubicacion", path: location.path, evidence: location.evidence });
  return contradictions;
}

/** Lo que el proyecto ya declaró de una app (P1, 1.0.23): sus documentos y las configuraciones que ya hacen cumplir fronteras. */
export function declaredArchitecture(root, app, configs = toolConfigs(root, app.directory)) {
  return { documents: declaredDocuments(root, app),
    enforcement: configs.filter((entry) => entry.enforces).map(({ tool, name, path, evidence }) => ({ tool, name, path, evidence })) };
}

/**
 * La forma de una app y lo que ya la rompe (A2): las carpetas que mezclan de
 * todo, las importaciones entre funcionalidades y las que salen hacia otra app.
 * Todo con evidencia `ruta:línea`. Con lo que el proyecto ya declaró (P1,
 * 1.0.23) y las configuraciones de herramientas que ya tiene (`configs`, que usa
 * la propuesta para decir qué comprobará cada alternativa).
 *
 * `planned` (AQ1, 1.4.1): las rutas que escriben las units abiertas de la app.
 * Cuentan como evidencia de carpetas, con su procedencia, para que la
 * recomendación vea hacia dónde crece la app y una app aún sin código la tenga;
 * nunca como código que leer.
 */
export function detectAppArchitecture(root, app, apps = ecosystemApps(root), { planned = [] } = {}) {
  const entries = planned.map(plannedEntry).filter(Boolean);
  const folders = topFolders(app, entries);
  const { shape, partial = false } = detectShape(folders.map((folder) => folder.name));
  const catchAll = folders.filter((folder) => CATCH_ALL.has(folder.name) && folder.direct >= CATCH_ALL_FILES)
    .map((folder) => ({ folder: folder.path, files: folder.direct, evidence: `${app.files.find((path) => path.startsWith(`${folder.path}/`))}:1` }));
  const base = codeBase(app, entries);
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
  const configs = toolConfigs(root, app.directory);
  return { app: app.directory, ecosystem: app.ecosystem, kind: appKind(root, app, entries), shape, partial,
    folders: folders.map(({ name, path, total, planned: count }) => ({ name, path, files: total, ...(count ? { planned: count } : {}) })),
    catch_all: catchAll, cross_feature: crossFeature, cross_app: crossApp, declared: declaredArchitecture(root, app, configs), configs, planned: [...planned].sort() };
}

/** ¿Es una app web o un servicio? Lo dicen sus dependencias, o sus carpetas si no las declara. */
function appKind(root, app, planned = []) {
  if (app.ecosystem !== "npm") return t("servicio");
  const manifest = (() => { try { return JSON.parse(readFileSync(join(root, at(app.directory, "package.json")), "utf8")); } catch { return {}; } })();
  const names = Object.keys({ ...(manifest.dependencies ?? {}), ...(manifest.devDependencies ?? {}) });
  if (names.some((name) => ["react", "vue", "svelte", "@angular/core", "vite", "next", "nuxt", "solid-js", "preact"].includes(name))) return "web";
  return topFolders(app, planned).some((folder) => ["components", "pages", "widgets", "views"].includes(folder.name)) ? "web" : "servicio";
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
  // Lo que el proyecto ya documentó va primero (P2, 1.0.23): una arquitectura del catálogo, o su organización propia.
  const named = [...new Set(detection.declared.documents.flatMap((document) => document.architectures.map((entry) => entry.architecture)))];
  if (named.length) return [...[...new Set([...named, ...ordered])].slice(0, 3), "current"];
  if (detection.declared.documents.some((document) => document.own)) return ["current", ...ordered];
  return [...ordered, "current"];
}

/**
 * El documento que declara `architecture` para la app, con la `ruta:línea` de su
 * primera mención; para `current`, el primero que describe una organización
 * propia. null si ninguno.
 */
export function declaredBy(detection, architecture) {
  for (const document of detection.declared.documents) {
    if (architecture === "current" && document.own) return { kind: document.kind, evidence: document.own };
    const mention = document.architectures.find((entry) => entry.architecture === architecture);
    if (mention) return { kind: document.kind, evidence: mention.evidence };
  }
  return null;
}

/** Lo que entra al registro de lo existente si se elige `architecture`: lo que hoy ya la rompe, en palabras del propietario. */
export function baselineSummary(detection, architecture) {
  if (architecture === "current") return t("nada: lo que hay queda como está");
  const count = detection.cross_feature.length + detection.catch_all.length;
  return count ? t`lo que hoy no cumple (${count} cruces o carpetas mezcladas) queda registrado y sólo puede bajar` : t("lo que hoy no cumple queda registrado y sólo puede bajar");
}


/** Las importaciones de una app a otra en todo el ecosistema: lo que fija «fijar la actual» del ecosistema. */
export function ecosystemCrossings(root) {
  const apps = ecosystemApps(root);
  return apps.flatMap((app) => detectAppArchitecture(root, app, apps).cross_app);
}
