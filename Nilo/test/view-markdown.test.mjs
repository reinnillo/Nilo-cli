import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { harnessPaths } from "#core/paths";
import { writeExplorationReport, REPORT_FILE } from "#knowledge/exploration-report";
import { MEMORY_DIRECTORY, writeMemory } from "#knowledge/memory";
import { writeHandoff } from "#work/handoff";
import { renderMarkdown } from "#view/markdown";
import { niloFiles, readNiloFile } from "#view/files";
import { classifiedFixture } from "./support/exploration.mjs";

/**
 * El Markdown de la vista (M3, 18.1.0) cubre lo que Nilo escribe: cada
 * plantilla y cada generador se renderizan sin marcas a la vista, y lo que trae
 * HTML o enlaces peligrosos sale escapado. El inventario no lista lo sensible
 * ni abre lo que no lista.
 */

const templates = fileURLToPath(new URL("../templates/", import.meta.url));

/** El texto visible del HTML, sin el código (que sí muestra las marcas tal cual). */
const visible = (html) => html.replace(/<pre[\s\S]*?<\/pre>/g, "").replace(/<code>[\s\S]*?<\/code>/g, "").replace(/<[^>]+>/g, "\n")
  .replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");

function assertRendered(name, text) {
  const html = renderMarkdown(text);
  const shown = visible(html);
  assert.doesNotMatch(shown, /\*\*\S/, `${name}: negrita sin renderizar`);
  assert.doesNotMatch(shown, /(^|\n)\s*#{1,6} /, `${name}: encabezado sin renderizar`);
  assert.doesNotMatch(shown, /\|\s*-{3,}/, `${name}: tabla sin renderizar`);
  assert.doesNotMatch(shown, /(^|\n)\s*(\d+\.|[-*]) \S/, `${name}: punto de lista sin renderizar`);
  assert.doesNotMatch(shown, /\]\(/, `${name}: enlace sin renderizar`);
}

test("cada plantilla Markdown que Nilo instala se renderiza sin marcas a la vista", async () => {
  const files = (await readdir(templates, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile() && entry.name.endsWith(".md"));
  assert.ok(files.length >= 15);
  for (const entry of files) assertRendered(entry.name, await readFile(join(entry.parentPath, entry.name), "utf8"));
});

test("lo que Nilo genera (EXPLORACION.md, una memoria y HANDOFF.md) se renderiza sin marcas a la vista", async (t) => {
  const { root } = await classifiedFixture(t);
  await writeExplorationReport({ project: root });
  assertRendered(REPORT_FILE, await readFile(join(root, REPORT_FILE), "utf8"));
  await writeMemory({ project: root, name: "despliegue", description: "Cómo se despliega la web", body: "Se despliega con **npm run deploy**.\n\n- Primero la API\n- Después la web\n" });
  const memory = (await readdir(join(root, MEMORY_DIRECTORY))).filter((name) => name.endsWith(".md"));
  for (const name of memory) assertRendered(name, await readFile(join(root, MEMORY_DIRECTORY, name), "utf8"));
  await writeHandoff(root);
  assertRendered("HANDOFF.md", await readFile(harnessPaths(root).handoff, "utf8"));
});

test("el HTML del texto se muestra como texto y un enlace sólo es enlace si su destino es seguro", () => {
  const html = renderMarkdown([
    "<script>alert(1)</script> y </script> y <img src=x onerror=alert(1)>",
    "[malo](javascript:alert) [datos](data:text/html,x) [bueno](https://ejemplo.org) [local](guides/audit.md) [ancla](#arriba)",
    "`<b>` **<i>x</i>**",
  ].join("\n\n"));
  assert.doesNotMatch(html, /<script|<img|<\/script>|<i>|<b>/);
  assert.doesNotMatch(html, /javascript:|data:text/);
  assert.match(html, /<a href="https:\/\/ejemplo\.org" target="_blank" rel="noopener noreferrer">bueno<\/a>/);
  assert.match(html, /<a href="guides\/audit\.md">local<\/a>/);
  assert.match(html, /<a href="#arriba">ancla<\/a>/);
  assert.match(html, /<code>&lt;b&gt;<\/code>/);
});

test("listas anidadas con continuación, listas de tareas, tablas alineadas, citas y frontmatter", () => {
  const html = renderMarkdown(["---", "name: x", "metadata:", "  type: project", "---", "1. Uno", "   sigue", "2. Dos", "   - a", "   - b", "",
    "- [x] hecho", "", "| a | b |", "|:--|--:|", "| 1 | 2 |", "", "> cita"].join("\n"));
  assert.match(html, /<dl class="md-front"><dt>name<\/dt><dd>x<\/dd><dt>metadata<\/dt><dd>type: project<\/dd><\/dl>/);
  assert.match(html, /<ol><li>Uno sigue<\/li><li>Dos<ul><li>a<\/li><li>b<\/li><\/ul><\/li><\/ol><ul><li class="md-task"><input type="checkbox" disabled checked> hecho<\/li><\/ul>/);
  assert.match(html, /<th>a<\/th><th class="md-right">b<\/th>/);
  assert.doesNotMatch(html, /style=/, "sin estilos en línea: la CSP de la vista no los admite");
  assert.match(html, /<blockquote><p>cita<\/p><\/blockquote>/);
});

test("el inventario etiqueta el estado, no lista lo sensible, sólo abre lo listado y redacta lo que lee", async (t) => {
  const { root } = await classifiedFixture(t);
  const paths = harnessPaths(root);
  await writeFile(join(paths.runtime, "credentials.json"), "{\"password\":\"abc\"}\n");
  await mkdir(join(paths.exploration, "drafts"), { recursive: true });
  await writeFile(join(paths.exploration, "drafts", ".env.json"), "{}\n");
  await writeFile(join(paths.exploration, "drafts", "nota.json"), "{\"authorization\":\"Bearer abcdef\",\"ok\":1}\n");
  const files = await niloFiles(root);
  assert.ok(files.some((file) => file.label === "Exploración" && file.format === "json"));
  assert.ok(files.every((file) => !/credentials|\.env/.test(file.path)));
  assert.ok(files.every((file) => !file.path.startsWith(".Nilo/runtime/locks") && !file.path.startsWith(".Nilo/scm")));
  const note = await readNiloFile(root, ".Nilo/exploration/drafts/nota.json");
  assert.deepEqual(note.data, { authorization: "[REDACTADO]", ok: 1 });
  for (const path of [".Nilo/runtime/credentials.json", "../fuera.json", ".Nilo/config.json/../manifest.json"]) {
    await assert.rejects(readNiloFile(root, path), /VIEW-FILE-NOT-LISTED/);
  }
  const journal = files.find((file) => file.format === "jsonl");
  if (journal) assert.ok(Array.isArray((await readNiloFile(root, journal.path)).lines));
});

test("una negrita o una cursiva que encierra código en línea se renderiza entera, y el código conserva sus marcas", () => {
  for (const [source, expected] of [
    ["**De `--host` a un Nilo.** sigue", "<strong>De <code>--host</code> a un Nilo.</strong> sigue"],
    ["*con `x` dentro* y `**no**`", "<em>con <code>x</code> dentro</em> y <code>**no**</code>"],
    ["`a` **b** `c`", "<code>a</code> <strong>b</strong> <code>c</code>"],
  ]) assert.ok(renderMarkdown(source).includes(expected), `${source} → ${renderMarkdown(source)}`);
});
