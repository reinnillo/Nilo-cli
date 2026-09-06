import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { VERSION } from "../src/version.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

test("--version imprime únicamente la versión del Harness", () => {
  const result = spawnSync(process.execPath, [join(root, "bin", "project-harness.mjs"), "--version"], {
    cwd: root,
    encoding: "utf8",
  });

  assert.equal(result.status, 0);
  assert.equal(result.stdout, `Project Harness ${VERSION}\n`);
  assert.equal(result.stderr, "");
});

test("help expone los adaptadores 2.1 y decisión explícita de skills", () => {
  const result = spawnSync(process.execPath, [join(root, "bin", "project-harness.mjs"), "--help"], { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 0);
  for (const command of ["usage:import", "usage:report", "logs:discover", "logs:request", "knowledge:fact:publish", "--skill-decision", "--execution-class local|operational|sensitive|release"]) assert.match(result.stdout, new RegExp(command.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});
