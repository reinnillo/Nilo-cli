import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const source = join(root, "src");
const domains = new Set(["agents", "autonomy", "chat", "cli", "core", "execution", "governance", "hub", "install", "knowledge", "quality", "runtime", "validation", "view", "work"]);

async function modules(directory = source) {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(entries.map(async (entry) => entry.isDirectory()
    ? modules(join(directory, entry.name))
    : entry.name.endsWith(".mjs") ? [join(directory, entry.name)] : []));
  return nested.flat();
}

function imports(text) {
  return [...text.matchAll(/from\s+["']#([^/]+)\/([^"']+)["']/g)].map((match) => `${match[1]}/${match[2]}`);
}

test("un canal de chat sólo lo nombran su fichero y la lista de canales", async () => {
  const files = await modules();
  const names = files.map((file) => /channel-([a-z0-9-]+)\.mjs$/.exec(file)?.[1]).filter(Boolean);
  for (const file of files) {
    if (/[\\/]chat[\\/]channel(?:s|-[a-z0-9-]+)\.mjs$/.test(file)) continue;
    const text = (await readFile(file, "utf8")).toLowerCase();
    for (const name of names) assert.equal(text.includes(name), false, `${relative(source, file)} nombra el canal ${name}: lo que cambia de un canal a otro lo declara su fichero`);
  }
});

test("la arquitectura impone fronteras y no deja estado o módulos planos heredados", async () => {
  const files = await modules();
  const packageJson = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  assert.equal(packageJson.imports?.["#*"], "./src/*.mjs", "los imports internos deben usar el mapa de dominios");
  const rootEntries = await readdir(source, { withFileTypes: true });
  assert.deepEqual(rootEntries.filter((entry) => entry.isFile()).map((entry) => entry.name), [], "src no admite módulos planos");
  assert.deepEqual(new Set(rootEntries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)), domains, "todo dominio debe estar declarado");

  const graph = new Map();
  for (const file of files) {
    const module = relative(source, file).replaceAll("\\", "/").replace(/\.mjs$/, "");
    const [domain] = module.split("/");
    const text = await readFile(file, "utf8");
    assert.equal(text.includes(".harness"), false, `${module} reintroduce estado prohibido`);
    assert.equal(/from\s+["']\.\.\//.test(text), false, `${module} no puede subir arbitrariamente por src`);
    const outgoing = imports(text);
    graph.set(module, outgoing);
    for (const target of outgoing) {
      const [targetDomain] = target.split("/");
      assert.ok(domains.has(targetDomain), `${module} importa un dominio desconocido: ${target}`);
      assert.ok(domain === "cli" || targetDomain !== "cli", `${module} no puede importar CLI`);
      assert.ok(domain !== "core" || targetDomain === "core", `core no puede importar ${targetDomain}`);
    }
  }

  const complete = new Set();
  const active = new Set();
  const visit = (module) => {
    if (active.has(module)) throw new Error(`IMPORT_CYCLE: ${[...active, module].join(" -> ")}`);
    if (complete.has(module)) return;
    active.add(module);
    for (const target of graph.get(module) ?? []) visit(target);
    active.delete(module); complete.add(module);
  };
  for (const module of graph.keys()) visit(module);
});

/**
 * `next` corre en cada paso de cada sesión, y cargar módulos es más de la mitad de
 * lo que tarda: decide leyendo, así que no carga lo que ejecuta trabajo ni lo que
 * lanza agentes. Lo ligero que necesita de ellos vive en un módulo propio (MT1, 1.8.0).
 */
const NOT_FOR_NEXT = ["execution/code-run", "execution/block-run", "execution/block-audit", "agents/agents", "agents/briefs", "knowledge/explore", "knowledge/inspection-triage",
  "knowledge/memory-maintenance", "work/architecture-gate"];

test("decidir el siguiente paso no carga lo que ejecuta trabajo", async () => {
  const via = new Map([["work/next", null]]);
  for (const module of via.keys()) {
    for (const target of imports(await readFile(join(source, `${module}.mjs`), "utf8"))) if (!via.has(target)) via.set(target, module);
  }
  assert.ok(via.size > 50, "el recorrido de los imports de next funciona");
  const route = (module) => (module ? [...route(via.get(module)), module] : []);
  for (const module of NOT_FOR_NEXT) assert.equal(via.has(module), false, `next carga ${module}: ${route(module).join(" → ")}`);
});
