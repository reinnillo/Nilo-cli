import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { listBrowsers, issueCode, pairBrowser, pairedBrowser, pairedPort, revokeBrowsers } from "#autonomy/browsers";
import { ACTIONS } from "#view/actions";
import { browserName } from "#core/http";
import { projectView } from "#view/project-view";
import { startViewServer } from "#view/server";
import { answerHumanGate, readHumanGate } from "#work/human-gate";
import { FIXTURE_PLACEMENT, declareHumanGateAsPlanner } from "./support/planning.mjs";
import { UNIT, proyecto } from "./support/code-cycle.mjs";
import { pageView } from "./support/view-page.mjs";

/**
 * Contestar desde la página (IW1, 1.8.0): sólo un navegador que el propietario
 * autorizó, desde la propia página y con una acción de la lista. Cualquier otra
 * cosa no cambia ningún fichero.
 */

const initiative = FIXTURE_PLACEMENT.initiativeId;
const bin = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));

async function scene(t) {
  const steps = [];
  t.after(async () => { for (const step of steps.reverse()) await step(); });
  const parent = await mkdtemp(join(tmpdir(), "nilo-actuar-"));
  steps.push(() => rm(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const env = { ...process.env, NILO_HOME: join(parent, "nilo-home") };
  for (const key of ["NILO_UNATTENDED", "NILO_EXTERNAL_RUN", "NILO_CHAT"]) delete env[key];
  const root = await proyecto(parent, "actuar");
  const question = (header, extra = {}) => ({ header, question: `¿Qué hacemos con la pregunta ${header} del pago?`, options: [{ label: "Uno, el primero", description: "A" }, { label: "Dos", description: "B" }], recommended: "Dos", affects: [UNIT], ...extra });
  await declareHumanGateAsPlanner({ project: root, initiative, questions: [question("Una"), question("Varias", { multi_select: true }), question("Libre"), question("Resto")] });
  const view = await startViewServer({ project: root, port: 0, env });
  steps.push(() => view.close());
  const port = Number(new URL(view.url).port);
  const origin = `http://127.0.0.1:${port}`;
  const jar = {};
  /** Lo que mandaría un navegador; `headers` lo cambia todo, y `null` quita una cabecera. */
  const post = (name, data = {}, headers = {}, body = JSON.stringify(data)) => new Promise((resolve, reject) => {
    const sent = { host: `127.0.0.1:${port}`, origin, "content-type": "application/json", ...(jar.cookie ? { cookie: jar.cookie } : {}), ...(jar.key ? { "x-nilo-key": jar.key } : {}), ...headers };
    for (const key of Object.keys(sent)) if (sent[key] === null) delete sent[key];
    const req = request({ host: "127.0.0.1", port, path: `/api/act/${name}`, method: headers[":method"] ?? "POST", headers: Object.fromEntries(Object.entries(sent).filter(([key]) => key !== ":method")) }, (response) => {
      let text = "";
      response.on("data", (chunk) => { text += chunk; });
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body: text ? JSON.parse(text) : null }));
    });
    req.on("error", reject);
    req.end(body);
  });
  const pair = async () => {
    const paired = await post("pair", { code: (await issueCode(root, { env })).code });
    assert.equal(paired.status, 200, JSON.stringify(paired.body));
    Object.assign(jar, { cookie: paired.headers["set-cookie"][0].split(";")[0], key: paired.body.key, header: paired.headers["set-cookie"][0] });
    return paired;
  };
  const gate = async () => Object.fromEntries((await readHumanGate(root, initiative)).questions.map((entry) => [entry.header, entry]));
  return { root, env, view, port, post, pair, jar, gate, files: () => readFile(join(root, ".Nilo", "work", "queue", initiative, "human-gate.json"), "utf8") };
}

test("contestar una, varias o con texto propio deja lo mismo que la terminal, y dice que vino de la página", async (t) => {
  const { root, post, pair, jar, gate } = await scene(t);
  await pair();
  assert.match(jar.header, /; Path=\/api\/act\/; HttpOnly; SameSite=Strict; Max-Age=\d+$/);
  assert.deepEqual((await post("status")).body.authorized, true);
  const questions = await gate();
  const send = (header, data) => post("gate:answer", { initiative, question: questions[header].id, ...data });
  assert.deepEqual((await send("Una", { choice: "Uno, el primero" })).body.result.answered, [questions.Una.id]);
  assert.equal((await send("Varias", { choice: ["Uno, el primero", "Dos"] })).status, 200);
  assert.equal((await send("Libre", { other: "Ninguna de las dos" })).status, 200);
  await answerHumanGate({ project: root, initiative, questionId: questions.Resto.id, choice: "Dos" });
  const answers = await gate();
  assert.deepEqual([answers.Una.answer.choice, answers.Varias.answer.choice, answers.Libre.answer.choice], ["Uno, el primero", ["Uno, el primero", "Dos"], { other: "Ninguna de las dos" }]);
  const { answered_at: a, via: here, browser, ...page } = answers.Una.answer; const { answered_at: b, via: there, ...console_ } = answers.Resto.answer;
  assert.deepEqual([here, there, Boolean(browser), Object.keys(page)], ["view", "cli", true, Object.keys(console_)]);
  // Contestada en otro sitio mientras tanto: se dice, y no se reescribe.
  const late = await send("Resto", { choice: "Uno, el primero" });
  assert.deepEqual([late.status, late.body.error.code], [409, "HUMAN-GATE-ALREADY-ANSWERED"]);
  assert.match(late.body.error.message, /^Q-\d+ ya tiene respuesta$/);
  assert.equal((await gate()).Resto.answer.choice, "Dos");
});

test("sin permiso, desde otra página, con otra forma o fuera de la lista, no cambia nada", async (t) => {
  const { root, env, post, pair, jar, gate, files } = await scene(t);
  const question = (await gate()).Una.id;
  const answer = { initiative, question, choice: "Dos" };
  const before = await files();
  const rejected = async (expected, name, data, headers, body) => {
    const { status, body: got } = await post(name, data, headers, body);
    assert.deepEqual([status, got.error.code], expected, JSON.stringify({ name, headers }));
    assert.ok(got.error.message && !/^[A-Z][A-Z0-9]*-[A-Z]/.test(got.error.message), "el motivo se lee sin códigos");
    assert.equal(await files(), before);
  };
  await rejected([401, "VIEW-BROWSER-NOT-ALLOWED"], "gate:answer", answer);
  await pair();
  const { key, cookie } = jar;
  await rejected([403, "VIEW-ORIGIN-REJECTED"], "gate:answer", answer, { origin: "http://127.0.0.1:3000" });
  await rejected([403, "VIEW-ORIGIN-REJECTED"], "gate:answer", answer, { origin: null });
  await rejected([403, "VIEW-ORIGIN-REJECTED"], "gate:answer", answer, { origin: "null" });
  // La cookie la recibe cualquier puerto del equipo, y la clave la lee quien robe el almacén: hacen falta las dos.
  await rejected([401, "VIEW-BROWSER-NOT-ALLOWED"], "gate:answer", answer, { "x-nilo-key": null });
  await rejected([401, "VIEW-BROWSER-NOT-ALLOWED"], "gate:answer", answer, { cookie: null });
  await rejected([401, "VIEW-BROWSER-NOT-ALLOWED"], "gate:answer", answer, { cookie: cookie.replace(/=.*/, `=${key}`) });
  await rejected([415, "VIEW-ACTION-FORMAT"], "gate:answer", answer, { "content-type": "text/plain" });
  await rejected([400, "VIEW-ACTION-FORMAT"], "gate:answer", null, {}, "[1]");
  await rejected([400, "VIEW-ACTION-FORMAT"], "gate:answer", null, {}, "{");
  await rejected([413, "VIEW-ACTION-TOO-BIG"], "gate:answer", { ...answer, note: "x".repeat(70_000) });
  await rejected([405, "VIEW-ACTION-FORMAT"], "gate:answer", answer, { ":method": "PUT" });
  for (const name of ["deploy", "constructor", "__proto__", "gate%3Aanswer", ""]) await rejected([404, "VIEW-ACTION-UNKNOWN"], name, answer);
  for (const data of [{ ...answer, choice: undefined }, { ...answer, choice: [] }, { ...answer, choice: [1] }, { ...answer, initiative: undefined }, { ...answer, question: 4 }, { ...answer, other: " " }]) await rejected([400, "VIEW-ACTION-INVALID"], "gate:answer", data);
  await rejected([409, "HUMAN-GATE-CHOICE-INVALID"], "gate:answer", { ...answer, choice: "Tres" });
  await rejected([409, "HUMAN-GATE-QUESTION-UNKNOWN"], "gate:answer", { ...answer, question: "Q-999" });
  assert.equal((await post("gate:answer", answer, { host: "ejemplo.com" })).status, 421);
  // Dejar de autorizar corta en el acto, desde la página o desde la terminal.
  assert.equal((await post("forget")).status, 200);
  await rejected([401, "VIEW-BROWSER-NOT-ALLOWED"], "gate:answer", answer);
  await pair();
  assert.equal((await revokeBrowsers(root, null, { env })).revoked.length, 1);
  await rejected([401, "VIEW-BROWSER-NOT-ALLOWED"], "gate:answer", answer);
  assert.deepEqual(Object.keys(ACTIONS).filter((name) => /deploy|shell|run/.test(name)), []);
});

test("el código vale una vez, caduca, se gasta a los cinco intentos y es de un solo proyecto", async (t) => {
  const { root, env } = await scene(t);
  const pairing = (code, more = {}) => pairBrowser(root, { code, name: "Chrome", port: 4400, env, ...more });
  const wrong = (code) => (code === "000 000" ? "111111" : "000000");
  const first = await issueCode(root, { env });
  assert.match(first.code, /^\d{3} \d{3}$/);
  const paired = await pairing(first.code);
  await assert.rejects(pairing(first.code), /ya se usó o caducó/);
  const later = new Date(Date.now() + 11 * 60_000);
  await assert.rejects(pairing((await issueCode(root, { env })).code, { now: later }), /caducó/);
  const { code } = await issueCode(root, { env });
  for (let attempt = 1; attempt < 5; attempt += 1) await assert.rejects(pairing(wrong(code)), /no es el código/);
  await assert.rejects(pairing(wrong(code)), /demasiados intentos/);
  await assert.rejects(pairing(code), /ya se usó/);
  const old = await issueCode(root, { env }); const fresh = await issueCode(root, { env });
  if (old.code !== fresh.code) await assert.rejects(pairing(old.code), /no es el código/, "pedir otro anula el anterior");
  await assert.rejects(pairBrowser(`${root}-otro`, { code: fresh.code, name: "x", port: 1, env }), /VIEW-CODE-INVALID/);
  assert.equal(await pairedBrowser(`${root}-otro`, paired, { env }), null, "el permiso es de la página de ese proyecto");
  assert.ok(await pairedBrowser(root, paired, { env }));
  assert.equal(await pairedPort(root, { env }), 4400, "la página vuelve a la dirección autorizada");
  // Un navegador que se usa sigue valiendo; medio año sin usarlo lo quita.
  const in100 = new Date(Date.now() + 100 * 86_400_000); const in200 = new Date(Date.now() + 200 * 86_400_000); const in500 = new Date(Date.now() + 500 * 86_400_000);
  for (const now of [in100, in200]) assert.ok(await pairedBrowser(root, paired, { env, now }));
  assert.equal(await pairedBrowser(root, paired, { env, now: in500 }), null);
  // En el equipo no queda nada con que entrar.
  const stored = await readFile(join(env.NILO_HOME, "view-browsers.json"), "utf8");
  for (const secret of [paired.cookie, paired.key, fresh.code.replace(" ", "")]) assert.ok(!stored.includes(`"${secret}"`));
  await assert.rejects(revokeBrowsers(root, "no-esta", { env }), /VIEW-BROWSER-UNKNOWN/);
  assert.deepEqual((await listBrowsers(root, { env })).map((entry) => Object.keys(entry)), [["id", "name", "port", "paired_at", "seen_at"]]);
});

test("autorizar es de una persona en su terminal: ni un agente, ni un run, ni una sesión desatendida, ni el chat", async (t) => {
  const { root, env } = await scene(t);
  for (const extra of [{ NILO_UNATTENDED: "S-1" }, { NILO_EXTERNAL_RUN: "R-1" }]) await assert.rejects(issueCode(root, { env: { ...env, ...extra } }), /del propietario/);
  for (const [extra, code] of [[{}, /VIEW-NEEDS-TERMINAL/], [{ NILO_CHAT: "chat-1" }, /CHAT-OWNER-ONLY/]]) {
    const run = spawnSync(process.execPath, [bin, "view:allow", "--project", root], { encoding: "utf8", env: { ...env, ...extra }, timeout: 60_000 });
    assert.notEqual(run.status, 0); assert.match(run.stderr, code);
  }
  const listed = spawnSync(process.execPath, [bin, "view:browsers", "--project", root], { encoding: "utf8", env, timeout: 60_000 });
  assert.deepEqual(JSON.parse(listed.stdout), { browsers: [] });
  assert.equal(browserName("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0 Safari/537.36 Edg/143.0"), "Edge en Windows");
  assert.equal(browserName(undefined), "Navegador");
});

test("la página enseña cómo autorizarla, y con permiso se elige, se lee lo elegido y se confirma; en la copia y en el pasado, sólo se mira", async (t) => {
  const { root } = await scene(t);
  const page = await pageView("decisions.js", "DecisionsView");
  const model = await projectView(root);
  const extra = { route: { params: new URLSearchParams() }, source: { live: true } };
  const render = (more = {}) => page(model, { ...extra, ...more });
  assert.doesNotMatch(render(), /data-form="pair"|data-do=/, "la copia: sólo las órdenes");
  Object.assign(page.acting, { live: true, authorized: false });
  assert.match(render(), /data-form="pair"[\s\S]*nilo view:allow[\s\S]*human-gate:answer/);
  page.acting.authorized = true;
  assert.match(render(), /data-do="choose"/); assert.match(render(), /type="checkbox"/); assert.doesNotMatch(render(), /human-gate:answer/);
  assert.doesNotMatch(render({ past: true }), /data-do=/, "el pasado no se contesta");
  const key = `question:${initiative}/${model.gate.initiatives[0].questions[0].id}`; let paints = 0;
  const ctx = { view: model, repaint: () => { paints += 1; } };
  await page.view.act("choose", key, "Dos", ctx);
  assert.match(render(), /Vas a contestar: <b>Dos<\/b>/); assert.equal(paints, 1, "elegir no manda nada");
  await page.view.act("back", key, "", ctx);
  await page.view.act("other", key, "<b>mío</b>", ctx);
  assert.match(render(), /Vas a contestar: <b>&lt;b&gt;mío&lt;\/b&gt;<\/b>/);
  const several = `question:${initiative}/${model.gate.initiatives[0].questions[1].id}`;
  await page.view.act("review", several, "", ctx);
  assert.match(render(), /Marca al menos una/);
  for (const label of ["Dos", "Uno, el primero", "Dos"]) await page.view.act("mark", several, label, ctx);
  await page.view.act("review", several, "", ctx);
  assert.match(render(), /Vas a contestar: <b>Uno, el primero<\/b>/);
});
