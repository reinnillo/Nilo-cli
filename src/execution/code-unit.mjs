import { usageError } from "#core/error-class";
import { UNIT_REF, UPPER_ID, describePattern } from "#core/json";
import { safeRelativePath, scopedRelativePath } from "#core/paths";
import { either, p, t } from "#core/texts";

/**
 * Unit de código: el contrato que recibe un implementador antes de tocar nada.
 *
 * La unit de trabajo (`work-items`) declara riesgo, write-set y aceptación en
 * prosa; sirve para gobernar, no para implementar. Lo que falta cuando se
 * delega la implementación a un agente es lo que aquí se exige: qué entra, qué
 * sale, qué invariantes no pueden romperse y qué comprobación decide si está
 * hecho. Sin eso el auditor no tiene contra qué comparar y el reporte degenera
 * en "no funciona".
 *
 * Por eso la validación acumula todos los errores en vez de fallar en el
 * primero: quien escribe la unit la corrige de una pasada, y una unit a medias
 * no llega nunca al implementador.
 */

export const CODE_UNIT_SCHEMA_VERSION = "1.0.0";


/**
 * `parseCommand` vive en `execution.mjs` junto al carril gobernado entero
 * (claims, políticas de red, resolución de ejecutable, spawn). Importarlo sólo
 * para tokenizar arrastraría esa cadena a la validación de la unit, que debe
 * poder correr sin proyecto ni IO. Aquí se rechaza la sintaxis de shell por
 * patrón; la tokenización real la sigue haciendo el ejecutor.
 */
/** Lo que sólo entiende un shell: los comandos del proyecto corren sin él. */
export const SHELL_SYNTAX = /[|&;<>$`\n\r\0]/;

/**
 * Un write-set que abarca el repositorio entero no acota nada: no es alcance.
 *
 * La comparación se hace sobre la forma normalizada (`normalizeGlob`), porque
 * si no bastaba con escribir el mismo alcance de otra manera para esquivar la
 * guarda: `**\/**` y `**` nombran lo mismo, y `*\/**` nombra todo lo que vive
 * dentro de cualquier directorio, que en un repositorio real es el repositorio.
 * Un corpus de formas reales encontró justo esa evasión.
 */
const WHOLE_REPOSITORY = new Set([".", "./", "*", "**", "**/*", "./**", "./*", "./**/*", "*/**", "*/**/*"]);

/**
 * La expansión de llaves (`src/**\/*.{ts,tsx}`) no está soportada, y no puede
 * fallar en silencio. Escapada como literal, un patrón así no nombra ningún
 * fichero real: la unit parece válida, pasa la revisión y luego bloquea todo
 * cambio como "fuera del write-set". Se rechaza en la revisión, nombrando la
 * alternativa: una entrada por alternativa.
 */
const BRACE_SYNTAX = /[{}]/;

function braceAlternatives(pattern) {
  const parts = /^([^{}]*)\{([^{}]+)\}([^{}]*)$/.exec(pattern);
  if (!parts) return [];
  return parts[2].split(",").map((option) => `${parts[1]}${option.trim()}${parts[3]}`).filter((entry) => entry.trim());
}

/**
 * Qué hace la unit (F1, 22.8.0): `change` cambia el comportamiento (lo de
 * siempre, y lo que se lee sin el campo); `refactor` cambia la estructura y
 * conserva el comportamiento. La reorganización no se decía en ningún sitio:
 * toda unit se juzgaba como funcionalidad y su aceptación sólo corría sobre el
 * candidato, así que no podía probar que conservaba nada.
 */
export const CODE_UNIT_INTENTS = Object.freeze(["change", "refactor"]);

/** Lo que una reorganización declara que no hace: el comportamiento no cambia. En el idioma en que se escriba la unit. */
const PRESERVES_BEHAVIOR = /cambiar el comportamiento|chang(?:e|es|ing) (?:the |any |its )?(?:\w+ )?behaviou?r/i;

/**
 * Una salida que declara comportamiento nuevo (una funcionalidad, una ruta, una
 * pantalla...) no es de una reorganización. Partir un archivo en otros nuevos sí
 * lo es: los archivos no son comportamiento. La prueba de que conserva lo que
 * hacía la da la aceptación en la base y en el candidato, no este texto.
 */
const NEW_BEHAVIOR = /\b(?:funcionalidad|comportamiento|capacidad|endpoint|ruta|pantalla|opci[oó]n|campo|comando|flag)\s+nuev[oa]s?\b|\bnuev[oa]s?\s+(?:funcionalidad|comportamiento|capacidad|endpoint|ruta|pantalla|opci[oó]n|campo|comando|flag)\b|\bnew\s+(?:\w+\s+)?(?:feature|functionality|behaviou?r|capability|endpoint|route|screen|page|option|field|command|flag)s?\b/i;

const SHAPE = Object.freeze({
  "": ["id", "title", "intent", "objective", "scope", "contract", "implementation_guidance", "acceptance", "external_contract_refs"],
  objective: ["outcome", "non_goals"],
  scope: ["read_paths", "write_paths", "forbidden_paths", "max_files_changed"],
  contract: ["inputs", "outputs", "invariants", "edge_cases"],
  implementation_guidance: ["required", "forbidden", "references"],
  acceptance: ["checks", "test_command", "runner", "visual_evidence"],
});

function objectAt(value, label, errors) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    errors.push(t`${label || t("la unit")} debe ser un objeto`);
    return null;
  }
  const allowed = SHAPE[label] ?? [];
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) errors.push(t`${label ? `${label}.` : ""}${key} es una clave desconocida`);
  }
  return value;
}

function textAt(value, label, minimum, errors) {
  if (typeof value !== "string" || value.trim().length < minimum) {
    errors.push(t`${label} debe ser texto de al menos ${minimum} caracteres útiles`);
    return null;
  }
  return value.trim();
}

function repeated(list) {
  const seen = new Set();
  const twice = new Set();
  for (const value of list) {
    if (seen.has(value)) twice.add(value);
    else seen.add(value);
  }
  return [...twice];
}

function textListAt(value, label, minimum, errors) {
  if (!Array.isArray(value)) {
    errors.push(t`${label} debe ser una lista de textos no vacíos`);
    return [];
  }
  const list = [];
  value.forEach((entry, index) => {
    if (typeof entry !== "string" || !entry.trim()) errors.push(t`${label}[${index}] debe ser texto no vacío`);
    else list.push(entry.trim());
  });
  if (list.length < minimum) errors.push(t`${label} exige al menos ${minimum} entrada${either(minimum === 1, "", "s")}`);
  for (const duplicate of repeated(list)) errors.push(t`${label} repite la entrada: ${duplicate}`);
  return list;
}

function pathListAt(value, label, minimum, errors) {
  if (!Array.isArray(value)) {
    errors.push(t`${label} debe ser una lista de rutas relativas al proyecto`);
    return [];
  }
  const list = [];
  value.forEach((entry, index) => {
    try {
      const path = scopedRelativePath(entry, `${label}[${index}]`);
      if (BRACE_SYNTAX.test(path)) {
        const alternatives = braceAlternatives(path);
        errors.push(t(p`${label}[${index}] usa expansión de llaves, sintaxis no soportada por el alcance: ${path}`,
          `; declara una entrada por alternativa`)
          + (alternatives.length ? ` (${alternatives.join(t(" y "))})` : ""));
      }
      list.push(path);
    } catch (error) {
      errors.push(error.message);
    }
  });
  if (list.length < minimum) errors.push(t`${label} exige al menos ${minimum} ruta${either(minimum === 1, "", "s")}`);
  for (const duplicate of repeated(list)) errors.push(t`${label} repite la ruta: ${duplicate}`);
  return list;
}

/**
 * Forma canónica de un patrón antes de traducirlo.
 *
 * Dos escrituras distintas del mismo alcance tienen que decidir igual, y las
 * dos que un corpus de formas reales encontró rotas son las que aquí se
 * arreglan:
 *
 * - Barra final (`src/**\/`). El escritor la pone para decir "el directorio";
 *   sin normalizar exige un nombre vacío detrás y no nombra NADA, así que todo
 *   cambio dentro del write-set se reporta como violación. La rama sin comodín
 *   ya la recortaba, de modo que esto sólo extiende una regla existente.
 * - `**` repetido (`a/**\/**\/b`). Cada `**` absorbe cero o más segmentos, así
 *   que la repetición es redundante; sin colapsarla cada `/**\/` aportaba una
 *   barra obligatoria y `a/b` dejaba de casar.
 *
 * Colapsar y recortar nunca amplía el conjunto de rutas más allá de lo que la
 * forma equivalente ya autorizaba: `a/**\/**\/b` pasa a decidir como `a/**\/b`.
 */
function normalizeGlob(glob) {
  const trimmed = glob.replace(/\/+$/, "");
  if (!trimmed.includes("**")) return trimmed;
  return trimmed
    .split("/")
    .filter((segment, index, all) => !(segment === "**" && all[index - 1] === "**"))
    .join("/");
}

/*
 * Relaciones entre patrones (20.1.0, R1).
 *
 * Contención («todo lo que nombra P lo nombra también E») y cruce («hay una
 * ruta que nombran los dos») se deciden con la misma semántica que
 * `pathMatchesPattern`, segmento a segmento: `*` y `?` dentro de un segmento,
 * `**` como segmento entero para cero o más, y un patrón sin comodines nombra
 * su fichero o todo lo que cuelga de él (lleva un `**` implícito al final).
 * Antes se aproximaban por prefijo literal o con una ruta sonda: un patrón no
 * cabía en sí mismo y `src/x/*\/y.css` reservaba `src/x` entero.
 *
 * Un `**` pegado a otro texto (`src/**.css`) cruza barras sin ser un segmento.
 * No se modela: donde la respuesta afirma algo se toma la lectura que no la
 * hace mentir. Para el cruce es `**` (puede tocarlo todo); como envoltura, `*`
 * (nombra menos); como contenido, `**` (nombra más).
 *
 * Un literal como contenido (`src/x/logo/y.css` dentro de `src/x/*\/y.css`)
 * nombra el fichero que escribe, no un subárbol: es lo que el autor quiere decir
 * y la forma en que un work-item con comodín se concreta en su code_unit. Como
 * envoltura o en un cruce conserva su subárbol, que es lo que el matcher le da.
 */
const GLOBSTAR = Symbol("**");

function patternSegments(pattern, role) {
  const glob = normalizeGlob(String(pattern ?? "").replaceAll("\\", "/"));
  const segments = glob.split("/").map((segment) => (segment === "**" ? GLOBSTAR
      : segment.includes("**") ? (role === "envelope" ? segment.replace(/\*+/g, "*") : GLOBSTAR) : segment));
  return /[*?]/.test(glob) || role === "content" ? segments : [...segments, GLOBSTAR];
}

/** Memoiza `step(i, j)` sobre dos secuencias: las dos relaciones son la misma recursión con distinta regla. */
function relate(left, right, step) {
  const memo = new Map();
  const visit = (i, j) => {
    const key = i * (right.length + 1) + j;
    if (!memo.has(key)) memo.set(key, step(i, j, visit));
    return memo.get(key);
  };
  return visit(0, 0);
}

/** ¿Hay un texto que casen los dos segmentos (`*`, `?` y literales)? */
function segmentsIntersect(left, right) {
  return relate(left, right, (i, j, visit) => {
    if (i === left.length && j === right.length) return true;
    if (left[i] === "*") return visit(i + 1, j) || (j < right.length && visit(i, j + 1));
    if (right[j] === "*") return visit(i, j + 1) || (i < left.length && visit(i + 1, j));
    if (i === left.length || j === right.length) return false;
    return (left[i] === "?" || right[j] === "?" || left[i] === right[j]) && visit(i + 1, j + 1);
  });
}

/** ¿Casa `outer` todo texto que casa `inner`? */
function segmentContains(outer, inner) {
  return relate(outer, inner, (i, j, visit) => {
    if (i === outer.length) return j === inner.length;
    if (outer[i] === "*") return visit(i + 1, j) || (j < inner.length && visit(i, j + 1));
    if (j === inner.length || inner[j] === "*") return false;
    if (outer[i] === "?") return visit(i + 1, j + 1);
    return inner[j] === outer[i] && visit(i + 1, j + 1);
  });
}

/** ¿Pueden dos patrones nombrar el mismo fichero? Lo usan las reservas, los claims, ui-paths y la revisión de #75. */
export function patternsIntersect(left, right) {
  const a = patternSegments(left, "cross");
  const b = patternSegments(right, "cross");
  return relate(a, b, (i, j, visit) => {
    if (i === a.length && j === b.length) return true;
    if (a[i] === GLOBSTAR) return visit(i + 1, j) || (j < b.length && visit(i, j + 1));
    if (b[j] === GLOBSTAR) return visit(i, j + 1) || (i < a.length && visit(i + 1, j));
    if (i === a.length || j === b.length) return false;
    return segmentsIntersect(a[i], b[j]) && visit(i + 1, j + 1);
  });
}

/**
 * ¿Nombra `envelope` todo lo que nombra `pattern`? Un patrón cabe en sí mismo.
 * Con `subtree`, un literal como contenido conserva su subárbol: lo que decide
 * si un alcance amplía al otro no puede suponer que un literal es un fichero.
 */
export function patternContains(envelope, pattern, { subtree = false } = {}) {
  const outer = patternSegments(envelope, "envelope");
  const inner = patternSegments(pattern, subtree ? "cross" : "content");
  return relate(outer, inner, (i, j, visit) => {
    if (i === outer.length) return j === inner.length;
    if (outer[i] === GLOBSTAR) return visit(i + 1, j) || (j < inner.length && visit(i, j + 1));
    if (j === inner.length || inner[j] === GLOBSTAR) return false;
    return segmentContains(outer[i], inner[j]) && visit(i + 1, j + 1);
  });
}

/**
 * Coincidencia de una ruta contra un patrón de alcance.
 *
 * Un patrón sin comodines nombra un fichero o un directorio; el segundo caso es
 * el habitual en un write-set (`src`), así que un prefijo de directorio cuenta
 * como coincidencia y `src2/x` no se cuela por comparación de cadenas.
 */
export function pathMatchesPattern(path, pattern) {
  return compilePathPattern(pattern)(path);
}

/**
 * El patrón ya traducido: una función que dice si una ruta casa con él, con la
 * regla de `pathMatchesPattern`. Quien prueba muchas rutas contra los mismos
 * patrones (lo sin dueño contra cada reserva, RD2 1.6.0) lo traduce una vez.
 */
export function compilePathPattern(pattern) {
  const glob = normalizeGlob(String(pattern ?? "").replaceAll("\\", "/"));
  if (!glob) return () => false;
  const normalized = (path) => String(path ?? "").replaceAll("\\", "/");
  if (!/[*?]/.test(glob)) {
    const prefix = `${glob.replace(/\/+$/, "")}/`;
    return (path) => {
      const value = normalized(path);
      return Boolean(value) && (value === glob || value.startsWith(prefix));
    };
  }
  // `**` entre barras absorbe CERO o mas segmentos: `src/**/*.mjs` nombra
  // tambien `src/index.mjs`, que es lo que produce cualquier glob estandar.
  // Traducirlo como `.*` deja la barra intermedia literal y exige al menos un
  // directorio, asi que `/**/` y un `**/` inicial llevan sentinel propio,
  // distinto del de `**` suelto, y se marcan antes de escapar. El `**` suelto
  // (`src/**`, `**`) conserva su traduccion.
  const expression = glob
    .replace(/^\*\*\//, "\u0002")
    .replaceAll("/**/", "\u0001")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replaceAll("**", "\u0000")
    .replaceAll("*", "[^/]*")
    .replaceAll("?", "[^/]")
    .replaceAll("\u0000", ".*")
    .replaceAll("\u0001", "(?:/.*)?/")
    .replaceAll("\u0002", "(?:.*/)?");
  const matcher = new RegExp(`^${expression}$`);
  return (path) => {
    const value = normalized(path);
    return Boolean(value) && (value === glob || matcher.test(value));
  };
}

/**
 * ¿Nombra este patrón el proyecto entero (`**`, `*`, `*.md`)? Lo es el que no
 * tiene ningún directorio literal antes de su primer comodín: un alcance así no
 * acota nada.
 */
export function isWholeProjectPattern(pattern) {
  const glob = String(pattern);
  const wildcard = glob.search(/[?*]/);
  return wildcard !== -1 && glob.slice(0, wildcard).replace(/\/+$/, "") === "";
}

/**
 * ¿Cabe cada ruta de `paths` dentro de `envelope`? Lo usan la alineación del
 * code_unit con su work-item y el ámbito del bloque que contiene la unit.
 */
export function scopeFitsWorkSet(envelope, paths) {
  return paths.every((path) => envelope.some((workPath) => patternContains(workPath, path)));
}

/**
 * ¿Amplía `after` a `before` sin estrecharlo en nada (C1, 20.1.0)? Lee y escribe
 * todo lo que leía y escribía, no prohíbe nada que no prohibiera y admite al
 * menos tantos ficheros. Una entrega que cumplía `before` cumple `after`, así
 * que cambiar sólo eso no invalida lo entregado. Lo que no se pueda probar más
 * amplio cuenta como estrecharlo.
 */
export function scopeWidens(before, after) {
  const covers = (envelope, paths) => paths.every((path) => envelope.some((pattern) => patternContains(pattern, path, { subtree: true })));
  return covers(after.read_paths, before.read_paths) && covers(after.write_paths, before.write_paths)
    && covers(before.forbidden_paths, after.forbidden_paths) && after.max_files_changed >= before.max_files_changed;
}

/**
 * Un forbidden que recorta un write no es ambigüedad sino la forma normal de
 * acotar: `src/**` menos `src/migrations/**` dice exactamente lo que el autor
 * quiere y prohibirlo dejaba `forbidden_paths` sin uso posible. La precedencia
 * no está en duda —`verifyDiffScope` da siempre la palabra al forbidden—, así
 * que sólo queda contradicción cuando el write nace muerto: un forbidden que
 * contiene todo lo que el write autorizaba. El recorte parcial no es error,
 * pero se dice (R2, 20.1.0): quien planifica ve qué parte del write no podrá
 * escribirse antes de delegar, no en la auditoría.
 */
function forbiddenCancelsWrite(write, forbidden) {
  return patternContains(forbidden, write);
}

/** Cada par write/forbidden que se cruza sin anularse: el forbidden recorta ese write. */
function scopeTrims(writePaths, forbiddenPaths) {
  return writePaths.flatMap((write) => forbiddenPaths
    .filter((forbidden) => patternsIntersect(write, forbidden) && !forbiddenCancelsWrite(write, forbidden))
    .map((forbidden) => ({ write, forbidden,
      note: t`scope.forbidden_paths ${forbidden} recorta scope.write_paths ${write}: lo que caiga en ${forbidden} no se podrá escribir` })));
}

function reviewScope(scope, errors) {
  const value = objectAt(scope, "scope", errors) ?? {};
  const readPaths = pathListAt(value.read_paths, "scope.read_paths", 1, errors);
  const writePaths = pathListAt(value.write_paths, "scope.write_paths", 1, errors);
  const forbiddenPaths = pathListAt(value.forbidden_paths, "scope.forbidden_paths", 0, errors);
  const maximum = value.max_files_changed;
  if (!Number.isInteger(maximum) || maximum < 1 || maximum > MAX_DELIVERY_FILES) {
    errors.push(t`scope.max_files_changed debe ser un entero entre 1 y ${MAX_DELIVERY_FILES}`);
  }
  for (const write of writePaths) {
    if (WHOLE_REPOSITORY.has(normalizeGlob(write))) {
      errors.push(t`scope.write_paths abarca todo el repositorio: ${write}`);
    }
    for (const forbidden of forbiddenPaths) {
      if (forbiddenCancelsWrite(write, forbidden)) {
        errors.push(t`scope.forbidden_paths ${forbidden} anula por completo scope.write_paths ${write}`);
      }
    }
  }
  return { read_paths: readPaths, write_paths: writePaths, forbidden_paths: forbiddenPaths, max_files_changed: maximum,
    trims: scopeTrims(writePaths, forbiddenPaths) };
}

function reviewGuidance(guidance, errors) {
  const value = objectAt(guidance, "implementation_guidance", errors) ?? {};
  const required = textListAt(value.required, "implementation_guidance.required", 0, errors);
  const forbidden = textListAt(value.forbidden, "implementation_guidance.forbidden", 0, errors);
  const references = textListAt(value.references, "implementation_guidance.references", 0, errors);
  for (const entry of required) {
    if (forbidden.includes(entry)) {
      errors.push(t`implementation_guidance exige y prohíbe lo mismo: ${entry}`);
    }
  }
  return { required, forbidden, references };
}

function reviewAcceptance(acceptance, errors) {
  const value = objectAt(acceptance, "acceptance", errors) ?? {};
  const checks = textListAt(value.checks, "acceptance.checks", 1, errors);
  const command = textAt(value.test_command, "acceptance.test_command", 1, errors);
  // El rechazo dice la forma que se acepta (E2, 20.1.0): sin ella se reintentaba a ciegas.
  if (command && SHELL_SYNTAX.test(command)) {
    errors.push(t("acceptance.test_command no puede usar shell (| & ; < > $ `): corre sin shell desde la raíz del proyecto. ",
      "Para otro directorio, el flag del runner (npm --prefix DIR test, pnpm -C DIR test, node --test DIR/x.test.mjs); ",
      "para varios pasos, cada uno como validación del proyecto en quality.validations con su cwd"));
  }
  let visual = {};
  if (value.visual_evidence !== undefined) {
    try {
      const directory = safeRelativePath(value.visual_evidence, "acceptance.visual_evidence");
      if (!directory || /[*?{}]/.test(directory)) throw new Error(t("acceptance.visual_evidence debe nombrar un directorio concreto dentro del proyecto"));
      visual = { visual_evidence: directory };
    } catch (error) { errors.push(error.message); }
  }
  if (value.runner === undefined) return { checks, test_command: command, ...visual };
  // Desde 13.0.0 todo corre en el host: `runner: host`, que pedían las units que
  // necesitaban el host con Docker, se lee y no cambia nada.
  if (value.runner !== "host") errors.push(t("acceptance.runner sólo admite host: la prueba corre siempre en el host y el campo no cambia nada"));
  return { checks, test_command: command, runner: "host", ...visual };
}

/** `intent` (F1, 22.8.0): una reorganización declara que no cambia el comportamiento y no promete salidas nuevas. */
function reviewIntent(value, { nonGoals, outputs }, errors) {
  if (value === undefined) return "change";
  if (!CODE_UNIT_INTENTS.includes(value)) { errors.push(t`intent debe ser ${CODE_UNIT_INTENTS.join(t(" o "))}`); return "change"; }
  if (value !== "refactor") return value;
  if (!nonGoals.some((goal) => PRESERVES_BEHAVIOR.test(goal))) {
    errors.push(t("una unit intent refactor declara en objective.non_goals «cambiar el comportamiento»: una reorganización conserva lo que hace"));
  }
  const novel = outputs.filter((output) => NEW_BEHAVIOR.test(output));
  if (novel.length) {
    errors.push(t(p`una unit intent refactor no tiene salidas nuevas en contract.outputs (${novel.join("; ")}): `,
      "lo nuevo va en una unit change que dependa de la reorganización"));
  }
  return value;
}

function reviewExternalContracts(value, errors) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) { errors.push(t("external_contract_refs debe ser una lista")); return []; }
  const refs = [];
  value.forEach((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) { errors.push(t`external_contract_refs[${index}] debe ser un objeto`); return; }
    const allowed = ["service_id", "contract_id", "required_aspects"];
    for (const key of Object.keys(entry)) if (!allowed.includes(key)) errors.push(t`external_contract_refs[${index}].${key} es una clave desconocida`);
    const service = typeof entry.service_id === "string" && UPPER_ID.test(entry.service_id) ? entry.service_id : null;
    const contract = typeof entry.contract_id === "string" && UPPER_ID.test(entry.contract_id) ? entry.contract_id : null;
    if (!service) errors.push(t`external_contract_refs[${index}].service_id inválido`);
    if (!contract) errors.push(t`external_contract_refs[${index}].contract_id inválido`);
    const aspects = textListAt(entry.required_aspects, `external_contract_refs[${index}].required_aspects`, 1, errors);
    if (service && contract) refs.push({ service_id: service, contract_id: contract, required_aspects: aspects });
  });
  for (const duplicate of repeated(refs.map((ref) => `${ref.service_id}/${ref.contract_id}`))) errors.push(t`external_contract_refs repite la referencia: ${duplicate}`);
  return refs;
}

/**
 * Revisa una unit de código sin lanzar. Devuelve la unit normalizada sólo
 * cuando no queda ningún error: media unit normalizada es peor que ninguna.
 */
/**
 * Rutas que un texto nombra literalmente.
 *
 * Los criterios y las invariantes son prosa, así que en general no se puede
 * decidir si una unit es cumplible. Lo que sí se puede es leer las rutas que
 * el propio texto nombra: cuando un criterio dice "tal fichero exporta tal
 * cosa", esa ruta tiene que estar en el write-set o el criterio pide algo que
 * la unit se prohíbe a sí misma.
 */
const LITERAL_PATH = /(?:^|[\s"'`(\[])((?:[\w.@-]+\/)+[\w.@-]+\.[A-Za-z0-9]{1,8})/g;

/**
 * Una invariante que nombra una ruta suele estar reforzando la prohibición, no
 * pidiendo que se toque: "no cambia src/legacy.mjs" dice exactamente lo que el
 * forbidden_paths ya dice. Avisar ahí sería ruido, y el ruido enseña a ignorar
 * los avisos.
 */
const REINFORCING = /\b(no|sin|nunca|jam[áa]s|ning[úu]n|ninguna|not|never|without|none|don't|doesn't)\b/i;

function literalPathsIn(text) {
  return [...String(text ?? "").matchAll(LITERAL_PATH)].map((match) => match[1].replaceAll("\\", "/"));
}

/**
 * Criterios que la unit no puede satisfacer sin salirse de su propio alcance.
 *
 * Es advertencia, no error: la heurística lee rutas literales y una unit puede
 * nombrar legítimamente un fichero que sólo lee. Pero cuando el criterio exige
 * tocar algo que el write-set no cubre —o que forbidden_paths prohíbe— el
 * implementador se estrella contra el alcance en la primera ronda, y eso ya
 * estaba escrito en la unit antes de delegarla.
 */
export function unfulfillableExpectations(unit) {
  const writePaths = unit?.scope?.write_paths ?? [];
  const forbidden = unit?.scope?.forbidden_paths ?? [];
  const warnings = [];
  const sources = [
    ...(unit?.acceptance?.checks ?? []).map((text) => ["acceptance.checks", text]),
    ...(unit?.contract?.invariants ?? []).map((text) => ["contract.invariants", text]),
  ];
  for (const [field, text] of sources) {
    if (REINFORCING.test(text)) continue;
    for (const path of new Set(literalPathsIn(text))) {
      const prohibida = forbidden.find((pattern) => pathMatchesPattern(path, pattern));
      if (prohibida) {
        warnings.push(t`${field}: "${text}" exige ${path}, que forbidden_paths prohíbe (${prohibida})`);
        continue;
      }
      if (writePaths.length && !writePaths.some((pattern) => pathMatchesPattern(path, pattern))) {
        warnings.push(t(p`${field}: "${text}" nombra ${path}, fuera de write_paths (${writePaths.join(", ")}): `,
          "si el criterio exige cambiarlo, la unit no puede satisfacerlo"));
      }
    }
  }
  return warnings;
}

export function reviewCodeUnit(value) {
  const errors = [];
  const root = objectAt(value, "", errors);
  if (!root) return { ok: false, errors, unit: null };

  const id = typeof root.id === "string" && UNIT_REF.test(root.id.trim()) ? root.id.trim() : null;
  if (!id) errors.push(t`id debe ser la referencia de la unit (${describePattern(UNIT_REF)})`);
  const title = textAt(root.title, "title", 8, errors);

  const objective = objectAt(root.objective, "objective", errors) ?? {};
  const outcome = textAt(objective.outcome, "objective.outcome", 12, errors);
  const nonGoals = textListAt(objective.non_goals, "objective.non_goals", 0, errors);

  const { trims, ...scope } = reviewScope(root.scope, errors);
  const scopeNotes = trims.map((trim) => trim.note);

  const contractValue = objectAt(root.contract, "contract", errors) ?? {};
  const contract = {
    inputs: textListAt(contractValue.inputs, "contract.inputs", 0, errors),
    outputs: textListAt(contractValue.outputs, "contract.outputs", 1, errors),
    invariants: textListAt(contractValue.invariants, "contract.invariants", 1, errors),
    edge_cases: textListAt(contractValue.edge_cases, "contract.edge_cases", 0, errors),
  };

  const guidance = reviewGuidance(root.implementation_guidance, errors);
  const acceptance = reviewAcceptance(root.acceptance, errors);
  const externalContracts = reviewExternalContracts(root.external_contract_refs, errors);
  const intent = reviewIntent(root.intent, { nonGoals, outputs: contract.outputs }, errors);

  if (errors.length) return { ok: false, errors, scope_notes: scopeNotes, unit: null };
  const unit = {
    id,
    title,
    // Sin el campo es `change`: el contrato de una unit de siempre no cambia de huella.
    ...(intent === "refactor" ? { intent } : {}),
    objective: { outcome, non_goals: nonGoals },
    scope,
    contract,
    implementation_guidance: guidance,
    acceptance,
    ...(externalContracts === undefined ? {} : { external_contract_refs: externalContracts }),
  };
  return { ok: true, errors, warnings: unfulfillableExpectations(unit), scope_notes: scopeNotes, unit };
}

export function validateCodeUnit(value) {
  const review = reviewCodeUnit(value);
  if (!review.ok) throw usageError(`CODE-UNIT-INVALID: ${review.errors.join("; ")}`);
  return review.unit;
}

function changedPathOf(entry) {
  if (typeof entry === "string") return entry.replaceAll("\\", "/");
  if (entry && typeof entry.path === "string") return entry.path.replaceAll("\\", "/");
  return null;
}

/** Lo que se escribe a mano aunque esté en la carpeta de la evidencia: una carpeta de código declarada como capturas sigue contando. */
const CODE_FILE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|css|s[ac]ss|less|py|rb|php|go|rs|java|kts?|cs|swift|dart|c|cc|cpp|h|hpp|sh|bash|ps1|sql|graphql|prisma|ya?ml|toml)$/i;

/** ¿Es `path` lo que la propia prueba dejó en su carpeta de evidencia (`visual_evidence`): capturas, vídeos, registros? */
const isEvidence = (path, directory) => Boolean(directory) && path.startsWith(`${directory.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "")}/`) && !CODE_FILE.test(path);

/**
 * Comprueba un diff contra el alcance declarado. Función pura: recibe rutas ya
 * observadas y devuelve violaciones con `expected` y `observed` concretos,
 * porque el auditor las emite tal cual y "fuera de alcance" sin ruta no es un
 * diagnóstico.
 */
export function verifyDiffScope(changedPaths, scope, { created = [], evidence = null } = {}) {
  const paths = [...new Set((changedPaths ?? []).map(changedPathOf).filter(Boolean))];
  const writePaths = scope?.write_paths ?? [];
  const forbiddenPaths = scope?.forbidden_paths ?? [];
  const maximum = scope?.max_files_changed;
  const violations = [];
  // `max_files_changed` cuenta lo que existía en la base (T1, 22.8.0): partir un
  // archivo en otros nuevos dentro de la reserva no agranda la unit. Lo nuevo
  // fuera de ella ya es una violación y sigue contando. Tampoco agranda la unit
  // la evidencia que genera su prueba (JU3, 1.8.4).
  const inReservation = (path) => !forbiddenPaths.some((pattern) => pathMatchesPattern(path, pattern))
    && writePaths.some((pattern) => pathMatchesPattern(path, pattern));
  const createdSet = new Set((created ?? []).map(changedPathOf).filter(Boolean));
  const filesCreated = paths.filter((path) => createdSet.has(path) && inReservation(path));
  const evidenceFiles = paths.filter((path) => isEvidence(path, evidence) && inReservation(path));
  const delivered = paths.filter((path) => !evidenceFiles.includes(path));
  const counted = delivered.filter((path) => !filesCreated.includes(path));
  for (const path of paths) {
    const forbidden = forbiddenPaths.find((pattern) => pathMatchesPattern(path, pattern));
    // Gana la restricción más grave: una ruta prohibida no se reporta además
    // como "fuera del write-set", que suena a descuido y no a violación.
    if (forbidden) {
      violations.push({
        kind: "forbidden-path",
        path,
        expected: t`ninguna ruta dentro de forbidden_paths: ${forbiddenPaths.join(", ")}`,
        observed: path,
        detail: t`${path} cae en el patrón prohibido ${forbidden}`,
      });
      continue;
    }
    if (!writePaths.some((pattern) => pathMatchesPattern(path, pattern))) {
      violations.push({
        kind: "outside-write-paths",
        path,
        expected: t`sólo rutas dentro de write_paths: ${writePaths.join(", ")}`,
        observed: path,
        detail: t`${path} no coincide con ningún patrón de write_paths`,
      });
    }
  }
  if (Number.isInteger(maximum) && counted.length > maximum) {
    violations.push({
      kind: "max-files-changed",
      expected: t`como máximo ${maximum} archivos existentes modificados`,
      observed: t`${counted.length} archivos existentes modificados${filesCreated.length ? t` (y ${filesCreated.length} nuevos dentro de write_paths, que no cuentan)` : ""}`,
      detail: t`rutas observadas: ${counted.join(", ")}`,
    });
  } else if (delivered.length > MAX_DELIVERY_FILES) {
    // El tope de toda entrega sigue siendo el de cualquier alcance: los nuevos no lo abren.
    violations.push({
      kind: "max-files-changed",
      expected: t`como máximo ${MAX_DELIVERY_FILES} archivos entre modificados y nuevos`,
      observed: t`${counted.length} modificados y ${delivered.length - counted.length} nuevos`,
      detail: t`rutas observadas: ${delivered.join(", ")}`,
    });
  }
  return { ok: violations.length === 0, changed_count: paths.length, files_created: filesCreated, violations };
}

/** El tope de archivos de cualquier alcance (`scope.max_files_changed` entre 1 y este), y de una entrega entera. */
export const MAX_DELIVERY_FILES = 200;
