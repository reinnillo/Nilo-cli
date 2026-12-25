import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { hostname, tmpdir } from "node:os";
import { chatTimer } from "#autonomy/timer";
import { chatPaths, createConversation, readConversation, updateConversation } from "#chat/conversation";
import { chatStatus, listen, stopListening } from "#chat/listen";

/** CH3 (1.7.5): siempre hay uno escuchando y sólo uno, y levantarlo es cosa del sistema. */
const until = async (check, message, ms = 20_000) => {
  for (const limit = Date.now() + ms; Date.now() < limit;) { const value = await check(); if (value) return value; await new Promise((done) => { setTimeout(done, 15); }); }
  throw new Error(`no llegó: ${message}`);
};

async function scene(t) {
  const directory = await mkdtemp(join(tmpdir(), "nilo-escucha-"));
  const running = [];
  // Primero se paran y después se borra su carpeta.
  t.after(async () => { await Promise.allSettled(running.map((stop) => stop())); await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const env = { ...process.env, NILO_HOME: join(directory, "nilo") };
  delete env.NILO_WAKE_DISABLED;
  const calls = [];
  /** Un canal falso: espera como los de verdad y cuenta lo que se le pide. */
  const channel = (id, { receive = async () => true, deliver = async () => false } = {}) => ({ id, name: id, key: id,
    receive: async ({ signal }) => { calls.push(`${id}:receive`); await new Promise((done) => { setTimeout(done, 5); }); return receive({ signal }); }, deliver });
  const start = (channels, options = {}) => {
    const stop = new AbortController();
    const done = listen({ env, channels: async () => (typeof channels === "function" ? channels() : channels), signal: stop.signal, version: async () => "1.7.5", running: "1.7.5", beatMs: 20, deliverMs: 5, firstWaitMs: 10, longestWaitMs: 40, ...options });
    running.push(() => { stop.abort(); return done; });
    return { done, stop: running.at(-1) };
  };
  const status = (channels) => chatStatus({ env, channels: async () => channels, repair: false });
  return { env, directory, calls, channel, start, status };
}

test("sin canales o apagado por el administrador no escucha nadie", async (t) => {
  const { env, channel } = await scene(t);
  assert.deepEqual(await listen({ env, channels: async () => [] }), { status: "no-channels" });
  assert.deepEqual(await listen({ env: { ...env, NILO_WAKE_DISABLED: "1" }, channels: async () => [channel("uno")] }), { status: "disabled" });
});

test("dos arranques dejan uno, y al morir entra el siguiente", async (t) => {
  const { channel, start, status } = await scene(t);
  const channels = [channel("uno")];
  const first = start(channels);
  await until(async () => (await status(channels)).listening, "que escuche");
  assert.deepEqual(await start(channels).done, { status: "already-listening" });
  assert.deepEqual(await first.stop(), { status: "stopped" });
  assert.equal((await status(channels)).listening, false);
  start(channels);
  await until(async () => (await status(channels)).listening, "que escuche el siguiente");
});

test("tras una muerte sin despedirse, el siguiente espera su candado y entra en ese mismo arranque", async (t) => {
  const { env, channel, start, status } = await scene(t);
  // Lo que deja uno que matan: su candado recién renovado y su registro, con un proceso que ya no existe.
  const lock = join(chatPaths(env).locks, "listen.lock");
  await mkdir(lock, { recursive: true });
  await writeFile(join(chatPaths(env).home, "listener.json"), JSON.stringify({ pid: 2 ** 30, host: hostname(), heartbeat_at: new Date().toISOString(), channels: {} }));
  const channels = [channel("uno")];
  assert.equal((await status(channels)).listening, false);
  start(channels);
  setTimeout(() => rm(lock, { recursive: true, force: true }), 300);
  await until(async () => (await status(channels)).listening, "que entre");
});

test("al cambiar la versión instalada termina, y no mientras npm la está cambiando", async (t) => {
  const { channel, start } = await scene(t);
  let installed = "1.7.5";
  const running = start([channel("uno")], { version: async () => installed });
  installed = null;
  const early = await Promise.race([running.done, new Promise((done) => { setTimeout(done, 150, "sigue"); })]);
  assert.equal(early, "sigue");
  installed = "1.7.6";
  assert.deepEqual(await running.done, { status: "updated" });
  assert.deepEqual(await start([channel("uno")], { version: async () => null, removedMs: 60 }).done, { status: "removed" }, "quitaron Nilo: nadie se queda escuchando");
});

test("un canal que falla se dice, se reintenta y no para al otro", async (t) => {
  const { channel, start, status, calls } = await scene(t);
  let broken = true;
  const channels = [channel("roto", { receive: async () => { if (broken) throw new Error("sin red"); return true; } }), channel("sano")];
  start(channels);
  const seen = await until(async () => { const value = await status(channels); return value.channels?.[0]?.problem && value.channels[1].last_contact_at && value; }, "el fallo");
  assert.equal(seen.channels[0].problem.why, "sin red");
  assert.equal(seen.channels[0].last_contact_at, null, "no contestar no es contacto");
  await new Promise((done) => { setTimeout(done, 200); });
  const tries = calls.filter((call) => call === "roto:receive").length;
  assert.ok(tries > 2 && tries < calls.filter((call) => call === "sano:receive").length / 2, `espera entre intentos (${tries})`);
  broken = false;
  await until(async () => { const value = await status(channels); return !value.channels[0].problem && value.channels[0].last_contact_at; }, "que vuelva");
});

test("conectar o desconectar un canal no pide reiniciar, y sin ninguno termina", async (t) => {
  const { channel, start, status } = await scene(t);
  let connected = [channel("uno")];
  const running = start(() => connected);
  await until(async () => (await status(connected)).channels[0]?.last_contact_at, "el primero");
  connected = [channel("dos")];
  await until(async () => (await status(connected)).channels[0]?.last_contact_at, "el segundo");
  connected = [];
  assert.deepEqual(await running.done, { status: "no-channels" });
});

test("un turno que perdió su proceso se cierra al volver a escuchar, y uno vivo no se toca", async (t) => {
  const { env, channel, start } = await scene(t);
  const { id } = await createConversation({ project: "/p", provider: "claude", account: "claude:default", env });
  await updateConversation(id, (conversation) => { conversation.turn = { id: "perdido", status: "RUNNING", started_at: new Date().toISOString() }; }, env);
  start([channel("uno")]);
  const closed = await until(async () => { const value = await readConversation(id, env); return value.turn === null && value; }, "que se cierre");
  assert.equal(closed.last_turn.status, "INTERRUPTED");
});

test("el temporizador arranca a quien escucha cada minuto, en los tres sistemas, sin ventana ni tope de tiempo", async (t) => {
  const { directory } = await scene(t);
  const options = { home: join(directory, "casa"), niloHome: "/n", path: "/bin", node: "/node", cli: "/nilo.mjs", uid: 501, systemRoot: "C:\\Windows" };
  const linux = chatTimer({ ...options, platform: "linux" });
  assert.match(linux.files[0].content, /Type=exec[\s\S]*NILO_HOME=\/n[\s\S]*ExecStart="\/node" "\/nilo\.mjs" chat:listen/);
  assert.match(linux.files[1].content, /OnCalendar=\*:0\/1/);
  const mac = chatTimer({ ...options, platform: "darwin" });
  assert.match(mac.files[0].content, /<string>chat:listen<\/string>[\s\S]*StartInterval<\/key><integer>60[\s\S]*RunAtLoad<\/key><true\/>/);
  const windows = chatTimer({ ...options, platform: "win32" });
  assert.match(windows.files[0].content, /<Interval>PT1M<\/Interval>[\s\S]*IgnoreNew[\s\S]*PT0S[\s\S]*conhost\.exe<\/Command><Arguments>--headless "\/node" "\/nilo\.mjs" chat:listen/);
  assert.throws(() => chatTimer({ ...options, platform: "aix" }), /AUTONOMY-PLATFORM-UNSUPPORTED/);
});

test("un servicio de otro programa con el mismo nombre no se pisa, no se para y no cuenta como el de Nilo", async (t) => {
  const { env, directory, channel } = await scene(t);
  for (const platform of ["linux", "darwin"]) {
    const ran = [];
    const system = { env, platform, home: join(directory, platform), run: (command, args) => { ran.push([command, ...args].join(" ")); return { code: 0, stdout: "Linger=yes\n", stderr: "" }; } };
    const [file] = chatTimer({ platform, home: system.home, niloHome: env.NILO_HOME }).files;
    await mkdir(dirname(file.path), { recursive: true });
    await writeFile(file.path, "de otro");
    const status = await chatStatus({ ...system, channels: async () => [channel("uno")] });
    assert.match(status.why, /es de otro programa y no lo he tocado/, platform);
    assert.equal(status.timer, false);
    await stopListening(system);
    assert.equal(await readFile(file.path, "utf8"), "de otro");
    assert.deepEqual(ran.filter((line) => !line.startsWith("loginctl")), [], platform);
  }
});

test("con un canal y nadie escuchando, el estado repone el temporizador; quitarlo no deja nada", async (t) => {
  const { env, directory, channel } = await scene(t);
  for (const platform of ["linux", "darwin", "win32"]) {
    const ran = [];
    const run = (command, args) => { ran.push([command, ...args].join(" ")); return { code: 0, stdout: "Linger=yes\n", stderr: "" }; };
    await mkdir(chatPaths(env).home, { recursive: true });
    const system = { env, platform, home: join(directory, platform), run };
    const status = await chatStatus({ ...system, channels: async () => [channel("uno")] });
    assert.deepEqual([status.listening, status.repaired], [false, true], platform);
    assert.ok(ran.some((line) => /nilo-chat-listen\.timer|dev\.nilo\.chat|Nilo\\chat/.test(line)), platform);
    assert.equal((await chatStatus({ ...system, channels: async () => [channel("uno")], env: { ...env, NILO_WAKE_DISABLED: "1" } })).disabled, true);
    const stopped = [];
    await writeFile(join(chatPaths(env).home, "listener.json"), JSON.stringify({ pid: process.pid, host: hostname(), heartbeat_at: new Date().toISOString(), channels: {} }));
    await stopListening({ ...system, stop: (pid) => stopped.push(pid) });
    assert.deepEqual(stopped, [process.pid], "quitar el temporizador no basta: también para a quien escucha");
    const [file] = chatTimer({ platform, home: system.home, niloHome: env.NILO_HOME }).files;
    await assert.rejects(readFile(file.path), /ENOENT/);
  }
  const failing = await chatStatus({ env, platform: "win32", channels: async () => [channel("uno")], run: () => ({ code: 1, stdout: "", stderr: "acceso denegado" }) });
  assert.match(failing.why, /no pude volver a ponerlo: .*acceso denegado/);
  assert.equal((await chatStatus({ env, channels: async () => [] })).connected, false);
});
