import { execFileSync } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { exists, resolveProject } from "#core/paths";
import { scmFor } from "#core/scm";
import { createFileSafely } from "#core/files";
import { sha256, writeJsonAtomic } from "#core/json";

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
 *    hacer— la hace el `planner` sobre este informe.
 * 2. **No se ejecuta nada.** Ni `npm ls`, ni `pip freeze`, ni red. Toda
 *    ejecución externa pasa por el broker con aprobación, y una exploración que
 *    corriera comandos de un proyecto desconocido sería exactamente el agujero
 *    que ese broker existe para tapar. Todo lo de aquí son lecturas de fichero.
 *
 * Por eso el informe distingue lo que **observa** de lo que **no encuentra**, y
 * los hechos salen como *propuestas*: qué se documenta lo decide el planner, no
 * la exploración.
 */

const SKIP = new Set([".git", "node_modules", ".next", "dist", "build", "coverage", "vendor",
  "__pycache__", ".venv", "venv", "target", ".Nilo"]);
const MAX_ENTRIES = 4000;
// Un monorepo grande puede tener decenas de manifiestos; se leen acotados.
const MAX_MANIFESTS = 200;
const PACKAGE_MANIFESTS = new Set(["package.json", "requirements.txt", "pyproject.toml", "go.mod",
  "Cargo.toml", "composer.json", "Gemfile", "pom.xml", "build.gradle", "build.gradle.kts"]);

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

/**
 * `tsconfig.json` es oficialmente JSONC: admite comentarios y comas finales.
 * Un `JSON.parse` a secas fallaba con ellos, y como el fallo se tragaba en
 * silencio el informe decia `typescript_configs: 0` —que se lee como "no hay
 * ninguno"— cuando la verdad era "no pude leerlos". Un proyecto con
 * `strict: true` entre comentarios se reportaba como no estricto.
 *
 * Se recorre caracter a caracter en vez de usar una expresion regular porque un
 * `//` dentro de una cadena no es un comentario.
 */
export function parseJsonc(source) {
  let out = "";
  let inString = false; let escaped = false; let comment = null;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]; const next = source[index + 1];
    if (comment === "line") { if (char === String.fromCharCode(10)) { comment = null; out += char; } continue; }
    if (comment === "block") { if (char === "*" && next === "/") { comment = null; index += 1; } continue; }
    if (inString) {
      out += char;
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') { inString = true; out += char; continue; }
    if (char === "/" && next === "/") { comment = "line"; index += 1; continue; }
    if (char === "/" && next === "*") { comment = "block"; index += 1; continue; }
    out += char;
  }
  // Comas finales, tambien admitidas por JSONC.
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

async function readJsonSafe(root, relative_path) {
  let source;
  try { source = await readFile(join(root, relative_path), "utf8"); } catch { return null; }
  try { return JSON.parse(source); } catch { /* puede ser JSONC */ }
  try { return parseJsonc(source); } catch { return null; }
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
  const some = (predicate) => files.some(predicate);
  const base = (path) => path.slice(path.lastIndexOf("/") + 1);

  // Una plataforma real casi nunca tiene un solo manifiesto en la raiz. Medido
  // sobre un monorepo de 49 microservicios: tenia `package-lock.json` en la raiz
  // pero ningun `package.json`, asi que mirar solo la raiz devolvia lenguajes,
  // frameworks, runners y linters vacios, y denunciaba "pruebas sin runner"
  // sobre 103 ficheros de prueba cuyos runners estaban declarados por servicio.
  // Un marcador cuenta este donde este.
  const has = (path) => fileSet.has(path) || files.some((entry) => base(entry) === path);

  const manifestPaths = files.filter((path) => base(path) === "package.json").slice(0, MAX_MANIFESTS);
  const manifests = [];
  const unreadable = [];
  for (const path of manifestPaths) {
    const value = await readJsonSafe(root, path);
    if (value) manifests.push({ path, value });
    else unreadable.push(path);
  }
  const dependencies = {};
  const scripts = {};
  for (const { value } of manifests) {
    Object.assign(dependencies, value.dependencies, value.devDependencies, value.peerDependencies, value.optionalDependencies);
    Object.assign(scripts, value.scripts);
  }
  const manifest = manifests.find((entry) => entry.path === "package.json")?.value ?? null;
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
  const scm = scmFor(root);
  const isRepository = scm.available();
  const trackedEnv = isRepository
    ? envFiles.filter((path) => scm.isTracked(path))
    : [];

  // `tsconfig.json` seguia leyendose solo en la raiz. En un monorepo poliglota
  // puede no haber ninguno arriba, y entonces `strict` daba false y se denunciaba
  // "typescript no estricto" sin haber leido un solo tsconfig: ausencia de
  // fichero raiz no es lo mismo que ausencia de strict.
  const tsconfigPaths = files.filter((path) => base(path) === "tsconfig.json").slice(0, MAX_MANIFESTS);
  const tsconfigs = [];
  for (const path of tsconfigPaths) {
    const value = await readJsonSafe(root, path);
    if (value) tsconfigs.push({ path, strict: value.compilerOptions?.strict === true });
    else unreadable.push(path);
  }
  const strictCount = tsconfigs.filter((entry) => entry.strict).length;

  const stack = {
    languages, package_managers: packageManagers, frameworks, test_runners: testRunners, linters,
    workspaces: Array.isArray(manifest?.workspaces) ? manifest.workspaces : (manifest?.workspaces?.packages ?? []),
    // Cuenta todo manifiesto de paquete, no solo los de node: un monorepo
    // poliglota tenia 33 `package.json` y varios servicios en Python cuyo
    // manifiesto es `requirements.txt` o `pyproject.toml`.
    packages: files.filter((path) => PACKAGE_MANIFESTS.has(base(path))).length,
    node_packages: manifests.length,
    containerized: some((path) => ["Dockerfile", "docker-compose.yml", "compose.yaml", "Containerfile"].includes(base(path))),
    typescript_configs: tsconfigs.length,
    typescript_strict_configs: strictCount,
    typescript_strict: tsconfigs.length > 0 && strictCount === tsconfigs.length,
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
  if (tsconfigs.length && strictCount < tsconfigs.length) {
    gap("typescript-no-estricto", `${tsconfigs.length - strictCount} de ${tsconfigs.length} tsconfig.json sin compilerOptions.strict`);
  }
  if (!packageManagers.length && manifest) gap("sin-lockfile", "hay package.json pero ningún lockfile: las dependencias no están fijadas");
  if (trackedEnv.length) gap("env-versionado", `git sigue ${trackedEnv.length} fichero(s) .env: ${trackedEnv.join(", ")}. Revisa si contienen secretos`);
  else if (!isRepository && envFiles.length) gap("env-sin-control-de-versiones", `hay ${envFiles.length} fichero(s) .env y el proyecto no es un repositorio git: no se puede comprobar si estan ignorados`);
  if (!some((path) => /^(readme|README)/.test(path))) gap("sin-readme", "no hay README en la raíz");
  if (!has("SECURITY.md") && !has(".github/SECURITY.md")) gap("sin-politica-seguridad", "no hay SECURITY.md");
  // No poder leer un manifiesto no es lo mismo que no tenerlo, y callarlo hace
  // que el resto del informe parezca mas completo de lo que es.
  if (unreadable.length) gap("manifiestos-ilegibles", `${unreadable.length} manifiesto(s) no se pudieron interpretar: ${unreadable.slice(0, 5).join(", ")}`);

  // Propuestas, no hechos: la exploración observa, y qué se documenta lo decide el planner.
  const proposed_facts = [];
  // Sin evidencia no hay propuesta. Proponer `stack.containerized: false` con
  // `evidence: []` afirmaba una ausencia como si fuera un hallazgo, y en un
  // monorepo esa ausencia era ademas falsa.
  const propose = (key, value, evidence) => {
    if (value === null || value === undefined) return;
    if (Array.isArray(value) && !value.length) return;
    if (!evidence.length) return;
    proposed_facts.push({ key, value, evidence });
  };
  propose("stack.languages", languages, files.filter((path) => LANGUAGE_MARKERS.some(([marker]) => base(path) === marker)).slice(0, 8));
  // Se proponia `packageManagers[0]`, que elegia uno arbitrariamente por el
  // orden de la lista interna. Un monorepo con npm y bun a la vez recibia
  // "el gestor es npm" como hecho: mas precision de la que sostiene la evidencia.
  propose("stack.package_managers", packageManagers, files.filter((path) => PACKAGE_MANAGERS.some(([marker]) => base(path) === marker)).slice(0, 8));
  propose("stack.frameworks", frameworks, manifestPaths.slice(0, 8));
  propose("stack.test_runners", testRunners, manifestPaths.slice(0, 8));
  propose("stack.containerized", stack.containerized || null,
    files.filter((path) => ["Dockerfile", "docker-compose.yml", "compose.yaml", "Containerfile"].includes(base(path))).slice(0, 8));

  return {
    schema_version: "1.0.0",
    project: root,
    // Se dice explícitamente para que nadie lea el informe como un análisis.
    method: "deterministic-file-reads-only",
    interpretation: "planner",
    scanned_files: files.length,
    truncated: files.length >= MAX_ENTRIES,
    stack,
    observed: {
      test_files: testFiles.length,
      ci_workflows: workflows.length,
      scripts: Object.keys(scripts).sort(),
      unreadable_manifests: unreadable,
      env_files: envFiles,
      tracked_env_files: trackedEnv,
      git_repository: isRepository,
    },
    gaps,
    proposed_facts,
  };
}

/**
 * El inventario de la instalación (X2, 18.0.0): lo que se prueba leyendo el
 * árbol y preguntando a git, sin interpretar manifiestos. Es la primera
 * evidencia de la exploración: `install` lo registra como sonda `inventory`.
 *
 * - Cada repo bajo la raíz (un `.git`, carpeta o fichero), con su rama, lo
 *   modificado y lo no seguido, y su último commit.
 * - Los restos que se prueban por fichero, cada uno con su prueba: un `.Nilo`
 *   que no es el de la instalación, los respaldos `.env.bak`/`.env.prev` (por
 *   nombre y huella, nunca leídos como texto: la huella dice si coinciden con el
 *   `.env` vivo), las copias `dist.prev-*`, las salidas sueltas de agentes
 *   (`response.json` sin seguimiento), la configuración local que su repo no
 *   ignora (`.codex/`, `.mcp.json`) y los adaptadores versionados que deberían
 *   ser locales (`CLAUDE.md`, `AGENTS.md`, `.claude/settings.local.json`).
 */
const INVENTORY_SKIP = new Set(["node_modules", ".next", "__pycache__", ".venv", "venv", "target", "vendor", "coverage"]);
const INVENTORY_MAX_ENTRIES = 20_000;
const ENV_BACKUP = /^\.env(?:\.[\w-]+)?\.(?:bak|prev)$|^\.env\.(?:bak|prev)(?:[.-][\w-]+)?$/;
const LOCAL_CONFIG = new Set([".codex", ".mcp.json"]);
const LOCAL_ADAPTERS = new Set(["CLAUDE.md", "AGENTS.md", ".claude/settings.local.json"]);

function gitIn(directory, args) {
  try {
    return execFileSync("git", ["-C", directory, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true }).replace(/\n$/, "");
  } catch { return null; }
}

async function walkInventory(root) {
  const files = []; const directories = []; const repos = [];
  const queue = [""];
  let seen = 0;
  while (queue.length && seen < INVENTORY_MAX_ENTRIES) {
    const prefix = queue.shift();
    let entries = [];
    try { entries = await readdir(prefix ? join(root, prefix) : root, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      seen += 1;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.name === ".git") { repos.push(prefix); continue; }
      if (INVENTORY_SKIP.has(entry.name)) continue;
      if (entry.isDirectory()) {
        directories.push(path);
        // El `.Nilo` de la instalación es suyo; uno anidado es un resto, y no se recorre.
        if (entry.name === ".Nilo") continue;
        if (entry.name === "dist" || entry.name === "build") continue;
        queue.push(path);
      } else files.push(path);
    }
  }
  return { files, directories, repos: repos.sort(), truncated: seen >= INVENTORY_MAX_ENTRIES };
}

/** El repo más cercano que contiene una ruta, o null. */
const repoOf = (repos, path) => repos.filter((repo) => repo === "" || path === repo || path.startsWith(`${repo}/`))
  .sort((left, right) => right.length - left.length)[0] ?? null;

const inRepo = (repo, path) => (repo ? path.slice(repo.length + 1) : path);

function repositoryState(root, repo) {
  const directory = repo ? join(root, repo) : root;
  const status = gitIn(directory, ["status", "--porcelain=v1", "-b", "--untracked-files=normal"]);
  const last = gitIn(directory, ["log", "-1", "--format=%H%x09%cI%x09%s"]);
  const lines = (status ?? "").split("\n").filter(Boolean);
  const branch = lines[0]?.startsWith("## ") ? lines.shift().slice(3) : null;
  const [hash, date, ...subject] = (last ?? "").split("\t");
  return { path: repo || ".", readable: status !== null, branch,
    modified: lines.filter((line) => !line.startsWith("??")).map((line) => line.slice(3)),
    untracked: lines.filter((line) => line.startsWith("??")).map((line) => line.slice(3)),
    last_commit: hash ? { hash, date, subject: subject.join("\t") } : null };
}

const tracked = (root, repo, path) => repo !== null && gitIn(repo ? join(root, repo) : root, ["ls-files", "--error-unmatch", "--", inRepo(repo, path)]) !== null;
const ignored = (root, repo, path) => repo !== null && gitIn(repo ? join(root, repo) : root, ["check-ignore", "-q", "--", inRepo(repo, path)]) !== null;

async function fingerprint(root, path) {
  try { return sha256(await readFile(join(root, path))); } catch { return null; }
}

export async function inventoryProject(project = ".") {
  const root = await resolveProject(project);
  const tree = await walkInventory(root);
  const repositories = tree.repos.map((repo) => repositoryState(root, repo));
  const leftovers = [];
  const leftover = (kind, path, proof, extra = {}) => leftovers.push({ kind, path, proof, ...extra });
  for (const directory of tree.directories) {
    const name = directory.slice(directory.lastIndexOf("/") + 1);
    if (name === ".Nilo" && directory !== ".Nilo") {
      const repo = repoOf(tree.repos, directory);
      leftover("nilo-anidado", directory, repo && repo !== "" ? `estado de Nilo dentro del repo ${repo}, fuera de la instalación` : "estado de Nilo anidado, fuera de la instalación");
    } else if (/^dist\.prev-/.test(name)) leftover("copia-dist", directory, "copia anterior de una compilación");
    else if (LOCAL_CONFIG.has(name) && repoOf(tree.repos, directory) !== null && !ignored(root, repoOf(tree.repos, directory), directory)) {
      leftover("config-local-sin-ignorar", directory, "configuración local de una herramienta que su repo no ignora");
    }
  }
  for (const path of tree.files) {
    const name = path.slice(path.lastIndexOf("/") + 1);
    const repo = repoOf(tree.repos, path);
    if (ENV_BACKUP.test(name)) {
      const live = path.slice(0, path.length - name.length) + ".env";
      const [backup, current] = [await fingerprint(root, path), await fingerprint(root, live)];
      leftover("respaldo-env", path, "respaldo de un fichero de entorno: tiene secretos", { sha256: backup, matches_live: current === null ? null : backup === current });
    } else if (name === "response.json" && !tracked(root, repo, path)) leftover("salida-de-agente", path, "salida suelta sin seguimiento");
    else if (LOCAL_CONFIG.has(name) && repo !== null && !ignored(root, repo, path)) leftover("config-local-sin-ignorar", path, "configuración local de una herramienta que su repo no ignora");
    else if (repo !== null && LOCAL_ADAPTERS.has(inRepo(repo, path)) && tracked(root, repo, path)) {
      leftover("adaptador-versionado", path, `adaptador de agente versionado en ${repo || "la raíz"}: debería ser local`);
    }
  }
  return { schema_version: "2.0.0", project: root, method: "inventory", scanned_entries: tree.files.length + tree.directories.length,
    truncated: tree.truncated, repositories, leftovers };
}

// Estas vistas no son autoridad: cada afirmación apunta al registro inmutable
// de la exploración. No se genera una vista si no hay evidencia positiva para
// sostenerla y nunca se reemplaza un documento humano ya existente.
function derivedDocument(name, reportPath, facts) {
  const lines = [`# ${name}`, "", "Vista humana derivada; no es autoridad.", "", "## Hallazgos con evidencia", ""];
  for (const fact of facts) {
    lines.push(`- ${fact.label}: ${fact.value}. Fuente: [knowledge](${reportPath}) (${fact.evidence.map((path) => `\`${path}\``).join(", ")}).`);
  }
  lines.push("", "## Límites", "", "Sólo contiene observaciones con evidencia positiva; las ausencias e hipótesis no se presentan como hechos.", "");
  return lines.join("\n");
}

export async function exploreAndDocument(project = ".") {
  const root = await resolveProject(project);
  const report = await exploreProject(root);
  const digest = sha256(JSON.stringify(report));
  const relativeReport = `.Nilo/knowledge/exploration/${digest}.json`;
  await writeJsonAtomic(join(root, relativeReport), {
    schema_version: "1.0.0", kind: "project-exploration", status: "UNVERIFIED",
    provenance: { method: report.method, recorded_at: new Date().toISOString(), project: root }, report,
  });
  const docs = [];
  const fact = (key) => report.proposed_facts.find((entry) => entry.key === key);
  const projectFacts = [fact("stack.languages"), fact("stack.frameworks"), fact("stack.package_managers")]
    .filter(Boolean).map((entry) => ({ label: entry.key.replace("stack.", ""), value: JSON.stringify(entry.value), evidence: entry.evidence }));
  if (projectFacts.length) docs.push(["PROJECT.md", derivedDocument("Proyecto", relativeReport, projectFacts)]);
  const architectureFacts = [fact("stack.frameworks")].filter(Boolean)
    .map((entry) => ({ label: "frameworks detectados", value: JSON.stringify(entry.value), evidence: entry.evidence }));
  if (architectureFacts.length) docs.push(["ARCHITECTURE.md", derivedDocument("Arquitectura observada", relativeReport, architectureFacts)]);
  const deployFact = fact("stack.containerized");
  if (deployFact) docs.push(["DEPLOYMENT.md", derivedDocument("Despliegue observado", relativeReport,
    [{ label: "contenedorización detectada", value: "sí", evidence: deployFact.evidence }])]);
  const result = { ...report, knowledge: relativeReport, created: [], preserved: [] };
  for (const [path, content] of docs) {
    const created = await createFileSafely(join(root, ".Nilo", "docs", path), content);
    (created ? result.created : result.preserved).push(`.Nilo/docs/${path}`);
  }
  return result;
}
