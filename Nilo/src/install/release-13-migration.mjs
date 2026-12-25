import { readFile, readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { exists } from "#core/paths";
import { t } from "#core/texts";
import { RETIRED_PATHS } from "#install/retired-paths";

/**
 * Migración a 13.0.0 (M1): lo que 13.0.0 retira no se borra, se archiva, como en
 * 9.0.0.
 *
 * Los R de 13.0.0 retiraron el Quality Plan, los conectores, el registro de
 * skills, el storage de señales, el uso importado, el catálogo de knowledge, el
 * dashboard, el runner Docker y `setup`. Su estado quedaba en disco sin dueño y su
 * configuración en `config.json`, que `validate` seguía exigiendo. Aquí el estado
 * pasa byte a byte a `.Nilo/runtime/legacy-13/` (con su ruta bajo `.Nilo/`), el
 * `config.json` de antes se archiva igual, y lo que el producto instalaba para
 * esos subsistemas (sus schemas y sus guías) se retira: lo repone el paquete si
 * hiciera falta, y no es estado del proyecto.
 *
 * Todo es puro respecto al disco: devuelve contenido, retiradas e informe para que
 * `upgrade` los escriba con su backup y su rollback. Es idempotente porque lo que
 * archiva sale de su sitio y el config queda en su forma de 13.0.0.
 */

export const LEGACY_ARCHIVE_13 = ".Nilo/runtime/legacy-13";

const RETIRED = RETIRED_PATHS["13.0.0"];

const normalized = (path) => path.replaceAll("\\", "/");

async function filesUnder(root, relativeDirectory) {
  const base = join(root, relativeDirectory);
  if (!(await exists(base))) return [];
  const found = [];
  const walk = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const next = join(directory, entry.name);
      if (entry.isDirectory()) await walk(next);
      else found.push(next);
    }
  };
  await walk(base);
  return found.sort();
}

/**
 * El estado retirado de una instalación (`root`: el proyecto o la autoridad de su
 * ecosistema), archivado en su propio `legacy-13`, y los ficheros del producto que
 * se retiran. `config` es el `config.json` que se va a reescribir: se archiva tal
 * cual estaba.
 */
export async function release13Archive(root, { configBytes = null, preserveRuntimeContext = false } = {}) {
  const directories = preserveRuntimeContext ? RETIRED.directories.filter((path) => path !== ".Nilo/runtime/context") : RETIRED.directories;
  return archiveRetired(root, { archiveDirectory: LEGACY_ARCHIVE_13, directories, files: RETIRED.files,
    harnessFiles: RETIRED.shipped, configBytes });
}

/**
 * El archivo de lo que retira una versión: el contenido de `directories` y
 * `files` pasa byte a byte a `archiveDirectory` (con su ruta bajo `.Nilo/`) y
 * sale de su sitio; `harnessFiles`, que instalaba el producto, se retira sin
 * archivar. Lo usan las migraciones de 13.0.0 y 15.0.0.
 */
export async function archiveRetired(root, { archiveDirectory, directories = [], files = [], harnessFiles = [], configBytes = null }) {
  const targets = [];
  const retirements = [];
  const archived = [];
  const archive = async (path, bytes = null) => {
    const original = normalized(relative(root, path));
    targets.push({ relative_path: `${archiveDirectory}/${original.replace(/^\.Nilo\//, "")}`, content: bytes ?? await readFile(path) });
    if (!bytes) retirements.push({ relative_path: original, path });
    archived.push(original);
  };
  for (const directory of directories) for (const path of await filesUnder(root, directory)) await archive(path);
  for (const file of files) if (await exists(join(root, file))) await archive(join(root, file));
  if (configBytes) await archive(join(root, ".Nilo", "config.json"), configBytes);
  for (const file of harnessFiles) if (await exists(join(root, file))) retirements.push({ relative_path: file, path: join(root, file) });
  return { targets, retirements, archived, directories };
}

const VALIDATION_FIELDS = Object.freeze(["id", "category", "scope", "command", "cwd"]);

/**
 * El `config.json` de 13.0.0 (M1): sin las secciones de lo retirado y con la
 * política fija que da el paquete (`canonical`). Lo que es del proyecto se
 * conserva: nombre, adopción, documentación, control de versiones, autonomía y
 * validaciones, éstas con sólo lo que la auditoría lee.
 * El informe dice lo que cambia de comportamiento: un proyecto en Docker vuelve
 * al host, y una validación pierde su coste, sus dependencias o su cobertura.
 */
/**
 * `max_parallel_opus` (A3, 20.1.0) pasa a `limits.claude.heavy` (C1, 22.5.0):
 * una sola clave de límites, sin que convivan dos. Un límite que el proyecto
 * ya escribió en `limits` gana.
 */
function migratedLimits(runtime) {
  const { max_parallel_opus: legacy, ...rest } = runtime;
  if (legacy === undefined) return rest;
  return { ...rest, limits: { ...(rest.limits ?? {}), claude: { heavy: legacy, ...(rest.limits?.claude ?? {}) } } };
}

/** Los permisos de las sondas, sin `mandatory` (EI1, 1.8.0): explorar se propone y ninguna instalación obliga. */
function probeSettings({ mandatory: _mandatory, ...settings } = {}) {
  return Object.keys(settings).length ? { exploration: settings } : {};
}

export function config13(config, canonical) {
  const validations = (config.quality?.validations ?? []).map((entry) => Object.fromEntries(
    VALIDATION_FIELDS.filter((field) => entry?.[field] !== undefined).map((field) => [field, entry[field]])));
  const trimmed = (config.quality?.validations ?? [])
    .map((entry) => ({ id: entry?.id, fields: Object.keys(entry ?? {}).filter((field) => !VALIDATION_FIELDS.includes(field)).sort() }))
    .filter((entry) => entry.fields.length);
  const next = {
    $schema: "./schema/config.schema.json",
    schema_version: canonical.version,
    project: config.project,
    adoption: config.adoption,
    // Las rutas son fijas salvo la de la documentación (`queue` de antes de 2.2.0 incluida).
    paths: { ...canonical.defaultPaths, docs: config.paths?.docs ?? canonical.defaultPaths.docs },
    scm: config.scm,
    // Los canónicos van primero para que lo que el proyecto ya eligió (y su autonomía) los gane; lo retirado sale.
    // Un proyecto sin perfil de modelos pasa a `equilibrado` (P1, 22.5.0): sólo si falta la clave.
    agent_runtime: Object.fromEntries(Object.entries({ ...canonical.agentRuntime, profile: canonical.defaultModelProfile, ...migratedLimits(config.agent_runtime ?? {}) })
      .filter(([key]) => key in canonical.agentRuntime || canonical.projectAgentRuntime.includes(key))),
    execution: canonical.execution,
    quality: { validations },
    validation: canonical.validation,
    security_adversary: canonical.securityAdversary,
    // Las rutas de interfaz son del proyecto (R2, 14.0.0).
    ...(config.ui ? { ui: config.ui } : {}),
    // Y su despliegue (F3, 15.0.0).
    ...(config.deploy ? { deploy: config.deploy } : {}),
    // Y lo que sus sondas pueden leer; que fuera obligatoria sale en 1.8.0 (EI1). `documentation`, el perfil de plantillas que
    // sembraba la instalación, sale (F2, 18.0.0): los documentos que haya se quedan donde están.
    ...probeSettings(config.exploration),
  };
  const report = {
    ...(config.execution?.isolation === "docker" ? { isolation: { from: "docker", to: "host",
      detail: t("el runner Docker ya no existe: las pruebas corren en el host; la configuración del runner queda archivada en .Nilo/runtime/legacy-13/config.json") } } : {}),
    ...(trimmed.length ? { validations_trimmed: trimmed } : {}),
    ...(config.agent_runtime?.max_parallel_opus !== undefined ? { limits: { from: { max_parallel_opus: config.agent_runtime.max_parallel_opus },
      to: { limits: { claude: { heavy: config.agent_runtime.max_parallel_opus } } },
      detail: t("max_parallel_opus pasa a agent_runtime.limits.claude.heavy y deja de leerse; los runs externos tienen su límite por proveedor (external_runs, 2)") } } : {}),
    ...(config.agent_runtime?.profile === undefined ? { model_profile: { profile: canonical.defaultModelProfile,
      detail: t`el proyecto no tenía perfil de modelos: pasa a ${canonical.defaultModelProfile}, la matriz de antes con el auditor en esfuerzo medium (en Codex, el modelo del perfil). nilo profile:show lo muestra y nilo profile:set lo cambia` } } : {}),
  };
  return { config: next, report };
}
