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

test("la documentación separa instalación, setup interactivo y montaje del proyecto", async () => {
  const [readme, architecture, organization] = await Promise.all([
    read("README.md"), read("docs/product-architecture.md"), read("docs/private-organization-updates.md"),
  ]);
  for (const source of [readme, architecture, organization]) {
    assert.match(source, /setup/);
    assert.match(source, /npm install/);
  }
  assert.match(readme, /`init` no sustituye esa migración/);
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
  const [workItems, cli, upgrades] = await Promise.all([
    read("src/work/work-items.mjs"),
    read("src/cli/cli.mjs"),
    read("templates/nilo/UPGRADES.md"),
  ]);
  for (const source of [workItems, cli, upgrades]) assert.doesNotMatch(source, /\.Nilo\/upgrades/);
});
