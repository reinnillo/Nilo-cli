import { readFile } from "node:fs/promises";
import { parseCommand } from "#execution/execution";
import { assertString, describedPattern, readJson, sha256, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths, resolveProject, safeRelativePath } from "#core/paths";
import { coverageDeclaration } from "#quality/quality-coverage";
import { withLock } from "#core/lock";

const VALIDATION_ID = describedPattern(/^[a-z0-9][a-z0-9._-]+$/,
  "minúsculas, 2 o más caracteres de a-z, 0-9, punto, guion o guion bajo");
const MANAGED_CONFIG = ".Nilo/config.json";

// Mirrors templates/nilo/config.schema.json. Kept as an explicit list so a
// bad category fails here, with a readable message, instead of surviving until
// some later plan quietly refuses to select the validation.
const CATEGORIES = Object.freeze([
  "developer", "auditor_analysis", "lint", "typecheck", "unit", "integration", "e2e",
  "visual", "a11y", "build", "coverage", "security", "harness", "debugger", "orchestration", "other",
]);
const COST_CLASSES = Object.freeze(["low", "medium", "high"]);

/**
 * Entrypoint del CLI del Harness, invocado como binario o como script de node.
 *
 * La clase de separador acepta `/` y `\`: en Windows -la plataforma de este
 * proyecto- `node .\bin\nilo.mjs validate` es la escritura nativa y
 * ejecuta exactamente la misma salud global. Reconocer sólo `/` dejaba pasar
 * esa forma como validación vinculante, que es la dirección peligrosa del
 * fallo. La comparación es insensible a mayúsculas porque el sistema de
 * ficheros de Windows también lo es; en un sistema sensible eso sólo puede
 * rechazar de más, nunca de menos.
 */
const HARNESS_ENTRY = /(^|[/\\])nilo(\.(mjs|cjs|js))?$/i;
const NODE_ENTRY = /(^|[/\\])node(\.exe)?$/i;
const NPM_ENTRY = /(^|[/\\])npm(\.(cmd|exe))?$/i;
const NPX_ENTRY = /(^|[/\\])npx(\.(cmd|exe))?$/i;

/** argv en tokens, respetando comillas simples y dobles. */
function tokenize(command) {
  const tokens = [];
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match;
  while ((match = pattern.exec(String(command ?? "")))) tokens.push(match[1] ?? match[2] ?? match[3]);
  return tokens;
}

/**
 * Tokeniza como lo hace quien ejecuta la validación.
 *
 * El Quality Run llega a `spawn` con `shell: false` a través de `parseCommand`,
 * así que ése -y no un tokenizador paralelo- es el argv real del comando. Si
 * `parseCommand` lo rechaza, el comando no puede ejecutarse por el carril
 * gobernado; se cae al tokenizador permisivo para seguir juzgando la cadena en
 * vez de aceptarla en silencio.
 */
function commandArgv(command) {
  try {
    const parsed = parseCommand(command);
    return [parsed.executable, ...parsed.args];
  } catch {
    return tokenize(command);
  }
}

function npxCommandArgv(argv) {
  let index = 1;
  while (argv[index] === "--package") index += 2;
  if (argv[index] === "--") index += 1;
  return HARNESS_ENTRY.test(argv[index] ?? "") ? argv.slice(index + 1) : null;
}

function npmExecCommandArgv(argv) {
  if (argv[1] !== "exec") return null;
  const separator = argv.indexOf("--", 2);
  if (separator === -1 || !HARNESS_ENTRY.test(argv[separator + 1] ?? "")) return null;
  return argv.slice(separator + 2);
}

/**
 * Extrae únicamente las formas de invocación que el carril ejecuta sin shell.
 *
 * No se busca `nilo` en cualquier posición: en wrappers npm el
 * valor de `--package nilo-cli` no es el entrypoint. El comando real
 * está después de `--` en `npm exec`, y después de las declaraciones
 * `--package` en `npx`. Mantener esas gramáticas explícitas evita inventar
 * semántica de shell o aceptar por error una salud global envuelta.
 */
function harnessCommandArgv(argv) {
  if (HARNESS_ENTRY.test(argv[0] ?? "")) return argv.slice(1);
  if (NODE_ENTRY.test(argv[0] ?? "") && HARNESS_ENTRY.test(argv[1] ?? "")) return argv.slice(2);
  if (NPX_ENTRY.test(argv[0] ?? "")) return npxCommandArgv(argv);
  if (NPM_ENTRY.test(argv[0] ?? "")) return npmExecCommandArgv(argv);
  return null;
}

/**
 * ¿Este comando ejecuta la salud global del Harness?
 *
 * `nilo validate` mide salud global: su propio informe declara
 * `candidate_effect: none` y falla por estado de la cola que ningún commit del
 * candidato puede reparar. Declararlo como validación de un Quality Run cierra
 * un candado circular: el finding que la unit quiere resolver hace fallar la
 * validación que la resolución exige en PASS.
 *
 * La detección es sobre argv tokenizado y no sobre `String.includes`, porque la
 * subcadena "validate" aparece en comandos legítimos que no son salud global
 * (`node --test test/validate.test.mjs`). Punto único de verdad para el rechazo
 * en `quality:validation:add` y para el filtro del Quality Plan.
 *
 * Regla de diseño: el predicado interpreta el comando igual que quien lo
 * ejecuta. Por eso el subcomando es `argv[0]` -que es de donde `parseArgs` lo
 * toma, posicionalmente- y `--scope` se resuelve con la misma semántica
 * última-gana de `parseArgs`, que reasigna `options.scope` en cada ocurrencia.
 * Cualquier divergencia con `parseCommand`/`parseArgs` es un fail-open: permite
 * declarar vinculante justo el comando que esto existe para prohibir.
 *
 * No existe `--scope=valor`: la CLI sólo compara `arg === "--scope"` y aborta
 * con `Argumento desconocido` ante la forma pegada. Modelarla aquí describía un
 * sistema que no existe, así que se trata como scope no declarado -es decir,
 * salud global- y se rechaza.
 */
export function isGlobalHealthCommand(command) {
  const argvFull = commandArgv(command);
  const argv = harnessCommandArgv(argvFull);
  if (!argv) return false;
  if (argv[0] !== "validate") return false;
  const flag = argv.lastIndexOf("--scope");
  const scope = flag === -1 ? "global-health" : argv[flag + 1];
  return scope !== "integrity";
}

/**
 * `.Nilo/config.json` is a managed file: the manifest carries its sha256 and
 * `validate` reports drift when the bytes stop matching. Editing it by hand is
 * therefore not a configuration change, it is unexplained drift. Re-stamping
 * here is what makes a declared validation a governed change instead.
 */
async function restampManagedConfig(root) {
  const paths = harnessPaths(root);
  if (!(await exists(paths.manifest))) return null;
  const manifest = await readJson(paths.manifest);
  const entry = (manifest.managed ?? []).find((candidate) => candidate.path === MANAGED_CONFIG);
  if (!entry) return null;
  entry.sha256 = sha256(await readFile(paths.config));
  await writeJsonAtomic(paths.manifest, manifest);
  return entry.sha256;
}

function readValidations(config) {
  return [...(config.quality?.validations ?? [])];
}

async function writeValidations(root, config, validations) {
  const paths = harnessPaths(root);
  const next = {
    ...config,
    quality: { ...config.quality, validations: [...validations].sort((a, b) => a.id.localeCompare(b.id)) },
  };
  await writeJsonAtomic(paths.config, next);
  const stamped = await restampManagedConfig(root);
  return { validations: next.quality.validations, config_sha256: stamped };
}

export async function listQualityValidations(project = ".") {
  const root = await resolveProject(project);
  const config = await readJson(harnessPaths(root).config);
  return { schema_version: "1.0.0", validations: readValidations(config), categories: [...CATEGORIES] };
}

/** `--coverage-requires contador=N` -> { contador: N }. */
export function parseCoverageRequires(values = []) {
  const requires = {};
  for (const value of values) {
    const match = /^([A-Za-z][A-Za-z0-9_]*)=([0-9]+)$/.exec(String(value).trim());
    if (!match) throw new Error(`--coverage-requires espera contador=N, recibido: ${value}`);
    requires[match[1]] = Number(match[2]);
  }
  return requires;
}

export async function addQualityValidation({
  project = ".", id, category, scope, command, costClass = null, dependsOn = [], apply = false,
  coverageReceipt = null, coverageRequires = [],
}) {
  assertString(id, "id", { pattern: VALIDATION_ID });
  assertString(category, "category");
  assertString(scope, "scope");
  assertString(command, "command");
  if (!CATEGORIES.includes(category)) throw new Error(`Categoria desconocida: ${category} (usa una de ${CATEGORIES.join(", ")})`);
  if (isGlobalHealthCommand(command)) {
    throw new Error(`QUALITY-VALIDATION-GLOBAL-HEALTH-NOT-BINDING: ${command} ejecuta la salud global del Harness `
      + "(nilo validate declara candidate_effect=none y falla por estado de la cola ajeno al diff), "
      + "asi que no puede ser una validacion vinculante de un Quality Run. La forma vinculante es "
      + "validate --scope integrity.");
  }
  if (costClass !== null && !COST_CLASSES.includes(costClass)) {
    throw new Error(`estimated_cost_class desconocido: ${costClass} (low, medium o high)`);
  }
  if (!apply) throw new Error("quality:validation:add requiere --apply");

  const root = await resolveProject(project);
  const paths = harnessPaths(root);
  return withLock(paths.locks, "control", async () => {
    const config = await readJson(paths.config);
    const validations = readValidations(config);
    if (validations.some((entry) => entry.id === id)) throw new Error(`Ya existe una validacion con id ${id}`);
    const missing = dependsOn.filter((dependency) => !validations.some((entry) => entry.id === dependency));
    if (missing.length) throw new Error(`depends_on referencia validaciones inexistentes: ${missing.join(", ")}`);

    const validation = { id, category, scope, command };
    if (costClass) validation.estimated_cost_class = costClass;
    if (dependsOn.length) validation.depends_on = [...new Set(dependsOn)].sort();
    if (coverageReceipt || coverageRequires.length) {
      if (!coverageReceipt) throw new Error("--coverage-requires exige tambien --coverage-receipt");
      if (!coverageRequires.length) throw new Error("--coverage-receipt exige al menos un --coverage-requires contador=N");
      validation.coverage = {
        receipt: safeRelativePath(coverageReceipt, "coverage-receipt"),
        requires: parseCoverageRequires(coverageRequires),
      };
      // Falla aqui, con un mensaje legible, en vez de en mitad de un Quality Run.
      coverageDeclaration(validation);
    }
    const result = await writeValidations(root, config, [...validations, validation]);
    return { schema_version: "1.0.0", added: validation, ...result };
  });
}

export async function removeQualityValidation({ project = ".", id, apply = false }) {
  assertString(id, "id", { pattern: VALIDATION_ID });
  if (!apply) throw new Error("quality:validation:remove requiere --apply");

  const root = await resolveProject(project);
  const paths = harnessPaths(root);
  return withLock(paths.locks, "control", async () => {
    const config = await readJson(paths.config);
    const validations = readValidations(config);
    const removed = validations.find((entry) => entry.id === id);
    if (!removed) throw new Error(`No existe una validacion con id ${id}`);
    const dependents = validations.filter((entry) => (entry.depends_on ?? []).includes(id)).map((entry) => entry.id);
    if (dependents.length) throw new Error(`No se puede quitar ${id}: ${dependents.join(", ")} depende de ella`);
    const result = await writeValidations(root, config, validations.filter((entry) => entry.id !== id));
    return { schema_version: "1.0.0", removed, ...result };
  });
}

export const qualityValidationConstants = Object.freeze({ categories: [...CATEGORIES], cost_classes: [...COST_CLASSES] });
