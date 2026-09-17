import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { VERSION } from "#core/version";
import { needsReleaseDocumentation, verifyReleaseDocumentation } from "#validation/release-documentation";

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

test("la documentación pública describe la liberación segura de claims", async () => {
  const [readme, architecture, notes] = await Promise.all([
    read("README.md"), read("docs/product-architecture.md"), read("docs/release-notes.md"),
  ]);
  assert.match(readme, /Si `release` rechaza la operación, el\s+claim permanece activo/);
  assert.match(architecture, /Un error de validación no puede revocar\s+autoridad/);
  assert.match(notes, /`release` valida una unit antes de revocar su claim/);
  assert.match(architecture, /exige un claim y una delegación `debugger`/);
  assert.match(notes, /`code:run:debug` ahora verifica un claim `debugger`/);
});

test("el release mayor documenta el corte incompatible", async () => {
  const readme = await read("README.md");
  assert.match(readme, /Cambio incompatible/);
  assert.match(readme, /No hay alias, wrapper ni ruta de transición/);
});

test("un cambio distribuible no puede preparar un release sin notas actualizadas", () => {
  assert.equal(needsReleaseDocumentation(["src/execution/code-run.mjs"]), true);
  assert.equal(needsReleaseDocumentation(["docs/product-architecture.md"]), false);
  assert.throws(
    () => verifyReleaseDocumentation({ changedPaths: ["src/execution/code-run.mjs"], releaseNotes: "# Notas\n", version: "4.0.1" }),
    /RELEASE_DOCUMENTATION_REQUIRED/,
  );
  assert.throws(
    () => verifyReleaseDocumentation({ changedPaths: ["src/execution/code-run.mjs", "docs/release-notes.md"], releaseNotes: "## 4.0.0\n", version: "4.0.1" }),
    /RELEASE_DOCUMENTATION_VERSION_REQUIRED/,
  );
  assert.deepEqual(
    verifyReleaseDocumentation({ changedPaths: ["src/execution/code-run.mjs", "docs/release-notes.md"], releaseNotes: "## 4.0.1\nCambio real.\n", version: "4.0.1" }),
    { ok: true, required: true },
  );
});
