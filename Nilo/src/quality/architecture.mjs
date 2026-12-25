import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { mkdir, readdir, rm } from "node:fs/promises";
import { join, posix } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { exists, harnessPaths } from "#core/paths";
import { ecosystemDirectories } from "#core/project-stack";
import { p, t, wordings } from "#core/texts";
import { pathMatchesPattern, patternContains } from "#execution/code-unit";
import { PROJECT_GATE, readHumanGate } from "#work/human-gate";

/**
 * La arquitectura que elige el propietario (A1, 22.8.0): un contrato por app y
 * uno del ecosistema, que manda sobre cualquier unit, prompt o decisión de un
 * agente y se comprueba ejecutando.
 *
 * Hasta 22.7.0 Nilo no tenía el concepto. Dónde iba el código nuevo lo decidía
 * el orchestrator unit a unit en el `write_paths` de cada code_unit, y nada lo
 * contrastaba con una forma declarada: así nace el `lib/` cajón de sastre del
 * #108. Este módulo es el dueño único del contrato: su catálogo cerrado, su
 * forma, dónde vive, qué rutas protege y dónde cae cada archivo nuevo. No
 * escribe nadie más que `architecture:apply` con la respuesta del propietario
 * (`#work/architecture-gate`), y el write gate deniega `.Nilo/architecture/`.
 *
 * Las arquitecturas y sus herramientas son las de `pipeline/research/arquitecturas-apps/`
 * marcadas `[P]`; cómo se elige y el contrato son adaptación `[A]` de ese folder.
 * Nilo comprueba por sí mismo sólo lo que no depende del lenguaje (la colocación
 * por rutas); las fronteras de importación las comprueba la herramienta de cada
 * arquitectura (`check`).
 */

export const ARCHITECTURE_DIRECTORY = ".Nilo/architecture";
export const ARCHITECTURE_CONTRACT_SCHEMA_VERSION = "1.0.0";
export const ECOSYSTEM_CONTRACT = "ecosystem";

export const appPath = (directory, path) => (directory === "." ? path : `${directory}/${path}`);
const at = appPath;
const TESTS = (directory) => [at(directory, "**/*.test.*"), at(directory, "**/*.spec.*"), at(directory, "**/__tests__/**"), at(directory, "test/**"), at(directory, "tests/**")];

/**
 * Las herramientas que comprueban las fronteras, con lo que hay que instalar y su registro de lo existente (`ARQ-CUM-*`).
 * `enforces` es lo que tiene que decir su configuración para hacer cumplir fronteras (null: toda configuración suya
 * lo hace), y `generic` si sus reglas pueden expresar cualquier arquitectura del catálogo, no sólo la suya (1.0.23).
 * `check` y `adopt` componen su orden con las rutas de su configuración y de su registro, relativas a la app: las de
 * siempre, o las que el proyecto ya tenía.
 */
const TOOLS = Object.freeze({
  steiger: Object.freeze({ name: "Steiger", ecosystems: ["npm"], install: "npm i -D steiger @feature-sliced/steiger-plugin", packages: ["steiger", "@feature-sliced/steiger-plugin"],
    binary: "steiger", check: () => "npx steiger ./src", adopt: null, config: ["steiger.config.ts", "steiger.config.js", "steiger.config.mjs"], baseline: null,
    enforces: null, generic: false,
    note: t("está en beta; no registra lo existente: lo que hoy no cumple se desactiva por carpeta en su configuración, que queda protegida") }),
  eslint: Object.freeze({ name: "ESLint (import/no-restricted-paths)", ecosystems: ["npm"], install: "npm i -D eslint eslint-plugin-import", packages: ["eslint", "eslint-plugin-import"],
    binary: "eslint",
    check: ({ baseline }) => `npx eslint src${baseline === "eslint-suppressions.json" ? "" : ` --suppressions-location ${baseline}`}`,
    adopt: ({ baseline }) => `npx eslint src --suppress-all${baseline === "eslint-suppressions.json" ? "" : ` --suppressions-location ${baseline}`}`,
    config: ["eslint.config.js", "eslint.config.mjs", "eslint.config.cjs", ".eslintrc.json", ".eslintrc.js", ".eslintrc.cjs"], baseline: "eslint-suppressions.json",
    enforces: /import\/no-restricted-paths|["']boundaries\/[\w-]+["']/, generic: true,
    note: t("lo existente queda en su registro de supresiones, que sólo puede encoger") }),
  "dependency-cruiser": Object.freeze({ name: "dependency-cruiser", ecosystems: ["npm"], install: "npm i -D dependency-cruiser", packages: ["dependency-cruiser"],
    binary: "depcruise",
    check: ({ config, baseline }) => `npx depcruise src --config ${config} --ignore-known${baseline === ".dependency-cruiser-known-violations.json" ? "" : ` ${baseline}`}`,
    adopt: ({ config, baseline }) => `npx depcruise src --config ${config} --output-type baseline --output-to ${baseline}`,
    config: [".dependency-cruiser.cjs", ".dependency-cruiser.js", ".dependency-cruiser.json"], baseline: ".dependency-cruiser-known-violations.json",
    enforces: null, generic: true,
    note: t("lo existente queda en su registro de violaciones conocidas") }),
});

/**
 * Lo que hace cumplir fronteras sin ser una herramienta del catálogo (1.0.23): Nilo no lo instala ni lo corre, pero
 * es una decisión que el proyecto ya tomó y el propietario la ve al elegir.
 */
const FOREIGN_CHECKS = Object.freeze([
  Object.freeze({ name: "Nx (enforce-module-boundaries)", files: TOOLS.eslint.config, rule: /enforce-module-boundaries/ }),
  Object.freeze({ name: t("Nx (etiquetas de proyecto)"), files: ["project.json"], rule: /"tags"\s*:\s*\[\s*"/ }),
  Object.freeze({ name: "Turborepo (boundaries)", files: ["turbo.json"], rule: /"boundaries"\s*:/ }),
  Object.freeze({ name: "Turborepo (boundaries)", files: ["package.json"], rule: /\bturbo\s+boundaries\b/ }),
]);

/**
 * El catálogo cerrado (`ARQ-ADO-2`, `ARQ-ADO-3`). Cada entrada dice, en una
 * frase, qué cambia para el propietario, sus partes, dónde va cada tipo de
 * código nuevo, qué puede importar qué y la herramienta que lo exige. `current`
 * es «fijar la que ya tiene»: sus partes son las carpetas de hoy. `known_as` son
 * los nombres con que la documentación de un proyecto la nombra (1.0.23).
 */
export const ARCHITECTURES = Object.freeze({
  "fsd@2.1": Object.freeze({ title: "Feature-Sliced Design", level: "web", tool: "steiger", known_as: [/feature[- ]sliced/i, /\bFSD\b/],
    get change() { return t("El código se ordena en capas fijas, de la app a lo compartido, y cada parte sólo usa lo de las capas de debajo."); },
    units: (d) => ["app", "pages", "widgets", "features", "entities", "shared"].map((name) => ({ name, path: at(d, `src/${name}`) })),
    placement: (d) => ({ arranque: [at(d, "src/app/**")], pantalla: [at(d, "src/pages/**")], bloque: [at(d, "src/widgets/**")],
      accion: [at(d, "src/features/**")], dominio: [at(d, "src/entities/**")], compartido: [at(d, "src/shared/**")], prueba: TESTS(d) }),
    get rules() { return [t("una capa sólo importa de las de debajo: app, pages, widgets, features, entities, shared"), t("un slice no importa de otro slice de su capa")]; },
    get public_api() { return t("cada slice se usa desde fuera por su API pública (su index), no por sus archivos internos"); } }),
  "bulletproof-react": Object.freeze({ title: "Bulletproof React", level: "web", tool: "eslint", known_as: [/\bbulletproof\b/i],
    get change() { return t("Cada funcionalidad vive en su carpeta, no usa el código de otra y la app las compone; lo compartido va aparte."); },
    units: (d) => ["app", "features", "components", "hooks", "lib", "stores", "types", "utils", "config", "testing", "assets"].map((name) => ({ name, path: at(d, `src/${name}`) })),
    placement: (d) => ({ "app y rutas": [at(d, "src/app/**")], funcionalidad: [at(d, "src/features/**")], "componente compartido": [at(d, "src/components/**")],
      "hook compartido": [at(d, "src/hooks/**")], "librería configurada": [at(d, "src/lib/**")], "estado global": [at(d, "src/stores/**")],
      tipos: [at(d, "src/types/**")], utilidad: [at(d, "src/utils/**")], configuración: [at(d, "src/config/**")], recursos: [at(d, "src/assets/**")],
      prueba: [at(d, "src/testing/**"), ...TESTS(d)] }),
    get rules() { return [t("el código fluye de lo compartido a las funcionalidades y a la app"), t("una funcionalidad no importa de otra: se componen en app"),
      t("lo compartido no importa de features ni de app")]; },
    get public_api() { return t("cada archivo se importa directamente; sin un archivo índice por funcionalidad"); } }),
  hexagonal: Object.freeze({ title: "Hexagonal", get level() { return t("servicio"); }, tool: "dependency-cruiser", known_as: [/hexagonal/i, /puertos y adaptadores/i, /ports\s*(?:and|&)\s*adapters/i],
    get change() { return t("Las reglas del negocio quedan aparte, sin depender de la base de datos ni de la web; lo de fuera entra por adaptadores."); },
    units: (d) => [["dominio", "src/domain"], ["aplicacion", "src/application"], ["adaptadores", "src/adapters"]].map(([name, path]) => ({ name, path: at(d, path) })),
    placement: (d) => ({ "regla de negocio": [at(d, "src/domain/**")], "caso de uso y puertos": [at(d, "src/application/**")],
      "adaptador (web, base de datos, colas)": [at(d, "src/adapters/**")], arranque: [at(d, "src/main.*"), at(d, "src/index.*"), at(d, "src/server.*")], prueba: TESTS(d) }),
    get rules() { return [t("el dominio no importa de la aplicación ni de los adaptadores"), t("la aplicación sólo importa del dominio"), t("los adaptadores implementan los puertos de la aplicación")]; },
    get public_api() { return t("lo de fuera entra por los puertos que declara la aplicación"); } }),
  onion: Object.freeze({ title: "Onion", get level() { return t("servicio"); }, tool: "dependency-cruiser", known_as: [/\bonion\b/i, /\bcebolla\b/i],
    get change() { return t("El código se ordena en anillos: el modelo del negocio en el centro y la infraestructura fuera; las dependencias van hacia dentro."); },
    units: (d) => [["modelo", "src/domain/model"], ["servicios de dominio", "src/domain/services"], ["aplicacion", "src/application"], ["infraestructura", "src/infrastructure"]]
      .map(([name, path]) => ({ name, path: at(d, path) })),
    placement: (d) => ({ "modelo del negocio": [at(d, "src/domain/**")], "caso de uso": [at(d, "src/application/**")], infraestructura: [at(d, "src/infrastructure/**")],
      arranque: [at(d, "src/main.*"), at(d, "src/index.*")], prueba: TESTS(d) }),
    get rules() { return [t("cada anillo sólo importa de los de dentro"), t("el dominio no importa de la aplicación ni de la infraestructura")]; },
    get public_api() { return t("la infraestructura implementa las interfaces que declara el dominio"); } }),
  clean: Object.freeze({ title: "Clean Architecture", get level() { return t("servicio"); }, tool: "dependency-cruiser", known_as: [/clean architecture/i, /arquitectura limpia/i],
    get change() { return t("Las reglas del negocio y los casos de uso quedan en el centro; la web, la base de datos y los frameworks, fuera."); },
    units: (d) => [["entidades", "src/entities"], ["casos de uso", "src/use-cases"], ["adaptadores de interfaz", "src/interface-adapters"], ["frameworks", "src/frameworks"]]
      .map(([name, path]) => ({ name, path: at(d, path) })),
    placement: (d) => ({ "regla de negocio": [at(d, "src/entities/**")], "caso de uso": [at(d, "src/use-cases/**")], "adaptador de interfaz": [at(d, "src/interface-adapters/**")],
      "framework y arranque": [at(d, "src/frameworks/**"), at(d, "src/main.*"), at(d, "src/index.*")], prueba: TESTS(d) }),
    get rules() { return [t("las dependencias del código apuntan hacia dentro: frameworks, adaptadores, casos de uso, entidades"), t("las entidades no importan de nada de fuera")]; },
    get public_api() { return t("cada círculo expone lo que usa el de fuera; el de dentro no conoce al de fuera"); } }),
  "vertical-slice": Object.freeze({ title: "Vertical Slice", get level() { return t("servicio"); }, tool: "dependency-cruiser", known_as: [/vertical[- ]slices?/i, /cortes? verticales?/i],
    get change() { return t("Cada funcionalidad lleva todo lo suyo en su carpeta, de la petición a la base de datos; lo común se extrae al repetirse."); },
    units: (d) => [{ name: "funcionalidades", path: at(d, "src/features") }, { name: "compartido", path: at(d, "src/shared") }],
    placement: (d) => ({ funcionalidad: [at(d, "src/features/**")], compartido: [at(d, "src/shared/**")], arranque: [at(d, "src/main.*"), at(d, "src/index.*")], prueba: TESTS(d) }),
    get rules() { return [t("una funcionalidad no importa de otra"), t("lo compartido no importa de ninguna funcionalidad")]; },
    get public_api() { return t("cada funcionalidad se expone por su punto de entrada (su ruta o su comando)"); } }),
  "modular-monolith": Object.freeze({ get title() { return t("Monolito modular"); }, get level() { return t("servicio"); }, tool: "dependency-cruiser", known_as: [/modular monolith/i, /monolito modular/i],
    get change() { return t("El servicio se parte en módulos por área del negocio; un módulo sólo usa de otro lo que ese otro publica."); },
    units: (d) => [{ name: "módulos", path: at(d, "src/modules") }, { name: "compartido", path: at(d, "src/shared") }],
    placement: (d) => ({ módulo: [at(d, "src/modules/**")], compartido: [at(d, "src/shared/**")], arranque: [at(d, "src/main.*"), at(d, "src/index.*")], prueba: TESTS(d) }),
    get rules() { return [t("un módulo sólo importa de otro su API pública"), t("lo compartido no importa de ningún módulo")]; },
    get public_api() { return t("cada módulo publica su API en su index; su interior es privado"); } }),
  current: Object.freeze({ get title() { return t("Fijar la actual"); }, get level() { return t("cualquiera"); }, tool: null, known_as: [],
    get change() { return t("Se conserva la organización de hoy y desde ahora cada archivo nuevo va en una de las carpetas que ya tiene."); },
    units: null, placement: null, rules: [], get public_api() { return t("la de hoy"); } }),
});
export const ARCHITECTURE_IDS = Object.freeze(Object.keys(ARCHITECTURES));

/** Lo que nunca es una parte de la organización de una app: dependencias, builds y estado de herramientas. */
export const NOT_UNITS = new Set(["node_modules", "dist", "build", "out", "coverage", ".git", ".next", ".nuxt", ".turbo", ".cache", "target", "vendor", "__pycache__", ".venv", "venv"]);

/** Dónde mira Nilo lo que el proyecto ya declaró para una app (1.0.23): su directorio y, si es otro, la raíz del proyecto. */
export const declarationBases = (directory) => (directory === "." ? ["."] : [directory, "."]);

/** La primera línea (desde 1) de `text` que casa `pattern`, o null. */
const lineMatching = (text, pattern) => {
  const index = text.split(/\r?\n/).findIndex((line) => pattern.test(line));
  return index >= 0 ? index + 1 : null;
};

const readText = (root, path) => {
  try { return readFileSync(join(root, path), "utf8"); } catch { return null; }
};

/**
 * Las configuraciones de comprobación de fronteras que ya tiene la app (1.0.23), de la app primero y de la raíz
 * después: `{ tool, name, path, evidence, enforces }`. `tool` es la herramienta del catálogo (null si no es suya) y
 * `enforces` si ya hace cumplir fronteras: una configuración de ESLint sólo con reglas de estilo es de la herramienta,
 * pero no comprueba ninguna frontera.
 */
export function toolConfigs(root, directory) {
  const found = [];
  for (const base of declarationBases(directory)) {
    for (const [id, tool] of Object.entries(TOOLS)) {
      for (const file of tool.config) {
        const path = at(base, file);
        const text = readText(root, path);
        if (text === null) continue;
        const line = tool.enforces ? lineMatching(text, tool.enforces) : 1;
        found.push({ tool: id, name: tool.name.split(" (")[0], path, evidence: `${path}:${line ?? 1}`, enforces: line !== null });
      }
    }
    for (const check of FOREIGN_CHECKS) {
      for (const file of check.files) {
        const path = at(base, file);
        const text = readText(root, path);
        const line = text === null ? null : lineMatching(text, check.rule);
        if (line !== null) found.push({ tool: null, name: check.name, path, evidence: `${path}:${line}`, enforces: true });
      }
    }
  }
  return found;
}

/**
 * La herramienta que comprobará `architecture` en una app con estas configuraciones (`toolConfigs`), o null si su
 * ecosistema no tiene (P2, 1.0.23). La adopción no instala una segunda comprobación junto a la que ya hay:
 *
 * 1. la de la arquitectura, si la app ya tiene su configuración (cualquiera: se extiende en su sitio);
 * 2. si no, una que ya hace cumplir fronteras y sirve para cualquier arquitectura;
 * 3. si no, la del catálogo, con su configuración nueva.
 *
 * Una sola regla para la pregunta del propietario y para el contrato: `{ id, tool, config }`, con `config` null si
 * se escribe nueva.
 */
export function resolveContractTool(architecture, ecosystem, configs) {
  const entry = ARCHITECTURES[architecture];
  const own = entry?.tool ? TOOLS[entry.tool] : null;
  if (!own?.ecosystems.includes(ecosystem)) return null;
  const mine = configs.find((config) => config.tool === entry.tool);
  if (mine) return { id: entry.tool, tool: own, config: mine.path };
  const other = configs.find((config) => config.tool && config.enforces && TOOLS[config.tool].generic && TOOLS[config.tool].ecosystems.includes(ecosystem));
  if (other) return { id: other.tool, tool: TOOLS[other.tool], config: other.path };
  return { id: entry.tool, tool: own, config: null };
}

/** El script del proyecto que ya corre la herramienta, o null: si el proyecto tiene su orden, la comprobación es ésa. */
function projectScript(root, directory, tool) {
  const manifest = (() => { try { return JSON.parse(readText(root, at(directory, "package.json")) ?? "{}"); } catch { return {}; } })();
  const runs = new RegExp(`(?:^|[\\s&;|])(?:npx\\s+)?${tool.binary}(?=\\s|$)`);
  return Object.entries(manifest.scripts ?? {}).find(([, command]) => typeof command === "string" && runs.test(command))?.[0] ?? null;
}

/** Las órdenes de comprobación y de registro de lo existente de la herramienta, desde la app. */
function toolCommands(root, directory, { tool, config }, baseline) {
  const fromApp = (path) => posix.relative(directory, path);
  const paths = { config: fromApp(config ?? at(directory, tool.config[0])), baseline: baseline ? fromApp(baseline) : null };
  const script = config ? projectScript(root, directory, tool) : null;
  return { command: script ? `npm run ${script}` : tool.check(paths), ...(tool.adopt ? { adopt: tool.adopt(paths) } : {}) };
}

/** Las carpetas de primer nivel de la app (o de su `src/`): las partes de «fijar la actual». */
function currentUnits(root, directory) {
  const base = existsSync(join(root, at(directory, "src"))) ? at(directory, "src") : directory;
  const entries = existsSync(join(root, base)) ? readdirSync(join(root, base), { withFileTypes: true }) : [];
  return entries.filter((entry) => entry.isDirectory() && !NOT_UNITS.has(entry.name) && !entry.name.startsWith("."))
    .map((entry) => ({ name: entry.name, path: base === "." ? entry.name : `${base}/${entry.name}` }))
    .sort((left, right) => left.name.localeCompare(right.name));
}

/** La clave de almacén de una app: su directorio, sin barras. La raíz es `raiz`. */
export const appKey = (directory) => (directory === "." ? "raiz" : directory.replaceAll("/", "--"));

const contractFile = (root, key) => join(root, ARCHITECTURE_DIRECTORY, `${key === ECOSYSTEM_CONTRACT ? ECOSYSTEM_CONTRACT : `app-${key}`}.json`);
const historyDirectory = (root) => join(root, ARCHITECTURE_DIRECTORY, "history");

/** Las apps del ecosistema: los directorios más altos con un manifiesto (`#core/project-stack`), en orden. */
export function ecosystemApps(root, tree) {
  const seen = new Map();
  for (const { ecosystem, directory, files } of ecosystemDirectories(root, tree)) if (!seen.has(directory)) seen.set(directory, { directory, ecosystem, files });
  return [...seen.values()].sort((left, right) => left.directory.localeCompare(right.directory));
}

/** El contrato guardado de una app (por su directorio) o del ecosistema, o null. */
export async function readArchitectureContract(root, directory) {
  const path = contractFile(root, directory === ECOSYSTEM_CONTRACT ? ECOSYSTEM_CONTRACT : appKey(directory));
  return (await exists(path)) ? readJson(path) : null;
}

/** La clave de la pregunta de arquitectura de una app o del ecosistema; `change` es la de cambiarla (A6). */
export const architectureQuestionKey = (directory, { change = false } = {}) => `${change ? "architecture-change" : "architecture"}:${directory === ECOSYSTEM_CONTRACT ? ECOSYSTEM_CONTRACT : appKey(directory)}`;

/** La arquitectura del catálogo que nombra una opción de su pregunta, por su título, o null. */
/** Los nombres con que Nilo pudo escribir una arquitectura, uno por idioma. */
export const titlesOf = (id) => ({ current: wordings("Fijar la actual"), "modular-monolith": wordings("Monolito modular") })[id] ?? [ARCHITECTURES[id].title];
export const architectureOfChoice = (choice) => Object.entries(ARCHITECTURES).find(([id]) => titlesOf(id).includes(choice))?.[0] ?? null;

/**
 * La colocación de la app mientras su pregunta espera (AQ2, 1.4.1): por cada
 * app sin contrato con pregunta de arquitectura, un contrato provisional con
 * sólo el `placement` de la opción que manda hoy (la que respondió el
 * propietario si ya lo hizo, si no la recomendada). Lo mide el mismo
 * `placementOf` que un contrato, pero sólo avisa: imponer sin contrato sería
 * imponer una arquitectura que el propietario no eligió. «Fijar la actual» no
 * declara lugares nuevos y no avisa. `contracts`: los guardados, si ya se leyeron.
 */
export async function provisionalContracts(root, contracts = null) {
  const chosen = new Set((contracts ?? await listArchitectureContracts(root)).map((contract) => contract.app));
  const questions = (await readHumanGate(root, PROJECT_GATE)).questions;
  return ecosystemApps(root).filter(({ directory }) => !chosen.has(directory)).flatMap(({ directory }) => {
    const question = questions.filter((entry) => entry.key === architectureQuestionKey(directory)).at(-1);
    const architecture = architectureOfChoice(question?.answer ? question.answer.choice : question?.recommended);
    const placement = ARCHITECTURES[architecture]?.placement?.(directory);
    return placement ? [{ app: directory, architecture, placement, provisional: true }] : [];
  });
}

/**
 * Lo nuevo que cae fuera de la colocación (A5; AQ2, 1.4.1): `[{ path, contract }]`,
 * con el contrato de la app de cada ruta (el más hondo), provisional o no. Una
 * sola regla para la planificación y la entrega; quien llama decide si un
 * contrato provisional avisa y uno elegido reprueba.
 */
export function misplacedPaths(contracts, paths, { initiativeId = null } = {}) {
  return paths.map((path) => ({ path, contract: contractFor(contracts, path) }))
    .filter(({ path, contract }) => contract?.placement && !protectedWriter(contract, { initiativeId }) && !placementOf(contract, path));
}

/** El aviso de una ruta nueva que no cae donde la pondría la arquitectura que aún no se eligió (AQ2, 1.4.1). */
export function placementAdvisory({ path, contract }) {
  return t(p`ARCHITECTURE-PLACEMENT-ADVISORY: ${path} no cae donde lo pondría ${ARCHITECTURES[contract.architecture].title}, la que la pregunta de arquitectura `,
    p`de la app ${contract.app} propone; sus lugares: ${describePlacement(contract)}. Aún no se exige: pasa a exigirse cuando el propietario la elija`);
}

/** Todos los contratos de apps guardados, por directorio. */
export async function listArchitectureContracts(root) {
  const directory = join(root, ARCHITECTURE_DIRECTORY);
  if (!(await exists(directory))) return [];
  const contracts = [];
  for (const name of (await readdir(directory)).filter((entry) => entry.startsWith("app-") && entry.endsWith(".json")).sort()) {
    contracts.push(await readJson(join(directory, name)));
  }
  return contracts;
}

/** La app con contrato que contiene `path` (la más profunda), o null. */
export function contractFor(contracts, path) {
  const value = String(path).replaceAll("\\", "/");
  return [...contracts].filter((contract) => contract.app === "." || value === contract.app || value.startsWith(`${contract.app}/`))
    .sort((left, right) => right.app.length - left.app.length)[0] ?? null;
}

/** Lo que compone el contrato de `architecture` para la app de `directory`: lo que el propietario elige es esto. */
export function composeContract(root, { directory, ecosystem, architecture }) {
  const entry = ARCHITECTURES[architecture];
  if (!entry) throw new Error(t`ARCHITECTURE-UNKNOWN: ${architecture} no está en el catálogo (${ARCHITECTURE_IDS.join(", ")})`);
  // La comprobación que el proyecto ya tiene, si la hay (P2, 1.0.23); si no, la del catálogo.
  const resolved = resolveContractTool(architecture, ecosystem, toolConfigs(root, directory));
  const tool = resolved?.tool ?? null;
  const units = entry.units ? entry.units(directory) : currentUnits(root, directory);
  const placement = entry.placement ? entry.placement(directory)
    : { ...Object.fromEntries(units.map((unit) => [unit.name, [`${unit.path}/**`]])), prueba: TESTS(directory) };
  const config = tool ? [...new Set([...(resolved.config ? [resolved.config] : []), ...tool.config.map((file) => at(directory, file))])] : [];
  const baseline = tool?.baseline
    ? declarationBases(directory).map((base) => at(base, tool.baseline)).find((path) => existsSync(join(root, path))) ?? at(directory, tool.baseline) : null;
  return {
    schema_version: ARCHITECTURE_CONTRACT_SCHEMA_VERSION, scope: "app", app: directory, ecosystem, architecture, units, rules: [...entry.rules], placement,
    public_api: entry.public_api,
    check: tool ? { tool: tool.name, ...toolCommands(root, directory, resolved, baseline), cwd: directory, install: tool.install, packages: [...tool.packages], note: tool.note,
      ...(resolved.config ? { config: resolved.config } : {}) } : null,
    baseline,
    // Lo que nadie edita salvo la unit de adopción o de migración (A4): la configuración de la herramienta (la que ya
    // tenía el proyecto, y las que se podrían escribir junto a ella), su registro y el contrato.
    protected_paths: [...config, ...(baseline ? [baseline] : []), `${ARCHITECTURE_DIRECTORY}/**`],
  };
}

/** El contrato del ecosistema: sus apps, qué puede usar cada una de otra y lo que comparten. */
export function composeEcosystemContract(root, { choice, crossings = [] }) {
  const apps = ecosystemApps(root).map(({ directory, ecosystem }) => ({ directory, ecosystem,
    depends_on: choice === "current" ? [...new Set(crossings.filter((entry) => entry.from === directory).map((entry) => entry.to))].sort() : [] }));
  return { schema_version: ARCHITECTURE_CONTRACT_SCHEMA_VERSION, scope: "ecosystem", app: null, architecture: choice === "current" ? "current" : "independent-apps",
    apps, shared: ["packages/**"], rules: choice === "current" ? [t("sólo las relaciones entre apps de hoy; ninguna nueva")]
      : [t("ninguna app importa el código de otra: lo común va en un paquete compartido")],
    check: null, baseline: null, protected_paths: [`${ARCHITECTURE_DIRECTORY}/**`] };
}

const CONTRACT_KEYS = ["$schema", "schema_version", "scope", "app", "ecosystem", "architecture", "version", "units", "rules", "placement", "public_api",
  "check", "baseline", "protected_paths", "apps", "shared", "adoption", "decided_by", "recorded_at"];

/** Lo que está mal en un contrato, contra su forma y contra el árbol de ahora. Vacío es válido. */
export function contractProblems(root, contract) {
  const problems = [];
  if (!contract || typeof contract !== "object") return [t("el contrato es un objeto")];
  for (const key of Object.keys(contract)) if (!CONTRACT_KEYS.includes(key)) problems.push(t`${key} es una clave desconocida`);
  if (contract.schema_version !== ARCHITECTURE_CONTRACT_SCHEMA_VERSION) problems.push(`schema_version es ${ARCHITECTURE_CONTRACT_SCHEMA_VERSION}`);
  if (!["app", "ecosystem"].includes(contract.scope)) problems.push(t("scope es app o ecosystem"));
  if (!contract.decided_by?.question_id || !contract.decided_by?.answered_at) problems.push(t("decided_by lleva la pregunta del Human-Gate que lo decidió y su fecha"));
  if (contract.scope === "ecosystem") {
    if (!Array.isArray(contract.apps)) problems.push(t("apps es la lista de apps del ecosistema"));
    return problems;
  }
  if (!ARCHITECTURE_IDS.includes(contract.architecture)) problems.push(t`architecture es una de ${ARCHITECTURE_IDS.join(", ")}`);
  if (typeof contract.app !== "string" || !contract.app) problems.push(t("app es el directorio de la app"));
  else if (!existsSync(join(root, contract.app)) || !statSync(join(root, contract.app)).isDirectory()) problems.push(t`la app ${contract.app} no existe en el proyecto`);
  const inside = (pattern) => contract.app === "." || pattern === contract.app || pattern.startsWith(`${contract.app}/`);
  if (!contract.placement || typeof contract.placement !== "object" || !Object.keys(contract.placement).length) problems.push(t("placement dice dónde va cada tipo de código nuevo"));
  else {
    for (const [kind, globs] of Object.entries(contract.placement)) {
      if (!Array.isArray(globs) || !globs.length) problems.push(t`placement.${kind} es una lista de rutas`);
      else for (const glob of globs) if (typeof glob !== "string" || !inside(glob)) problems.push(t`placement.${kind}: ${glob} está fuera de la app ${contract.app}`);
    }
  }
  if (!Array.isArray(contract.protected_paths)) problems.push(t("protected_paths es una lista de rutas"));
  if (contract.check !== null && (typeof contract.check?.command !== "string" || !contract.check.command.trim())) problems.push(t("check es null o lleva su command"));
  return problems;
}

/** Guarda el contrato: el anterior, si lo hay, pasa al historial con su versión (A6). Sólo lo llama `architecture:apply`. */
export async function writeArchitectureContract(root, contract) {
  const key = contract.scope === "ecosystem" ? ECOSYSTEM_CONTRACT : appKey(contract.app);
  const path = contractFile(root, key);
  const previous = (await exists(path)) ? await readJson(path) : null;
  if (previous) {
    await mkdir(historyDirectory(root), { recursive: true });
    await writeJsonAtomic(join(historyDirectory(root), `${key}.${previous.version ?? 1}.json`), previous);
  }
  const written = { $schema: "../schema/architecture-contract.schema.json", ...contract, version: (previous?.version ?? 0) + 1, recorded_at: new Date().toISOString() };
  await mkdir(join(root, ARCHITECTURE_DIRECTORY), { recursive: true });
  await writeJsonAtomic(path, written);
  return { contract: written, previous };
}

/**
 * Liga el contrato vigente a su unit de adopción o migración, sin nueva versión:
 * el contrato se escribe antes que la unit para que la rija desde que nace (su
 * initiative es la que puede tocar lo protegido), y la unit se anota después.
 */
export async function recordAdoptionUnit(root, contract, unitId) {
  const key = contract.scope === "ecosystem" ? ECOSYSTEM_CONTRACT : appKey(contract.app);
  const updated = { ...contract, adoption: { ...contract.adoption, unit: unitId } };
  await writeJsonAtomic(contractFile(root, key), updated);
  return updated;
}

/** Deshace `writeArchitectureContract` si lo que sigue al contrato falla: vuelve el anterior, o ninguno. */
export async function revertArchitectureContract(root, { contract, previous }) {
  const key = contract.scope === "ecosystem" ? ECOSYSTEM_CONTRACT : appKey(contract.app);
  if (previous) {
    await writeJsonAtomic(contractFile(root, key), previous);
    await rm(join(historyDirectory(root), `${key}.${previous.version ?? 1}.json`), { force: true });
  } else await rm(contractFile(root, key), { force: true });
}

/** Las versiones anteriores del contrato de una app, de la más antigua a la más reciente. */
export async function contractHistory(root, directory) {
  const key = directory === ECOSYSTEM_CONTRACT ? ECOSYSTEM_CONTRACT : appKey(directory);
  const path = historyDirectory(root);
  if (!(await exists(path))) return [];
  const names = (await readdir(path)).filter((name) => name.startsWith(`${key}.`) && name.endsWith(".json"));
  const versions = await Promise.all(names.map((name) => readJson(join(path, name))));
  return versions.sort((left, right) => (left.version ?? 0) - (right.version ?? 0));
}

/**
 * ¿Rige ya la comprobación del contrato? Desde que su unit de adopción (A3) o de
 * migración (A6) llegó a DONE: antes, la herramienta todavía no está instalada.
 * `statusOf(unitId)` da el estado de la unit. La colocación (A5) rige desde que
 * hay contrato: no depende de ninguna herramienta.
 */
export async function checkEnforced(contract, statusOf) {
  if (!contract?.check) return false;
  if (!contract.adoption) return true;
  // Una adopción todavía sin unit (se está creando) no ha instalado nada: no rige.
  if (!contract.adoption.unit) return false;
  return (await statusOf(contract.adoption.unit)) === "DONE";
}

/**
 * ¿Puede una unit de `initiativeId` tocar lo protegido del contrato? Sólo las de
 * su initiative de adopción o de migración (A3, A6): la que instala la herramienta
 * y las de refactor que reducen su registro. Nadie más, de ningún rol.
 */
export const protectedWriter = (contract, { initiativeId = null } = {}) => Boolean(initiativeId) && contract?.adoption?.initiative === initiativeId;

/** Lo protegido de los contratos fuera de `.Nilo/` (lo de `.Nilo/` ya es de la CLI): lo que no escribe una unit ajena a su adopción. */
export function protectedPathsFor(contracts, { initiativeId = null } = {}) {
  return [...new Set(contracts.filter((contract) => !protectedWriter(contract, { initiativeId }))
    .flatMap((contract) => (contract.protected_paths ?? []).filter((path) => !path.startsWith(".Nilo/"))))].sort();
}

/** Lo protegido de todos los contratos que cae en `path`: `[{ contract, pattern }]`. Un patrón de escritura cae si lo protegido lo contiene entero. */
export function protectedHits(contracts, path, { initiativeId = null } = {}) {
  const value = String(path).replaceAll("\\", "/");
  const falls = (pattern) => (/[*?]/.test(value) ? patternContains(pattern, value) : pathMatchesPattern(value, pattern));
  return contracts.filter((contract) => !protectedWriter(contract, { initiativeId }))
    .flatMap((contract) => (contract.protected_paths ?? []).filter(falls).map((pattern) => ({ contract, pattern })));
}

/**
 * Dónde cae una ruta nueva en el contrato (A5): el tipo de código cuyo
 * `placement` la contiene, o null. Un patrón con comodines cae si un `placement`
 * lo contiene entero.
 */
export function placementOf(contract, path) {
  for (const [kind, globs] of Object.entries(contract.placement ?? {})) {
    if (globs.some((glob) => (/[*?]/.test(path) ? patternContains(glob, path) : pathMatchesPattern(path, glob)))) return kind;
  }
  return null;
}

/** Los tipos de código y sus lugares, en una línea: lo que se le dice a quien colocó mal. */
export const describePlacement = (contract) => Object.entries(contract.placement ?? {}).map(([kind, globs]) => `${kind}: ${globs.join(", ")}`).join("; ");

/** El contrato en la forma que lee el agente que escribe (A5): sin lo que es de Nilo. */
export function contractBrief(contract) {
  return { app: contract.app, architecture: contract.architecture, title: ARCHITECTURES[contract.architecture]?.title ?? contract.architecture,
    units: contract.units, rules: contract.rules, placement: contract.placement, public_api: contract.public_api, protected_paths: contract.protected_paths,
    check: contract.check ? contract.check.command : null };
}

export { TOOLS as ARCHITECTURE_TOOLS };
