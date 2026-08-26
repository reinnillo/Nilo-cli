import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildWorkspaceGraph, affectedWorkspaceNames } from "../src/workspace-graph.mjs";
import { buildValidationDag } from "../src/quality-executor.mjs";
import { validationEvidenceIdentity } from "../src/quality.mjs";

test("grafo invalida dependientes transitivos en monorepo", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "harness-graph-")); t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "root", private: true }));
  for (const [name, dependencies] of [["core", {}], ["api", { core: "workspace:*" }], ["web", { api: "workspace:*" }]]) {
    await mkdir(join(root, "packages", name), { recursive: true });
    await writeFile(join(root, "packages", name, "package.json"), JSON.stringify({ name, dependencies }));
  }
  const graph = await buildWorkspaceGraph(root);
  assert.deepEqual(affectedWorkspaceNames(graph, ["packages/core/src/index.js"]), { direct: ["core"], transitive: ["api", "core", "web"] });
});

test("identidad incluye dependencias, entorno permitido y plataforma", () => {
  const validation = { command: "npm test", scope: ".", surface_fingerprint: "a", config_fingerprint: "b", dependency_fingerprint: "lock-a" };
  const a = validationEvidenceIdentity({ work_item_id: "W", environment: "test", fixture: "x", evidence_context: { environment_fingerprint: { FEATURE: "one" }, platform: "linux-x64", node: "v22" } }, validation);
  const b = validationEvidenceIdentity({ work_item_id: "W", environment: "test", fixture: "x", evidence_context: { environment_fingerprint: { FEATURE: "two" }, platform: "linux-x64", node: "v22" } }, validation);
  assert.notEqual(a.sha256, b.sha256);
  assert.equal(a.body.dependency_sha256, "lock-a");
});

test("scheduler respeta CPU, memoria, locks y prioridad", () => {
  const dag = buildValidationDag([
    { id: "low", priority: 0, cpu_units: 2, memory_mb: 512, resources: ["db"] },
    { id: "high", priority: 10, cpu_units: 2, memory_mb: 512, resources: ["db"] },
    { id: "free", priority: 5, cpu_units: 2, memory_mb: 512, resources: [] },
  ], { max_concurrency: 2, cpu_units: 4, memory_mb: 1024 });
  assert.deepEqual(dag.layers, [["high", "free"], ["low"]]);
});

test("DAG de 1000 nodos se construye sin degradación cuadrática observable", () => {
  const nodes = Array.from({ length: 1000 }, (_, index) => ({ id: `n${String(index).padStart(4, "0")}`, depends_on: index ? [`n${String(index - 1).padStart(4, "0")}`] : [] }));
  const started = performance.now();
  const dag = buildValidationDag(nodes);
  assert.equal(dag.layers.length, 1000);
  assert.ok(performance.now() - started < 2000);
});

test("scheduler rechaza jobs por encima de la capacidad", () => {
  assert.throws(() => buildValidationDag([{ id: "huge", cpu_units: 9 }], { cpu_units: 4, memory_mb: 4096, max_concurrency: 4 }), /excede capacidad/);
});
