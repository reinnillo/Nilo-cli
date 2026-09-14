import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { VERSION } from "../src/version.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const read = (relative) => readFile(join(root, relative), "utf8");

/**
 * v2.10.3 se publico en GitHub sin que package.json, el Changelog, RELEASES.md
 * ni STATUS.md quedaran nunca alineados con esa version: nadie lo noto hasta
 * el siguiente release. Estas comprobaciones corren junto al resto de
 * `npm test`, asi que un bump de version sin su documentacion falla la
 * suite en vez de fallar en produccion.
 */
test("package.json, package-lock.json y src/version.mjs declaran la misma version", async () => {
  const pkg = JSON.parse(await read("package.json"));
  const lock = JSON.parse(await read("package-lock.json"));
  assert.equal(pkg.version, VERSION);
  assert.equal(lock.version, VERSION);
  assert.equal(lock.packages?.[""]?.version, VERSION);
});

test("README.md y .harness/docs/README.md encabezan con la version vigente", async () => {
  const heading = new RegExp(`^# Project Harness ${VERSION.replace(/\./g, "\\.")}$`, "m");
  assert.match(await read("README.md"), heading);
  assert.match(await read(join(".harness", "docs", "README.md")), heading);
});

test("CHANGELOG.md documenta la version vigente", async () => {
  const heading = new RegExp(`^## ${VERSION.replace(/\./g, "\\.")}\\b`, "m");
  assert.match(await read(join(".harness", "docs", "CHANGELOG.md")), heading,
    `falta una seccion "## ${VERSION}" en .harness/docs/CHANGELOG.md`);
});

test("RELEASES.md y STATUS.md mencionan la version vigente", async () => {
  const mention = new RegExp(`v${VERSION.replace(/\./g, "\\.")}\\b`);
  assert.match(await read(join(".harness", "docs", "RELEASES.md")), mention,
    `falta una mencion a v${VERSION} en .harness/docs/RELEASES.md`);
  assert.match(await read(join(".harness", "docs", "STATUS.md")), mention,
    `falta una mencion a v${VERSION} en .harness/docs/STATUS.md`);
});
