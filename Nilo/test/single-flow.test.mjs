import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { sessionHook } from "#agents/agents";
import { setSessionPurpose } from "#agents/session-purpose";
import { runCli } from "#cli/cli";
import { getWorkItem } from "#work/work-items";
import { blockOf } from "#work/blocks";
import { readBlockRecord } from "#work/block-record";
import { configureDeploy, runDeploy } from "#execution/deploy";
import { AUTHORIZE, PROJECT_GATE, answerHumanGate, readHumanGate } from "#work/human-gate";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";
import { CODE_UNIT, ejecutar, gitIn, parsear } from "./support/code-cycle.mjs";
import { asExistingInstallation } from "./support/planning.mjs";

/**
 * Un solo flujo (15.0.0). Flash nació porque el flujo normal tardaba: un planner
 * delegado incluso para una unit, bloques de al menos dos y credenciales a mano.
 * Sin esos saltos, un pedido de una sola unit va del orchestrator al developer,
 * al auditor y al commit, con el juez antes de cerrar y sin planner.
 */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-single-flow-${process.pid}`);

const SESSION = "S-FLUJO";
const INITIATIVE = "pedido-suelto";

async function proyecto(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-single-flow-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "proyecto");
  await mkdir(join(created, "src"), { recursive: true });
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Flujo único" }));
  await asExistingInstallation(created);
  await writeFile(join(created, "src", "base.mjs"), "export const base = 1;\n", "utf8");
  const configPath = join(created, ".Nilo", "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.quality.validations = ["unit", "integration", "build"].map((category) => ({ id: category, category, scope: "src", command: "node --version" }));
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  const root = await resolveProject(created);
  gitIn(root, ["init"]); gitIn(root, ["config", "user.email", "h@e.invalid"]); gitIn(root, ["config", "user.name", "H"]);
  gitIn(root, ["add", "."]); gitIn(root, ["commit", "-m", "baseline"]);
  // La sesión del orchestrator la abre el hook de SessionStart.
  await sessionHook({ project: root, host: "claude", input: { hook_event_name: "SessionStart", session_id: SESSION } });
  // Viene a trabajar la cola (SES1, 1.4.0).
  await setSessionPurpose({ project: root, sessionId: SESSION, purpose: "work", env: {} });
  return root;
}

/** El pedido del propietario como lo escribe el orchestrator: una unit sola en un bloque nuevo. */
function pedido() {
  const { id: _id, ...codeUnit } = CODE_UNIT;
  return { goal: "Añadir el helper que normaliza las rutas", kind: "code", risk: "medium", code_unit: codeUnit,
    execution_profile: { deterministic: true, ambiguity: "low", architecture_dependency: false, justification: "Un helper acotado con aceptación por comando" },
    placement: { initiative: INITIATIVE, stream: { id: "rutas", title: "Normalizar las rutas" }, initiative_purpose: "Normalizar las rutas del proyecto", initiative_release: "El helper de rutas publicado",
      phase: { title: "Helper de rutas", kind: "desarrollo", deliverable: "El helper de rutas",
      exit_criteria: "Su unit está en DONE" }, block: { title: "Normalizar rutas", scope: ["src/**"] } } };
}

/** La CLI desde la raíz del proyecto, como la corre la sesión: los ficheros de entrada son relativos al cwd (E1, 20.1.0). */
async function cli(args) {
  const original = console.log;
  const cwd = process.cwd();
  let output = "";
  console.log = (value) => { output += value; };
  if (args.includes("--project")) process.chdir(args[args.indexOf("--project") + 1]);
  try { await runCli(args); } finally { console.log = original; process.chdir(cwd); }
  return JSON.parse(output);
}

test("un pedido de una unit va del orchestrator al developer, a su aceptación, al commit y a DONE, sin planner ni auditor", async (t) => {
  const root = await proyecto(t);
  await writeFile(join(root, "pedido.json"), JSON.stringify(pedido()), "utf8");

  // Sin units abiertas, el paso es del orchestrator con su sesión; desde 20.0.0 no hay vía del planner, ni para un árbol.
  const first = (await nextAction({ project: root, sessionId: SESSION })).next;
  assert.equal(first.command, `nilo work:add --from PATH --session-id ${SESSION}`);
  assert.equal(first.prerequisites, undefined);
  assert.ok(!(first.alternatives ?? []).some((command) => /planner|claim:planning/.test(command)), "ninguna alternativa delega al planner");
  const unit = await cli([...first.command.replace("PATH", "pedido.json").split(" ").slice(1), "--project", root]);
  assert.deepEqual(unit.created_by, { agent_id: "orchestrator", session_id: SESSION, planning_context: INITIATIVE });

  const ejecutados = [];
  for (let paso = 0; paso < 20 && (await getWorkItem(root, unit.id)).item.status !== "DONE"; paso += 1) {
    const { next } = await nextAction({ project: root, sessionId: SESSION });
    ejecutados.push(next.command);
    await ejecutar(root, next.command);
  }
  assert.equal((await getWorkItem(root, unit.id)).item.status, "DONE", ejecutados.join("\n"));
  const roles = ejecutados.filter((command) => parsear(command).name === "delegation:add").map((command) => parsear(command).flags.role);
  assert.deepEqual(roles, ["developer"], "un developer; ni planner ni auditor (A1, 20.0.0: el riesgo no lo pide)");
  assert.equal(ejecutados.filter((command) => parsear(command).name === "code:block:accept").length, 1, "la aceptación juzga la entrega una vez");
  assert.match(gitIn(root, ["log", "--format=%B", "-1"]), new RegExp(`^feat: Añadir el helper[^]*Unit ${unit.id.replace("/", "\\/")} del bloque`),
    "el PASS deja el commit de la unit");
});

test("con despliegue autorizado, el pedido termina desplegado: commit, despliegue y registro en el bloque, sin planner", async (t) => {
  const root = await proyecto(t);
  await configureDeploy({ project: root, command: "node -e \"process.exit(0)\"" });
  const [question] = (await readHumanGate(root, PROJECT_GATE)).questions;
  await answerHumanGate({ project: root, initiative: PROJECT_GATE, questionId: question.id, choice: AUTHORIZE });
  await writeFile(join(root, "pedido.json"), JSON.stringify(pedido()), "utf8");
  const unit = await cli(["work:add", "--from", "pedido.json", "--session-id", SESSION, "--project", root]);
  const block = (await blockOf(root, unit.id)).ref;

  const ejecutados = [];
  for (let paso = 0; paso < 20; paso += 1) {
    const { next } = await nextAction({ project: root, sessionId: SESSION });
    if ((await getWorkItem(root, unit.id)).item.status === "DONE" && next?.command !== "nilo deploy") break;
    ejecutados.push(next.command);
    if (next.command === "nilo deploy") assert.equal((await runDeploy({ project: root })).status, "DEPLOYED");
    else await ejecutar(root, next.command);
  }
  const names = ejecutados.map((command) => parsear(command).name);
  assert.deepEqual(names.slice(-2), ["code:block:accept", "deploy"], "el despliegue sigue al PASS, nunca va antes");
  assert.ok(!ejecutados.some((command) => command.includes("--role planner")));
  const record = (await readBlockRecord(root, block)).entries;
  assert.deepEqual(record.map((entry) => entry.kind), ["audit", "deploy"]);
  assert.equal(record[1].passed, true);
  assert.equal(record[1].head, gitIn(root, ["rev-parse", "HEAD"]), "despliega lo commiteado");
});
