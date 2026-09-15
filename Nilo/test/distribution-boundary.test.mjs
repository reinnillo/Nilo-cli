import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { verifyPackage } from "#validation/package-verify";

const root = resolve(import.meta.dirname, "..");
test("el paquete consumidor no transporta una ruta al producto productor", async () => {
  const result = await verifyPackage();
  assert.ok(result.files > 0, "npm pack --dry-run debe listar el payload");
});

test("la documentación describe distribución unidireccional sin prometer bloquear una copia local", async () => {
  const readme = await readFile(resolve(root, "README.md"), "utf8");
  assert.match(readme, /productor.{0,20}consumidor/is);
  assert.match(readme, /copia (local|propia)/i);
});
