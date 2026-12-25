import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertOwnerCommand } from "#autonomy/machine";
import { reportCliError } from "#cli/errors";
import { humanOutput } from "#cli/human-output";
import { RECEIVER, improvePaths, noteForImprove } from "#core/improve-ledger";
import { render, terminal } from "#core/terminal";
import { VERSION } from "#core/version";
import { IMPROVE_MAX_BYTES, shipmentProblems } from "#runtime/improve-format";
import { answerImprove, askImprove, improveOffer, improveStatus, launchImprove, sendImprove } from "#runtime/improve";

/** TL1 (1.8.0): sin un sí no sale nada, lo que sale es lo que se enseñó, y nada del proyecto cabe en ello. */
const CLI = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
const DAY = 86_400_000;
const later = (days) => new Date(Date.now() + days * DAY);

async function scene(t, { status = 201 } = {}) {
  const home = await mkdtemp(join(tmpdir(), "nilo-improve-"));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  await mkdir(join(home, ".codex"));
  const got = []; const reply = { status };
  const server = createServer((request, response) => { let body = ""; request.on("data", (part) => { body += part; }); request.on("end", () => { got.push({ body, headers: request.headers }); response.writeHead(reply.status); response.end("{}"); }); });
  await new Promise((done) => { server.listen(0, "127.0.0.1", done); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const receiver = { url: `http://127.0.0.1:${server.address().port}/v1`, name: "quien mantiene Nilo", notice: "https://example.com/aviso" };
  const { NILO_CHAT: _c, NILO_UNATTENDED: _u, NILO_EXTERNAL_RUN: _e, ...clean } = process.env;
  const env = { ...clean, HOME: home, USERPROFILE: home, NILO_HOME: join(home, ".nilo") };
  const with_ = { env, receiver };
  return { home, env, receiver, got, reply, with_, server, paths: improvePaths(env), fails: (command, code) => noteForImprove({ command, code }, with_) };
}
const left = async (paths) => (await readdir(paths.home).catch(() => [])).filter((name) => !name.endsWith(".lock")).sort();

test("hoy no hay quien lo reciba: ni cuenta, ni pregunta, ni envía, y la orden lo dice", async (t) => {
  const { env, paths } = await scene(t);
  assert.equal(RECEIVER, null, "poner una dirección es de una versión nueva, con el aviso de privacidad aprobado");
  const failed = spawnSync(process.execPath, [CLI, "work:show", "NO-EXISTE"], { env, cwd: env.HOME, encoding: "utf8" });
  assert.notEqual(failed.status, 0);
  assert.deepEqual(await left(paths), []);
  assert.deepEqual([await improveOffer({ env }), await askImprove({ env, ui: null }), await launchImprove({ env, start: assert.fail })], [null, null, false]);
  const status = JSON.parse(spawnSync(process.execPath, [CLI, "improve"], { env, cwd: env.HOME, encoding: "utf8" }).stdout);
  assert.equal(status.status, "not-ready"); assert.deepEqual(shipmentProblems(status.shipment), []); assert.match(status.why, /no envía nada/);
  assert.deepEqual(await left(paths), [], "enseñarlo no deja nada");
  assert.match(spawnSync(process.execPath, [CLI, "improve", "--yes"], { env, cwd: env.HOME, encoding: "utf8" }).stderr, /IMPROVE-NOT-READY/);
});

test("lo que sale es, byte a byte, lo que se enseñó antes de aceptar; lo que falla después va en el siguiente", async (t) => {
  const { with_, got, fails } = await scene(t);
  for (let turn = 0; turn < 3; turn += 1) fails("next", "LOCK-BUSY");
  fails("claim", "CLAIM-CONFLICT");
  noteForImprove({ causes: ["test", "scope", "test"] }, with_);
  const shown = (await improveStatus(with_)).shipment;
  assert.deepEqual(shown.rows, [{ nilo: VERSION, command: "next", code: "LOCK-BUSY", count: 3 }, { nilo: VERSION, command: "claim", code: "CLAIM-CONFLICT", count: 1 }]);
  assert.deepEqual([shown.causes, shown.providers], [[{ nilo: VERSION, cause: "test", count: 2 }, { nilo: VERSION, cause: "scope", count: 1 }], ["codex"]]);
  // Sin un sí, no sale aunque se pida.
  assert.equal((await sendImprove(with_)).sent, false); assert.equal(await launchImprove({ ...with_, start: assert.fail }), false); assert.equal(got.length, 0);
  await answerImprove({ ...with_, answer: "accepted" });
  fails("claim", "LOCK-BUSY");
  assert.deepEqual((await improveStatus(with_)).shipment, shown, "mirarlo otra vez no lo cambia");
  const started = [];
  assert.equal(await launchImprove({ ...with_, start: (program, args) => { started.push(args.slice(1)); return { on() { return { unref() {} }; } }; } }), true);
  assert.deepEqual(started, [["improve", "--send"]]);
  assert.equal((await sendImprove(with_)).sent, true);
  assert.equal(got[0].body, JSON.stringify(shown));
  assert.deepEqual((await improveStatus(with_)).last_sent.shipment, shown);
  // Uno al día, y el siguiente trae sólo lo nuevo, con otro id y el mismo número de instalación.
  assert.equal((await sendImprove(with_)).sent, false); assert.equal(got.length, 1);
  assert.equal((await sendImprove({ ...with_, now: later(1.1) })).sent, true);
  const second = JSON.parse(got[1].body);
  assert.deepEqual([second.rows, second.install === shown.install, second.id === shown.id], [[{ nilo: VERSION, command: "claim", code: "LOCK-BUSY", count: 1 }], true, false]);
  assert.equal((await sendImprove({ ...with_, now: later(3) })).sent, false, "sin nada que contar no se conecta"); assert.equal(got.length, 2);
});

test("un error con rutas, nombres o claves no deja rastro en el envío, y lo que no es de Nilo va como «otro»", async (t) => {
  const { with_, env, receiver } = await scene(t);
  const secret = /acme|zanahoria|cliente|reinn/i;
  const stream = { write() {} }; const before = process.exitCode;
  for (const [args, message] of [[["next"], "NILO-NOT-INSTALLED: C:\\clientes\\acme no está en ningún proyecto de Nilo"], [["acme-clientes"], "Comando desconocido: acme-clientes"], [["C:/clientes/acme"], "x"], [["deploy"], "ACME-ZANAHORIA: el servidor del cliente dijo no"],
    [["deploy"], Object.assign(new Error("clave=zanahoria"), { code: "ACME_PRIVADO" })], [["deploy"], Object.assign(new Error("x"), { code: "acme raro\n" })]]) {
    const report = reportCliError(message instanceof Error ? message : new Error(message), args, { stream, env });
    noteForImprove({ command: args[0], code: report.code }, with_);
  }
  process.exitCode = before;
  await writeFile(improvePaths(env).counts, `${await readFile(improvePaths(env).counts, "utf8")}{"nilo":"acme","command":"next","code":"LOCK-BUSY"}\n{"nilo":"1.8.0","cause":"clientes/acme"}\nroto\nnull\n`);
  const { shipment } = await improveStatus(with_);
  assert.doesNotMatch(JSON.stringify(shipment), secret); assert.deepEqual(shipmentProblems(shipment), []);
  assert.ok(shipment.rows.some((row) => row.command === "next" && row.code === "NILO-NOT-INSTALLED")); assert.ok(shipment.rows.some((row) => row.command === "deploy" && row.code === "otro" && row.count === 3)); assert.ok(shipment.rows.some((row) => row.command === "otro"));
  await answerImprove({ env, receiver, answer: "accepted" }); await sendImprove(with_);
});

test("por muchos errores distintos que haya, cabe; y lo apuntado tiene un tope", async (t) => {
  const { with_, fails, paths } = await scene(t);
  const { usageContracts } = await import("#cli/usage");
  for (const command of [...usageContracts().keys()].slice(0, 160)) fails(command, "HARNESS-FEEDBACK-A-CODE-THAT-IS-NOT-HERE");
  const { shipment } = await improveStatus(with_);
  assert.ok(shipment.rows.length <= 100 && Buffer.byteLength(JSON.stringify(shipment)) <= IMPROVE_MAX_BYTES); assert.deepEqual(shipmentProblems(shipment), []);
  await writeFile(paths.counts, "x".repeat(300_000)); assert.equal(fails("next", "LOCK-BUSY"), false);
});

test("decir que no apaga y borra lo pendiente y el número; decir que sí es de una persona", async (t) => {
  const { with_, env, fails, paths, got } = await scene(t);
  fails("next", "LOCK-BUSY"); const { shipment } = await improveStatus(with_);
  for (const extra of [{ NILO_UNATTENDED: "x" }, { NILO_CHAT: "x" }]) await assert.rejects(answerImprove({ ...with_, env: { ...env, ...extra }, answer: "accepted" }), /IMPROVE-OWNER-ONLY/);
  assert.throws(() => assertOwnerCommand("improve", { env: { NILO_CHAT: "x" }, walled: false }), /CHAT-OWNER-ONLY/);
  await assert.rejects(answerImprove({ ...with_, answer: null }), /IMPROVE-ANSWER/);
  await answerImprove({ ...with_, answer: "accepted" }); await answerImprove({ ...with_, answer: "declined" });
  assert.deepEqual(await left(paths), ["choice.json"]); assert.doesNotMatch(await readFile(paths.choice, "utf8"), new RegExp(shipment.install));
  assert.equal(fails("next", "LOCK-BUSY"), false); assert.equal((await sendImprove(with_)).sent, false); assert.equal(await improveOffer({ ...with_, now: later(60) }), null); assert.equal((await improveStatus(with_)).status, "declined");
  assert.equal(got.length, 0);
  // Si vuelve, es otra instalación.
  await answerImprove({ ...with_, answer: "accepted" }); assert.notEqual((await improveStatus(with_)).shipment.install, shipment.install);
});

test("se propone cuando algo ha fallado; «más tarde» espera una semana, y al instalar se pregunta una vez", async (t) => {
  const { with_, env, fails } = await scene(t);
  assert.equal(await improveOffer(with_), null, "sin errores no hay por qué");
  fails("next", "LOCK-BUSY");
  assert.match((await improveOffer(with_)).question, /\?|Nunca nada de tu proyecto/); assert.ok(await improveOffer(with_), "leerla no la consume");
  assert.equal(await improveOffer({ ...with_, env: { ...env, NILO_UNATTENDED: "x" } }), null);
  await improveStatus(with_); assert.ok(await improveOffer(with_), "mirar el envío no la quita");
  await answerImprove({ ...with_, answer: "later" }); assert.equal(await improveOffer({ ...with_, now: later(6) }), null); assert.ok(await improveOffer({ ...with_, now: later(8) }));
  const asks = async (answer) => {
    const own = await scene(t); const said = []; const ui = terminal({ columns: 100 }, { env: { NO_COLOR: "1" } });
    const dialog = { terminal: ui, say: (blocks) => said.push(render(blocks, ui)), async ask() { if (answer === null) throw Object.assign(new Error("x"), { code: "CANCELLED" }); return answer; } };
    return { ...own, said, again: () => askImprove({ ...own.with_, ui: dialog }), result: await askImprove({ ...own.with_, ui: dialog }) };
  };
  const yes = await asks("s"); assert.equal(yes.result, "accepted"); assert.equal(yes.got.length, 0, "aceptar no envía");
  assert.ok(yes.said.join("").replace(/\s/g, "").includes(JSON.stringify((await improveStatus(yes.with_)).shipment)), "enseña el envío exacto"); assert.match(yes.said.join(), /example\.com\/aviso/);
  const no = await asks("");
  assert.equal(no.result, null); no.said.length = 0; await no.again(); assert.deepEqual(no.said, [], "no se pregunta otra vez al actualizar");
  assert.equal((await improveStatus(no.with_)).status, "unanswered"); no.fails("next", "LOCK-BUSY"); assert.ok(await improveOffer(no.with_), "con el primer error se vuelve a ofrecer");
  assert.equal((await asks(null)).result, null);
});

test("sin red, o con quien recibe caído, no insiste y no pierde nada; lo que no se admite no se repite", async (t) => {
  const { with_, reply, got, fails, server } = await scene(t, { status: 503 });
  fails("next", "LOCK-BUSY"); await answerImprove({ ...with_, answer: "accepted" });
  const { shipment } = await improveStatus(with_);
  assert.match((await sendImprove(with_)).why, /503/); assert.equal((await sendImprove(with_)).sent, false); assert.equal(got.length, 1, "un intento al día");
  assert.match((await sendImprove({ ...with_, now: later(1.1), post: async () => { throw new Error("sin red"); } })).why, /no hubo conexión/);
  reply.status = 201; assert.equal((await sendImprove({ ...with_, now: later(2.2) })).sent, true); assert.equal(got.at(-1).body, JSON.stringify(shipment));
  fails("next", "LOCK-BUSY"); reply.status = 400; assert.match((await sendImprove({ ...with_, now: later(3.3) })).why, /se descarta/);
  assert.equal((await improveStatus(with_)).has_something, false);
  server.close();
});

test("para una persona se lee entero y a cualquier ancho", async (t) => {
  const { with_, fails } = await scene(t); fails("next", "LOCK-BUSY");
  const value = await improveStatus(with_);
  for (const columns of [50, 100]) assert.match(humanOutput("improve", value, terminal({ columns }, { env: { NO_COLOR: "1" } })).replace(/\s+/g, " "), /No se ha enviado nada[\s\S]*LOCK-BUSY[\s\S]*nilo improve --yes/);
});
