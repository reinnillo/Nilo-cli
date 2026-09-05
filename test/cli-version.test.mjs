import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

test("--version imprime únicamente la versión del Harness", () => {
  const result = spawnSync(process.execPath, [join(root, "bin", "project-harness.mjs"), "--version"], {
    cwd: root,
    encoding: "utf8",
  });

  assert.equal(result.status, 0);
  assert.equal(result.stdout, "Project Harness 2.0.8\n");
  assert.equal(result.stderr, "");
});
