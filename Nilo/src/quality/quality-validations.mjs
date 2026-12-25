import { usageError } from "#core/error-class";
import { p, t } from "#core/texts";
import { parseCommand } from "#execution/execution";
import { assertString, describedPattern, readJson } from "#core/json";
import { harnessPaths, resolveProject, writeManagedJson } from "#core/paths";
import { withLock } from "#core/lock";

const VALIDATION_ID = describedPattern(/^[a-z0-9][a-z0-9._-]+$/,
  t("minúsculas, 2 o más caracteres de a-z, 0-9, punto, guion o guion bajo"));

// Mirrors templates/nilo/config.schema.json. Kept as an explicit list so a
// bad category fails here, with a readable message, instead of surviving until
// an audit quietly never selects the validation.
const CATEGORIES = Object.freeze([
  "developer", "auditor_analysis", "lint", "typecheck", "unit", "integration", "e2e",
  "visual", "a11y", "build", "coverage", "security", "harness", "debugger", "orchestration", "contrato", "container", "other",
]);

/** La de las pruebas que juntan los dos lados de una interfaz: la escribe Nilo al cerrarse los dos (CT2, 1.8.0). */
export const CONTRACT_CATEGORY = "contrato";
/** La que construye y arranca el contenedor del proyecto (CM1, 1.8.0): la corre Nilo, no un comando. */
export const CONTAINER_CATEGORY = "container";
/** Su id sale de la initiative y la interfaz: registrarla otra vez es la misma. */
export const contractValidationId = (initiative, id) => `${CONTRACT_CATEGORY}.${initiative}.${id}`.toLowerCase();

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
 * La auditoría llega a `spawn` con `shell: false` a través de `parseCommand`,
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
 * candidato puede reparar. Declararlo como validación de la auditoría cierra
 * un candado circular: el finding que la unit quiere resolver hace fallar la
 * validación que la resolución exige en PASS.
 *
 * La detección es sobre argv tokenizado y no sobre `String.includes`, porque la
 * subcadena "validate" aparece en comandos legítimos que no son salud global
 * (`node --test test/validate.test.mjs`). Punto único de verdad para el rechazo
 * en `quality:validation:add`.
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

function readValidations(config) {
  return [...(config.quality?.validations ?? [])];
}

async function writeValidations(root, config, validations) {
  const paths = harnessPaths(root);
  const next = {
    ...config,
    quality: { ...config.quality, validations: [...validations].sort((a, b) => a.id.localeCompare(b.id)) },
  };
  // `.Nilo/config.json` es gestionado: declarar una validacion es un cambio
  // gobernado, no deriva, y la via comun lo reestampa en el manifest.
  const stamped = await writeManagedJson(paths.config, next);
  return { validations: next.quality.validations, config_sha256: stamped };
}

export async function listQualityValidations(project = ".") {
  const root = await resolveProject(project);
  const config = await readJson(harnessPaths(root).config);
  return { schema_version: "1.0.0", validations: readValidations(config), categories: [...CATEGORIES] };
}

/** ¿Se puede registrar esta validación? Lanza el motivo si no: sus campos, la salud global o un id repetido. */
export async function assertQualityValidation(root, { id, category, scope, command }) {
  assertString(id, "id", { pattern: VALIDATION_ID });
  assertString(category, "category");
  assertString(scope, "scope");
  assertString(command, "command");
  if (!CATEGORIES.includes(category)) throw new Error(t`Categoria desconocida: ${category} (usa una de ${CATEGORIES.join(", ")})`);
  if (category === CONTAINER_CATEGORY) throw new Error(t("QUALITY-VALIDATION-CONTAINER: la del contenedor la registra nilo quality:container --file Dockerfile --apply, que antes comprueba que pasa"));
  if (isGlobalHealthCommand(command)) {
    throw new Error(t(p`QUALITY-VALIDATION-GLOBAL-HEALTH-NOT-BINDING: ${command} ejecuta la salud global del Harness `,
      "(nilo validate declara candidate_effect=none y falla por estado de la cola ajeno al diff), ",
      "asi que no puede ser una validacion vinculante de la auditoria. La forma vinculante es ",
      "validate --scope integrity."));
  }
  if (readValidations(await readJson(harnessPaths(root).config)).some((entry) => entry.id === id)) throw new Error(t`Ya existe una validacion con id ${id}`);
}

/** Registra una validación. `provenBy`: los fallos que se demostró que detecta (RF2, 1.6.1). */
export async function addQualityValidation({ project = ".", id, category, scope, command, provenBy = null, apply = false }) {
  const root = await resolveProject(project);
  await assertQualityValidation(root, { id, category, scope, command });
  if (!apply) throw usageError(t("quality:validation:add requiere --apply"));

  const paths = harnessPaths(root);
  return withLock(paths.locks, "control", async () => {
    const config = await readJson(paths.config);
    const validations = readValidations(config);
    if (validations.some((entry) => entry.id === id)) throw new Error(t`Ya existe una validacion con id ${id}`);
    const validation = { id, category, scope, command, ...(provenBy ? { proven_by: provenBy } : {}) };
    const result = await writeValidations(root, config, [...validations, validation]);
    return { schema_version: "1.0.0", added: validation, ...result };
  });
}

/**
 * Deja la prueba de una interfaz como validación del proyecto (CT2, 1.8.0), con
 * su origen. Repetirlo no la duplica y, si cambió el comando, actualiza la misma.
 * Con `create: false` sólo la actualiza: la que el propietario retiró no vuelve.
 */
export async function saveContractValidation(project, { initiative, id, command, create = true }) {
  const root = await resolveProject(project);
  const paths = harnessPaths(root);
  return withLock(paths.locks, "control", async () => {
    const config = await readJson(paths.config);
    const validations = readValidations(config);
    const validation = { id: contractValidationId(initiative, id), category: CONTRACT_CATEGORY, scope: ".", command, interface: `${initiative}/${id}` };
    const known = validations.find((entry) => entry.id === validation.id);
    if (!known && !create) return null;
    if (known?.command === command && known.interface === validation.interface) return known;
    await writeValidations(root, config, [...validations.filter((entry) => entry !== known), validation]);
    return validation;
  });
}

/** Deja la comprobación del contenedor como validación (CM1, 1.8.0), o cambia la que había con ese id. */
export async function saveContainerValidation(project, { id, container }) {
  assertString(id, "id", { pattern: VALIDATION_ID });
  const root = await resolveProject(project);
  const paths = harnessPaths(root);
  return withLock(paths.locks, "control", async () => {
    const config = await readJson(paths.config);
    const validations = readValidations(config);
    const taken = validations.find((entry) => entry.id === id);
    if (taken && !taken.container) throw new Error(t`Ya existe una validacion con id ${id}: usa otro --id`);
    const validation = { id, category: CONTAINER_CATEGORY, scope: container.context ?? ".", command: `nilo quality:container --id ${id}`, container };
    await writeValidations(root, config, [...validations.filter((entry) => entry !== taken), validation]);
    return validation;
  });
}

export async function removeQualityValidation({ project = ".", id, apply = false }) {
  assertString(id, "id", { pattern: VALIDATION_ID });
  if (!apply) throw usageError(t("quality:validation:remove requiere --apply"));

  const root = await resolveProject(project);
  const paths = harnessPaths(root);
  return withLock(paths.locks, "control", async () => {
    const config = await readJson(paths.config);
    const validations = readValidations(config);
    const removed = validations.find((entry) => entry.id === id);
    if (!removed) throw new Error(t`No existe una validacion con id ${id}`);
    const result = await writeValidations(root, config, validations.filter((entry) => entry.id !== id));
    return { schema_version: "1.0.0", removed, ...result };
  });
}
