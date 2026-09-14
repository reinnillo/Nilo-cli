import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applySetupAction, buildSetupPlan, inspectSetupEnvironment, safeEnvironment, SETUP_CODES } from "../src/setup.mjs";
import { runCli } from "../src/cli.mjs";

async function fixture() { const root = await mkdtemp(join(tmpdir(), "harness-setup-")); return { root, cleanup: () => rm(root, { recursive: true, force: true }) }; }
function runner(states) { return async (executable) => states[executable] ?? { available: false }; }

test("detección es sólo lectura, usa comandos fijos y no revela el entorno", async (t) => {
  const data = await fixture(); t.after(data.cleanup); const assessment = await inspectSetupEnvironment({ project: data.root, platform: "win32", runner: runner({ node: { available: true, version: "v20.19.0" }, gh: { available: true }, winget: { available: true } }) });
  assert.equal(assessment.project.harness, "absent"); assert.equal(assessment.tools.node.state, "available"); assert.equal(assessment.tools.gh.authenticated, "unknown"); assert.deepEqual(assessment.installer_ids, ["winget"]);
  assert.equal(await (async () => { try { await readFile(join(data.root, ".harness", "config.json")); return true; } catch { return false; } })(), false);
  assert.deepEqual(Object.keys(safeEnvironment("linux", { PATH: "/bin", TOKEN: "secret" })), ["PATH"]);
});

test("plan ofrece acciones independientes con default skip y no instala", async (t) => {
  const data = await fixture(); t.after(data.cleanup); const assessment = await inspectSetupEnvironment({ project: data.root, platform: "win32", runner: runner({ winget: { available: true } }) });
  const plan = buildSetupPlan(assessment, { scope: "local" });
  assert.deepEqual(plan.actions.map((entry) => entry.id), ["adopt-local-harness", "install-node", "install-docker", "install-gh"]);
  assert.ok(plan.actions.every((entry) => entry.default === "skip"));
  assert.equal(await (async () => { try { await readFile(join(data.root, ".harness", "config.json")); return true; } catch { return false; } })(), false);
});

test("aplicar exige --apply, rechaza alteración, vencimiento y raíz diferente antes de mutar", async (t) => {
  const data = await fixture(); const other = await fixture(); t.after(data.cleanup); t.after(other.cleanup);
  const assessment = await inspectSetupEnvironment({ project: data.root, platform: "linux", runner: runner({ node: { available: true, version: "v20.19.0" } }) });
  const plan = buildSetupPlan(assessment, { scope: "local" });
  await assert.rejects(applySetupAction({ plan, project: data.root, actionId: "adopt-local-harness" }), /CONSENT_REQUIRED/);
  await assert.rejects(applySetupAction({ plan: { ...plan, scope: "global" }, project: data.root, actionId: "adopt-local-harness", apply: true }), /PLAN_INVALID/);
  await assert.rejects(applySetupAction({ plan, project: other.root, actionId: "adopt-local-harness", apply: true }), /PLAN_INVALID/);
  // Fresh valid plan with an already elapsed clock gives the public expiry code.
  const old = buildSetupPlan(assessment, { scope: "local", now: new Date("2000-01-01T00:00:00.000Z") });
  await assert.rejects(applySetupAction({ plan: old, project: data.root, actionId: "adopt-local-harness", apply: true }), /PLAN_EXPIRED/);
  assert.equal(await (async () => { try { await readFile(join(data.root, ".harness", "config.json")); return true; } catch { return false; } })(), false);
});

test("adopción local confirmada crea sólo Harness; herramientas y GitHub no se ejecutan", async (t) => {
  const data = await fixture(); t.after(data.cleanup); await writeFile(join(data.root, "README.md"), "propio\n");
  const assessment = await inspectSetupEnvironment({ project: data.root, platform: "linux", runner: runner({ node: { available: true, version: "v20.19.0" }, gh: { available: true } }) });
  const plan = buildSetupPlan(assessment, { scope: "local" });
  const adopted = await applySetupAction({ plan, project: data.root, actionId: "adopt-local-harness", apply: true });
  assert.equal(adopted.status, "completed"); assert.match(await readFile(join(data.root, ".harness", "config.json"), "utf8"), /observe/); assert.equal(await readFile(join(data.root, "README.md"), "utf8"), "propio\n");
  const auth = await applySetupAction({ plan, project: data.root, actionId: "github-auth", apply: true });
  assert.equal(auth.code, SETUP_CODES.EXTERNAL_EXECUTION_UNAVAILABLE);
});

test("global exige prefijo explícito y no toca proyecto", async (t) => {
  const data = await fixture(); t.after(data.cleanup); const prefix = join(data.root, "bin");
  const assessment = await inspectSetupEnvironment({ project: data.root, platform: "linux", runner: runner({ node: { available: true, version: "v20.19.0" } }) });
  assert.throws(() => buildSetupPlan(assessment, { scope: "global" }), /GLOBAL_PREFIX_NOT_WRITABLE/);
  await mkdir(prefix); const writable = await inspectSetupEnvironment({ project: data.root, prefix, platform: "linux", runner: runner({ node: { available: true, version: "v20.19.0" } }) });
  const plan = buildSetupPlan(writable, { scope: "global", prefix }); const result = await applySetupAction({ plan, project: data.root, actionId: "install-global-launcher", apply: true });
  assert.equal(result.status, "completed"); assert.match(await readFile(join(prefix, "project-harness.mjs"), "utf8"), /bin\/project-harness/);
  await assert.rejects(readFile(join(data.root, ".harness", "config.json")));
});

test("CLI no interactiva entrega un plan y nunca aplica decisiones pendientes", async (t) => {
  const data = await fixture(); t.after(data.cleanup); const lines = []; const original = console.log; const previousExit = process.exitCode;
  console.log = (line) => lines.push(String(line));
  try { await runCli(["setup", "--project", data.root, "--non-interactive", "--json"]); }
  finally { console.log = original; process.exitCode = previousExit; }
  const report = JSON.parse(lines.join("\n")); assert.equal(report.code, SETUP_CODES.SETUP_INTERACTION_REQUIRED); assert.equal(report.plan.scope, "local");
  await assert.rejects(readFile(join(data.root, ".harness", "config.json")));
});

test("sin instalador disponible, no se proponen acciones de tool-install", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  // No hay winget ni choco disponibles
  const assessment = await inspectSetupEnvironment({ project: data.root, platform: "win32", runner: runner({}) });
  const plan = buildSetupPlan(assessment, { scope: "local" });
  // Solo adopt-local-harness debe aparecer, no install-node/docker/gh
  assert.deepEqual(plan.actions.map((entry) => entry.id), ["adopt-local-harness"]);
});

test("selección local vs global es independiente", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const assessment = await inspectSetupEnvironment({ project: data.root, platform: "linux", runner: runner({}) });
  const localPlan = buildSetupPlan(assessment, { scope: "local" });
  assert.equal(localPlan.scope, "local");
  assert.equal(localPlan.prefix, null);
  const prefix = join(data.root, "bin");
  await mkdir(prefix);
  const globalAssessment = await inspectSetupEnvironment({ project: data.root, prefix, platform: "linux", runner: runner({}) });
  const globalPlan = buildSetupPlan(globalAssessment, { scope: "global", prefix });
  assert.equal(globalPlan.scope, "global");
  assert.equal(globalPlan.prefix, prefix);
  // Plans son independientes
  assert.notDeepEqual(localPlan.actions.map((a) => a.id), globalPlan.actions.map((a) => a.id));
});

test("cada salto individual, cada confirmación individual", async (t) => {
  const data = await fixture(); t.after(data.cleanup); await writeFile(join(data.root, "README.md"), "existente\n");
  // Winget disponible => install-node es una acción
  const assessment = await inspectSetupEnvironment({ project: data.root, platform: "win32", runner: runner({ winget: { available: true } }) });
  const plan = buildSetupPlan(assessment, { scope: "local" });
  assert.ok(plan.actions.some((a) => a.id === "install-node"));
  // Saltamos node (sin ejecutar instalador)
  const nodeSkip = await applySetupAction({ plan, project: data.root, actionId: "install-node", apply: true });
  assert.equal(nodeSkip.status, "skipped"); assert.equal(nodeSkip.code, SETUP_CODES.EXTERNAL_EXECUTION_UNAVAILABLE);
  // Harness aún no está adoptado
  await assert.rejects(readFile(join(data.root, ".harness", "config.json")));
  // Adoptamos Harness
  const harness = await applySetupAction({ plan, project: data.root, actionId: "adopt-local-harness", apply: true });
  assert.equal(harness.status, "completed");
  assert.match(await readFile(join(data.root, ".harness", "config.json"), "utf8"), /observe/);
  assert.equal(await readFile(join(data.root, "README.md"), "utf8"), "existente\n");
});

test("plan vencido rechaza aplicación antes de ejecutar", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const assessment = await inspectSetupEnvironment({ project: data.root, platform: "linux", runner: runner({}) });
  // Crear un plan que venció hace 1 hora
  const expiredTime = new Date(Date.now() - 3600000);
  const plan = buildSetupPlan(assessment, { scope: "local", now: expiredTime, ttlMs: 60000 });
  await assert.rejects(applySetupAction({ plan, project: data.root, actionId: "adopt-local-harness", apply: true }), /PLAN_EXPIRED/);
  await assert.rejects(readFile(join(data.root, ".harness", "config.json")));
});
