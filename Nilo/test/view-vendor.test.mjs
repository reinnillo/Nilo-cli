import test from "node:test";
import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { renderShell } from "#view/bundle";
import { SECURITY_HEADERS } from "#core/http";
import { viewHandler } from "#view/server";
import { VENDOR_DIRECTORY, vendorFile, vendorManifest, vendorProblems } from "#view/vendor";

/**
 * Las librerías de terceros de la vista son dependencias npm y tienen un manifiesto
 * en `assets/view/vendor/` con versión, licencia y sha256; lo que
 * no casa no se sirve ni se empaqueta, y la página las carga desde su origen.
 */

async function copied(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-vendor-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const directory = join(parent, "vendor");
  await cp(VENDOR_DIRECTORY, directory, { recursive: true });
  const require = createRequire(import.meta.url);
  const packageDirectories = {};
  for (const name of ["gsap"]) {
    packageDirectories[name] = join(parent, name);
    await cp(dirname(require.resolve(name)), packageDirectories[name], { recursive: true });
  }
  return { directory, packageDirectories };
}

const allPacked = async () => new Set(["manifest.json", "LICENSES.md"]);

test("el manifiesto describe cada librería y lo que viaja casa con él", async () => {
  const libraries = await vendorManifest();
  assert.ok(libraries.length > 0);
  for (const library of libraries) {
    for (const field of ["name", "package", "version", "license", "license_url", "license_header", "file", "sha256"]) assert.ok(library[field], `${library.file}: ${field}`);
  }
  assert.deepEqual(await vendorProblems(VENDOR_DIRECTORY, { packed: await allPacked(VENDOR_DIRECTORY) }), []);
});

test("un fichero alterado, sin su licencia, sin declarar o fuera del tarball es un problema", async (t) => {
  const { directory, packageDirectories } = await copied(t);
  const [first, second] = await vendorManifest(directory);
  const altered = join(packageDirectories[first.package], first.file);
  await writeFile(altered, `${await readFile(altered, "utf8")}\n// cambiado`);
  const stripped = join(packageDirectories[second.package], second.file);
  await writeFile(stripped, (await readFile(stripped, "utf8")).replaceAll(second.license_header, "otra-licencia"));
  await writeFile(join(directory, "intruso.js"), "window.x = 1;");
  const packed = await allPacked(directory);
  packed.delete("LICENSES.md");
  const problems = await vendorProblems(directory, { packed, packageDirectories });
  assert.ok(problems.includes(`VENDOR-SHA-MISMATCH: ${first.file}`), problems.join("\n"));
  assert.ok(problems.includes(`VENDOR-LICENSE-HEADER: ${second.file}`), problems.join("\n"));
  assert.ok(problems.includes("VENDOR-UNLISTED: intruso.js"));
  assert.ok(problems.includes("VENDOR-NOT-PACKED: LICENSES.md"));
  await assert.rejects(vendorFile(first.file, directory, packageDirectories), /VENDOR-SHA-MISMATCH/, "lo alterado no se carga");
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
  assert.equal(await response.text(), await readFile(join(dirname(createRequire(import.meta.url).resolve(library.package)), library.file), "utf8"));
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

test("las bibliotecas declaradas se consumen como dependencias npm sin copias duplicadas", async () => {
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.dependencies?.gsap, "3.15.1");
  // Instalar Nilo no trae una biblioteca 3D (IW2, 1.8.0): cada librería de la vista es de una dependencia declarada, y al revés.
  assert.deepEqual([...new Set((await vendorManifest()).map((library) => library.package))], ["gsap"]);
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), ["gsap", "uqr"]);
  for (const library of await vendorManifest()) {
    await assert.rejects(readFile(join(VENDOR_DIRECTORY, library.file)), { code: "ENOENT" });
    assert.ok(await vendorFile(library.file));
  }
});
