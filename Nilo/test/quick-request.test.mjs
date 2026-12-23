import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { launchHook, listDelegations } from "#agents/delegation-store";
import { syncAgentIntegration } from "#agents/hooks";
import { recordDeveloperRound, readCodeRun } from "#execution/code-run";
import { acceptBlock } from "#execution/block-audit";
import { ARCHITECTURES, composeContract, writeArchitectureContract } from "#quality/architecture";
import { blockOf } from "#work/blocks";
import { claimWorkItem } from "#work/claims";
import { PROJECT_GATE } from "#work/human-gate";
import { quickRequest } from "#work/quick-request";
import { getWorkItem, listWorkItems } from "#work/work-items";
import { ejecuta, gitIn } from "./support/code-cycle.mjs";
import { asExistingInstallation } from "./support/planning.mjs";
import { startAgentSession } from "./support/simulated-delegation.mjs";

/**
 * El pedido pequeño (VF4, 1.7.0): una orden crea la unit y la lanza. No es otro
 * flujo: la unit es como cualquier otra, con la misma aceptación y el mismo
 * juicio, y lo que no es pequeño se rechaza sin escribir nada.
 */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-quick-${process.pid}`);

async function proyecto(t, options = {}) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-quick-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "proyecto");
  await mkdir(join(created, "src"), { recursive: true });
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Pedidos pequeños" }));
  await asExistingInstallation(created);
  await writeFile(join(created, "src", "saludo.mjs"), "export const saludo = \"hola\";\n", "utf8");
  await writeFile(join(created, "package.json"), JSON.stringify({ name: "raiz", version: "1.0.0" }), "utf8");
  const configPath = join(created, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.quality.validations = ["unit", "integration", "build"].map((category) => ({ id: category, category, scope: "src", command: "node --version" }));
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  const root = await resolveProject(created);
  await syncAgentIntegration({ project: root, apply: true });
  gitIn(root, ["init"]); gitIn(root, ["config", "user.email", "h@e.invalid"]); gitIn(root, ["config", "user.name", "H"]);
  gitIn(root, ["add", "."]); gitIn(root, ["commit", "-m", "baseline"]);
  const session = await startAgentSession({ project: root, provider: "claude", sessionId: "sesion-quick", ...options });
  return { root, pedir: (extra = {}) => quickRequest({ project: root, sessionId: session.session_id, goal: "El saludo dice buenos días",
    writeSet: ["src/saludo.mjs"], tests: ["node --version"], ...extra }) };
}

test("VF4: con una orden y un agente, un cambio de un fichero queda juzgado y commiteado", async (t) => {
  const { root, pedir } = await proyecto(t);
  const { unit, delegation, not_launched: parado } = await pedir();
  assert.equal(parado, undefined);
  assert.equal(unit.id, "el-saludo-dice-buenos-dias/U-000");
  assert.equal(unit.risk, "medium");
  assert.equal(unit.execution_profile.route, "execution");
  assert.equal(delegation.status, "PREPARED");
  assert.equal((await readCodeRun(root, unit.id)).state, "DEVELOPING");

  // Lo que hace el host y el agente: arrancar, reclamar, cambiar el fichero y entregar.
  await launchHook({ project: root, input: { hook_event_name: "PostToolUse", tool_name: "Agent", session_id: delegation.session_id,
    tool_input: { prompt: delegation.launch_prompt }, tool_response: { status: "async_launched", agentId: "agente-1" } } });
  const claim = await claimWorkItem({ project: root, id: unit.id, owner: delegation.agent_id, role: "developer", ttlSeconds: 900 });
  await writeFile(join(root, "src", "saludo.mjs"), "export const saludo = \"buenos días\";\n", "utf8");
  await recordDeveloperRound({ project: root, id: unit.id, agentId: delegation.agent_id, claimId: claim.claim_id, delegationId: delegation.delegation_id,
    response: { summary: "El saludo dice buenos días", files_changed: ["src/saludo.mjs"], assumptions: [],
      direct_tests: [{ command: "node --version", exit_code: 0, stdout: "v", stderr: "" }] } });
  // La entrega se juzga con la aceptación de siempre.
  const veredicto = await acceptBlock({ project: root, block: (await blockOf(root, unit.id)).ref, sessionId: delegation.session_id, runCommand: ejecuta() });
  assert.equal(veredicto.verdict, "PASS");
  assert.equal((await getWorkItem(root, unit.id)).item.status, "DONE");
  assert.equal(gitIn(root, ["show", "--name-only", "--format=", "HEAD"]), "src/saludo.mjs");
  assert.deepEqual((await listDelegations(root)).map((entry) => entry.status), ["COMPLETED"]);
});

test("VF4: lo que no es pequeño se rechaza con su motivo y la orden que toca, sin escribir nada", async (t) => {
  const { root, pedir } = await proyecto(t);
  await writeArchitectureContract(root, { ...composeContract(root, { directory: ".", ecosystem: "npm", architecture: "bulletproof-react" }), adoption: null,
    decided_by: { gate: PROJECT_GATE, question_id: "Q-001", choice: ARCHITECTURES["bulletproof-react"].title, answered_at: new Date().toISOString() } });
  const casos = [
    [{ writeSet: ["src/a.mjs", "src/b.mjs", "src/c.mjs", "src/d.mjs"] }, /escribe 4 ficheros/],
    [{ writeSet: ["src/**"] }, /no dice cuántos ficheros cambia/],
    [{ writeSet: ["src/"] }, /no dice cuántos ficheros cambia/],
    [{ writeSet: ["migrations/001_usuarios.sql"] }, /riesgo critical, que juzga un auditor: datos/],
    [{ writeSet: ["src/auth/login.mjs"] }, /riesgo high, que juzga un auditor: seguridad/],
    [{ risk: "high" }, /lo declaras de riesgo high/],
    [{ writeSet: ["eslint.config.js"] }, /lo protege el contrato de arquitectura/],
  ];
  for (const [extra, motivo] of casos) {
    await assert.rejects(() => pedir(extra), (error) => {
      assert.equal(error.code, "QUICK-NOT-SMALL", error.message);
      assert.match(error.message, motivo);
      assert.match(error.message, /nilo work:add --from/);
      return true;
    });
  }
  await assert.rejects(() => pedir({ tests: [] }), /QUICK-TEST-REQUIRED/);
  await assert.rejects(() => pedir({ writeSet: [] }), /QUICK-FILE-REQUIRED/);
  await assert.rejects(() => pedir({ tests: ["npm test && rm -rf x"] }), /no puede usar shell/);
  assert.deepEqual(await listWorkItems(root), []);
  assert.deepEqual(await listDelegations(root), []);
});

test("VF4: lo visual va al agente UI/UX, dos pedidos iguales no chocan y --dry-run no escribe", async (t) => {
  const { root, pedir } = await proyecto(t);
  const seco = await pedir({ dryRun: true });
  assert.equal(seco.delegation, null);
  assert.deepEqual(await listWorkItems(root), []);
  const visual = await pedir({ goal: "El botón de guardar es verde", writeSet: ["src/boton.css"] });
  assert.equal(visual.unit.assigned_role, "ui-ux");
  assert.equal(visual.unit.visual, true);
  const uno = await pedir();
  const otro = await pedir({ writeSet: ["src/otro.mjs"], tests: ["node --check src/otro.mjs"] });
  assert.equal(uno.unit.assigned_role, "developer");
  assert.notEqual(uno.unit.id, otro.unit.id);
  assert.match(otro.unit.id, /^el-saludo-dice-buenos-dias-2\/U-000$/);
});

test("VF4: si ahora no se puede lanzar, el pedido queda registrado y dice por qué", async (t) => {
  const { root, pedir } = await proyecto(t, { withoutSubagents: true });
  const { unit, delegation, not_launched: parado } = await pedir();
  assert.equal(delegation, null);
  assert.match(parado.why, /DELEGATION-BLOCKED/);
  assert.match(parado.next, /^nilo next --session-id /);
  assert.equal((await getWorkItem(root, unit.id)).item.status, "READY");
});

test("VF4: la orden, tal como la escribe el orchestrator, crea la unit y la lanza", async (t) => {
  const { root } = await proyecto(t);
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, [fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url)), "work:quick", "--project", root,
    "--session-id", "sesion-quick", "--goal", "El saludo dice buenos días", "--file", "src/saludo.mjs", "--file", "src/despedida.mjs", "--test", "node --version", ...args],
  { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  assert.deepEqual(cli("--dry-run").unit.write_set, ["src/despedida.mjs", "src/saludo.mjs"]);
  assert.deepEqual(await listWorkItems(root), []);
  const { unit, delegation } = cli("--compact");
  assert.deepEqual(unit.write_set, ["src/despedida.mjs", "src/saludo.mjs"]);
  assert.ok(delegation.launch, "trae la llamada que la lanza");
  assert.equal((await getWorkItem(root, unit.id)).item.id, unit.id);
});
