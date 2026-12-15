import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { claimBlock, claimWorkItem } from "#work/claims";
import { blockOf } from "#work/blocks";
import { readCodeRun, recordDeveloperRound, startCodeRun, tryAcceptance } from "#execution/code-run";
import { auditBlock } from "#execution/block-audit";
import { roleBrief } from "#agents/briefs";
import { createDelegation, startAgentSession } from "./support/simulated-delegation.mjs";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

process.env.NILO_HOME = join(tmpdir(), `nilo-home-visual-evidence-${process.pid}`);
const UNIT = "VISUAL-UNIT";
const CHECK = "La pantalla mantiene legibles sus estados de error y carga";
const OUTPUT = "artifacts/visual";
const git = (root, args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

async function fixture(t, { risk = "high", visual = true, directory, legacy = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "nilo-visual-evidence-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Evidencia visual" }));
  await mkdir(join(root, "src"));
  await writeFile(join(root, "src/view.mjs"), "export const pantalla = 1;\n");
  await writeFile(join(root, ".gitignore"), "artifacts/\n");
  const unit = { id: UNIT, title: "Hacer legibles los estados de la pantalla",
    objective: { outcome: "Los estados de la pantalla son legibles", non_goals: ["Cambiar otros módulos"] },
    scope: { read_paths: ["src/**"], write_paths: ["src/view.mjs"], forbidden_paths: [], max_files_changed: 1 },
    contract: { inputs: ["Estado de la pantalla"], outputs: ["Estados legibles"], invariants: ["Se conserva la navegación"], edge_cases: ["Error y carga"] },
    implementation_guidance: { required: ["Usar el diseño existente"], forbidden: ["Añadir dependencias"], references: ["src/view.mjs"] },
    acceptance: { checks: [CHECK], test_command: "node --version", ...(directory === undefined ? {} : { visual_evidence: directory }) } };
  const role = visual === false ? "developer" : "ui-ux";
  await addAuthorizedWorkItem({ project: root, id: UNIT, goal: unit.title, kind: "code", risk, ...(legacy ? {} : { visual }),
    assignedRole: role, codeUnit: unit, readSet: unit.scope.read_paths, writeSet: unit.scope.write_paths,
    acceptance: [CHECK], tests: [unit.acceptance.test_command],
    ...(risk === "l5" ? { securitySurfaces: ["src/view.mjs"], rollback: "Volver al estado de la pantalla anterior", safeTest: unit.acceptance.test_command } : {}) });
  git(root, ["init"]); git(root, ["config", "user.name", "Pruebas"]); git(root, ["config", "user.email", "test@example.invalid"]);
  git(root, ["add", "."]); git(root, ["commit", "-m", "baseline"]);
  const session = await startAgentSession({ project: root, provider: "codex", workItemId: UNIT });
  await startCodeRun({ project: root, workItemId: UNIT });
  const claim = await claimWorkItem({ project: root, id: UNIT, owner: "visual-dev", role, ttlSeconds: 900 });
  const delegation = await createDelegation({ project: root, sessionId: session.session_id, id: UNIT, role, agentId: "visual-dev",
    objective: "Implementar los estados legibles de la pantalla" });
  await writeFile(join(root, "src/view.mjs"), "export const pantalla = 2;\n");
  return { root, session, actor: { agentId: "visual-dev", claimId: claim.claim_id, delegationId: delegation.delegation_id } };
}

const success = () => ({ exit_code: 0, stdout: "Pruebas terminadas", stderr: "" });
const produce = async ({ root, tree }) => {
  const folder = join(tree ?? root, OUTPUT);
  await mkdir(join(folder, "mobile"), { recursive: true });
  await writeFile(join(folder, "mobile/error.png"), "captura de error");
  await writeFile(join(folder, "console.json"), "[]");
  await writeFile(join(folder, "failed-requests.json"), "[]");
  return success();
};

async function deliver(data) {
  return recordDeveloperRound({ project: data.root, id: UNIT, ...data.actor, response: {
    summary: "Los estados de carga y error quedan legibles", files_changed: ["src/view.mjs"], assumptions: [],
    direct_tests: [{ command: "node --version", exit_code: 0, stdout: "v", stderr: "" }] } });
}

async function audit(data, runCommand) {
  const block = (await blockOf(data.root, UNIT)).ref;
  const claim = await claimBlock({ project: data.root, block, role: "auditor", owner: "visual-aud", ttlSeconds: 900 });
  const delegation = await createDelegation({ project: data.root, sessionId: data.session.session_id, block, role: "auditor", agentId: "visual-aud",
    objective: "Juzgar las capturas contra los criterios de la pantalla" });
  await auditBlock({ project: data.root, block, agentId: "visual-aud", claimId: claim.claim_id, delegationId: delegation.delegation_id,
    checkResults: [{ unit: UNIT, check: CHECK, status: "PASS", observed: "Carga y error tienen contraste y textos legibles",
      evidence: "mobile/error.png muestra el estado de error legible" }], runCommand });
  return readCodeRun(data.root, UNIT);
}

test("VI1: una aceptación visual high o superior no pasa sin evidencia declarada, existente y no vacía", async (t) => {
  for (const entry of [{ name: "sin declarar", risk: "high" }, { name: "inexistente", risk: "critical", directory: OUTPUT },
    { name: "vacía", risk: "high", directory: OUTPUT }, { name: "sólo directorios vacíos", risk: "high", directory: OUTPUT },
    { name: "sin declarar en l5", risk: "l5" }]) {
    await t.test(entry.name, async (t) => {
      const data = await fixture(t, entry);
      if (entry.name === "vacía") await mkdir(join(data.root, OUTPUT), { recursive: true });
      if (entry.name === "sólo directorios vacíos") await mkdir(join(data.root, OUTPUT, "mobile"), { recursive: true });
      const tried = await tryAcceptance({ project: data.root, id: UNIT, ...data.actor, runCommand: success });
      assert.notEqual(tried.exit_code, 0);
      assert.equal(tried.process_exit_code, 0, "el fallo de evidencia no inventa un exit del proceso");
      assert.match(tried.output_tail, /VISUAL-EVIDENCE-REQUIRED/);
      assert.equal((await readCodeRun(data.root, UNIT)).state, "DEVELOPING");
    });
  }
});

test("VI1: una captura de otra versión del candidato no se ofrece al auditor como evidencia verificada", async (t) => {
  const data = await fixture(t, { directory: OUTPUT });
  await tryAcceptance({ project: data.root, id: UNIT, ...data.actor, runCommand: produce });
  await writeFile(join(data.root, "src/view.mjs"), "export const pantalla = 3;\n");
  await deliver(data);
  const brief = await roleBrief({ project: data.root, role: "auditor", id: UNIT });
  assert.equal(brief.visual_evidence.status, "MISSING");
  assert.deepEqual(brief.visual_evidence.paths, []);
});

test("VI1: la falta de capturas conserva el error y el exit originales del comando", async (t) => {
  const data = await fixture(t, { directory: OUTPUT });
  const result = await tryAcceptance({ project: data.root, id: UNIT, ...data.actor,
    runCommand: () => ({ exit_code: 2, stdout: "", stderr: "La herramienta no pudo cargar la pantalla" }) });
  assert.equal(result.exit_code, 2);
  assert.equal(result.process_exit_code, 2);
  assert.match(result.output_tail, /La herramienta no pudo cargar la pantalla/);
  assert.match(result.output_tail, /VISUAL-EVIDENCE-REQUIRED/);
  assert.match((await readCodeRun(data.root, UNIT)).acceptance_try.stderr, /La herramienta no pudo cargar la pantalla/);
});

test("VI1: la entrega conserva capturas, consola y red y el brief del auditor les da ámbito visual", async (t) => {
  const data = await fixture(t, { directory: OUTPUT });
  const tried = await tryAcceptance({ project: data.root, id: UNIT, ...data.actor, runCommand: produce });
  assert.equal(tried.exit_code, 0);
  assert.equal(tried.visual_evidence.scope, "visual");
  assert.equal(tried.visual_evidence.paths.length, 3);
  await deliver(data);
  const brief = await roleBrief({ project: data.root, role: "auditor", id: UNIT, budget: 1 });
  assert.equal(brief.visual_evidence.scope, "visual");
  assert.deepEqual(brief.visual_evidence.paths, tried.visual_evidence.paths, "la evidencia esencial no se recorta por presupuesto");
  assert.deepEqual(brief.visual_evidence.checks, [CHECK]);
});

test("VI1: el PASS declarado por el auditor no elude la falta de evidencia visual", async (t) => {
  const data = await fixture(t);
  await deliver(data);
  const run = await audit(data, success);
  assert.equal(run.rounds[0].audit.result, "FAIL");
  assert.ok(run.rounds[0].audit.failures.some((failure) => /VISUAL-EVIDENCE-REQUIRED/.test(failure.observed)));
});

test("VI1: la evidencia generada durante la auditoría sobrevive al árbol aislado", async (t) => {
  const data = await fixture(t, { directory: OUTPUT });
  await tryAcceptance({ project: data.root, id: UNIT, ...data.actor, runCommand: produce });
  await writeFile(join(data.root, "artifacts/build.txt"), "insumo del build");
  await deliver(data);
  let isolated;
  const run = await audit(data, async (options) => {
    isolated = options.tree;
    assert.equal(await readFile(join(isolated, "artifacts/build.txt"), "utf8"), "insumo del build");
    return produce(options);
  });
  assert.equal(run.state, "COMPLETED");
  const evidence = run.rounds[0].audit.commands[0].visual_evidence;
  assert.equal(evidence.scope, "visual");
  assert.equal(evidence.paths.length, 3);
  await assert.rejects(readFile(join(isolated, OUTPUT, "mobile/error.png")), { code: "ENOENT" });
  const screenshot = evidence.paths.find((path) => path.endsWith("mobile/error.png"));
  assert.equal(await readFile(join(data.root, screenshot), "utf8"), "captura de error");
});

test("VI1: riesgo bajo y trabajo no visual conservan su aceptación sin capturas", async (t) => {
  for (const entry of [{ risk: "low" }, { risk: "medium" }, { risk: "high", visual: false }, { risk: "high", legacy: true }]) {
    const data = await fixture(t, entry);
    const result = await tryAcceptance({ project: data.root, id: UNIT, ...data.actor, runCommand: success });
    assert.equal(result.exit_code, 0);
    assert.equal(result.visual_evidence, undefined);
  }
});
