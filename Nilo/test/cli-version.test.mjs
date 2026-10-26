import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { VERSION } from "#core/version";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

test("--version imprime únicamente la versión del Harness", () => {
  const result = spawnSync(process.execPath, [join(root, "bin", "nilo.mjs"), "--version"], {
    cwd: root,
    encoding: "utf8",
  });

  assert.equal(result.status, 0);
  assert.equal(result.stdout, `Nilo ${VERSION}\n`);
  assert.equal(result.stderr, "");
});

// La ayuda decía que omitir la ubicación "se admite con advertencia"; desde 5.0.0
// `work:add` la rechaza, y los IDs en minúscula o cortos fallan sin explicación.
test("la ayuda de work:add describe la ubicación como obligatoria y que Nilo asigna los números", () => {
  const result = spawnSync(process.execPath, [join(root, "bin", "nilo.mjs"), "--help"], { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 0);
  assert.doesNotMatch(result.stdout, /se admite con advertencia UNIT-PLACEMENT-REQUIRED/);
  assert.match(result.stdout, /se rechaza con UNIT-PLACEMENT-REQUIRED/);
  assert.match(result.stdout, /Nilo numera los nodos nuevos y asigna la referencia de la\s+unit \(<initiative>\/U-000\); no hay --id/);
});

test("help expone los adaptadores 2.1 y ya no pide decisión de skills (13.0.0)", () => {
  const result = spawnSync(process.execPath, [join(root, "bin", "nilo.mjs"), "--help"], { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 0);
  for (const command of ["usage:import", "usage:report", "logs:discover", "logs:request", "knowledge:fact:publish"]) assert.match(result.stdout, new RegExp(command.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.doesNotMatch(result.stdout, /--skill-decision|skills:/);
  // Las clases de ejecución se retiraron con las propuestas (E1, 9.0.0): los comandos de una unit corren por su carril.
  assert.doesNotMatch(result.stdout, /--execution-class/);
});

test("help exposes verifiable reconciliation without manual maintenance", () => {
  const result = spawnSync(process.execPath, [join(root, "bin", "nilo.mjs"), "--help"], { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 0);
  for (const command of ["work:reconcile", "work:verify", "work:archive", "history:migrate", "work:index:rebuild"]) assert.match(result.stdout, new RegExp(command.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(result.stdout, /Nilo hace la sincronizaci.n de plan, propagaci.n, archivo y regeneraci.n de vistas autom.ticamente/);
});
