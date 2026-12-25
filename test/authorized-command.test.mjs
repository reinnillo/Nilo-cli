import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { harnessPaths, resolveProject } from "#core/paths";
import { sha256 } from "#core/json";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { AUTHORIZE, DENY, PROJECT_GATE, answerHumanGate, readHumanGate } from "#work/human-gate";
import { askCommandAuthorization, authorizationKey, carriedAuthorization, commandAuthorization } from "#execution/authorized-command";
import { configureDeploy, deployAuthorization } from "#execution/deploy";

/**
 * AC0 (1.5.0): la autorización de un comando por su huella tiene un solo dueño.
 * Cada llamador tiene su ámbito y su sitio en config; dos comandos se autorizan
 * por separado, y lo que el despliegue ya tenía autorizado sigue valiendo.
 */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-authorized-${process.pid}`);

async function project(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-authorized-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  await applyInstallPlan(await buildInstallPlan({ project: parent, name: "Autorizado" }));
  return resolveProject(parent);
}

const config = async (root) => JSON.parse(await readFile(harnessPaths(root).config, "utf8"));
const answer = (root, question, choice) => answerHumanGate({ project: root, initiative: PROJECT_GATE, questionId: question.id, choice });
const ask = (root, scope, command) => askCommandAuthorization(root, { scope, command, header: "Probar", question: `¿Autorizas que Nilo pruebe el sistema real de esta forma (${scope})?` });

test("dos comandos de ámbitos distintos se autorizan por separado, cada uno en su sitio de config", async (t) => {
  const root = await project(t);
  const login = { scope: "test-persona", command: "npm run e2e:login", configPath: ["verification", "login"] };
  const walk = { scope: "test-walk", command: "npm run e2e:walk", configPath: ["verification", "walk"] };
  assert.equal((await commandAuthorization(root, login)).status, "unasked");
  assert.equal((await commandAuthorization(root, { ...login, command: "  " })).status, "unconfigured");

  const first = await ask(root, login.scope, login.command);
  const second = await ask(root, walk.scope, walk.command);
  assert.notEqual(first.id, second.id);
  assert.equal((await ask(root, login.scope, login.command)).id, first.id, "una pregunta sin responder no se repite");
  assert.equal(first.key, authorizationKey("test-persona", "npm run e2e:login"));
  assert.equal((await commandAuthorization(root, login)).status, "pending");

  await answer(root, first, AUTHORIZE);
  await answer(root, second, DENY);
  const authorized = await commandAuthorization(root, login);
  assert.equal(authorized.status, "authorized");
  assert.equal((await commandAuthorization(root, walk)).status, "denied");
  const saved = await config(root);
  assert.equal(saved.verification.login.authorized_by.command_sha256, sha256("npm run e2e:login"));
  assert.equal(saved.verification.walk, undefined, "lo negado no se copia");
  assert.equal(carriedAuthorization(saved, login.configPath, " npm run e2e:login ").question_id, first.id);
  assert.equal(carriedAuthorization(saved, login.configPath, "npm run e2e:otro"), null);

  // El mismo comando en otro ámbito no hereda nada, y otro comando del mismo ámbito tampoco.
  assert.equal((await commandAuthorization(root, { ...walk, command: login.command })).status, "unasked");
  assert.equal((await commandAuthorization(root, { ...login, command: "npm run e2e:otro" })).status, "unasked");
});

test("la pregunta del despliegue conserva su clave: lo ya autorizado sigue autorizado", async (t) => {
  const root = await project(t);
  const command = "node -e \"process.exit(0)\"";
  await configureDeploy({ project: root, command });
  const question = (await readHumanGate(root, PROJECT_GATE)).questions.at(-1);
  assert.equal(question.key, `deploy:${sha256(command).slice(0, 16)}`, "la clave de antes de AC0");
  await answer(root, question, AUTHORIZE);
  assert.equal((await deployAuthorization(root)).status, "authorized");
  assert.equal((await config(root)).deploy.authorized_by.question_id, question.id);
  // Reescribir el mismo comando no pierde la autorización.
  assert.equal((await configureDeploy({ project: root, command: ` ${command} ` })).authorization.status, "authorized");
});

test("cambiar la orden antes de que contesten retira su pregunta, y volver a la de antes la pregunta otra vez", async (t) => {
  const root = await project(t);
  const change = (command) => configureDeploy({ project: root, command });
  const open = async () => (await readHumanGate(root, PROJECT_GATE)).questions.filter((entry) => !entry.answer);
  await change("npm run publicar");
  const [first] = await open();
  assert.equal((await change("npm run publicar -- --todo")).authorization.status, "pending");
  assert.deepEqual((await open()).map((entry) => entry.id), ["Q-002"], "sólo espera la de ahora");
  await assert.rejects(answer(root, first, AUTHORIZE), /HUMAN-GATE-ALREADY-ANSWERED/);
  assert.equal((await change("npm run publicar")).authorization.status, "pending", "nadie dijo que no a la primera");
  assert.deepEqual((await open()).map((entry) => entry.id), ["Q-003"]);
  // La de otro ámbito y la de una sola orden no se tocan.
  await ask(root, "test-walk", "npm run e2e:walk");
  await askCommandAuthorization(root, { scope: "delicate", command: "a", header: "Permiso", question: "¿Autorizas esta orden, una sola vez?", order: "a" });
  await askCommandAuthorization(root, { scope: "delicate", command: "b", header: "Permiso", question: "¿Autorizas esta orden, una sola vez?", order: "b" });
  assert.equal((await open()).length, 4);
});
