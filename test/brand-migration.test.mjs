import assert from "node:assert/strict";
import test from "node:test";
import { access, readFile, readdir, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const legacy = ["project", "harness"].join("-");
const legacyProduct = ["Project", "Harness"].join(" ");

async function filesBelow(path) {
  const entries = await readdir(path, { withFileTypes: true });
  const nested = await Promise.all(entries.map(async (entry) => {
    const target = join(path, entry.name);
    return entry.isDirectory() ? filesBelow(target) : [target];
  }));
  return nested.flat();
}

test("el paquete mayor sólo distribuye nilo-cli y el bin nilo", async () => {
  const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  assert.equal(pkg.name, "nilo-cli");
  assert.deepEqual(pkg.bin, { nilo: "./bin/nilo.mjs" });
  assert.ok(pkg.files.includes("assets"));
  await access(join(root, "bin", "nilo.mjs"), constants.F_OK);
  await assert.rejects(access(join(root, "bin", `${legacy}.mjs`), constants.F_OK));
});

test("el símbolo canónico es una garza geométrica sin letras ni efectos", async () => {
  const svg = await readFile(join(root, "assets", "nilo-heron.svg"), "utf8");
  assert.match(svg, /<svg\b[^>]*viewBox="0 0 64 64"/);
  assert.match(svg, /<path\b[^>]*fill="#075985"/);
  assert.doesNotMatch(svg, /<(?:text|linearGradient|radialGradient|filter|circle)\b/i);
  assert.doesNotMatch(svg, /(?:shadow|feather|eye|monogram|letter)/i);
  assert.match(await readFile(join(root, "README.md"), "utf8"), /assets\/nilo-heron\.svg/);
});

test("las superficies activas no conservan la identidad heredada fuera de los IDs de schema", async () => {
  const roots = ["AGENTS.md", "CLAUDE.md", "README.md", "package.json", "package-lock.json", "bin", "src", "templates", "skills"];
  const files = (await Promise.all(roots.map(async (entry) => {
    const path = join(root, entry);
    try { return (await stat(path)).isDirectory() ? filesBelow(path) : [path]; }
    catch { return []; }
  }))).flat();
  const violations = [];
  for (const path of files) {
    const text = await readFile(path, "utf8");
    for (const [index, line] of text.split(/\r?\n/).entries()) {
      if (!line.includes(legacy) && !line.includes(legacyProduct)) continue;
      const schemaId = /\"\$id\"\s*:\s*\"https:\/\/project-harness\.dev\/schema\//.test(line);
      if (!schemaId) violations.push(`${relative(root, path)}:${index + 1}`);
    }
  }
  assert.deepEqual(violations, []);
});
