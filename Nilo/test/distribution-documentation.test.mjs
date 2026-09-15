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
  assert.match(release, /sólo lectura/);
  assert.match(release, /no se pone en `package\.json`/);
  assert.ok(packageJson.files.includes("docs"));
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
