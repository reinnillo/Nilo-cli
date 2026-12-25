import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { harnessPaths, resolveProject } from "#core/paths";
import { readJson } from "#core/json";
import { machinePaths } from "#autonomy/machine";
import { newUnattendedId, writeUnattended } from "#autonomy/unattended-store";
import { ownerPresence } from "#agents/relay-state";
import { providerPause } from "#agents/external-providers";
import { readUsage } from "#runtime/usage-ledger";
import { detachNilo } from "#agents/external-agents";
import { chatPaths, conversationDirectory, listConversations, messagesSince, readConversation, receiveMessage, updateConversation } from "#chat/conversation";
import { changeAccount, openConversation, recoverTurns, runTurn, sendMessage, stopConversation, stopTurn, turnAlive } from "#chat/turn";
import { fakeClis } from "./support/fake-cli.mjs";

/** CH1 (1.7.5): un mensaje se convierte en un turno que sigue la misma conversación, y el turno es suyo, no de quien escucha. */
const until = async (check, message, ms = 40_000) => {
  for (const limit = Date.now() + ms; Date.now() < limit;) { const value = await check(); if (value) return value; await new Promise((done) => { setTimeout(done, 40); }); }
  throw new Error(`no llegó: ${message}`);
};
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function scene(t, extra = {}) {
  const directory = await mkdtemp(join(tmpdir(), "nilo chat "));
  const running = [];
  t.after(async () => { await Promise.allSettled(running); await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const install = async (name) => {
    await mkdir(join(directory, name));
    await applyInstallPlan(await buildInstallPlan({ project: join(directory, name), name }));
    return resolveProject(join(directory, name));
  };
  const clis = await fakeClis(directory, ["claude", "codex"]);
  // Lo que se prueba aquí es el turno: el encierro (CH2) no arranca en ningún sistema, y se consulta.
  if (process.platform !== "win32") {
    const broken = await mkdtemp(join(tmpdir(), "nilo-bwrap-"));
    t.after(() => rm(broken, { recursive: true, force: true }));
    await writeFile(join(broken, "bwrap"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    clis.env.PATH = `${broken}:${clis.env.PATH}`;
  }
  const env = { ...clis.env, NILO_HOME: join(directory, "nilo-home"), ...extra };
  for (const key of ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "CODEX_API_KEY", "OPENAI_API_KEY", "NILO_ACCOUNT_CLAUDE", "NILO_ACCOUNT_CODEX"]) delete env[key];
  const accounts = machinePaths(env).accounts;
  await mkdir(accounts, { recursive: true });
  const connect = (name, line) => writeFile(join(accounts, `${name}.env`), `${line}\n`);
  /** El turno corre en este proceso: lo que se prueba es lo que hace, no cómo se desacopla. */
  const detach = async (args) => { running.push(runTurn({ conversationId: args[2], env, beatMs: 50, pollMs: 50 })); running.at(-1).catch(() => {}); };
  const send = (id, text, more = {}) => sendMessage(id, { text, ...more }, { env, detach });
  const settle = () => Promise.all(running.splice(0));
  const calls = async () => (await readFile(join(env.FAKE_CLI_LOG, "calls.jsonl"), "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return { directory, env, root: await install("proyecto"), install, connect, send, settle, calls, detach, read: (id) => readConversation(id, env) };
}
const said = (conversation, role) => conversation.messages.filter((message) => message.role === role).map((message) => message.text);

for (const provider of ["claude", "codex"]) {
  test(`dos mensajes siguen la misma sesión y uno repetido no abre nada (${provider})`, async (t) => {
    const data = await scene(t, { FAKE_CLI_STEPS: "1" });
    const { id } = await openConversation({ project: data.root, provider, env: data.env });
    assert.equal((await data.send(id, "Hola", { key: "m1" })).status, "started");
    await data.settle();
    assert.equal((await data.send(id, "Hola", { key: "m1" })).status, "duplicate");
    assert.equal((await data.send(id, "Sigue", { key: "m2" })).status, "started");
    await data.settle();
    const calls = await data.calls();
    assert.equal(calls.length, 2, "el repetido no lanza la CLI");
    const conversation = await data.read(id);
    assert.ok(conversation.provider_session);
    assert.ok(calls[1].args.includes(conversation.provider_session), "el segundo sigue la sesión del primero");
    assert.ok(calls[1].args.includes(provider === "claude" ? "--resume" : "resume"));
    assert.match(calls[0].stdin, /Hola/);
    assert.doesNotMatch(calls[1].stdin, /Hola/, "lo ya recibido no se repite");
    assert.equal(calls[0].cwd.toLowerCase(), data.root.toLowerCase());
    assert.equal(calls[0].chat, id, "el turno se reconoce por su entorno");
    assert.deepEqual([conversation.title, conversation.turn, conversation.last_turn.status], ["Hola", null, "COMPLETED"]);
    // Lo que se cuenta: lo que dice y lo que hace, sin la ruta del proyecto, sin lo de un subagente y sin lo que no se conoce.
    assert.equal(said(conversation, "agent").length, 2);
    assert.doesNotMatch(JSON.stringify(conversation.messages), /subagente|nadie_conoce/);
    assert.match(said(conversation, "step")[0], provider === "claude" ? /^Lee docs[\\/]a\.md$/ : /^Ejecuta ls .*docs$/);
    assert.equal(messagesSince(conversation, conversation.last_seq - 1).length, 1, "un canal pide sólo lo nuevo");
    // Sin encierro, un turno sólo consulta.
    if (provider === "claude") assert.ok(calls[0].args.includes("dontAsk")); else assert.ok(calls[0].args.includes("sandbox_mode=read-only"));
    // Lo que gastó se suma en una sola medición por sesión, y no queda nada suelto en el proyecto.
    const usage = await readUsage(data.root, { source: "session", session: conversation.provider_session });
    assert.equal(usage.length, 1);
    assert.equal(usage[0].turns, provider === "claude" ? 4 : 2);
    assert.deepEqual(await readdir(join(harnessPaths(data.root).runtime, "chat")), []);
    assert.deepEqual((await readdir(conversationDirectory(id, data.env))).filter((name) => /^(turn-|stop-)/.test(name)), []);
    assert.equal((await ownerPresence(data.root)).present, true, "escribir es estar presente");
  });
}

test("lo que se escribe mientras trabaja lo recibe el mismo proceso al terminar", async (t) => {
  const data = await scene(t, { FAKE_CLI_SLEEP_MS: "700" });
  const { id } = await openConversation({ project: data.root, env: data.env });
  await data.send(id, "Primero");
  await until(async () => (await data.calls()).length === 1, "la primera llamada");
  assert.equal((await data.send(id, "Segundo")).status, "queued");
  assert.equal((await data.send(id, "Tercero")).status, "queued");
  await data.settle();
  const calls = await data.calls();
  assert.equal(calls.length, 2);
  assert.match(calls[1].stdin, /Segundo\n\nTercero/);
  assert.equal((await data.read(id)).turn, null);
});

test("en un proyecto trabaja una conversación a la vez, y dos proyectos a la vez", async (t) => {
  const data = await scene(t, { FAKE_CLI_SLEEP_MS: "900" });
  const other = await data.install("otro");
  const [first, second, third] = [await openConversation({ project: data.root, env: data.env }), await openConversation({ project: data.root, env: data.env }), await openConversation({ project: other, env: data.env })];
  await data.send(first.id, "Uno");
  await until(async () => (await data.calls()).length === 1, "la primera llamada");
  await data.send(second.id, "Dos");
  await data.send(third.id, "Tres");
  await until(async () => (await data.calls()).length === 2, "la del otro proyecto");
  assert.match((await data.calls())[1].stdin, /Tres/, "el otro proyecto no espera");
  await until(async () => (await data.read(second.id)).turn?.status === "WAITING", "la espera");
  await data.settle();
  assert.match(said(await data.read(second.id), "notice").join(), /otra conversación de este proyecto: «Uno»/);
  const same = (await data.calls()).filter((call) => call.cwd.toLowerCase() === data.root.toLowerCase());
  assert.ok(same[1].at - same[0].at >= 900, "la segunda empezó cuando la primera terminó");
});

test("con una sesión desatendida viva el chat espera, lo dice y se puede dejar", async (t) => {
  const data = await scene(t);
  const session = { session_id: newUnattendedId(), status: "RUNNING", started_at: new Date().toISOString(), heartbeat_at: new Date().toISOString() };
  await writeUnattended(data.root, session);
  const [waits, leaves] = [await openConversation({ project: data.root, env: data.env }), await openConversation({ project: data.root, env: data.env })];
  await data.send(waits.id, "Hola");
  await data.send(leaves.id, "Déjalo");
  for (const { id } of [waits, leaves]) await until(async () => said(await data.read(id), "notice").some((text) => /trabajando solo/.test(text)), "el aviso");
  assert.deepEqual(await stopTurn(leaves.id, { env: data.env }), { stopped: true });
  await until(async () => (await data.read(leaves.id)).last_turn?.status === "STOPPED", "la parada");
  assert.equal((await data.calls()).length, 0);
  await writeUnattended(data.root, { ...session, status: "COMPLETED" });
  await data.settle();
  assert.equal((await data.calls()).length, 1, "sólo corre la que seguía esperando");
  assert.equal(said(await data.read(waits.id), "notice").filter((text) => /trabajando solo/.test(text)).length, 1, "la espera se dice una vez");
});

test("parar mata a la CLI y a sus hijos, y lo escrito mientras trabajaba entra con el mensaje siguiente", async (t) => {
  const pids = join(await mkdtemp(join(tmpdir(), "nilo-hijo-")), "pid");
  const data = await scene(t, { FAKE_CLI_SLEEP_MS: "60000", FAKE_CLI_CHILD: pids });
  const { id } = await openConversation({ project: data.root, env: data.env });
  await data.send(id, "Algo largo");
  const child = Number(await until(() => readFile(pids, "utf8").catch(() => null), "el hijo"));
  const cli = (await readJson(join(data.env.FAKE_CLI_LOG, "claude.json"))).pid;
  await data.send(id, "Y esto");
  assert.deepEqual(await stopTurn(id, { env: data.env }), { stopped: true });
  await data.settle();
  await until(() => !alive(child) && !alive(cli), "que mueran los dos");
  const conversation = await data.read(id);
  assert.equal(conversation.last_turn.status, "STOPPED");
  assert.equal(said(conversation, "notice").at(-1), "Lo paraste. Lo leerá con tu próximo mensaje: «Y esto»");
  assert.equal((await data.calls()).length, 1);
  assert.deepEqual(await stopTurn(id, { env: data.env }), { stopped: false });

  // Un permiso concedido que esperaba no corre después, y lo escrito entra una sola vez (ML1, 1.8.0).
  delete data.env.FAKE_CLI_SLEEP_MS;
  delete data.env.FAKE_CLI_CHILD;
  await updateConversation(id, (current) => {
    current.turn = { id: "t-dos", status: "RUNNING", started_at: new Date().toISOString() };
    current.approvals = [{ id: "P-1", status: "allowed", command: "git push", order: {} }];
    receiveMessage(current, { text: "Permitido: git push", granted: "P-1" });
    stopConversation(current, "t-dos");
  }, data.env);
  assert.match(said(await data.read(id), "notice").at(-1), /ya no se ejecuta\. Lo leerá con tu próximo mensaje: «Y esto»/);
  await data.send(id, "Ahora sí");
  await data.settle();
  await data.send(id, "Y otra");
  await data.settle();
  const heard = (await data.calls()).slice(1).map((call) => call.stdin);
  assert.match(heard[0], /Y esto\n\nAhora sí$/);
  assert.doesNotMatch(heard.join(), /git push/);
  assert.doesNotMatch(heard[1], /Y esto/);
});

test("una sesión que la CLI no guardó se abre de nuevo, y una que quedó creada se retoma", async (t) => {
  for (const [provider, fact] of [["claude", "missing"], ["codex", "missing"], ["claude", "taken"]]) {
    const data = await scene(t);
    const { id } = await openConversation({ project: data.root, provider, env: data.env });
    if (fact === "missing") { await data.send(id, "Hola"); await data.settle(); }
    data.env.FAKE_CLI_FACT = fact;
    await data.send(id, "Sigue");
    await data.settle();
    const conversation = await data.read(id);
    const last = (await data.calls()).at(-1);
    assert.equal(conversation.last_turn.status, "COMPLETED", `${provider} ${fact}: ${JSON.stringify(conversation.messages.at(-1))}`);
    assert.match(last.stdin, /Sigue/);
    assert.equal(last.args.includes("--resume") || last.args.includes("resume"), fact === "taken");
    assert.equal(said(conversation, "notice").some((text) => /ya no guarda esta conversación/.test(text)), fact === "missing");
  }
});

test("una cuenta sin cupo y otra sin sesión se dicen con su salida, y la cuenta queda en pausa", async (t) => {
  const data = await scene(t, { FAKE_CLI_ERROR: "exhausted" });
  await data.connect("claude@uno", "CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-falso-uno");
  await data.connect("claude@dos", "CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-falso-dos");
  const { id, account } = await openConversation({ project: data.root, account: "uno", env: data.env });
  assert.equal(account, "claude:uno");
  await data.send(id, "Hola");
  await data.settle();
  let conversation = await data.read(id);
  assert.equal(conversation.last_turn.status, "EXHAUSTED");
  assert.match(said(conversation, "notice").at(-1), /La cuenta uno se quedó sin cupo; vuelve el .+\. Con cupo: dos\./);
  assert.equal((await providerPause(data.root, "claude", { account: "uno", env: data.env })).reason, "EXHAUSTED");
  data.env.FAKE_CLI_ERROR = "auth";
  await changeAccount(id, "dos", { env: data.env });
  await data.send(id, "Hola otra vez");
  await data.settle();
  conversation = await data.read(id);
  assert.equal(conversation.last_turn.status, "AUTH");
  assert.match(said(conversation, "notice").at(-1), /dos de Claude no tiene la sesión iniciada.*nilo account:connect dos/);
  assert.doesNotMatch(JSON.stringify(conversation), /sk-ant/);
  data.env.FAKE_CLI_ERROR = "unknown";
  await data.send(id, "¿Y ahora?");
  await data.settle();
  assert.match(said(await data.read(id), "notice").at(-1), /Claude falló: algo raro/);
});

test("la sesión de la CLI caducada se dice una vez, en palabras del propietario y con las cuentas que sí tienen", async (t) => {
  const data = await scene(t, { FAKE_CLI_ERROR: "session" });
  await data.connect("claude@dos", "CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-falso-dos");
  const { id } = await openConversation({ project: data.root, env: data.env });
  await data.send(id, "Hola");
  await data.settle();
  const conversation = await data.read(id);
  assert.equal(conversation.last_turn.status, "AUTH");
  assert.deepEqual(said(conversation, "agent"), [], "el error de la CLI no lo dice el agente");
  assert.doesNotMatch(JSON.stringify(conversation.messages), /Failed to authenticate/);
  assert.match(said(conversation, "notice").at(-1), /no tiene la sesión iniciada\. En ese equipo: claude auth login\nO sigue con otra: dos\. Se cambia con \/cuenta\.$/);
  assert.equal((await providerPause(data.root, "claude", { account: "default", env: data.env })).reason, "AUTH");
});

test("la cuenta cambia en la conversación si guarda sus sesiones en la misma carpeta; si no, se dice", async (t) => {
  const data = await scene(t);
  await data.connect("claude@token", "CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-falso");
  await data.connect("claude@carpeta", `CLAUDE_CONFIG_DIR=${join(data.directory, "carpeta")}`);
  await data.connect("codex@taller", `CODEX_HOME=${join(data.directory, "codex")}`);
  const { id } = await openConversation({ project: data.root, env: data.env });
  await changeAccount(id, "carpeta", { env: data.env });
  await changeAccount(id, "token", { env: data.env });
  await data.send(id, "Hola");
  await data.settle();
  await assert.rejects(changeAccount(id, "carpeta", { env: data.env }), /CHAT-ACCOUNT-FOLDER/);
  await assert.rejects(changeAccount(id, "taller", { env: data.env }), /CHAT-ACCOUNT-PROVIDER.*Claude a Codex/);
  await assert.rejects(changeAccount(id, "nadie", { env: data.env }), /ACCOUNT-UNKNOWN/);
  await changeAccount(id, "default", { env: data.env });
  assert.equal((await data.read(id)).account, "claude:default");
});

test("el turno es un proceso suyo: sigue sin quien lo lanzó, y uno que muere se cierra y se dice", async (t) => {
  const data = await scene(t, { FAKE_CLI_SLEEP_MS: "1500" });
  const { id } = await openConversation({ project: data.root, env: data.env });
  await sendMessage(id, { text: "Hola" }, { env: data.env, detach: (args, log, env) => detachNilo(args, log, env) });
  const running = await until(async () => { const conversation = await data.read(id); return conversation.turn?.status === "RUNNING" && conversation; }, "el turno en marcha");
  assert.equal(await turnAlive(running, { env: data.env }), true);
  assert.deepEqual(await recoverTurns(data.env), [], "uno vivo no se toca");
  await until(async () => (await data.read(id)).last_turn?.status === "COMPLETED", "el final");

  data.env.FAKE_CLI_SLEEP_MS = "60000";
  await sendMessage(id, { text: "Otra vez" }, { env: data.env, detach: (args, log, env) => detachNilo(args, log, env) });
  const record = await until(async () => {
    const { turn } = await data.read(id);
    const value = turn && await readJson(join(conversationDirectory(id, data.env), `turn-${turn.id}.json`)).catch(() => null);
    return value?.child_pid && value;
  }, "su proceso");
  assert.notEqual(record.runner.pid, process.pid);
  process.kill(record.runner.pid, "SIGKILL");
  await until(() => !alive(record.runner.pid), "que muera");
  assert.deepEqual(await recoverTurns(data.env), [id]);
  const closed = await data.read(id);
  assert.deepEqual([closed.turn, closed.last_turn.status], [null, "INTERRUPTED"]);
  assert.match(said(closed, "notice").at(-1), /se cortó/);
  // La CLI que quedó huérfana, en Windows, es de esta prueba.
  const cli = (await readJson(join(data.env.FAKE_CLI_LOG, "claude.json"))).pid;
  if (alive(cli)) process.kill(cli, "SIGKILL");
});

test("lo que se escribe tras morir quien guardaba la conversación espera a que caduque su candado: no se pierde", async (t) => {
  const data = await scene(t);
  const { id } = await openConversation({ project: data.root, env: data.env });
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const left = join(chatPaths(data.env).locks, `${id}.lock`);
  await mkdir(left, { recursive: true });
  await writeFile(join(left, "owner.json"), JSON.stringify({ owner: "muerto", pid: 1, acquired_at: new Date().toISOString() }));
  // Medio segundo de reloj cada pocos milisegundos: la espera entera dura un instante.
  const clock = setInterval(() => t.mock.timers.tick(500), 5);
  t.after(() => clearInterval(clock));
  await updateConversation(id, (conversation) => { conversation.seen.push("llegó"); }, data.env);
  clearInterval(clock);
  assert.deepEqual((await data.read(id)).seen, ["llegó"]);
});

test("si el proceso no arranca se dice, y una conversación ilegible no esconde a las demás", async (t) => {
  const data = await scene(t);
  const { id } = await openConversation({ project: data.root, env: data.env });
  await assert.rejects(sendMessage(id, { text: "Hola" }, { env: data.env, detach: async () => { throw new Error("sin sitio"); } }), /CHAT-TURN-FAILED/);
  assert.match(said(await data.read(id), "notice").at(-1), /No pude empezar a trabajar: sin sitio/);
  await assert.rejects(data.send(id, "   "), /CHAT-MESSAGE-EMPTY/);
  await assert.rejects(readConversation("../../fuera", data.env), /CHAT-CONVERSATION-UNKNOWN/);
  await mkdir(join(chatPaths(data.env).conversations, "chat-a1-ffffff"), { recursive: true });
  await writeFile(join(chatPaths(data.env).conversations, "chat-a1-ffffff", "conversation.json"), "{");
  assert.deepEqual((await listConversations(data.env)).map((entry) => entry.id), [id]);
  // Muchos escriben a la vez y nada se pierde.
  await Promise.all(Array.from({ length: 12 }, (_, index) => updateConversation(id, (conversation) => { conversation.seen.push(`k${index}`); }, data.env)));
  assert.equal((await data.read(id)).seen.length, 12);
});
