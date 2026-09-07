import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { exists, resolveProject } from "./paths.mjs";
import { git } from "./git.mjs";

/**
 * Exploración de un proyecto que ya está en producción.
 *
 * El Harness se instala muchas veces sobre código que lleva tiempo vivo y que
 * quizá nunca tuvo pruebas, CI, linter ni revisión de seguridad. Hasta ahora la
 * instalación no miraba nada de eso: adoptaba el proyecto a ciegas y el primer
 * Quality Plan decidía obligaciones a partir de nombres de fichero.
 *
 * Dos restricciones mandan el diseño, y conviene decirlas antes que nada:
 *
 * 1. **El Harness es un CLI: no puede llamar a una IA.** Así que aquí no se
 *    interpreta nada. Se descubre lo que se puede afirmar leyendo ficheros, y
 *    la interpretación —qué significa, qué stack es de verdad, qué conviene
 *    hacer— la hace el rol `architect` sobre este informe.
 * 2. **No se ejecuta nada.** Ni `npm ls`, ni `pip freeze`, ni red. Toda
 *    ejecución externa pasa por el broker con aprobación, y una exploración que
 *    corriera comandos de un proyecto desconocido sería exactamente el agujero
 *    que ese broker existe para tapar. Todo lo de aquí son lecturas de fichero.
 *
 * Por eso el informe distingue lo que **observa** de lo que **no encuentra**, y
 * los hechos salen como *propuestas*: publicarlos exige `knowledge:fact:publish`
 * con aprobación del propietario, que es donde ya vive esa decisión.
 */

const SKIP = new Set([".git", "node_modules", ".next", "dist", "build", "coverage", "vendor",
  "__pycache__", ".venv", "venv", "target", ".harness"]);
const MAX_ENTRIES = 4000;

/** Recorrido acotado: un proyecto en produccion puede ser enorme. */
async function walk(root) {
  const found = [];
  const queue = [{ directory: root, prefix: "" }];
  while (queue.length && found.length < MAX_ENTRIES) {
    const { directory, prefix } = queue.shift();
    let entries = [];
    try { entries = await readdir(directory, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (SKIP.has(entry.name)) continue;
      const relative_path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) queue.push({ directory: join(directory, entry.name), prefix: relative_path });
      else found.push(relative_path);
      if (found.length >= MAX_ENTRIES) break;
    }
  }
  return found;
}

async function readJsonSafe(root, relative_path) {
  try { return JSON.parse(await readFile(join(root, relative_path), "utf8")); } catch { return null; }
}

const LANGUAGE_MARKERS = Object.freeze([
  ["package.json", "javascript"], ["tsconfig.json", "typescript"], ["pyproject.toml", "python"],
  ["requirements.txt", "python"], ["go.mod", "go"], ["Cargo.toml", "rust"], ["composer.json", "php"],
  ["Gemfile", "ruby"], ["pom.xml", "java"], ["build.gradle", "java"], ["build.gradle.kts", "kotlin"],
]);

const PACKAGE_MANAGERS = Object.freeze([
  ["pnpm-lock.yaml", "pnpm"], ["package-lock.json", "npm"], ["yarn.lock", "yarn"], ["bun.lock", "bun"],
  ["bun.lockb", "bun"], ["poetry.lock", "poetry"], ["uv.lock", "uv"], ["Cargo.lock", "cargo"],
  ["composer.lock", "composer"], ["Gemfile.lock", "bundler"],
]);

const FRAMEWORKS = Object.freeze([
  ["next", "next.js"], ["nuxt", "nuxt"], ["@remix-run/react", "remix"], ["astro", "astro"],
  ["react", "react"], ["vue", "vue"], ["svelte", "svelte"], ["@angular/core", "angular"],
  ["express", "express"], ["fastify", "fastify"], ["@nestjs/core", "nestjs"], ["koa", "koa"],
  ["django", "django"], ["flask", "flask"], ["fastapi", "fastapi"],
]);

const TEST_RUNNERS = Object.freeze([
  ["vitest", "vitest"], ["jest", "jest"], ["mocha", "mocha"], ["@playwright/test", "playwright"],
  ["cypress", "cypress"], ["pytest", "pytest"], ["ava", "ava"],
]);

const LINTERS = Object.freeze([["eslint", "eslint"], ["@biomejs/biome", "biome"], ["ruff", "ruff"],
  ["flake8", "flake8"], ["pylint", "pylint"], ["standard", "standard"]]);

function detect(pairs, has) {
  return pairs.filter(([marker]) => has(marker)).map(([, name]) => name);
}

export async function exploreProject(project = ".") {
  const root = await resolveProject(project);
  const files = await walk(root);
  const fileSet = new Set(files);
  const has = (path) => fileSet.has(path);
  const some = (predicate) => files.some(predicate);

  const manifest = await readJsonSafe(root, "package.json");
  const dependencies = manifest
    ? { ...manifest.dependencies, ...manifest.devDependencies, ...manifest.peerDependencies, ...manifest.optionalDependencies }
    : {};
  const scripts = manifest?.scripts ?? {};
  const hasDependency = (name) => Object.hasOwn(dependencies, name);

  const languages = [...new Set(detect(LANGUAGE_MARKERS, has))];
  const packageManagers = detect(PACKAGE_MANAGERS, has);
  const frameworks = detect(FRAMEWORKS, hasDependency);
  const testRunners = detect(TEST_RUNNERS, hasDependency);
  const linters = [...new Set([
    ...detect(LINTERS, hasDependency),
    ...(some((path) => /^(\.eslintrc|eslint\.config\.)/.test(path)) ? ["eslint"] : []),
    ...(has("biome.json") ? ["biome"] : []),
    ...(has("ruff.toml") || has(".ruff.toml") ? ["ruff"] : []),
  ])];

  const testFiles = files.filter((path) => /(^|\/)(tests?|__tests__|spec)\//.test(path)
    || /\.(test|spec)\.[a-z]+$/.test(path) || /(^|\/)test_[^/]+\.py$/.test(path));
  const workflows = files.filter((path) => path.startsWith(".github/workflows/"));
  // Un `.env` en disco no es un secreto filtrado: casi siempre esta ignorado y
  // asi debe estar. Medido al estrenar esto contra los 5 proyectos reales: los 9
  // ficheros .env encontrados estaban correctamente fuera de git, y la alerta
  // salto en los 5. Una alerta de seguridad que grita sin motivo enseña a
  // ignorarla, asi que se comprueba si git los sigue de verdad.
  const envFiles = files.filter((path) => /(^|\/)\.env(\.|$)/.test(path) && !/\.example$|\.sample$|\.template$/.test(path));
  const isRepository = git(root, ["rev-parse", "--is-inside-work-tree"], { optional: true }) === "true";
  const trackedEnv = isRepository
    ? envFiles.filter((path) => git(root, ["ls-files", "--error-unmatch", "--", path], { optional: true }) !== null)
    : [];

  const stack = {
    languages, package_managers: packageManagers, frameworks, test_runners: testRunners, linters,
    workspaces: Array.isArray(manifest?.workspaces) ? manifest.workspaces : (manifest?.workspaces?.packages ?? []),
    containerized: has("Dockerfile") || has("docker-compose.yml") || has("compose.yaml"),
    typescript_strict: (await readJsonSafe(root, "tsconfig.json"))?.compilerOptions?.strict === true,
  };

  // Lo que NO se encuentra es lo que hace útil esta exploración: un proyecto en
  // producción sin pruebas ni CI necesita saberlo antes de que el Harness
  // empiece a exigirle evidencia que no puede producir.
  const gaps = [];
  const gap = (id, detail) => gaps.push({ id, detail });
  if (!testFiles.length) gap("sin-pruebas", "no se encuentra ningún fichero de prueba en el árbol");
  else if (!testRunners.length && !scripts.test) gap("pruebas-sin-runner", `${testFiles.length} ficheros de prueba pero ningún runner declarado`);
  if (!workflows.length && !has(".gitlab-ci.yml") && !has("Jenkinsfile")) gap("sin-ci", "no hay workflows de integración continua");
  if (!linters.length) gap("sin-linter", "no hay linter declarado ni configurado");
  if (languages.includes("typescript") && !stack.typescript_strict) gap("typescript-no-estricto", "tsconfig.json sin compilerOptions.strict");
  if (!packageManagers.length && manifest) gap("sin-lockfile", "hay package.json pero ningún lockfile: las dependencias no están fijadas");
  if (trackedEnv.length) gap("env-versionado", `git sigue ${trackedEnv.length} fichero(s) .env: ${trackedEnv.join(", ")}. Revisa si contienen secretos`);
  else if (!isRepository && envFiles.length) gap("env-sin-control-de-versiones", `hay ${envFiles.length} fichero(s) .env y el proyecto no es un repositorio git: no se puede comprobar si estan ignorados`);
  if (!some((path) => /^(readme|README)/.test(path))) gap("sin-readme", "no hay README en la raíz");
  if (!has("SECURITY.md") && !has(".github/SECURITY.md")) gap("sin-politica-seguridad", "no hay SECURITY.md");

  // Propuestas, no hechos. Publicarlos exige `knowledge:fact:publish` con
  // aprobación del propietario: la exploración observa, no decide.
  const proposed_facts = [];
  const propose = (key, value, evidence) => { if (value !== null && value !== undefined && (!Array.isArray(value) || value.length)) proposed_facts.push({ key, value, evidence }); };
  propose("stack.languages", languages, LANGUAGE_MARKERS.filter(([marker]) => has(marker)).map(([marker]) => marker));
  propose("stack.package_manager", packageManagers[0] ?? null, PACKAGE_MANAGERS.filter(([marker]) => has(marker)).map(([marker]) => marker));
  propose("stack.frameworks", frameworks, ["package.json"]);
  propose("stack.test_runners", testRunners, ["package.json"]);
  propose("stack.containerized", stack.containerized, ["Dockerfile", "docker-compose.yml"].filter(has));

  return {
    schema_version: "1.0.0",
    project: root,
    // Se dice explícitamente para que nadie lea el informe como un análisis.
    method: "deterministic-file-reads-only",
    interpretation: "architect",
    scanned_files: files.length,
    truncated: files.length >= MAX_ENTRIES,
    stack,
    observed: {
      test_files: testFiles.length,
      ci_workflows: workflows.length,
      scripts: Object.keys(scripts).sort(),
      env_files: envFiles,
      tracked_env_files: trackedEnv,
      git_repository: isRepository,
    },
    gaps,
    proposed_facts,
  };
}
