import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { anchorOf, extractFile, isTestPath, languageOf } from "#knowledge/index-extractors";
import { projectGraph, refreshProjectIndex } from "#knowledge/project-index";

const names = (result) => result.symbols.map((symbol) => `${symbol.kind}:${symbol.name}@${symbol.line}`);

test("JS y TS: exportaciones, funciones, clases y tipos con su rango, e imports de todas las formas", () => {
  const js = extractFile("src/rutas.mjs", [
    "import { base } from \"./base.mjs\";",
    "import \"./efecto.mjs\";",
    "const { leer } = require(\"./leer.cjs\");",
    "export { otra } from \"#core/otra\";",
    "",
    "export async function normalizarRuta(ruta) {",
    "  return ruta.trim();",
    "}",
    "",
    "function interna() {}",
    "export class Rutas {}",
    "export const LIMITE = 3;",
    "const privada = 1;",
    "export default function () {}",
    "const perezoso = () => import(\"./perezoso.mjs\");",
  ].join("\n"));
  assert.equal(js.language, "javascript");
  assert.deepEqual(names(js), ["function:normalizarRuta@6", "function:interna@10", "class:Rutas@11", "const:LIMITE@12"]);
  assert.deepEqual(js.symbols[0], { name: "normalizarRuta", kind: "function", line: 6, exported: true, end: 8 });
  assert.deepEqual(js.imports, ["./base.mjs", "./efecto.mjs", "./leer.cjs", "#core/otra", "./perezoso.mjs"]);

  const ts = extractFile("src/tipos.ts", "export interface Ruta { valor: string }\ntype Interna = number;\nexport enum Modo { A }\n");
  assert.equal(ts.language, "typescript");
  assert.deepEqual(names(ts), ["type:Ruta@1", "type:Interna@2", "type:Modo@3"]);
});

test("Python, Go y Rust: definiciones de nivel superior e imports", () => {
  const py = extractFile("app/servicio.py", "import os, sys\nfrom .modelos import Pedido\nfrom app.util import formato as f\n\nclass Servicio:\n    def metodo(self):\n        pass\n\nasync def calcular_total(items):\n    return sum(items)\n\ndef _privada():\n    pass\n");
  assert.deepEqual(names(py), ["class:Servicio@5", "function:calcular_total@9", "function:_privada@12"]);
  assert.equal(py.symbols[0].end, 7, "el rango de la clase cubre sus métodos");
  assert.equal(py.symbols.find((symbol) => symbol.name === "_privada").exported, false);
  assert.ok(py.imports.includes("os") && py.imports.includes("sys"));
  assert.ok(py.imports.includes(".modelos") && py.imports.includes(".modelos.Pedido"));
  assert.ok(py.imports.includes("app.util") && py.imports.includes("app.util.formato"));

  const go = extractFile("cmd/main.go", "package main\n\nimport (\n\t\"fmt\"\n\t\"ejemplo.com/app/interno\"\n)\n\ntype Config struct{}\n\nfunc (c *Config) Cargar() {}\n\nfunc principal() {\n\tfmt.Println(interno.X)\n}\n");
  assert.deepEqual(names(go), ["type:Config@8", "function:Cargar@10", "function:principal@12"]);
  assert.deepEqual(go.imports, ["fmt", "ejemplo.com/app/interno"]);
  assert.equal(go.symbols[1].exported, true);

  const rs = extractFile("src/lib.rs", "use std::io;\npub struct Punto { x: i32 }\nimpl Punto {}\npub fn crear<'a>(x: &'a str) -> &'a str { x }\nmod interno;\n");
  assert.deepEqual(names(rs), ["struct:Punto@2", "impl:Punto@3", "function:crear@4", "mod:interno@5"]);
  assert.deepEqual(rs.imports, ["std::io"]);
  assert.equal(rs.error, undefined, "un lifetime no es una cadena sin cerrar");
});

test("Java, C#, PHP y Ruby: definiciones de nivel superior", () => {
  assert.deepEqual(names(extractFile("src/Pedido.java", "package app;\nimport java.util.List;\npublic class Pedido {\n  void x() {}\n}\n")), ["class:Pedido@3"]);
  assert.deepEqual(extractFile("src/Pedido.java", "import java.util.List;\n").imports, ["java.util.List"]);
  const cs = extractFile("src/Servicio.cs", "using System.Text;\nnamespace App {\n  public sealed class Servicio {}\n  interface IRepo {}\n}\n");
  assert.deepEqual(names(cs), ["class:Servicio@3", "interface:IRepo@4"]);
  assert.deepEqual(cs.imports, ["System.Text"]);
  const php = extractFile("src/api.php", "<?php\nuse App\\Modelo;\nrequire_once 'util.php';\nfunction listar() {}\nfinal class Api {}\n");
  assert.deepEqual(names(php), ["function:listar@4", "class:Api@5"]);
  assert.deepEqual(php.imports, ["App\\Modelo", "util.php"]);
  const rb = extractFile("lib/tienda.rb", "require 'json'\nrequire_relative 'modelo'\nmodule Tienda\n  class Carrito\n    def total; end\n  end\nend\n");
  assert.deepEqual(names(rb), ["module:Tienda@3", "class:Carrito@4"]);
  assert.deepEqual(rb.imports, ["json", "./modelo"]);
});

test("Markdown: encabezados con ancla, línea y rango, y las rutas que el documento cita", () => {
  const md = extractFile("docs/GUIA.md", "# Guía de uso\n\nVer [el código](../src/rutas.mjs) y `src/base.mjs`.\n\n## Instalación rápida\n\nPasos.\n\n```sh\n# no es un encabezado\n```\n\n## Otra sección\n");
  assert.equal(md.language, "markdown");
  assert.deepEqual(md.headings.map((heading) => [heading.level, heading.text, heading.anchor, heading.line, heading.end]),
    [[1, "Guía de uso", "guía-de-uso", 1, 13], [2, "Instalación rápida", "instalación-rápida", 5, 11], [2, "Otra sección", "otra-sección", 13, 13]]);
  assert.deepEqual(md.refs.sort(), ["../src/rutas.mjs", "src/base.mjs"]);
  assert.equal(anchorOf("¿Qué hace `nilo next`?"), "qué-hace-nilo-next");
});

test("manifiestos: scripts de package.json, pyproject y objetivos de Makefile", () => {
  const pkg = extractFile("package.json", JSON.stringify({ name: "app", scripts: { test: "node --test", build: "tsc" }, imports: { "#*": "./src/*.mjs" } }, null, 2));
  assert.deepEqual(pkg.symbols.map((symbol) => `${symbol.kind}:${symbol.name}`), ["script:test", "script:build"]);
  assert.deepEqual(pkg.package.imports, { "#*": "./src/*.mjs" });
  assert.deepEqual(extractFile("pyproject.toml", "[project]\nname = \"x\"\n[project.scripts]\nservir = \"app:main\"\n").symbols.map((symbol) => symbol.name), ["servir"]);
  assert.deepEqual(extractFile("Makefile", "build:\n\tgo build\ntest: build\n\tgo test\n.PHONY: test\n").symbols.map((symbol) => symbol.name), ["build", "test"]);
  assert.equal(extractFile("go.mod", "module ejemplo.com/app\n\ngo 1.22\n").package.module, "ejemplo.com/app");
});

test("un fichero roto queda marcado sin romper el índice, y un lenguaje desconocido se indexa por ruta y términos", () => {
  const roto = extractFile("src/roto.mjs", "export function roto( {\n  return 1;\n");
  assert.equal(roto.error, "unbalanced-delimiters");
  assert.ok(roto.terms.includes("roto"), "sigue indexado por términos");
  assert.match(extractFile("package.json", "{ esto no es json").error, /^extract-failed/);
  const desconocido = extractFile("notas/idea.xyz", "planificador de rutas con prioridad\n");
  assert.equal(desconocido.language, null);
  assert.deepEqual(desconocido.symbols, []);
  assert.ok(desconocido.terms.includes("planificador"));
  assert.equal(languageOf("README.md"), "markdown");
  for (const path of ["test/x.test.mjs", "src/x.spec.ts", "app/test_x.py", "app/x_test.py", "cmd/x_test.go", "tests/helpers.mjs", "src/PedidoTest.java"]) {
    assert.ok(isTestPath(path), path);
  }
  assert.equal(isTestPath("src/contest.mjs"), false);
});

// Las fuentes del propio Nilo son un corpus real: ninguna es sintaxis rota.
test("ningún fichero válido de Nilo queda marcado como roto", async () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const pending = ["src", "test", "templates", "bin"];
  let revisados = 0;
  while (pending.length) {
    const directory = pending.shift();
    for (const entry of await readdir(join(root, directory), { withFileTypes: true })) {
      const path = `${directory}/${entry.name}`;
      if (entry.isDirectory()) { pending.push(path); continue; }
      if (!/\.(?:mjs|js|md|json)$/.test(entry.name)) continue;
      const result = extractFile(path, await readFile(join(root, path), "utf8"));
      assert.equal(result.error, undefined, `${path}: ${result.error}`);
      revisados += 1;
    }
  }
  assert.ok(revisados > 150);
});

async function proyecto(files) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-grafo-"));
  const created = join(parent, "grafo");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Grafo" }));
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(created, path)), { recursive: true });
    await writeFile(join(created, path), content, "utf8");
  }
  return { root: await resolveProject(created), cleanup: () => rm(parent, { recursive: true, force: true }) };
}

test("el grafo resuelve imports a rutas del repo y empareja pruebas con fuentes", async (t) => {
  const data = await proyecto({
    "package.json": JSON.stringify({ name: "app", imports: { "#*": "./src/*.mjs" } }),
    "src/base.mjs": "export const base = 1;\n",
    "src/rutas.mjs": "import { base } from \"./base.mjs\";\nimport { leer } from \"#io/leer\";\nimport fs from \"node:fs\";\nexport const r = base;\n",
    "src/io/leer.mjs": "export const leer = 1;\n",
    "src/ts/modelo.ts": "export const modelo = 1;\n",
    "src/ts/uso.ts": "import { modelo } from \"./modelo.js\";\n",
    "test/rutas.test.mjs": "import { r } from \"../src/rutas.mjs\";\n",
    "test/integracion.test.mjs": "import { leer } from \"#io/leer\";\n",
    "app/__init__.py": "",
    "app/modelos.py": "class Pedido:\n    pass\n",
    "app/servicio.py": "from .modelos import Pedido\nfrom app import modelos\n",
    "app/test_servicio.py": "from app.servicio import x\n",
    "go.mod": "module ejemplo.com/app\n",
    "interno/datos.go": "package interno\n\nfunc Datos() {}\n",
    "interno/datos_test.go": "package interno\n",
    "cmd/main.go": "package main\n\nimport \"ejemplo.com/app/interno\"\n\nfunc main() { interno.Datos() }\n",
  });
  t.after(data.cleanup);
  const graph = projectGraph(await refreshProjectIndex({ project: data.root }));
  assert.deepEqual(graph.imports.get("src/rutas.mjs"), ["src/base.mjs", "src/io/leer.mjs"]);
  assert.deepEqual(graph.external.get("src/rutas.mjs"), ["node:fs"]);
  assert.deepEqual(graph.imports.get("src/ts/uso.ts"), ["src/ts/modelo.ts"], "TS con imports ESM escribe .js para un .ts");
  assert.deepEqual(graph.importers.get("src/base.mjs"), ["src/rutas.mjs"]);
  assert.deepEqual(graph.imports.get("app/servicio.py"), ["app/__init__.py", "app/modelos.py"]);
  assert.deepEqual(graph.imports.get("cmd/main.go"), ["interno/datos.go"]);

  assert.deepEqual(graph.tests.get("src/rutas.mjs"), ["test/rutas.test.mjs"], "por nombre y por import");
  assert.deepEqual(graph.tests.get("src/io/leer.mjs"), ["test/integracion.test.mjs"], "por import aunque el nombre no coincida");
  assert.deepEqual(graph.tests.get("app/servicio.py"), ["app/test_servicio.py"]);
  assert.deepEqual(graph.tests.get("interno/datos.go"), ["interno/datos_test.go"]);
  assert.deepEqual(graph.sources.get("test/rutas.test.mjs"), ["src/rutas.mjs"]);
});
