import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { harnessPaths } from "#core/paths";
import { configureDeploy, deployOutcome, readDeployState, runDeploy } from "#execution/deploy";
import { cleanLeftovers, configureLive, verifyLive } from "#execution/live-verification";
import { configurePersona } from "#execution/test-persona";
import { validateProject } from "#validation/validate";
import { projectActivity } from "#view/activity";
import { AUTHORIZE, PROJECT_GATE, answerHumanGate, readHumanGate } from "#work/human-gate";
import { readBlockRecord } from "#work/block-record";
import { blockOf } from "#work/blocks";
import { checkedNextAction as nextAction } from "./support/next-contract.mjs";
import { UNIT, auditar, entregar, proyecto } from "./support/code-cycle.mjs";

/** PP2 (1.8.0): lo publicado se prueba como un usuario; el resultado queda en cada bloque y la sesión no sale. */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-live-${process.pid}`);
const TOKEN = "token-de-prueba-muy-secreto-0123456789";
const URL_REAL = "https://tienda.example.com";

const authorizeAll = async (root) => { for (const question of (await readHumanGate(root, PROJECT_GATE)).questions.filter((entry) => !entry.answer && entry.kind === "authorization")) await answerHumanGate({ project: root, initiative: PROJECT_GATE, questionId: question.id, choice: AUTHORIZE }); };
const lives = async (root, block) => (await readBlockRecord(root, block)).entries.filter((entry) => entry.kind === "live");

/** Un proyecto publicado cuyo recorrido corre `walk`. */
async function published(t, name, walk, { persona = true } = {}) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-live-"));
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 5 }));
  const root = await proyecto(parent, name);
  await writeFile(join(parent, "sesion.cjs"), `console.log(${JSON.stringify(TOKEN)})`);
  const script = join(parent, "recorrido.cjs");
  const write = (body) => writeFile(script, `const { readFileSync, writeFileSync, mkdirSync } = require("node:fs"); const { join } = require("node:path"); const dir = process.env.NILO_LIVE_EVIDENCE; const session = process.env.NILO_PERSONA_SESSION && readFileSync(process.env.NILO_PERSONA_SESSION, "utf8");\n${body}`);
  await write(walk);
  await configureDeploy({ project: root, command: 'node -e "0"' });
  if (persona) await configurePersona({ project: root, label: "Titular de prueba", scope: "ver facturas de prueba", command: `node "${join(parent, "sesion.cjs")}"` });
  await configureLive({ project: root, command: `node "${script}"`, url: URL_REAL });
  await entregar(root);
  await auditar(root);
  const deploy = () => runDeploy({ project: root, runCommand: async () => ({ exit_code: 0, output: "" }) });
  return { root, write, deploy, block: (await blockOf(root, UNIT)).ref };
}

test("tras publicar, next pide el recorrido; corre con la sesión sin enseñarla y su PASS queda en el bloque", async (t) => {
  const { root, deploy, block } = await published(t, "recorrido", `
    console.log("entro en", process.env.NILO_LIVE_URL, "con", session);
    console.error("Authorization: Bearer " + session);
    writeFileSync(join(dir, "informe.json"), JSON.stringify({ pasos: ["subir"], cookie: session }));
    writeFileSync(join(dir, "pantalla.png"), Buffer.from([0x89, 0x50, 0, 0, 1, 2]));
    writeFileSync(join(dir, "con-sesion.png"), Buffer.concat([Buffer.from([0x89, 0x50, 0, 0]), Buffer.from(session)]));
    mkdirSync(join(dir, "trazas")); writeFileSync(join(dir, "trazas", "trace.zip"), Buffer.from([0x50, 0x4b, 3, 4, 9]));`);
  await answerHumanGate({ project: root, initiative: PROJECT_GATE, questionId: (await readHumanGate(root, PROJECT_GATE)).questions[0].id, choice: AUTHORIZE });
  await deploy();
  const waiting = await nextAction({ project: root });
  assert.ok(waiting.blockers.some((entry) => entry.code === "LIVE-AUTHORIZATION-PENDING"));
  await assert.rejects(verifyLive({ project: root }), /HUMAN-GATE-AUTHORIZATION-PENDING/);
  assert.deepEqual(await lives(root, block), [], "sin permiso no corre nada");
  await authorizeAll(root);
  const { next } = await nextAction({ project: root });
  assert.equal(next.command, "nilo verify:live");
  assert.match(JSON.stringify(next), /nilo guide live|"live"/);
  assert.equal(deployOutcome(await readDeployState(root)), "UNVERIFIED");

  const report = await verifyLive({ project: root });
  assert.equal(report.status, "PASS", report.output);
  assert.deepEqual(report.blocks, [block]);
  assert.match(report.output, /entro en https:\/\/tienda\.example\.com con \[SESIÓN\]/);
  assert.deepEqual([...report.files].sort(), ["informe.json", "pantalla.png", "salida.txt"]);
  assert.deepEqual(report.removed.map((entry) => entry.file).sort(), ["con-sesion.png", "trazas/trace.zip"]);
  assert.match(await readFile(join(root, report.evidence, "informe.json"), "utf8"), /"cookie":"\[SESIÓN\]"/);
  const [entry] = await lives(root, block);
  assert.equal(entry.passed, true);
  // Ni en la respuesta, ni en el registro, ni en ningún fichero que quede.
  const everywhere = async (folder) => (await Promise.all((await readdir(folder, { withFileTypes: true })).map((item) => (item.isDirectory() ? everywhere(join(folder, item.name)) : readFile(join(folder, item.name)))))).flat();
  for (const bytes of await everywhere(join(root, ".Nilo"))) assert.ok(!bytes.includes(TOKEN));
  assert.ok(!JSON.stringify(report).includes(TOKEN));

  assert.notEqual((await nextAction({ project: root })).next?.command, "nilo verify:live");
  assert.equal(deployOutcome(await readDeployState(root)), "DEPLOYED");
  assert.deepEqual((await validateProject(root)).errors.filter((line) => /config/.test(line)), []);
  assert.ok((await projectActivity(root)).some((event) => event.kind === "live" && /Funciona de verdad/.test(JSON.stringify(event))));
});

test("un fallo se ve, no se repite solo ni cierra nada, y publicar otra vez vuelve a pedirlo", async (t) => {
  const { root, write, deploy, block } = await published(t, "falla", 'console.log("422 al enviar la factura"); process.exit(1);', { persona: false });
  await authorizeAll(root);
  await deploy();
  assert.equal((await verifyLive({ project: root })).status, "FAIL");
  const payload = await nextAction({ project: root });
  assert.notEqual(payload.next?.command, "nilo verify:live");
  const blocker = payload.blockers.find((entry) => entry.code === "LIVE-FAILED");
  assert.match(blocker.detail, /422 al enviar/);
  assert.equal(blocker.cause.code, "live-failed");
  assert.equal(deployOutcome(await readDeployState(root)), "LIVE_FAILED");

  // Lo arreglado se publica: vuelve a esperar su recorrido.
  const state = join(harnessPaths(root).runtime, "deploy.json");
  await writeFile(state, JSON.stringify({ ...await readDeployState(root), pending: [{ block, commits: ["abc"], since: new Date().toISOString() }] }));
  await deploy();
  assert.equal((await nextAction({ project: root })).next.command, "nilo verify:live");
  await write('console.log("bien")');
  assert.equal((await verifyLive({ project: root })).status, "PASS");
  assert.deepEqual((await lives(root, block)).map((entry) => entry.passed), [false, true]);
  // Sin nada esperando se puede repetir a mano, sobre lo último publicado.
  assert.deepEqual((await verifyLive({ project: root })).blocks, [block]);
});

test("sin sesión no hay recorrido y se anota; se guardan sólo los últimos y la configuración mala se rechaza", async (t) => {
  const { root, deploy, block } = await published(t, "sin-sesion", 'writeFileSync("corrio", "")');
  await configurePersona({ project: root, command: 'node -e "process.exit(4)"' });
  await authorizeAll(root);
  await deploy();
  const report = await verifyLive({ project: root });
  assert.equal(report.status, "FAIL");
  assert.match(report.output, /PERSONA-SESSION-FAILED/);
  assert.ok(!existsSync(join(root, "corrio")));
  assert.equal((await lives(root, block)).length, 1);
  for (let count = 0; count < 6; count += 1) await verifyLive({ project: root });
  assert.equal((await readdir(join(harnessPaths(root).runtime, "live"))).length, 5);
  for (const change of [{ url: "ftp://x" }, { url: "https://ana:clave@x.com" }, { command: " " }, { command: "probar --token=abcdef123456" }]) await assert.rejects(configureLive({ project: root, ...change }), /LIVE-(CONFIG-INVALID|SECRET-WRITTEN)/, JSON.stringify(change));
});

/** PP3 (1.8.0): lo que la prueba crea en el sistema real se quita, también si falló, y lo que queda se dice. */
test("la limpieza recibe lo creado, corre aunque la prueba falle, y lo que no se quitó se ve hasta quitarlo", async (t) => {
  const { root, write, deploy } = await published(t, "limpieza", 'writeFileSync(process.env.NILO_LIVE_CREATED, JSON.stringify([{ factura: 7 }])); console.log("422"); process.exit(1);');
  const system = join(root, "..", "sistema.json");
  const cleaner = join(root, "..", "limpia.cjs");
  const cleanup = `node "${cleaner}"`;
  const cleans = (extra = "") => writeFile(cleaner, `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(system)}, JSON.stringify({ quitado: fs.readFileSync(process.env.NILO_LIVE_CREATED, "utf8"), sesion: fs.readFileSync(process.env.NILO_PERSONA_SESSION, "utf8").length }));${extra}`);
  await authorizeAll(root);
  await deploy();

  // Sin decir cómo se quita, lo creado queda a la vista.
  assert.match((await verifyLive({ project: root })).left.reason, /no dice cómo quitarlo/);
  const leftover = async () => (await nextAction({ project: root })).blockers.find((entry) => entry.code === "LIVE-LEFTOVERS");
  assert.equal((await leftover()).command, "nilo verify:config --cleanup TEXT");
  await assert.rejects(cleanLeftovers({ project: root }), /LIVE-CLEANUP-MISSING/);

  assert.equal((await configureLive({ project: root, cleanup })).authorization.status, "pending", "la limpieza entra en lo que se autoriza");
  await assert.rejects(cleanLeftovers({ project: root }), /HUMAN-GATE-AUTHORIZATION-PENDING/);
  await authorizeAll(root);
  await cleans(` console.error("no pude ${TOKEN}"); process.exit(1);`);
  const failed = await cleanLeftovers({ project: root });
  assert.equal(failed.status, "LEFTOVERS");
  assert.match(failed.left[0].reason, /código 1.*\[SESIÓN\]/s);
  assert.equal((await leftover()).command, "nilo verify:clean");
  assert.equal((await leftover()).cause.code, "live-leftovers");
  await cleans();
  assert.deepEqual(await cleanLeftovers({ project: root }), { status: "CLEAN", cleaned: 1, left: [] });
  assert.deepEqual(JSON.parse(await readFile(system, "utf8")), { quitado: '[{"factura":7}]', sesion: TOKEN.length });
  assert.equal(await leftover(), undefined);

  // Desde ahora se limpia solo tras la prueba, y también si se cortó sin apuntar nada.
  const failedWalk = await verifyLive({ project: root });
  assert.equal(failedWalk.status, "FAIL");
  assert.equal(failedWalk.left, undefined);
  assert.equal(await leftover(), undefined);
  await write("process.exit(9)");
  await verifyLive({ project: root });
  assert.equal(JSON.parse(await readFile(system, "utf8")).quitado, "[]");
  assert.deepEqual((await readDeployState(root)).leftovers, []);
  // Si Nilo muere a medias, lo apuntado antes de empezar lo dice.
  await writeFile(join(harnessPaths(root).runtime, "deploy.json"), JSON.stringify({ ...await readDeployState(root), leftovers: [{ at: "x", created: ".Nilo/runtime/live/x/creado.json", running: 999999999 }] }));
  assert.match((await leftover()).detail, /se cortó antes de limpiar/);
  assert.deepEqual((await validateProject(root)).errors.filter((line) => /config/.test(line)), []);
});
