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

test("DC1: el proyecto dice cómo se comprueba y cómo se vuelve atrás, y todo entra en lo que se autoriza", async (t) => {
  const { root, block } = await aprobado(t, "comprobado", { command: "publica" });
  const autoriza = async () => answerHumanGate({ project: root, initiative: PROJECT_GATE, questionId: (await pregunta(root)).id, choice: AUTHORIZE });
  await autoriza();
  for (const change of [{ verify: "responde" }, { rollback: "vuelve" }, { files: ["./.env.prod"] }]) {
    assert.equal((await configureDeploy({ project: root, ...change })).authorization.status, "pending", JSON.stringify(change));
    await autoriza();
  }
  const { command, verify, rollback, files, authorization } = await configureDeploy({ project: root });
  assert.deepEqual({ command, verify, rollback, files, status: authorization.status }, { command: "publica", verify: "responde", rollback: "vuelve", files: [".env.prod"], status: "authorized" });
  for (const path of ["../fuera", "/etc/passwd", "C:\\x", "a/../../b", "a//b"]) await assert.rejects(configureDeploy({ project: root, files: [path] }), /DEPLOY-CONFIG-INVALID/, path);
  await entregar(root);
  await auditar(root);

  // Lo que contesta cada comando, por turno; el último se repite.
  const intento = async (answers) => {
    const ran = [];
    const runCommand = async (text) => { ran.push(text); const codes = answers[text]; const code = codes.length > 1 ? codes.shift() : codes[0]; return ejecuta(code, `${text} dijo ${code}`)(); };
    return { ran, ...await runDeploy({ project: root, runCommand, answerMs: 40, everyMs: 5 }) };
  };
  const broken = await intento({ publica: [0], responde: [1], vuelve: [0] });
  assert.deepEqual([broken.status, broken.rolled_back, broken.restored, broken.reason], ["FAILED", true, false, "responde dijo 1"]);
  assert.deepEqual([...new Set(broken.ran)], ["publica", "responde", "vuelve"]);
  assert.match((await nextAction({ project: root })).blockers.find((entry) => entry.code === "DEPLOY-FAILED").detail, /responde dijo 1/);
  assert.deepEqual((await readDeployState(root)).pending.map((entry) => entry.block), [block]);
  const failed = await intento({ publica: [1], responde: [0], vuelve: [0] });
  assert.deepEqual([failed.ran, failed.restored], [["publica", "vuelve", "responde"], true], "lo que no se publicó no se comprueba, y lo anterior sí");
  assert.deepEqual([(await intento({ publica: [1], responde: [0], vuelve: [1] })).rolled_back], [false]);

  // De uno en uno, y un servicio que tarda en arrancar tiene su plazo.
  let sigue;
  const lento = runDeploy({ project: root, answerMs: 2000, everyMs: 5, runCommand: (() => { let asked = 0; return async (text) => { if (text === "publica") await new Promise((done) => { sigue = done; }); return ejecuta(text === "responde" && (asked += 1) < 3 ? 1 : 0)(); }; })() });
  while (!sigue) await new Promise((done) => { setTimeout(done, 5); });
  await assert.rejects(runDeploy({ project: root, runCommand: ejecuta(0) }), /DEPLOY-RUNNING/);
  sigue();
  assert.equal((await lento).status, "DEPLOYED");
  assert.equal((await configureDeploy({ project: root, verify: "", rollback: "", files: [""] })).authorization.status, "authorized", "sin lo añadido vuelve a ser el comando ya autorizado");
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
