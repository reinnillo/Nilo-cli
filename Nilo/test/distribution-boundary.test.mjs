import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { forbiddenReference, verifyPackage } from "#validation/package-verify";
import packageJson from "../package.json" with { type: "json" };

const root = resolve(import.meta.dirname, "..");

// U1 (1.0.22): el canal es npm público; el paquete no remite al canal privado de descarga.
test("un fichero del paquete que remite al canal privado o al repo del productor se rechaza, por contenido o por ruta", () => {
  const download = "gh release " + "download nilo@1.0.22 --pattern nilo-cli-1.0.22.tgz";
  for (const [path, content] of [["docs/guia.md", download], ["docs/guia.md", download.toUpperCase()],
    ["src/x.mjs", `const repo = "${"reinnillo-labs/" + "HARNESS"}";`], ["src/x.mjs", "gh issue " + "create --title x"],
    ["docs/x.md", "gh release " + "upload nilo@1.0.22 a.tgz"]]) {
    assert.ok(forbiddenReference(path, content), `${path}: ${content}`);
  }
  assert.equal(forbiddenReference("docs/guia.md", "npm install -g nilo-cli\nnilo update --apply\n"), null);
});

test("el paquete publica la licencia de Nilo y distingue los términos de terceros", async () => {
  assert.deepEqual(packageJson.publishConfig, { access: "public" });
  assert.equal(packageJson.license, "SEE LICENSE IN LICENSE");
  const license = await readFile(resolve(root, "LICENSE"), "utf8");
  assert.match(license, /Permission is hereby granted, free of charge/);
  assert.match(license, /assets\/view\/vendor\/LICENSES\.md/);
  assert.equal(packageJson.name, "nilo-cli");
});
test("el paquete consumidor no transporta una ruta al producto productor", async () => {
  const result = await verifyPackage();
  assert.ok(result.files > 0, "npm pack --dry-run debe listar el payload");
});

test("la documentación describe distribución unidireccional sin prometer bloquear una copia local", async () => {
  const readme = await readFile(resolve(root, "docs/referencia-historica.md"), "utf8");
  assert.match(readme, /productor.{0,20}consumidor/is);
  assert.match(readme, /copia (local|propia)/i);
});
