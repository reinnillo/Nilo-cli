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
 * ni la documentación derivada quedara nunca alineada con esa version: nadie lo noto hasta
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

test("README.md encabeza con la versión vigente de Nilo", async () => {
  const heading = new RegExp(`^# Nilo ${VERSION.replace(/\./g, "\\.")}$`, "m");
  assert.match(await read("README.md"), heading);
});

test("el release mayor documenta el corte incompatible", async () => {
  const readme = await read("README.md");
  assert.match(readme, /Cambio incompatible/);
  assert.match(readme, /No hay alias, wrapper ni ruta de transición/);
});
