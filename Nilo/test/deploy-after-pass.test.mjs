import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { harnessPaths } from "#core/paths";
import { configureDeploy, readDeployState, runDeploy } from "#execution/deploy";
import { AUTHORIZE, DENY, PROJECT_GATE, answerHumanGate, listHumanGates, readHumanGate } from "#work/human-gate";
import { blockOf } from "#work/blocks";
import { readBlockRecord } from "#work/block-record";
import { getWorkItem } from "#work/work-items";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";
import { UNIT, auditar, entregar, proyecto } from "./support/code-cycle.mjs";

/**
 * Despliegue tras el PASS (F3, 15.0.0): el juez va antes que producción. El PASS
 * de un bloque commitea y deja lo suyo pendiente de desplegar; el propietario
 * autoriza el comando una vez, en el gate del proyecto; `next` propone
 * `nilo deploy` y un fallo no cierra nada.
 */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-deploy-${process.pid}`);

const ejecuta = (exitCode, output = "") => async () => ({ exit_code: exitCode, output, started_at: new Date().toISOString(), finished_at: new Date().toISOString() });

async function aprobado(t, name, { command = "node -e \"process.exit(0)\"" } = {}) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-deploy-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, name);
  const configured = await configureDeploy({ project: root, command });
  return { root, configured, block: (await blockOf(root, UNIT)).ref };
}

const pregunta = async (root) => (await readHumanGate(root, PROJECT_GATE)).questions.at(-1);
const despliegues = async (root, block) => (await readBlockRecord(root, block)).entries.filter((entry) => entry.kind === "deploy");

test("sin autorización no despliega: el PASS deja el bloque pendiente y la pregunta espera en el gate del proyecto", async (t) => {
  const { root, configured, block } = await aprobado(t, "sin-autorizar");
  assert.equal(configured.authorization.status, "pending");
  assert.equal((await pregunta(root)).kind, "authorization");
  const gates = await listHumanGates({ project: root });
  assert.ok(gates.initiatives.some((entry) => entry.initiative_id === PROJECT_GATE && entry.answer.includes("--initiative @proyecto")));

  await entregar(root);
  const run = await auditar(root);
  assert.equal(run.state, "COMPLETED");
  assert.equal((await getWorkItem(root, UNIT)).item.status, "DONE", "la unit cierra con su commit");
  assert.deepEqual((await readDeployState(root)).pending.map((entry) => entry.block), [block]);
  assert.equal((await readBlockRecord(root, block)).entries.at(-1).deploy, "pending");

  const payload = await nextAction({ project: root });
  assert.notEqual(payload.next?.command, "nilo deploy", "sin autorización next no propone desplegar");
  assert.ok(payload.blockers.some((entry) => entry.code === "DEPLOY-AUTHORIZATION-PENDING"));
  await assert.rejects(runDeploy({ project: root, runCommand: ejecuta(0) }), /HUMAN-GATE-AUTHORIZATION-PENDING/);
  assert.deepEqual(await despliegues(root, block), [], "no ejecutó nada");
});

test("autorizado una vez, next propone desplegar; un fallo no cierra lo pendiente y el siguiente intento lo despliega", async (t) => {
  const { root, block } = await aprobado(t, "autorizado");
  await answerHumanGate({ project: root, initiative: PROJECT_GATE, questionId: (await pregunta(root)).id, choice: AUTHORIZE });
  await entregar(root);
  await auditar(root);

  const step = (await nextAction({ project: root })).next;
  assert.equal(step.command, "nilo deploy");
  assert.equal(step.guide, "deploy");

  const failed = await runDeploy({ project: root, runCommand: ejecuta(1, "el servidor no respondió") });
  assert.equal(failed.status, "FAILED");
  assert.deepEqual((await readDeployState(root)).pending.map((entry) => entry.block), [block], "un fallo no cierra");
  const afterFailure = await nextAction({ project: root });
  assert.ok(afterFailure.blockers.some((entry) => entry.code === "DEPLOY-FAILED" && entry.detail.includes("el servidor no respondió")));
  assert.notEqual(afterFailure.next?.command, "nilo deploy", "un despliegue fallido no se repite solo");

  const deployed = await runDeploy({ project: root, runCommand: ejecuta(0, "publicado") });
  assert.equal(deployed.status, "DEPLOYED");
  assert.deepEqual((await readDeployState(root)).pending, []);
  assert.deepEqual((await despliegues(root, block)).map((entry) => entry.passed), [false, true], "cada intento queda en el registro del bloque");
  assert.ok((await despliegues(root, block))[1].commits.length, "el registro nombra lo commiteado que desplegó");
  // La autorización se guarda para ese comando: no se vuelve a preguntar.
  const config = JSON.parse(await readFile(harnessPaths(root).config, "utf8"));
  assert.equal(config.deploy.authorized_by.question_id, (await pregunta(root)).id);
  assert.equal((await nextAction({ project: root })).blockers.some((entry) => entry.code.startsWith("DEPLOY-")), false);
  // Un comando distinto no hereda la autorización.
  assert.equal((await configureDeploy({ project: root, command: "node -e \"process.exit(2)\"" })).authorization.status, "pending");
});

test("si el propietario no lo autoriza, el PASS no deja nada pendiente y deploy no ejecuta", async (t) => {
  const { root, block } = await aprobado(t, "negado");
  await answerHumanGate({ project: root, initiative: PROJECT_GATE, questionId: (await pregunta(root)).id, choice: DENY });
  await entregar(root);
  await auditar(root);
  assert.equal((await readBlockRecord(root, block)).entries.at(-1).deploy, "denied");
  assert.deepEqual((await readDeployState(root)).pending, []);
  await assert.rejects(runDeploy({ project: root, runCommand: ejecuta(0) }), /DEPLOY-NOTHING-PENDING/);
});

test("sin comando de despliegue el PASS sólo commitea", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-deploy-none-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "sin-comando");
  const block = (await blockOf(root, UNIT)).ref;
  await entregar(root);
  await auditar(root);
  assert.equal((await readBlockRecord(root, block)).entries.at(-1).deploy, undefined);
  assert.deepEqual((await readDeployState(root)).pending, []);
  await assert.rejects(runDeploy({ project: root }), /DEPLOY-NOT-CONFIGURED/);
});
