import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { affectedBy, buildWorkspaceGraph, scopeAffected } from "#execution/workspace-graph";
import { auditValidationPlan } from "#quality/audit-validations";
import { acceptBlock } from "#execution/block-audit";
import { startCodeRun } from "#execution/code-run";
import { readHarnessConfig } from "#install/install";
import { blockOf } from "#work/blocks";
import { UNIT, entregar, gitIn, proyecto } from "./support/code-cycle.mjs";
import { planningSession } from "./support/planning.mjs";

// BL1 (1.3.0): cerrar un bloque corre sólo las validaciones de lo que el bloque
// toca y de lo que depende de ello. Una regla (`affectedBy` + `scopeAffected`)
// para las validaciones y para el check de arquitectura.

const pkg = (name, path, dependents = []) => ({ name, path, dependents });
const GRAPH = { packages: [pkg("raiz", "."), pkg("shared", "libs/shared", ["web"]), pkg("web", "apps/retail-web", ["e2e"]),
  pkg("e2e", "apps/e2e"), pkg("ops", "services/real-estate/ops")] };
const applies = (paths, scope, graph = GRAPH) => scopeAffected(graph, affectedBy(graph, paths), scope).applies;

test("la familia de scopes: raíz, tocado, ajeno, dependiente por el grafo, sin grafo y sin rutas", () => {
  const ops = ["services/real-estate/ops/handler.ts"];
  // Raíz o sin scope: siempre.
  for (const scope of [".", "", undefined, "./"]) assert.equal(applies(ops, scope), true, `scope ${scope}`);
  // Tocado, por ruta o por nombre de paquete.
  assert.equal(applies(ops, "services/real-estate/ops"), true);
  assert.equal(applies(ops, "ops"), true);
  // Ajeno: la app de otra parte no corre (el caso del issue #104).
  assert.equal(applies(ops, "apps/retail-web"), false);
  assert.equal(applies(ops, "web"), false);
  const { reason } = scopeAffected(GRAPH, affectedBy(GRAPH, ops), "apps/retail-web");
  assert.match(reason, /apps\/retail-web no contiene services\/real-estate\/ops\/handler.ts/);
  // Dependiente, también transitivo: tocar la librería corre las apps que la usan.
  const shared = ["libs/shared/index.ts"];
  assert.deepEqual(affectedBy(GRAPH, shared).packages, ["apps/e2e", "apps/retail-web", "libs/shared"]);
  assert.equal(applies(shared, "web"), true);
  assert.equal(applies(shared, "apps/e2e"), true);
  assert.equal(applies(shared, "ops"), false);
  // Un directorio que no es paquete: si contiene lo tocado o un paquete afectado.
  assert.equal(applies(ops, "services"), true);
  assert.equal(applies(shared, "apps"), true);
  assert.equal(applies(ops, "apps"), false);
  // Una lista aplica si aplica alguna de sus partes.
  assert.equal(applies(ops, "apps/retail-web,services/real-estate/ops"), true);
  // Algo del paquete raíz, fuera de toda app, lo afecta todo.
  assert.equal(applies(["package.json"], "web"), true);
  assert.equal(applies(["tsconfig.base.json"], "apps/retail-web"), true);
  // Sin rutas conocidas no se sabe: todo aplica.
  assert.equal(applies([], "apps/retail-web"), true);
  assert.equal(applies(null, "web"), true);
  // Sin grafo (un proyecto sin package.json): decide la ruta.
  const empty = { packages: [] };
  assert.equal(applies(ops, "services/real-estate/ops", empty), true);
  assert.equal(applies(ops, "apps/retail-web", empty), false);
  // Las rutas de Windows se leen igual.
  assert.equal(applies(["services\\real-estate\\ops\\handler.ts"], "apps/retail-web"), false);
});

/** Un proyecto con tres paquetes bajo src/ (web depende de shared) y una validación por scope. */
async function monorepo(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-afectado-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "mono", { risk: "low" });
  const manifests = { "src/web": { name: "web", dependencies: { shared: "*" } }, "src/shared": { name: "shared" }, "src/ops": { name: "ops" } };
  for (const [path, manifest] of Object.entries(manifests)) {
    await mkdir(join(root, path), { recursive: true });
    await writeFile(join(root, path, "package.json"), `${JSON.stringify(manifest)}\n`);
  }
  const configPath = join(root, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.quality.validations = [
    { id: "raiz", category: "unit", scope: ".", command: "node raiz" },
    { id: "retail-web-verificar", category: "unit", scope: "web", command: "node web" },
    { id: "shared", category: "unit", scope: "src/shared", command: "node shared" },
    { id: "ops", category: "unit", scope: "src/ops", command: "node ops" },
  ];
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
  gitIn(root, ["add", "-A"]); gitIn(root, ["commit", "-q", "-m", "paquetes"]);
  return root;
}

test("el plan de la auditoría deja fuera la validación ajena con su motivo y corre la del dependiente", async (t) => {
  const root = await monorepo(t);
  const config = await readHarnessConfig(root);
  const items = [{ id: UNIT, risk: "low" }];
  const ops = await auditValidationPlan(root, config, items, { paths: ["src/ops/handler.mjs"] });
  assert.deepEqual(ops.validations.map((entry) => entry.id), ["raiz", "ops"]);
  assert.deepEqual(ops.skipped.map((entry) => entry.id), ["retail-web-verificar", "shared"]);
  assert.match(ops.skipped[0].reason, /no contiene src\/ops\/handler.mjs/);
  const shared = await auditValidationPlan(root, config, items, { paths: ["src/shared/index.mjs"] });
  assert.deepEqual(shared.validations.map((entry) => entry.id), ["raiz", "retail-web-verificar", "shared"]);
  // Sin rutas, como antes: todas.
  assert.deepEqual((await auditValidationPlan(root, config, items)).validations.map((entry) => entry.id), ["raiz", "retail-web-verificar", "shared", "ops"]);
  assert.equal((await buildWorkspaceGraph(root)).packages.find((entry) => entry.name === "shared").dependents[0], "web");
});

test("un bloque que sólo toca una app no corre la validación de otra y lo registra (issue #104)", async (t) => {
  const root = await monorepo(t);
  await startCodeRun({ project: root, workItemId: UNIT });
  await writeFile(join(root, "src", "ops", "handler.mjs"), "export const ok = true;\n");
  await entregar(root);
  const commands = [];
  const run = async ({ command }) => {
    commands.push(command);
    return { exit_code: command === "node web" ? 1 : 0, stdout: "", stderr: "", started_at: new Date().toISOString(), finished_at: new Date().toISOString(), enforcement: null };
  };
  const result = await acceptBlock({ project: root, block: (await blockOf(root, UNIT)).ref, sessionId: await planningSession(root), runCommand: run });
  assert.equal(result.verdict, "PASS", "la validación ajena que falla no frena el bloque");
  assert.equal(commands.includes("node web"), false);
  assert.ok(commands.includes("node ops") && commands.includes("node raiz"));
  assert.deepEqual(result.validations_skipped.map((entry) => entry.id), ["retail-web-verificar", "shared"]);
});
