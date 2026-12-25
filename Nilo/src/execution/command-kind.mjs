import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";

/**
 * Qué comprueba un comando: `test`, `build`, `typecheck` o `lint` (FC1, 1.6.1).
 * Sale del programa que corre y, en un gestor de paquetes, del script que
 * nombra, leído del `package.json` de donde corre; nunca de su salida. Lo que no
 * se reconoce, o un script que hace varias cosas, no tiene tipo (`null`).
 */

const PROGRAMS = Object.freeze({
  test: ["pytest", "unittest", "jest", "vitest", "mocha", "ava", "tap", "playwright", "cypress", "phpunit", "rspec", "ctest"],
  build: ["vite", "webpack", "rollup", "esbuild", "next", "astro", "tsup", "make"],
  typecheck: ["tsc", "vue-tsc", "mypy", "pyright"],
  lint: ["eslint", "ruff", "biome", "prettier", "flake8", "stylelint", "depcruise", "knip"],
});
const PROGRAM_KIND = new Map(Object.entries(PROGRAMS).flatMap(([kind, names]) => names.map((name) => [name, kind])));
/** Los que dicen qué hacen con su primer argumento. */
const SUBCOMMANDS = Object.freeze({
  go: { test: "test", build: "build", vet: "lint" },
  cargo: { test: "test", build: "build", check: "typecheck", clippy: "lint", fmt: "lint" },
  dotnet: { test: "test", build: "build" },
});
const PACKAGE_MANAGERS = Object.freeze(["npm", "pnpm", "yarn", "bun"]);
/** Los que corren otro programa: se mira el que sigue. */
const WRAPPERS = Object.freeze(["env", "npx", "bunx", "uv", "uvx", "poetry", "pipenv", "pdm", "run", "exec", "python", "python3", "py", "timeout", "nice", "time"]);
const SCRIPT_NAMES = Object.freeze([[/^(?:test|e2e)(?:$|[:_-])/, "test"], [/^build(?:$|[:_-])/, "build"], [/^(?:type-?check|types|tsc)(?:$|[:_-])/, "typecheck"], [/^lint(?:$|[:_-])/, "lint"]]);
const PREFIX_FLAGS = Object.freeze(["--prefix", "-C", "--dir", "--cwd"]);

const programName = (token) => basename(token.replaceAll("\\", "/")).replace(/\.(?:cmd|exe|ps1)$/i, "").toLowerCase();
const skipped = (token) => token.startsWith("-") || /^[A-Za-z_]\w*=/.test(token) || /^\d+[smh]?$/.test(token);

/** Lo que un gestor de paquetes corre: `{ script, directory }` o los argumentos de su `exec`. */
function packageCommand(manager, args) {
  let directory = ".";
  const words = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--") break;
    const [flag, inline] = args[index].split("=", 2);
    if (PREFIX_FLAGS.includes(flag)) { directory = inline ?? args[index += 1] ?? "."; continue; }
    if (!args[index].startsWith("-")) words.push({ word: args[index], index });
  }
  const first = words[0]?.word;
  if (first === "exec" || first === "x" || first === "dlx") return { exec: args.slice(words[0].index + 1) };
  if (first === "run" || first === "run-script") return { script: words[1]?.word ?? null, directory };
  if (first === "test" || first === "t") return { script: "test", directory };
  return { script: manager === "npm" ? null : first ?? null, directory };
}

async function scriptKind({ script, directory }, cwd, depth) {
  if (!script) return null;
  const root = join(cwd, directory);
  const manifest = await readFile(join(root, "package.json"), "utf8").then(JSON.parse).catch(() => null);
  const body = manifest?.scripts?.[script];
  if (typeof body === "string" && depth < 3) {
    const kinds = new Set();
    for (const part of body.split(/&&|\|\||[;|]/)) kinds.add(await commandKind(part.trim().split(/\s+/).map((token) => token.replace(/^["']|["']$/g, "")), root, depth + 1));
    if (kinds.size > 1) return null;
    const [kind] = kinds;
    if (kind) return kind;
  }
  return SCRIPT_NAMES.find(([name]) => name.test(script))?.[1] ?? null;
}

/** El tipo de `argv`, que corre en `cwd`. */
export async function commandKind(argv, cwd, depth = 0) {
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (skipped(token)) continue;
    const name = programName(token);
    const rest = argv.slice(index + 1);
    if (PACKAGE_MANAGERS.includes(name)) {
      const target = packageCommand(name, rest);
      return target.exec ? commandKind(target.exec, cwd, depth) : scriptKind(target, cwd, depth);
    }
    if (name === "node") return rest.includes("--test") ? "test" : null;
    if (Object.hasOwn(SUBCOMMANDS, name)) return SUBCOMMANDS[name][rest.find((entry) => !skipped(entry))] ?? null;
    if (PROGRAM_KIND.has(name)) return PROGRAM_KIND.get(name);
    // Dentro de un contenedor, el programa va tras el nombre del servicio.
    if (name === "docker") return rest.map(programName).map((entry) => PROGRAM_KIND.get(entry)).find(Boolean) ?? null;
    if (!WRAPPERS.includes(name)) return null;
  }
  return null;
}

/**
 * Si un comando no pesa en la máquina (RC2, 1.8.0): un linter, o preguntar una
 * versión. Lo que Nilo no reconoce puede ser la suite entera, así que pesa.
 */
export async function lightCommand(argv, cwd) {
  return argv.length === 2 && /^(--version|-v|-V)$/.test(argv[1]) || ["lint", "architecture"].includes(await commandKind(argv, cwd));
}

/** El tipo que declara la categoría de una validación del proyecto. */
const CATEGORY_KIND = Object.freeze({ lint: "lint", typecheck: "typecheck", build: "build", unit: "test", integration: "test", e2e: "test", architecture: "architecture" });

/** La causa de un comando que falló: no llegó a correr, no terminó a tiempo, o qué comprobaba. */
export async function commandCause({ argv, exit_code: exitCode, started = true, timed_out: timedOut = false }, { cwd, category = null }) {
  if (timedOut) return "command-timeout";
  if (!started || exitCode === 126 || exitCode === 127) return "command-unavailable";
  return CATEGORY_KIND[category] ?? await commandKind(argv, cwd) ?? "command";
}
