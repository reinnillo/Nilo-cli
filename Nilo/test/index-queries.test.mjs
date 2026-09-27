import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { harnessPaths, resolveProject } from "#core/paths";
import { findInProject, outlineFile, projectGraph, relatedToFile, whereSymbol } from "#knowledge/project-index";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

const CLI = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));

const CORPUS = {
  "package.json": JSON.stringify({ name: "tienda", scripts: { test: "node --test" }, imports: { "#*": "./src/*.mjs" } }, null, 2),
  "src/precios.mjs": "import { redondear } from \"./numeros.mjs\";\n\n/** Calcula el precio final con impuestos. */\nexport function calcularPrecioFinal(base, impuesto) {\n  return redondear(base * (1 + impuesto));\n}\n\nexport const IMPUESTO_GENERAL = 0.21;\n",
  "src/numeros.mjs": "export function redondear(valor) {\n  return Math.round(valor * 100) / 100;\n}\n",
  "src/carrito.mjs": "import { calcularPrecioFinal, IMPUESTO_GENERAL } from \"#precios\";\n\nexport class Carrito {\n  total(items) {\n    return items.reduce((suma, item) => suma + calcularPrecioFinal(item.precio, IMPUESTO_GENERAL), 0);\n  }\n}\n",
  "test/precios.test.mjs": "import { calcularPrecioFinal } from \"../src/precios.mjs\";\n",
  "app/envios.py": "def calcular_envio(peso):\n    return peso * 2\n",
  "docs/PRECIOS.md": "# Precios\n\nLa regla vive en `src/precios.mjs`.\n\n## Impuestos\n\nSe aplica el impuesto general.\n",
};

async function proyecto(extra = {}) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-consultas-"));
  const created = join(parent, "tienda");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Tienda" }));
  for (const [path, content] of Object.entries({ ...CORPUS, ...extra })) {
    await mkdir(dirname(join(created, path)), { recursive: true });
    await writeFile(join(created, path), content, "utf8");
  }
  execFileSync("git", ["init", "-q"], { cwd: created });
  return { root: await resolveProject(created), cleanup: () => rm(parent, { recursive: true, force: true }) };
}

test("find ordena por relevancia y cita ruta:línea con una línea de contexto", async (t) => {
  const data = await proyecto(); t.after(data.cleanup);
  const archivos = await findInProject({ project: data.root, query: "precio final" });
  assert.equal(archivos.results[0].at, "src/precios.mjs:4", "la definición que nombra la búsqueda");
  assert.match(archivos.results[0].snippet, /export function calcularPrecioFinal/);
  assert.equal(archivos.content, "untrusted-data");
  assert.equal(typeof archivos.index.age_seconds, "number");

  const simbolos = await findInProject({ project: data.root, query: "redondear", kind: "symbol" });
  assert.equal(simbolos.results[0].at, "src/numeros.mjs:1");
  assert.equal(simbolos.results[0].symbol, "redondear");
  assert.equal(simbolos.results[0].lines, "1-3");

  const documentos = await findInProject({ project: data.root, query: "impuestos", kind: "doc" });
  assert.equal(documentos.results[0].at, "docs/PRECIOS.md:5");
  assert.equal(documentos.results[0].anchor, "impuestos");

  const python = await findInProject({ project: data.root, query: "envio", kind: "symbol" });
  assert.equal(python.results[0].at, "app/envios.py:1");

  const acotado = await findInProject({ project: data.root, query: "precio", limit: 1 });
  assert.equal(acotado.results.length, 1);
  assert.deepEqual(acotado.limited, { limit: 1, omitted: acotado.total - 1 });

  await addAuthorizedWorkItem({ project: data.root, id: "UNIT-PRECIOS", goal: "Corregir el redondeo del precio final",
    risk: "low", readSet: ["src/**"], writeSet: ["src/precios.mjs"], acceptance: ["ok"], tests: ["node --version"] });
  const units = await findInProject({ project: data.root, query: "redondeo precio", kind: "unit" });
  assert.equal(units.results[0].id, "UNIT-PRECIOS");
});

test("outline da definiciones y secciones con rangos, y rechaza lo que no se indexa", async (t) => {
  const data = await proyecto({ ".env": "TOKEN=abcdefghijklmnopq\n" }); t.after(data.cleanup);
  const outline = await outlineFile({ project: data.root, path: "src/precios.mjs" });
  assert.deepEqual(outline.symbols, [{ name: "calcularPrecioFinal", kind: "function", lines: "4-6", exported: true },
    { name: "IMPUESTO_GENERAL", kind: "const", lines: "8-8", exported: true }]);
  const doc = await outlineFile({ project: data.root, path: "docs/PRECIOS.md" });
  assert.deepEqual(doc.headings.map((heading) => heading.lines), ["1-7", "5-7"]);
  await assert.rejects(() => outlineFile({ project: data.root, path: ".env" }), /INDEX-PATH-EXCLUDED/);
  await assert.rejects(() => outlineFile({ project: data.root, path: "../fuera.mjs" }), /INDEX-PATH-INVALID/);
  await assert.rejects(() => outlineFile({ project: data.root, path: "src/no-existe.mjs" }), /INDEX-PATH-UNKNOWN/);
});

test("related reúne imports, importadores, pruebas, documentos, units y findings abiertos", async (t) => {
  const data = await proyecto(); t.after(data.cleanup);
  // Un run de código que tocó el fichero, como lo deja una unit al terminar.
  const runs = harnessPaths(data.root).codeRuns;
  await mkdir(join(runs, "archive"), { recursive: true });
  await writeFile(join(runs, "archive", "UNIT-VIEJA.run-1.json"), JSON.stringify({ unit_id: "UNIT-VIEJA", state: "COMPLETED",
    rounds: [{ developer: { diff: { changed_paths: ["src/precios.mjs"] } } }] }), "utf8");
  const findings = join(harnessPaths(data.root).findings, "UNIT-VIEJA");
  await mkdir(findings, { recursive: true });
  await writeFile(join(findings, "F-1.json"), JSON.stringify({ body: { finding_id: "F-1", source_work_item_id: "UNIT-VIEJA",
    classification: "DIRECT-CANDIDATE", summary: "El redondeo pierde un céntimo", paths: ["src/precios.mjs"] }, lifecycle: { status: "OPEN", resolution: null } }), "utf8");
  await writeFile(join(findings, "F-2.json"), JSON.stringify({ body: { finding_id: "F-2", paths: ["src/precios.mjs"] },
    lifecycle: { status: "RESOLVED", resolution: {} } }), "utf8");

  const related = await relatedToFile({ project: data.root, path: "src/precios.mjs" });
  assert.deepEqual(related.imports, ["src/numeros.mjs"]);
  assert.deepEqual(related.importers, ["src/carrito.mjs", "test/precios.test.mjs"]);
  assert.deepEqual(related.tests, ["test/precios.test.mjs"]);
  assert.deepEqual(related.docs, ["docs/PRECIOS.md"]);
  assert.deepEqual(related.units, [{ id: "UNIT-VIEJA", run_state: "COMPLETED", status: "ARCHIVED" }]);
  assert.deepEqual(related.findings.map((finding) => finding.finding_id), ["F-1"], "sólo los abiertos");
});

test("where encuentra la definición y las referencias, sin contar la definición", async (t) => {
  const data = await proyecto(); t.after(data.cleanup);
  const where = await whereSymbol({ project: data.root, symbol: "calcularPrecioFinal" });
  assert.deepEqual(where.definitions.map((entry) => entry.at), ["src/precios.mjs:4"]);
  assert.deepEqual(where.references.map((entry) => entry.at), ["src/carrito.mjs:1", "src/carrito.mjs:5", "test/precios.test.mjs:1"]);
  assert.match(where.references_scope, /importadores/);
  const nada = await whereSymbol({ project: data.root, symbol: "noExisteEnNingunSitio" });
  assert.deepEqual(nada.definitions, []);
});

test("la CLI responde compacta, acepta la consulta como argumento y declara la edad del índice", async (t) => {
  const data = await proyecto(); t.after(data.cleanup);
  const nilo = (...args) => execFileSync(process.execPath, [CLI, ...args, "--project", data.root], { encoding: "utf8", env: { ...process.env, NILO_AGENT: "" } });
  const find = nilo("find", "precio final", "--limit", "2");
  assert.equal(find.trim().split("\n").length, 1, "compacta por defecto");
  assert.equal(JSON.parse(find).results[0].at, "src/precios.mjs:4");
  assert.equal(JSON.parse(nilo("outline", "src/numeros.mjs")).symbols[0].name, "redondear");
  assert.deepEqual(JSON.parse(nilo("related", "src/numeros.mjs")).importers, ["src/precios.mjs"]);
  assert.equal(JSON.parse(nilo("where", "redondear")).definitions[0].at, "src/numeros.mjs:1");
  assert.ok(nilo("find", "precio", "--full").includes("\n  "), "--full devuelve JSON con sangría");
});

test("con diez mil ficheros, una búsqueda responde dentro del objetivo holgado", async (t) => {
  const extra = {};
  for (let module = 0; module < 100; module += 1) {
    for (let file = 0; file < 100; file += 1) extra[`pkg/m${module}/f${file}.mjs`] = `export function funcion${module}x${file}(valor) {\n  return valor;\n}\n`;
  }
  const data = await proyecto(extra); t.after(data.cleanup);
  execFileSync("git", ["-c", "core.autocrlf=false", "add", "."], { cwd: data.root, stdio: "ignore" });
  execFileSync("git", ["-c", "user.email=i@e.invalid", "-c", "user.name=I", "commit", "-qm", "base"], { cwd: data.root, stdio: "ignore" });
  await findInProject({ project: data.root, query: "calentar" });
  const started = Date.now();
  const find = await findInProject({ project: data.root, query: "funcion42x7" });
  const latencia = Date.now() - started;
  assert.equal(find.results[0].at, "pkg/m42/f7.mjs:1");
  assert.ok(latencia < 5_000, `find sobre 10k ficheros tardó ${latencia} ms`);
  t.diagnostic(`find sobre 10k ficheros: ${latencia} ms`);
});

test("importadores y pruebas salen en orden de ruta, se cargara el índice en el orden que fuera", () => {
  // El índice es un Map: su orden es el de carga o actualización de cada
  // fichero, que cambia con cada edición y con la concurrencia de la suite.
  const record = (path, imports) => [path, { path, language: "javascript", imports }];
  const index = { records: new Map([
    record("test/precios.test.mjs", ["../src/precios.mjs"]),
    record("src/precios.mjs", []),
    record("src/carrito.mjs", ["./precios.mjs"]),
  ]) };
  const graph = projectGraph(index);
  assert.deepEqual(graph.importers.get("src/precios.mjs"), ["src/carrito.mjs", "test/precios.test.mjs"]);
});
