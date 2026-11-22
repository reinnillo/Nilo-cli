import test from "node:test";
import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { renderShell } from "#view/bundle";
import { SECURITY_HEADERS, viewHandler } from "#view/server";
import { VENDOR_DIRECTORY, vendorFile, vendorManifest, vendorProblems } from "#view/vendor";

/**
 * Las librerías de terceros de la vista (R1, 22.3.0): viajan en
 * `assets/view/vendor/` con un manifiesto de versión, licencia y sha256; lo que
 * no casa no se sirve ni se empaqueta, y la página las carga desde su origen.
 */

async function copied(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-vendor-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const directory = join(parent, "vendor");
  await cp(VENDOR_DIRECTORY, directory, { recursive: true });
  return directory;
}

const allPacked = async (directory) => new Set([...(await vendorManifest(directory)).map((library) => library.file), "manifest.json", "LICENSES.md"]);

test("el manifiesto describe cada librería y lo que viaja casa con él", async () => {
  const libraries = await vendorManifest();
  assert.ok(libraries.length > 0);
  for (const library of libraries) {
    for (const field of ["name", "version", "license", "license_url", "license_header", "file", "sha256"]) assert.ok(library[field], `${library.file}: ${field}`);
  }
  assert.deepEqual(await vendorProblems(VENDOR_DIRECTORY, { packed: await allPacked(VENDOR_DIRECTORY) }), []);
});

test("un fichero alterado, sin su licencia, sin declarar o fuera del tarball es un problema", async (t) => {
  const directory = await copied(t);
  const [first, second] = await vendorManifest(directory);
  const altered = join(directory, first.file);
  await writeFile(altered, `${await readFile(altered, "utf8")}\n// cambiado`);
  const stripped = join(directory, second.file);
  await writeFile(stripped, (await readFile(stripped, "utf8")).replaceAll(second.license_header, "otra-licencia"));
  await writeFile(join(directory, "intruso.js"), "window.x = 1;");
  const packed = await allPacked(directory);
  packed.delete("LICENSES.md");
  const problems = await vendorProblems(directory, { packed });
  assert.ok(problems.includes(`VENDOR-SHA-MISMATCH: ${first.file}`), problems.join("\n"));
  assert.ok(problems.includes(`VENDOR-LICENSE-HEADER: ${second.file}`), problems.join("\n"));
  assert.ok(problems.includes("VENDOR-UNLISTED: intruso.js"));
  assert.ok(problems.includes("VENDOR-NOT-PACKED: LICENSES.md"));
  await assert.rejects(vendorFile(first.file, directory), /VENDOR-SHA-MISMATCH/, "lo alterado no se carga");
});

test("la vista sirve cada librería desde su origen con el CSP intacto, y nada fuera del manifiesto", async (t) => {
  const { handler, listening } = viewHandler(tmpdir());
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  listening("127.0.0.1", port);
  const [library] = await vendorManifest();
  const response = await fetch(`http://127.0.0.1:${port}/vendor/${library.file}`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-security-policy"), SECURITY_HEADERS["Content-Security-Policy"]);
  assert.match(response.headers.get("content-type"), /^text\/javascript/);
  assert.equal(await response.text(), await readFile(join(VENDOR_DIRECTORY, library.file), "utf8"));
  for (const path of ["/vendor/manifest.json", "/vendor/LICENSES.md", "/vendor/..%2Fjs%2Fmain.js", "/vendor/"]) {
    assert.equal((await fetch(`http://127.0.0.1:${port}${path}`)).status, 404, path);
  }
});

test("la copia incrusta cada librería en su propio script, sin que un </script la cierre", () => {
  const html = renderShell({ title: "x", inline: { styles: "", script: "void 0;", data: {}, vendor: [{ file: "a.js", content: "var s = '</script>';" }] } });
  assert.doesNotMatch(html, /<script[^>]*\bsrc=/);
  assert.equal(html.match(/<\/script>/g).length, 3, "datos, librería y página");
  assert.ok(html.includes("var s = '<\\/script>';"));
});
