/**
 * Perfil de ejecución de una unit de código: por qué es rutina o es control.
 *
 * El tier de quien trabaja una unit lo decidían el rol, el riesgo y el
 * `deliverable`; ninguno mira cuánto toca la unit, si su aceptación es
 * verificable ni si depende de una decisión de arquitectura. Sin eso el
 * orchestrator recibía un modelo correcto respecto de la matriz pero no podía
 * explicar por qué esa unit era rutina.
 *
 * El reparto de autoría es deliberado:
 *
 *   - Lo **observable** (`max_files_changed`, módulos, comandos, ruta) se deriva
 *     del `code_unit` persistido. Nadie lo escribe: un ejecutor no puede
 *     declararse capaz.
 *   - Lo **semántico** (`deterministic`, `ambiguity`, `architecture_dependency`)
 *     lo declara el planner, con justificación, porque el arnés no puede leerlo
 *     del código.
 *
 * Las reglas son cerradas y sin puntaje: `execution` sólo para código acotado,
 * explícito y verificable. Cualquier señal ausente o de mayor complejidad sube
 * a `control`. Equivocarse hacia control cuesta un modelo más caro; equivocarse
 * hacia execution cuesta un PASS que nadie midió.
 *
 * De 14.0.0 a 19.x la ruta `execution` era la *tarea básica* de la matriz de
 * modelos y bajaba el tier de quien la trabajaba. Desde 20.0.0 (M1) el modelo es
 * del rol y la ruta sólo dice cuánto control pide la unit.
 */

import { usageError } from "#core/error-class";
import { canonicalJson } from "#core/json";
import { p, t } from "#core/texts";

/**
 * 1.1.0: las rutas de prueba no cuentan como módulo. 1.0.0 contaba todas las
 * rutas de escritura, así que una unit con `src/` y su `test/` salía siempre
 * `multi-module` y casi ninguna llegaba a `execution`. Un perfil persistido
 * conserva la regla de su versión: cambiarla en silencio habría dejado de
 * coincidir con lo derivado y cada unit ya creada dejaría de leerse.
 */
/**
 * 1.2.0 (T1, 22.8.0): lo observable incluye el peso. Un archivo del write-set por
 * encima de `quality.structure.max_file_lines` que la unit planifica cambiar
 * queda en `scope.heavy_files` con sus líneas al planificar, y es una señal de
 * control (`heavy-file`): hacer crecer un archivo grande no es rutina. Se guarda
 * lo medido al planificar para que el perfil siga coincidiendo con lo derivado
 * aunque el archivo cambie después.
 */
export const EXECUTION_PROFILE_SCHEMA_VERSION = "1.2.0";
export const LEGACY_PROFILE_SCHEMA_VERSION = "1.0.0";
const MODULE_PROFILE_SCHEMA_VERSION = "1.1.0";
export const SUPPORTED_PROFILE_VERSIONS = Object.freeze([LEGACY_PROFILE_SCHEMA_VERSION, MODULE_PROFILE_SCHEMA_VERSION, EXECUTION_PROFILE_SCHEMA_VERSION]);
export const AMBIGUITY_LEVELS = Object.freeze(["low", "medium", "high"]);
export const EXECUTION_ROUTES = Object.freeze(["execution", "control"]);

/** Umbrales de una unit rutinaria. Por encima de cualquiera, la unit es control. */
export const ROUTINE_LIMITS = Object.freeze({ max_files_changed: 3, modules: 1 });

const SEMANTIC_KEYS = Object.freeze(["deterministic", "ambiguity", "architecture_dependency", "justification"]);
// Opcionales (PL1, 1.5.0): justifican una señal de la revisión del plan, cada una con su motivo.
const PLAN_KEYS = Object.freeze(["acceptance_isolated", "independent_of"]);
const MIN_REASON = 12;

/**
 * Módulo al que pertenece un patrón de escritura: el prefijo estático de la
 * ruta, sin el fichero final, limitado a dos segmentos. `src/work/a.mjs` y
 * `src/work/**` son el mismo módulo (`src/work`); `src/agents/**` es otro.
 */
export function moduleOf(pattern) {
  const segments = String(pattern).replaceAll("\\", "/").split("/").filter(Boolean);
  const fixed = [];
  for (const segment of segments) {
    if (/[*?]/.test(segment)) break;
    fixed.push(segment);
  }
  // Un último segmento con extensión es un fichero, no un directorio.
  if (fixed.length && fixed.length === segments.length && /\.[^./]+$/.test(fixed.at(-1))) fixed.pop();
  return fixed.slice(0, 2).join("/") || ".";
}

/**
 * ¿Es una ruta de prueba? Un segmento `test`, `tests` o `__tests__`, o un
 * fichero `*.test.*` / `*.spec.*`. Sirve para no contar como otro módulo la
 * prueba que acompaña al cambio: el límite de módulos mide el acoplamiento entre
 * partes del producto, no que el cambio traiga su prueba.
 */
export function isTestPath(pattern) {
  const segments = String(pattern).replaceAll("\\", "/").split("/").filter(Boolean);
  const file = segments.at(-1) ?? "";
  return segments.slice(0, -1).some((segment) => /^(?:tests?|__tests__)$/.test(segment))
    || /^(?:tests?|__tests__)$/.test(file)
    || /\.(?:test|spec)\.[^./]+$/.test(file);
}

function asBoolean(value, label) {
  if (typeof value === "boolean") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(t`EXECUTION-PROFILE-INVALID: ${label} debe ser true o false`);
}

/**
 * Lo que el planner declara. Cada señal es obligatoria: una ausente no se
 * rellena con un valor cómodo, porque un default cómodo es una unit rutinaria
 * que nadie evaluó.
 */
export function normalizeSemanticProfile(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error(t("EXECUTION-PROFILE-REQUIRED: una unit kind=code exige declarar deterministic, ambiguity, ",
      "architecture_dependency y justification (work:add --deterministic true|false --ambiguity low|medium|high ",
      "--architecture-dependency true|false --profile-justification TEXT)"));
  }
  const unknown = Object.keys(input).filter((key) => !SEMANTIC_KEYS.includes(key) && !PLAN_KEYS.includes(key));
  if (unknown.length) throw new Error(t`EXECUTION-PROFILE-INVALID: claves desconocidas: ${unknown.join(", ")}`);
  const missing = SEMANTIC_KEYS.filter((key) => input[key] === undefined || input[key] === null || input[key] === "");
  if (missing.length) throw new Error(t`EXECUTION-PROFILE-INCOMPLETE: falta ${missing.join(", ")}`);
  if (!AMBIGUITY_LEVELS.includes(input.ambiguity)) {
    throw new Error(t`EXECUTION-PROFILE-INVALID: ambiguity debe ser ${AMBIGUITY_LEVELS.join("|")}`);
  }
  if (typeof input.justification !== "string" || input.justification.trim().length < 12) {
    throw new Error(t("EXECUTION-PROFILE-INVALID: justification debe explicar la declaración en al menos 12 caracteres"));
  }
  return {
    deterministic: asBoolean(input.deterministic, "deterministic"),
    ambiguity: input.ambiguity,
    architecture_dependency: asBoolean(input.architecture_dependency, "architecture_dependency"),
    justification: input.justification.trim(),
    ...planJustifications(input),
  };
}

/** `acceptance_isolated` (el motivo) e `independent_of` (`[{ unit, reason }]`), validados; ausentes, nada. */
function planJustifications({ acceptance_isolated: isolated, independent_of: independent }) {
  const result = {};
  if (isolated !== undefined && isolated !== null) {
    if (typeof isolated !== "string" || isolated.trim().length < MIN_REASON) {
      throw new Error(t`EXECUTION-PROFILE-INVALID: acceptance_isolated es el motivo por el que la aceptación no lee lo que cambian las demás units, en al menos ${MIN_REASON} caracteres`);
    }
    result.acceptance_isolated = isolated.trim();
  }
  if (independent !== undefined && independent !== null) {
    if (!Array.isArray(independent) || independent.some((entry) => typeof entry?.unit !== "string" || !entry.unit.trim()
      || typeof entry?.reason !== "string" || entry.reason.trim().length < MIN_REASON)) {
      throw new Error(t`EXECUTION-PROFILE-INVALID: independent_of es una lista de { unit, reason }, con el motivo en al menos ${MIN_REASON} caracteres`);
    }
    const units = new Map(independent.map((entry) => [entry.unit.trim(), entry.reason.trim()]));
    if (units.size) result.independent_of = [...units].sort(([left], [right]) => left.localeCompare(right)).map(([unit, reason]) => ({ unit, reason }));
  }
  return result;
}

/** Lo que declaró el planner en un perfil guardado: la entrada con que se vuelve a derivar. */
export function semanticOf(profile) {
  return { deterministic: profile.acceptance?.deterministic, ambiguity: profile.ambiguity,
    architecture_dependency: profile.architecture_dependency, justification: profile.justification,
    ...(profile.acceptance?.isolated ? { acceptance_isolated: profile.acceptance.isolated.reason } : {}),
    ...(profile.independent_of ? { independent_of: profile.independent_of } : {}) };
}

/**
 * Lo que dice cada motivo, para quien lo lee. Un perfil guarda sólo el código (LG1, 1.8.1): hasta 1.8.0 guardaba esta
 * frase, en el idioma de quien planificó, y quien la leía en otro daba por cambiado el perfil.
 */
const REASONS = Object.freeze({
  "scope-wide": ({ scope }) => [t`scope-wide: max_files_changed ${scope.max_files_changed} supera ${ROUTINE_LIMITS.max_files_changed}`],
  "multi-module": ({ scope }) => [t`multi-module: toca ${scope.modules.length} módulos (${scope.modules.join(", ")})`],
  "acceptance-without-command": () => [t("acceptance-without-command: no hay comando de aceptación")],
  "acceptance-not-deterministic": () => [t("acceptance-not-deterministic: el planner no la declara verificable por comando")],
  "ambiguity-medium": ({ ambiguity }) => [t`ambiguity-${ambiguity}: la especificación no es inequívoca`],
  "ambiguity-high": ({ ambiguity }) => [t`ambiguity-${ambiguity}: la especificación no es inequívoca`],
  "architecture-dependency": () => [t("architecture-dependency: depende de una decisión de arquitectura")],
  "heavy-file": ({ scope }) => scope.heavy_files.map((file) => t`heavy-file: ${file.path} ${file.lines} líneas`),
  "bounded-scope": () => [t("bounded-scope: escritura acotada a un módulo y pocos archivos")],
  "deterministic-acceptance": () => [t("deterministic-acceptance: la aceptación se decide ejecutando un comando")],
  "explicit-spec": () => [t("explicit-spec: ambigüedad baja")],
  "no-architecture-dependency": () => [t("no-architecture-dependency: no depende de una decisión de arquitectura")],
});
const ROUTINE_REASONS = Object.freeze(["bounded-scope", "deterministic-acceptance", "explicit-spec", "no-architecture-dependency"]);

/** Los códigos de unos motivos guardados: el de una frase de antes de 1.8.1 es lo que va delante de los dos puntos. */
const reasonCodes = (reasons) => [...new Set((Array.isArray(reasons) ? reasons : []).map((reason) => String(reason).split(":", 1)[0]))];

/** Los motivos de un perfil, en el idioma de quien los lee. */
export const describeReasons = (profile) => reasonCodes(profile.reasons).flatMap((code) => REASONS[code](profile));

/** Códigos de las señales que llevan una unit a control; vacío significa rutina. */
function controlSignals({ scope, acceptance, ambiguity, architecture_dependency: architecture }) {
  return [
    scope.max_files_changed > ROUTINE_LIMITS.max_files_changed && "scope-wide",
    scope.modules.length > ROUTINE_LIMITS.modules && "multi-module",
    !acceptance.commands.length && "acceptance-without-command",
    !acceptance.deterministic && "acceptance-not-deterministic",
    ambiguity !== "low" && `ambiguity-${ambiguity}`,
    architecture && "architecture-dependency",
    scope.heavy_files?.length > 0 && "heavy-file",
  ].filter(Boolean);
}

/** Los archivos pesados medidos al planificar, en orden y sólo con ruta y líneas. */
function normalizeHeavyFiles(files) {
  if (!Array.isArray(files) || files.some((file) => typeof file?.path !== "string" || !Number.isInteger(file?.lines))) {
    throw usageError(t("EXECUTION-PROFILE-INVALID: scope.heavy_files debe ser una lista de { path, lines }"));
  }
  return files.map(({ path, lines }) => ({ path, lines })).sort((left, right) => left.path.localeCompare(right.path));
}

/**
 * Perfil completo de una unit de código: lo observable sale del `code_unit`,
 * lo semántico de lo que declara el planner, y la ruta y sus motivos de ambos.
 */
export function deriveExecutionProfile(codeUnit, semantic, { version = EXECUTION_PROFILE_SCHEMA_VERSION, heavyFiles = [] } = {}) {
  if (!SUPPORTED_PROFILE_VERSIONS.includes(version)) {
    throw new Error(t`EXECUTION-PROFILE-INVALID: schema_version desconocida ${JSON.stringify(version)}`);
  }
  if (!codeUnit?.scope || !codeUnit?.acceptance) {
    throw new Error(t("EXECUTION-PROFILE-INVALID: el perfil se deriva de un code_unit persistido"));
  }
  const declared = normalizeSemanticProfile(semantic);
  const unique = (paths) => [...new Set(paths.map(moduleOf))].sort();
  const writes = codeUnit.scope.write_paths;
  let scope;
  if (version === LEGACY_PROFILE_SCHEMA_VERSION) {
    scope = { max_files_changed: codeUnit.scope.max_files_changed, modules: unique(writes) };
  } else {
    const product = writes.filter((path) => !isTestPath(path));
    const tests = writes.filter(isTestPath);
    // Una unit sólo de pruebas sigue siendo una unit de un módulo, no de ninguno.
    scope = { max_files_changed: codeUnit.scope.max_files_changed,
      modules: unique(product.length ? product : tests), test_modules: product.length ? unique(tests) : [] };
    if (version === EXECUTION_PROFILE_SCHEMA_VERSION) scope.heavy_files = normalizeHeavyFiles(heavyFiles);
  }
  const profile = {
    schema_version: version,
    scope,
    acceptance: { deterministic: declared.deterministic, commands: [codeUnit.acceptance.test_command],
      ...(declared.acceptance_isolated ? { isolated: { reason: declared.acceptance_isolated } } : {}) },
    ambiguity: declared.ambiguity,
    architecture_dependency: declared.architecture_dependency,
    ...(declared.independent_of ? { independent_of: declared.independent_of } : {}),
  };
  const signals = controlSignals(profile);
  return {
    ...profile,
    route: signals.length ? "control" : "execution",
    reasons: signals.length ? signals : [...ROUTINE_REASONS],
    justification: declared.justification,
  };
}

/**
 * Un perfil persistido debe ser exactamente lo que el code_unit y la
 * declaración del planner producen. Lo comparan los lectores: si alguien edita
 * a mano la ruta o los archivos permitidos, el perfil deja de coincidir y la
 * unit no se lee, en vez de enrutarse por un dato que nadie derivó. Los motivos
 * se comparan por su código. `id` es la unit del perfil, para que el error diga
 * cuál es: al leer la cola, casi nunca es la que se pidió.
 */
export function assertExecutionProfile(profile, codeUnit, id = "work-item") {
  if (!profile || typeof profile !== "object" || Array.isArray(profile)) {
    throw usageError(t("EXECUTION-PROFILE-INVALID: execution_profile debe ser un objeto"));
  }
  // La regla es la de la versión con la que se declaró el perfil.
  const expected = deriveExecutionProfile(codeUnit, semanticOf(profile), { version: profile.schema_version, heavyFiles: profile.scope?.heavy_files ?? [] });
  if (canonicalJson(expected) !== canonicalJson({ ...profile, reasons: reasonCodes(profile.reasons) })) {
    throw new Error(t(p`EXECUTION-PROFILE-STALE: el execution_profile de ${id} no coincide con lo que derivan su code_unit y la declaración del planner; `,
      "los valores observables y la ruta no se escriben a mano"));
  }
  return profile;
}

/**
 * Ruta con la que se delega una unit.
 *
 * Una unit que no es de código no tiene perfil y conserva el tier del rol. Una
 * unit de código anterior a 5.5.0 no tiene perfil y nadie lo ha evaluado: se
 * enruta a control hasta que un planner lo declare, sin migrar la historia en
 * silencio y sin bloquear su lectura.
 */
export function resolveExecutionRoute(item) {
  if (item?.kind !== "code") return null;
  if (!item.execution_profile) {
    return { route: "control", source: "legacy-conservative", reasons: [t("legacy-unit-without-profile: ningún planner declaró su perfil")] };
  }
  return { route: item.execution_profile.route, source: "declared", reasons: describeReasons(item.execution_profile) };
}
