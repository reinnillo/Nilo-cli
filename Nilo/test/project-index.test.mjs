import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { buildProjectIndex, indexPaths, indexedRecords, refreshProjectIndex } from "#knowledge/project-index";

const CLI = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
const git = (root, args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

async function escribir(root, files) {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content, "utf8");
  }
}

/** Proyecto sintético con varios lenguajes, un secreto y lo que git ignora. */
async function proyecto(name, { gitRepo = true, files = {} } = {}) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-index-"));
  const created = join(parent, name);
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Indice" }));
  await escribir(created, {
    "src/rutas.mjs": "import { base } from \"./base.mjs\";\nexport function normalizarRuta(ruta) {\n  return ruta.trim();\n}\n",
    "src/base.mjs": "export const base = 1;\n",
    "app/servicio.py": "import os\n\ndef calcular_total(items):\n    return sum(items)\n",
    "cmd/main.go": "package main\n\nimport \"fmt\"\n\nfunc Principal() {\n\tfmt.Println(\"hola\")\n}\n",
    "docs/GUIA.md": "# Guia\n\n## Instalacion\n\nPasos de instalacion.\n",
    ".env": "API_KEY=abcdefghijklmnop\n",
    "config/produccion.yml": "database:\n  password: super-secreto-largo\n",
    "logo.png": "no-es-una-imagen-pero-la-extension-manda",
    "ignorado/salida.log": "export const ignorado = true;\n",
    ".gitignore": "ignorado/\n",
    ...files,
  });
  if (gitRepo) git(created, ["init", "-q"]);
  return { root: await resolveProject(created), cleanup: () => rm(parent, { recursive: true, force: true }) };
}

const rutas = (index) => indexedRecords(index).map((record) => record.path).sort();

test("el índice cubre el proyecto y excluye el arnés, lo ignorado, lo binario y lo sensible", async (t) => {
  const data = await proyecto("exclusiones"); t.after(data.cleanup);
  const index = await refreshProjectIndex({ project: data.root });
  const indexadas = rutas(index);
  for (const path of ["src/rutas.mjs", "src/base.mjs", "app/servicio.py", "cmd/main.go", "docs/GUIA.md", ".gitignore"]) {
    assert.ok(indexadas.includes(path), `falta ${path}`);
  }
  assert.ok(!indexadas.some((path) => path.startsWith(".Nilo/")), "el estado del arnés no es proyecto");
  assert.ok(!indexadas.includes(".env"), "un .env nunca entra");
  assert.ok(!indexadas.includes("config/produccion.yml"), "un fichero con material sensible nunca entra");
  assert.ok(!indexadas.includes("logo.png"));
  assert.ok(!indexadas.includes("ignorado/salida.log"), ".gitignore manda");

  const record = index.records.get("src/rutas.mjs");
  assert.equal(record.language, "javascript");
  assert.match(record.sha256, /^[0-9a-f]{64}$/);
  assert.ok(record.terms.includes("normalizar"));
  // El índice guarda términos, no el contenido.
  const stored = await readFile(indexPaths(data.root).files, "utf8");
  assert.doesNotMatch(stored, /abcdefghijklmnop|super-secreto-largo/);
  assert.doesNotMatch(stored, /return ruta\.trim\(\)/);
  assert.equal(index.meta.source, "git");
  assert.ok(index.meta.counts.excluded["sensitive-name"] >= 1);
  assert.ok(index.meta.counts.excluded["sensitive-content"] >= 1);
});

test("editar un fichero se ve en la consulta siguiente sin reconstruir, y borrar el índice lo reconstruye", async (t) => {
  const data = await proyecto("refresco"); t.after(data.cleanup);
  const primero = await refreshProjectIndex({ project: data.root });
  assert.ok(primero.refresh.reindexed > 0);

  const quieto = await refreshProjectIndex({ project: data.root });
  assert.equal(quieto.refresh.reindexed, 0, "sin cambios no se vuelve a leer nada");

  await writeFile(join(data.root, "src", "base.mjs"), "export const base = 1;\nexport function tasaDeCambio() { return 2; }\n", "utf8");
  await writeFile(join(data.root, "src", "nuevo.mjs"), "export const recienLlegado = true;\n", "utf8");
  await rm(join(data.root, "cmd", "main.go"));
  const tras = await refreshProjectIndex({ project: data.root });
  assert.equal(tras.refresh.reindexed, 2);
  assert.equal(tras.refresh.removed, 1);
  assert.ok(tras.records.get("src/base.mjs").terms.includes("tasa"));
  assert.ok(tras.records.has("src/nuevo.mjs"));
  assert.ok(!tras.records.has("cmd/main.go"));

  // Si cambia la fecha pero no el contenido, el hash conserva la extracción.
  const antes = tras.records.get("src/base.mjs");
  await utimes(join(data.root, "src", "base.mjs"), new Date(), new Date(Date.now() + 5000));
  const tocado = await refreshProjectIndex({ project: data.root });
  assert.equal(tocado.records.get("src/base.mjs").sha256, antes.sha256);

  await rm(indexPaths(data.root).directory, { recursive: true, force: true });
  const reconstruido = await refreshProjectIndex({ project: data.root });
  assert.ok(reconstruido.records.has("src/nuevo.mjs"), "sin índice, la consulta lo reconstruye");
});

test("sin git se recorre el árbol con las mismas exclusiones", async (t) => {
  const data = await proyecto("sin-git", { gitRepo: false }); t.after(data.cleanup);
  const index = await refreshProjectIndex({ project: data.root });
  assert.equal(index.meta.source, "walk");
  const indexadas = rutas(index);
  assert.ok(indexadas.includes("src/rutas.mjs"));
  assert.ok(!indexadas.includes(".env"));
  assert.ok(!indexadas.some((path) => path.startsWith(".Nilo/")));
});

test("los límites se declaran y un recorte nunca es silencioso", async (t) => {
  const data = await proyecto("limites", { files: { "src/grande.mjs": `export const grande = "${"x".repeat(4096)}";\n` } }); t.after(data.cleanup);
  const acotado = await buildProjectIndex({ project: data.root, maxFiles: 3, maxFileBytes: 1024 });
  assert.deepEqual(acotado.index.limits, { max_files: 3, max_file_bytes: 1024 });
  assert.equal(acotado.index.truncated, true);
  assert.match(acotado.index.warning, /--max-files/);
  const completo = await buildProjectIndex({ project: data.root, maxFileBytes: 1024, rebuild: true });
  assert.ok(completo.excluded["too-large"] >= 1);
  assert.equal(completo.index.truncated, undefined);
  const index = await refreshProjectIndex({ project: data.root, maxFileBytes: 1024 });
  assert.equal(index.records.get("src/grande.mjs").excluded, "too-large");
  assert.ok(!indexedRecords(index).some((record) => record.path === "src/grande.mjs"));
});

test("nilo index construye, refresca y declara la edad del índice", async (t) => {
  const data = await proyecto("cli"); t.after(data.cleanup);
  const nilo = (...args) => JSON.parse(execFileSync(process.execPath, [CLI, "index", "--project", data.root, ...args], { encoding: "utf8" }));
  const construido = nilo();
  assert.ok(construido.index.files >= 6);
  assert.ok(construido.reindexed >= 6);
  assert.equal(typeof construido.index.age_seconds, "number");
  assert.ok(construido.languages.javascript >= 2);
  assert.equal(nilo().reindexed, 0);
  assert.ok(nilo("--rebuild").reindexed >= 6);
});

/**
 * Rendimiento sobre ~10k ficheros. Los objetivos de la versión (15 s de
 * construcción, 300 ms de refresco de un fichero y 150 ms por consulta) se
 * miden y se registran en las notas de release; aquí el techo es holgado para
 * que la prueba no dependa de la carga de la máquina, pero un índice que
 * releyera todo en cada consulta lo superaría de largo.
 */
test("diez mil ficheros: construcción, refresco de uno y consulta sin cambios", async (t) => {
  const data = await proyecto("grande"); t.after(data.cleanup);
  const files = {};
  for (let module = 0; module < 100; module += 1) {
    for (let file = 0; file < 100; file += 1) {
      files[`pkg/m${module}/f${file}.mjs`] = `import { base } from "../../src/base.mjs";\nexport function funcion${module}x${file}(valor) {\n  return valor + base;\n}\n`;
    }
  }
  await escribir(data.root, files);
  // El caso normal: el código está commiteado y git sabe qué está limpio.
  execFileSync("git", ["-c", "core.autocrlf=false", "add", "."], { cwd: data.root, stdio: "ignore" });
  execFileSync("git", ["-c", "user.email=i@e.invalid", "-c", "user.name=I", "commit", "-qm", "base"], { cwd: data.root, stdio: "ignore" });
  let started = Date.now();
  const construido = await refreshProjectIndex({ project: data.root });
  const construccion = Date.now() - started;
  assert.ok(indexedRecords(construido).length >= 10_000);
  assert.ok(construccion < 60_000, `construir 10k ficheros tardó ${construccion} ms`);

  await writeFile(join(data.root, "pkg", "m5", "f5.mjs"), "export const cambiado = true;\n", "utf8");
  started = Date.now();
  const refrescado = await refreshProjectIndex({ project: data.root });
  const refresco = Date.now() - started;
  assert.equal(refrescado.refresh.reindexed, 1);
  assert.ok(refresco < 5_000, `refrescar un fichero entre 10k tardó ${refresco} ms`);
  started = Date.now();
  const quieto = await refreshProjectIndex({ project: data.root });
  const comprobacion = Date.now() - started;
  assert.equal(quieto.refresh.reindexed, 0);
  assert.ok(comprobacion < 5_000, `comprobar 10k ficheros sin cambios tardó ${comprobacion} ms`);
  t.diagnostic(`10k ficheros: construcción ${construccion} ms, refresco de uno ${refresco} ms, comprobación sin cambios ${comprobacion} ms`);
});
