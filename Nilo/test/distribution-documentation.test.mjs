import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import packageJson from "../package.json" with { type: "json" };

const root = resolve(import.meta.dirname, "..");
const read = (relative) => readFile(resolve(root, relative), "utf8");

test("la documentación distribuida cubre actualización privada y no entrega credenciales", async () => {
  const [readme, organization, release] = await Promise.all([
    read("README.md"), read("docs/private-organization-updates.md"), read("docs/private-release-updates.md"),
  ]);
  assert.match(readme, /docs\/private-organization-updates\.md/);
  assert.match(organization, /SHA-256/);
  assert.match(organization, /upgrade:rollback/);
  // U1 (1.0.22): la release publica en npm el tarball verificado y comprueba los bytes del registro.
  assert.match(release, /npm publish \.\.\/artifacts\/nilo-cli-X\.Y\.Z\.tgz/);
  assert.match(release, /npm view nilo-cli@X\.Y\.Z dist\.integrity/);
  assert.match(release, /npm whoami/);
  assert.match(release, /no se pone en `package\.json`/);
  assert.ok(packageJson.files.includes("docs"));
});

test("la documentación separa instalación, setup interactivo y montaje del proyecto", async () => {
  const [readme, architecture, organization] = await Promise.all([
    read("README.md"), read("docs/product-architecture.md"), read("docs/private-organization-updates.md"),
  ]);
  for (const source of [architecture, organization]) {
    assert.match(source, /setup/);
    assert.match(source, /npm install/);
  }
  assert.match(readme, /npm install/);
  assert.match(readme, /`init` does not replace that migration/);
  assert.match(await read("README.es.md"), /`init` no sustituye esa migración/);
  assert.match(architecture, /No es un wizard ni una migración/);
});

test("el triage clasifica feedback y la arquitectura queda enlazada desde el README", async () => {
  const [readme, triage, architecture] = await Promise.all([
    read("README.md"), read("docs/feedback-triage.md"), read("docs/product-architecture.md"),
  ]);
  assert.match(readme, /docs\/product-architecture\.md/);
  assert.match(triage, /`bug`/);
  assert.match(triage, /No marques una unit como `DONE`/);
  assert.match(architecture, /## Dominios de código/);
  assert.match(architecture, /developer–auditor–debugger/);
});

test("el paquete no conserva el catálogo obsoleto .Nilo/upgrades", async () => {
  const [workItems, cli, usage, upgrades] = await Promise.all([
    read("src/work/work-items.mjs"),
    read("src/cli/cli.mjs"),
    read("src/cli/usage.mjs"),
    read("templates/nilo/UPGRADES.md"),
  ]);
  for (const source of [workItems, cli, usage, upgrades]) assert.doesNotMatch(source, /\.Nilo\/upgrades/);
});

// PD1 (1.7.2): npm sólo enseña README.md, en inglés; el español viaja al lado y dicen lo mismo.
const PORTADAS = ["README.md", "README.es.md"];

test("cada portada permite instalar y comenzar antes de los detalles históricos", async () => {
  for (const file of PORTADAS) {
    const readme = await read(file);
    assert.ok(readme.indexOf("npm install -g nilo-cli") > 0, file);
    assert.ok(readme.indexOf("npm install -g nilo-cli") < 2000, file);
    assert.match(readme, /nilo init[^\n]*--dry-run/, file);
    assert.doesNotMatch(readme, /La calidad la garantizan/, file);
    assert.ok(readme.length < 12000, file);
    assert.ok(packageJson.files.includes(file), `${file} viaja en el paquete`);
    for (const other of PORTADAS.filter((name) => name !== file)) assert.ok(readme.includes(`/Nilo/${other})`), `${file} enlaza a ${other}`);
  }
});

test("cada portada dice en qué idiomas habla Nilo y cómo cambiarlo, y las dos enseñan los mismos comandos", async () => {
  const [english, spanish] = await Promise.all(PORTADAS.map(read));
  assert.match(english, /English or Spanish[^]{0,40}`nilo language es`/); assert.match(spanish, /inglés o en español[^]{0,60}`nilo language en`/);
  const commands = (text) => [...new Set(text.match(/\bnilo (?:init|view|update|upgrade|agents:doctor)(?: --(?:apply|stop))?/g))].sort();
  assert.deepEqual(commands(english), commands(spanish));
});

test("la portada identifica las bibliotecas de terceros que viajan dentro del paquete", async () => {
  const libraries = new Set(JSON.parse(await read("assets/view/vendor/manifest.json")).libraries.map((entry) => entry.name.split("/")[0]));
  for (const file of PORTADAS) {
    const readme = await read(file);
    for (const library of libraries) assert.match(readme.toLowerCase(), new RegExp(library.toLowerCase()), file);
    assert.match(readme, /assets\/view\/vendor\/LICENSES\.md/, file);
  }
});

// PD2 (1.7.2): npm busca por estos campos y enlaza al código con ellos.
test("la ficha de npm dice qué es, cómo buscarlo y dónde está su código", () => {
  assert.match(packageJson.description, /Claude Code and Codex/);
  for (const word of ["claude-code", "codex", "ai-agents", "agent-orchestration"]) assert.ok(packageJson.keywords.includes(word), word);
  assert.equal(new Set(packageJson.keywords).size, packageJson.keywords.length);
  assert.deepEqual(packageJson.repository, { type: "git", url: "git+https://github.com/reinnillo/Nilo-cli.git", directory: "Nilo" });
  assert.match(packageJson.homepage, /^https:\/\/github\.com\/reinnillo\/Nilo-cli/);
  assert.equal(packageJson.bugs.url, "https://github.com/reinnillo/Nilo-cli/issues");
});
