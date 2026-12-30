import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { killTree } from "#core/processes";
import { proyecto } from "./code-cycle.mjs";

/**
 * El Codex de verdad contra un modelo falso (CD2, 1.8.6): lo que las simulaciones no ven es lo que Codex hace con lo que un hook
 * contesta. Sin cuenta y sin red: el modelo es un servidor de esta máquina que devuelve las herramientas que la prueba dice, y
 * `CODEX_HOME`, `NILO_HOME` y la carpeta temporal son de la prueba. Se omite donde no hay Codex.
 */
const NILO_BIN = fileURLToPath(new URL("../../bin/nilo.mjs", import.meta.url));
const windows = process.platform === "win32";

/** Por qué no se puede hacer el recorrido aquí, o `false`. */
export const withoutCodex = process.env.NILO_TEST_REAL_CODEX ? false : "este equipo no tiene Codex instalado";

/** Lo que contesta el modelo en cada petición sale de `reply(body)`: elementos de la Responses API. */
async function fakeModel(reply) {
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => { raw += chunk; });
    request.on("end", async () => {
      if (request.method !== "POST" || !request.url.includes("responses")) { response.writeHead(200, { "content-type": "application/json" }); response.end('{"models":[],"data":[]}'); return; }
      const items = await reply(JSON.parse(raw));
      response.writeHead(200, { "content-type": "text/event-stream" });
      const say = (event) => response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      say({ type: "response.created", response: { id: "r" } });
      items.forEach((item, index) => { say({ type: "response.output_item.added", output_index: index, item }); say({ type: "response.output_item.done", output_index: index, item }); });
      say({ type: "response.completed", response: { id: "r", usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } });
      response.end();
    });
  });
  await new Promise((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  return { port: server.address().port, close: () => server.close() };
}

let calls = 0;
export const says = (text) => ({ type: "message", role: "assistant", id: `m${calls += 1}`, content: [{ type: "output_text", text }] });
/** Un parche de `apply_patch`, que en Codex es una herramienta de texto libre. */
export const patches = (text) => ({ type: "custom_tool_call", id: `p${calls += 1}`, call_id: `c${calls}`, name: "apply_patch", input: text });
export const uses = (name, given, more = {}) => ({ type: "function_call", id: `f${calls += 1}`, call_id: `c${calls}`, name, ...more, arguments: JSON.stringify(given) });

/** Un `codex app-server` y cómo hablarle. `asked` son las preguntas que haría a su usuario; contesta `answer()`. */
function appServer({ cwd, env, answer }) {
  const codex = process.env.NILO_TEST_REAL_CODEX;
  const child = windows ? spawn(`"${codex}" app-server`, { cwd, env, shell: true, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] })
    : spawn(codex, ["app-server"], { cwd, env, detached: true, stdio: ["pipe", "pipe", "ignore"] });
  const waiting = new Map();
  const events = [];
  const asked = [];
  let pending = "";
  let count = 0;
  const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
  child.stdin.on("error", () => {});
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop();
    for (const line of lines.filter((entry) => entry.trim())) {
      const message = JSON.parse(line);
      if (message.id !== undefined && message.method) { asked.push(message.params); send({ id: message.id, result: { decision: answer() } }); }
      else if (message.id !== undefined) { waiting.get(message.id)?.(message); waiting.delete(message.id); }
      else events.push(message);
    }
  });
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = count += 1;
    waiting.set(id, (message) => (message.error ? reject(new Error(`${method}: ${message.error.message}`)) : resolve(message.result)));
    send({ id, method, params });
  });
  /** Espera a que lo diga la conversación `thread`: los agentes que abre tienen la suya, y también la terminan. */
  const until = async (method, thread, ms = 180_000) => {
    for (const from = Date.now(); Date.now() - from < ms;) {
      if (events.some((event) => event.method === method && event.params?.threadId === thread)) return;
      await new Promise((resolve) => { setTimeout(resolve, 25); });
    }
    throw new Error(`Codex no dijo ${method} en ${ms / 1000} s`);
  };
  return { request, until, events, asked, async open() { await request("initialize", { clientInfo: { name: "nilo-prueba", title: null, version: "1" }, capabilities: null }); send({ method: "initialized" }); },
    close: () => killTree(child).catch(() => {}) };
}

/**
 * Un proyecto con Nilo, un remoto suyo en la misma máquina y un Codex abierto en él con `sandbox` y `approval`. `approve` aprueba
 * los hooks como lo haría el propietario en /hooks, con la huella que da Codex. `answer` es lo que contesta a cada pregunta.
 */
export async function realCodex(t, { sandbox = "danger-full-access", approval = "on-request", approve = true, answer = "accept", config = "" } = {}) {
  const base = await mkdtemp(join(tmpdir(), "nilo-codex-real-"));
  const [home, bin, temporary] = ["codex", "bin", "tmp"].map((name) => join(base, name));
  for (const path of [home, bin, temporary]) await mkdir(path);
  const root = await proyecto(base, "proyecto");
  const remote = join(base, "remoto.git");
  execFileSync("git", ["init", "-q", "--bare", remote]);
  execFileSync("git", ["remote", "add", "lejos", remote], { cwd: root });
  if (windows) await writeFile(join(bin, "nilo.cmd"), `@"${process.execPath}" "${NILO_BIN}" %*\r\n`);
  else { await writeFile(join(bin, "nilo"), `#!/bin/sh\nexec "${process.execPath}" "${NILO_BIN}" "$@"\n`); await chmod(join(bin, "nilo"), 0o755); }
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(PATH|TEMP|TMP|TMPDIR|NILO_ASK_CODEX|NILO_SESSION_WAIT_MS|CLAUDECODE|CODEX_\w+)$/i.test(key)));
  // La PowerShell de la tienda de Windows no arranca dentro del encierro sin permisos de administrador.
  const path = process.env.PATH.split(delimiter).filter((entry) => !/WindowsApps/i.test(entry));
  Object.assign(env, { PATH: [bin, dirname(process.env.NILO_TEST_REAL_CODEX), ...path].join(delimiter), CODEX_HOME: home, NILO_HOME: join(base, "nilo"), TEMP: temporary, TMP: temporary, TMPDIR: temporary });
  let next = [];
  const seen = [];
  // Lo que hace cada agente que se abra: los pasos de `agents` cuyo texto lleva su encargo. Quien lo abrió lo tiene en su propia llamada.
  const agents = [];
  const agentSteps = (input) => (input.some((item) => item.type === "function_call" && item.name.endsWith("spawn_agent")) ? null
    : agents.find(({ about }) => input.some((item) => item.type !== "function_call_output" && JSON.stringify(item).includes(about))) ?? null);
  const model = await fakeModel(async (body) => {
    const agent = agentSteps(body.input);
    if (!agent) seen.push(body); else agent.seen = body.input;
    const step = (agent?.steps ?? next).shift();
    return step ? [typeof step === "function" ? await step(body) : step] : [says("listo")];
  });
  const settings = `model = "gpt-5.5"\nmodel_provider = "falso"\ncheck_for_update_on_startup = false\n${config}\n[analytics]\nenabled = false\n\n[model_providers.falso]\nname = "falso"\nbase_url = "http://127.0.0.1:${model.port}/v1"\nwire_api = "responses"\nrequest_max_retries = 0\nstream_max_retries = 0\n\n`
    + `[windows]\nsandbox = "unelevated"\n\n[projects.'${root}']\ntrust_level = "trusted"\n`;
  await writeFile(join(home, "config.toml"), settings);
  const open = async () => { const server = appServer({ cwd: root, env, answer: () => answer }); await server.open(); return server; };
  if (approve) {
    const server = await open();
    const { data } = await server.request("hooks/list", { cwds: [root] });
    await server.close();
    await writeFile(join(home, "config.toml"), settings + data[0].hooks.map((hook) => `\n[hooks.state.'${hook.key}']\ntrusted_hash = "${hook.currentHash}"\n`).join(""));
  }
  // Codex lee las reglas al abrir la conversación, y Nilo compara su fecha con la de ella.
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  const server = await open();
  t.after(async () => { await server.close(); model.close(); await rm(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }); });
  const { thread } = await server.request("thread/start", { cwd: root, sandbox, approvalPolicy: approval });
  /** Un turno en el que el modelo pide `steps`, uno por petición. Devuelve lo que el modelo tiene delante al acabar. */
  const turn = async (...steps) => {
    next = steps;
    server.events.length = 0;
    await server.request("turn/start", { threadId: thread.id, input: [{ type: "text", text: "sigue", text_elements: [] }] });
    await server.until("turn/completed", thread.id);
    return seen.at(-1).input;
  };
  /** Una orden de shell: lo que el modelo lee de ella y las preguntas que Codex le hizo al usuario. */
  const run = async (command, more = {}) => {
    const before = server.asked.length;
    const input = await turn(uses("exec_command", { cmd: command, yield_time_ms: 30_000, ...more }));
    const at = input.findLastIndex((item) => item.type === "function_call_output");
    const last = input.findLastIndex((item) => item.type === "function_call");
    return { output: String(input[at]?.output), said: JSON.stringify(input.slice(last)), asked: server.asked.slice(before) };
  };
  /** Resume la conversación, como cuando se llena. */
  const compact = async () => {
    server.events.length = 0;
    await server.request("thread/compact/start", { threadId: thread.id });
    await server.until("turn/completed", thread.id);
  };
  return { base, root, remote, env, home, thread: thread.id, server, seen, agents, turn, run, compact };
}
