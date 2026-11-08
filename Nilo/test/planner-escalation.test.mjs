import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { harnessPaths, resolveProject } from "#core/paths";
import { ASSIGNABLE_ROLE_IDS, ROLE_IDS, ownerDecisionBlock } from "#agents/roles";
import { roleMatrixDoctor } from "#agents/agents";
import { declareQuestions, readHumanGate } from "#work/human-gate";
import { claimWorkItem } from "#work/claims";
import { recordHistory } from "#work/history";
import { getWorkItem } from "#work/work-items";
import { escalateCodeRun, readCodeRun, startCodeRun } from "#execution/code-run";
import { nextAction } from "#work/next";
import { addAuthorizedWorkItem, addCodeUnit, decideAsOrchestrator, declareHumanGateAsPlanner, planningSession, withClosedSibling } from "./support/planning.mjs";

// P2 (9.0.0): el Human-Gate es de la planificación. Sólo quien planifica escribe
// preguntas (y Nilo por sus propias vías); un rol que trabaja una unit escala
// por la vía de su resultado, y quien planifica decide con motivo o pregunta
// reteniendo sólo lo afectado. Desde 20.0.0 (P1) planifica la sesión del
// orchestrator: el planner ya no existe como autor.

process.env.NILO_HOME = join(tmpdir(), `nilo-home-planner-escalation-${process.pid}`);
const CLI = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
const INITIATIVE = "fixture";

async function fixture(name) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-planner-escalation-"));
  const created = join(parent, name);
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Escalation" }));
  const git = (args) => execFileSync("git", args, { cwd: created, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(["init"]); git(["config", "user.email", "e@e.invalid"]); git(["config", "user.name", "E"]);
  git(["add", "."]); git(["commit", "-m", "baseline"]);
  return { root: await resolveProject(created), cleanup: () => rm(parent, { recursive: true, force: true }) };
}

const pregunta = (affects) => ({
  header: "Pagos", question: "¿Qué proveedor de pagos usa el checkout?",
  options: [{ label: "Stripe", description: "Tarjetas y SEPA con su SDK" }, { label: "PayPal", description: "Cuenta PayPal y tarjetas" }],
  recommended: "Stripe", affects,
});

test("ningún rol que trabaja una unit escribe en el Human-Gate: cada uno recibe su vía de escalación", async (t) => {
  const data = await fixture("roles"); t.after(data.cleanup);
  await addAuthorizedWorkItem({ project: data.root, id: "UNIT-A", goal: "Trabajo de la unit A en la initiative", risk: "medium",
    readSet: ["src/a/**"], writeSet: ["src/a/**"], acceptance: ["ok"], tests: ["node --version"] });
  for (const role of ASSIGNABLE_ROLE_IDS.filter((entry) => entry !== "planner")) {
    const claim = await claimWorkItem({ project: data.root, id: "UNIT-A", owner: `${role}-1`, role, ttlSeconds: 300 }).catch(() => null);
    const claimId = claim?.claim_id ?? "sin-claim";
    await assert.rejects(declareQuestions({ project: data.root, id: "UNIT-A", claimId, owner: `${role}-1`, questions: [pregunta(["UNIT-A"])] }),
      (error) => /HUMAN-GATE-SESSION-ONLY/.test(error.message) && /sesión del orchestrator/.test(error.message)
        && /history:record .*--outcome BLOCKED|code:run:escalate|failure_class|--outcome FAILED/.test(error.message), role);
    if (claim) await import("#work/claims").then(({ releaseClaim }) => releaseClaim({ project: data.root, id: "UNIT-A", claimId, owner: `${role}-1` }));
  }
  assert.deepEqual((await readHumanGate(data.root, INITIATIVE)).questions, [], "no se escribió nada");
  // La CLI dice lo mismo, sin escribir.
  const file = join(data.root, "preguntas.json");
  await writeFile(file, JSON.stringify({ questions: [pregunta(["UNIT-A"])] }));
  const run = spawnSync(process.execPath, [CLI, "human-gate:add", "--initiative", INITIATIVE, "--from", "preguntas.json", "--id", "UNIT-A",
    "--claim-id", "x", "--owner", "dev-1", "--project", data.root], { encoding: "utf8", cwd: data.root });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /HUMAN-GATE-SESSION-ONLY/);
});

test("una pregunta de la sesión retiene sólo las units que afecta", async (t) => {
  const data = await fixture("retiene"); t.after(data.cleanup);
  for (const [id, path] of [["UNIT-PAGOS", "docs/pagos/**"], ["UNIT-UI", "docs/ui/**"]]) {
    await addAuthorizedWorkItem({ project: data.root, id, goal: `Trabajo de ${id} en la initiative`, risk: "medium", kind: "general",
      assignedRole: "ui-ux", readSet: [path], writeSet: [path], acceptance: ["ok"], tests: ["node --version"],
      initiativeId: INITIATIVE, phaseTitle: "Diseño", phaseKind: "diseno", phaseDeliverable: "El diseño", phaseExitCriteria: "Units en DONE",
      blockTitle: "Bloque", blockScope: ["docs/**"], ...(id === "UNIT-UI" ? { phase: "P-000", block: "B-000", phaseTitle: undefined,
        phaseKind: undefined, phaseDeliverable: undefined, phaseExitCriteria: undefined, blockTitle: undefined, blockScope: undefined } : {}) });
  }
  await declareHumanGateAsPlanner({ project: data.root, initiative: INITIATIVE, questions: [pregunta(["UNIT-PAGOS"])] });
  const [question] = (await readHumanGate(data.root, INITIATIVE)).questions;
  assert.deepEqual([question.source, question.affects], ["orchestrator", ["UNIT-PAGOS"]]);
  const step = await nextAction({ project: data.root, sessionId: await planningSession(data.root) });
  assert.doesNotMatch(JSON.stringify(step.next), /UNIT-PAGOS/, "la retenida no se trabaja");
  assert.match(JSON.stringify(step.next), /UNIT-UI/, "la otra sigue");
});

test("una unit general BLOCKED la decide la sesión con motivo, y con la decisión vuelve a su rol", async (t) => {
  const data = await fixture("bloqueada"); t.after(data.cleanup);
  await addAuthorizedWorkItem({ project: data.root, id: "UNIT-D", goal: "Diseñar el flujo de pago del checkout", risk: "medium", kind: "general",
    assignedRole: "ui-ux", readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["ok"], tests: ["node --version"],
    initiativeId: INITIATIVE, phaseTitle: "Diseño", phaseKind: "diseno", phaseDeliverable: "El diseño", phaseExitCriteria: "Units en DONE",
    blockTitle: "Bloque", blockScope: ["docs/**"] });
  await withClosedSibling(data.root, "UNIT-D");
  await claimWorkItem({ project: data.root, id: "UNIT-D", owner: "pd-1", role: "ui-ux", ttlSeconds: 300 });
  await recordHistory({ project: data.root, id: "UNIT-D", role: "ui-ux", outcome: "BLOCKED", runId: "pd-1-r1", agentId: "pd-1",
    reason: "El requisito no dice si el pago admite cuotas", evidence: [] });
  assert.equal((await getWorkItem(data.root, "UNIT-D")).item.status, "BLOCKED");
  let step = (await nextAction({ project: data.root, sessionId: await planningSession(data.root) })).next;
  assert.match(step.command, /^nilo decision:record --id UNIT-D --session-id \S+ --decision TEXT$/);
  assert.match(step.why, /human-gate:add/);
  await decideAsOrchestrator(data.root, "UNIT-D", "Sin cuotas en esta versión: el contrato no las pide");
  step = (await nextAction({ project: data.root, sessionId: await planningSession(data.root) })).next;
  assert.match(step.command, /^nilo (claim --id UNIT-D .*--role ui-ux|delegation:add .*--id UNIT-D --role ui-ux)/);
});

test("el developer de un ciclo de código escala: el run termina con su motivo y la sesión decide", async (t) => {
  const data = await fixture("codigo"); t.after(data.cleanup);
  const unit = await addCodeUnit({ project: data.root, id: "UNIT-C", command: "node --version" });
  await withClosedSibling(data.root, unit.id ?? "UNIT-C");
  await startCodeRun({ project: data.root, workItemId: "UNIT-C" });
  const claim = await claimWorkItem({ project: data.root, id: "UNIT-C", owner: "dev-1", role: "developer", ttlSeconds: 300 });
  const delegations = join(harnessPaths(data.root).runtime, "agents", "delegations");
  await mkdir(delegations, { recursive: true });
  await writeFile(join(delegations, "dev.json"), JSON.stringify({ delegation_id: "dev", work_item_id: "UNIT-C", agent_id: "dev-1",
    to_role: "developer", status: "DISPATCHED" }));
  const identity = { project: data.root, id: "UNIT-C", agentId: "dev-1", claimId: claim.claim_id, delegationId: "dev" };
  await assert.rejects(escalateCodeRun({ ...identity, reason: "corto" }), /CODE-RUN-ESCALATE-REASON-REQUIRED/);
  await assert.rejects(escalateCodeRun({ ...identity, agentId: "otro", reason: "El requisito admite dos lecturas del redondeo" }), /CODE-RUN-ACTOR/);
  const run = await escalateCodeRun({ ...identity, reason: "El requisito admite dos lecturas del redondeo" });
  assert.equal(run.state, "FAILED");
  assert.deepEqual([run.transitions.at(-1).event, run.transitions.at(-1).actor], ["escalate-planner", "dev-1"]);
  assert.equal((await readCodeRun(data.root, "UNIT-C")).state, "FAILED");
  const step = (await nextAction({ project: data.root, sessionId: await planningSession(data.root) })).next;
  assert.match(step.command, /^nilo decision:record --id UNIT-C --session-id \S+ --decision TEXT$/);
  assert.match(step.why, /dos lecturas del redondeo/, "la sesión recibe el motivo del developer");
  await assert.rejects(escalateCodeRun({ ...identity, reason: "Otra vez, con el run ya terminado" }), /CODE-RUN-STATE-INVALID/);
});

test("el bloque de decisiones del propietario es el de cada rol: sólo el orchestrator escribe preguntas", async (t) => {
  const data = await fixture("prompts"); t.after(data.cleanup);
  for (const role of ROLE_IDS) {
    const block = ownerDecisionBlock(role);
    const prompt = await readFile(join(data.root, ".Nilo", "prompts", `${role}.md`), "utf8");
    assert.ok(prompt.includes(block), `${role} lleva su bloque`);
    if (role === "planner") continue;
    if (role === "orchestrator") assert.match(block, /nilo human-gate:add/);
    else assert.doesNotMatch(block, /nilo human-gate:add/, `${role} no escribe preguntas`);
    if (role !== "orchestrator") assert.match(block, /sesión del orchestrator decide/, `${role} escala a la sesión`);
  }
  assert.match(ownerDecisionBlock("orchestrator"), /nilo human-gate:list/);
  assert.match(ownerDecisionBlock("orchestrator"), /nilo decision:record/);
  assert.equal((await roleMatrixDoctor(data.root)).ok, true);
});
