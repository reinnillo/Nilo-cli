import { chmod, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/**
 * CLIs falsas de otros proveedores para probar los agentes externos sin gastar
 * la cuenta de nadie. Cada una es un shim con el nombre de la CLI (`codex.cmd` en
 * Windows, como las de npm; un script `sh` en POSIX) que llama a un programa de
 * Node. Con `--version` imprime su versión; si no, deja en `FAKE_CLI_LOG/<cli>.json`
 * sus argumentos, cwd, stdin, pid y la variable de entorno del run, escribe su último
 * mensaje en `-o` si se lo pasan, y obedece `FAKE_CLI_EXIT`, `FAKE_CLI_SLEEP_MS`
 * y `FAKE_CLI_WRITE` (un fichero que crea en su cwd). `sandbox -- …` es la
 * comprobación del aislamiento: sale con `FAKE_CLI_SANDBOX_EXIT` (0 por defecto)
 * y, si falla, con el error de bubblewrap de #97. `login status` y `auth status`
 * dicen la sesión (`FAKE_CLI_LOGGED_OUT` la cierra). `FAKE_CLI_BAD_TOKEN` es un trozo de un token de Claude que la petición
 * rechaza aunque `auth status` lo dé por bueno, como hace 2.1.355 (MC4, 1.7.3).
 *
 * `/usage` contesta el cupo como 2.1.355 (CU1, 1.7.4), y su versión es ésa salvo `FAKE_CLI_VERSION`. `FAKE_CLI_USAGE` es un
 * JSON de trozo de token (o `default`, sin token) a `[5 horas, semana]` en tanto por ciento, o a `"spent"`, que imita a una
 * CLI que manda la orden al modelo; una cuenta que no está no da su cupo. Cada pregunta deja una línea en `usage.log`.
 *
 * La salida imita la estructurada de cada CLI, contrastada en Codex 0.159.0 y
 * Claude 2.1.322 (K1, 21.3.0): con `--json`, los eventos JSONL de Codex (su
 * `thread_id`); con `--output-format json`, el resultado JSON de Claude (el
 * `session_id` de `--session-id` o `--resume`). `FAKE_CLI_ERROR` hace que el run
 * termine con el error que cada una daría (el uso que informan imita el de Claude 2.1.327 y Codex
 * 0.159.0, F2, 22.1.0): `exhausted`, `auth`, `unavailable` o
 * `unknown`. `FAKE_CLI_STDERR` añade una línea a stderr, como el `AuthRequired`
 * de un MCP ajeno que Codex imprime en un run sano.
 *
 * Con `--output-format stream-json` va contando como un turno de chat (CH1, 1.7.5): la sesión, un paso, lo que recibió y el
 * resultado; Codex con `FAKE_CLI_STEPS` cuenta también su orden. Cada arranque deja una línea en `calls.jsonl`. `FAKE_CLI_FACT`
 * es lo que contestan de una sesión: `missing` (no la guardaron) o `taken` (ya existe), una sola vez. `FAKE_CLI_CHILD` arranca
 * un hijo que dura y deja su pid en ese fichero. Con `--input-format stream-json` empieza con el primer mensaje y lee los
 * demás como Claude 2.1.355 (ML2, 1.8.0): al acabar el paso o, si ya terminó, como otro encargo; cada uno deja una línea en
 * `heard.jsonl`. `FAKE_CLI_DEAF` no lee ninguno. `app-server` contesta a `hooks/list` con la lista del fichero `FAKE_CODEX_HOOKS`
 * (CD1, 1.8.6), con `mute` se queda callado y, sin él, no conoce la orden, como un Codex antiguo. `FAKE_CLI_HOLD` es un fichero: no acaba mientras exista.
 */
const PROGRAM = String.raw`
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
const [name, ...args] = process.argv.slice(2);
if (args[0] === "sandbox") {
  const code = Number(process.env.FAKE_CLI_SANDBOX_EXIT ?? 0);
  if (code) console.error("bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted");
  else console.log("v99.0.0");
  process.exit(code);
}
if (args[0] === "app-server") {
  if (!process.env.FAKE_CODEX_HOOKS) { console.error("error: unrecognized subcommand 'app-server'"); process.exit(2); }
  if (process.env.FAKE_CODEX_HOOKS === "mute") setInterval(() => {}, 1000);
  let asked = "";
  process.stdin.setEncoding("utf8").on("data", (chunk) => {
    asked += chunk;
    const lines = asked.split("\n");
    asked = lines.pop();
    for (const line of lines.filter(Boolean)) {
      const { id, method, params } = JSON.parse(line);
      if (method === "initialize") console.log(JSON.stringify({ id, result: { userAgent: "nilo/9.9.9" } }));
      if (method === "hooks/list" && process.env.FAKE_CODEX_HOOKS !== "mute") console.log(JSON.stringify({ id, result: { data: [{ cwd: params.cwds[0], hooks: JSON.parse(readFileSync(process.env.FAKE_CODEX_HOOKS, "utf8")), warnings: [], errors: [] }] } }));
    }
  });
  process.stdin.on("end", () => process.exit(0));
  await new Promise(() => {});
}
if (args.includes("--version")) { console.log(name + "-fake " + (process.env.FAKE_CLI_VERSION ?? "9.9.9")); process.exit(0); }
if (args.includes("/usage")) {
  const token = process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null;
  if (process.env.FAKE_CLI_LOG) { mkdirSync(process.env.FAKE_CLI_LOG, { recursive: true }); appendFileSync(join(process.env.FAKE_CLI_LOG, "usage.log"), (process.env.NILO_ACCOUNT_CLAUDE ?? "sin marca") + "\n"); }
  const known = Object.entries(JSON.parse(process.env.FAKE_CLI_USAGE ?? "{}")).find(([key]) => (token === null ? key === "default" : token.includes(key)))?.[1] ?? null;
  const zero = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  const at = (hours) => new Date(Math.ceil(Date.now() / 3600000) * 3600000 + hours * 3600000).toISOString().replace(".000Z", "+00:00");
  console.log(JSON.stringify({ type: "system", subtype: "init", claude_code_version: "2.1.355" }));
  console.log(JSON.stringify({ type: "assistant", message: { model: "<synthetic>", usage: zero, content: [] }, ...(Array.isArray(known) ? { usage_report: { rate_limits: { limits: [
    { kind: "session", group: "session", percent: known[0], resets_at: at(known[2] ?? 3) }, { kind: "weekly_all", group: "weekly", percent: known[1], resets_at: at(known[3] ?? 96) },
    { kind: "weekly_opus", group: "weekly", percent: 99, resets_at: at(96) }] } } } : {}) }));
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: known === "spent" ? 1 : 0, total_cost_usd: known === "spent" ? 0.1 : 0,
    usage: known === "spent" ? { ...zero, input_tokens: 900, output_tokens: 30 } : zero, modelUsage: {}, result: "" }));
  process.exit(0);
}
const loggedOut = process.env.FAKE_CLI_LOGGED_OUT === "1";
if (args[0] === "login" && args[1] === "status") { console.log(loggedOut ? "Not logged in" : "Logged in using ChatGPT"); process.exit(loggedOut ? 1 : 0); }
if (args[0] === "auth" && args[1] === "status") { console.log(JSON.stringify({ loggedIn: !loggedOut, authMethod: "claude.ai", orgId: process.env.FAKE_CLI_ORG ?? process.env.CLAUDE_CONFIG_DIR ?? "org-default", ...(process.env.FAKE_CLI_EMAIL ? { email: process.env.FAKE_CLI_EMAIL } : {}) })); process.exit(0); }
const after = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null);
const resumed = args[0] === "exec" && args[1] === "resume" ? args.find((value) => /^[0-9a-f]{8}-[0-9a-f-]+$/.test(value)) ?? args[2] : after("--resume");
const live = after("--input-format") === "stream-json";
const inbox = [];
let stdin = "";
let begun = false;
let closed = false;
let wake = () => {};
const begin = () => { if (!live || (!begun && inbox.length)) { begun = true; work(live ? inbox.shift() : { text: stdin }); } };
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  stdin += chunk;
  if (!live) return;
  const lines = stdin.split("\n");
  stdin = lines.pop();
  for (const line of lines.filter(Boolean)) { const { uuid, message } = JSON.parse(line); inbox.push({ uuid, text: message.content.map((block) => block.text).join("") }); }
  if (!begun) begin();
  wake();
});
process.stdin.on("end", () => { closed = true; if (!live) begin(); wake(); });
async function work({ uuid: first, text: stdin }) {
  const log = process.env.FAKE_CLI_LOG;
  if (log) { mkdirSync(log, { recursive: true }); writeFileSync(join(log, name + ".json"), JSON.stringify({ args, cwd: process.cwd(), stdin, pid: process.pid, run: process.env.NILO_EXTERNAL_RUN ?? null, role_agent: process.env.NILO_ROLE_AGENT ?? null, unattended: process.env.NILO_UNATTENDED ?? null, token: process.env.CLAUDE_CODE_OAUTH_TOKEN ? "set" : null,
    credentials: Object.fromEntries(["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "CODEX_API_KEY", "OPENAI_API_KEY"].filter((key) => process.env[key]).map((key) => [key, process.env[key]])),
    account: { claude: process.env.NILO_ACCOUNT_CLAUDE ?? null, codex: process.env.NILO_ACCOUNT_CODEX ?? null } })); }
  if (log) appendFileSync(join(log, "calls.jsonl"), JSON.stringify({ name, args, cwd: process.cwd(), stdin, chat: process.env.NILO_CHAT ?? null, at: Date.now() }) + "\n");
  const streams = after("--output-format") === "stream-json";
  // Una copia estrena código (contrastado con 2.1.355 el 2026-12-25).
  const session = args.includes("--fork-session") ? randomUUID() : after("--session-id") ?? resumed;
  const say = (event) => console.log(JSON.stringify(event));
  const fact = process.env.FAKE_CLI_FACT;
  if (fact && !existsSync(join(log, "fact"))) {
    writeFileSync(join(log, "fact"), fact);
    if (fact === "taken") console.error("Error: Session ID " + after("--session-id") + " is already in use.");
    else if (name === "codex") console.error("Error: thread/resume: thread/resume failed: no rollout found for thread id " + resumed + " (code -32600)");
    else { say({ type: "result", subtype: "error_during_execution", is_error: true, session_id: resumed, num_turns: 0 }); console.error("No conversation found with session ID: " + resumed); }
    process.exit(1);
  }
  if (streams) say({ type: "system", subtype: "init", session_id: session });
  const replay = ({ uuid, text }) => say({ type: "user", isReplay: true, uuid, message: { role: "user", content: [{ type: "text", text }] } });
  const hear = () => { if (!process.env.FAKE_CLI_DEAF) for (const message of inbox.splice(0)) { replay(message); if (log) appendFileSync(join(log, "heard.jsonl"), JSON.stringify({ pid: process.pid, text: message.text, at: Date.now() }) + "\n"); } };
  if (live) replay({ uuid: first, text: stdin });
  if (process.env.FAKE_CLI_CHILD) writeFileSync(process.env.FAKE_CLI_CHILD, String(spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore" }).pid));
  const sleep = Number(process.env.FAKE_CLI_SLEEP_MS ?? 0);
  if (sleep) await new Promise((done) => setTimeout(done, sleep));
  while (process.env.FAKE_CLI_HOLD && existsSync(process.env.FAKE_CLI_HOLD)) await new Promise((done) => setTimeout(done, 20));
  if (live) hear();
  if (process.env.FAKE_CLI_WRITE) writeFileSync(resolve(process.env.FAKE_CLI_WRITE), "producido por " + name);
  const badToken = process.env.FAKE_CLI_BAD_TOKEN && (process.env.CLAUDE_CODE_OAUTH_TOKEN ?? "").includes(process.env.FAKE_CLI_BAD_TOKEN);
  const failure = badToken ? "auth" : process.env.FAKE_CLI_ERROR ?? null;
  const reset = Number(process.env.FAKE_CLI_RESET_EPOCH ?? Math.floor(Date.now() / 1000) + 3600);
  const output = args.indexOf("-o");
  if (output >= 0 && !failure) writeFileSync(resolve(args[output + 1]), "mensaje final de " + name);
  if (args.includes("--json")) {
    const codex = { exhausted: "You've hit your usage limit. Upgrade to Pro or try again in 2 hours 30 minutes.",
      auth: "unexpected status 401 Unauthorized: Your access token could not be refreshed", unavailable: "unexpected status 503 Service Unavailable",
      unknown: "algo raro que ninguna clase reconoce" };
    console.log(JSON.stringify({ type: "thread.started", thread_id: resumed ?? process.env.FAKE_CLI_THREAD ?? "0199aaaa-1111-7222-8333-444455556666" }));
    console.log(JSON.stringify({ type: "turn.started" }));
    if (process.env.FAKE_CLI_STEPS) say({ type: "item.started", item: { id: "item_9", type: "command_execution", command: "/bin/bash -lc 'ls " + process.cwd() + "/docs'" } });
    if (failure) {
      console.log(JSON.stringify({ type: "error", message: codex[failure] }));
      console.log(JSON.stringify({ type: "turn.failed", error: { message: codex[failure] } }));
    } else {
      console.log(JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: "mensaje final de " + name } }));
      console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1200, cached_input_tokens: 1000, cache_write_input_tokens: 0, output_tokens: 30, reasoning_output_tokens: 10 } }));
    }
  } else if (after("--output-format") === "json" || streams) {
    const claude = { exhausted: [429, "Claude AI usage limit reached|" + reset], auth: [401, "Invalid API key · Please run /login"],
      unavailable: [529, "API Error: Overloaded"],
      // Contrastado con Claude Code 2.1.357 el 2026-12-24: sin estado HTTP, y lo dice también un mensaje suyo marcado como error.
      session: [null, "Failed to authenticate: OAuth session expired and could not be refreshed"], unknown: [null, "algo raro que ninguna clase reconoce"] };
    const [status, text] = failure ? claude[failure] : [null, "salida de " + name];
    if (streams) {
      say({ type: "evento_que_nadie_conoce", dato: 1 });
      say({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", name: "Read", input: { file_path: join(process.cwd(), "docs", "a.md") } }] } });
      say({ type: "assistant", parent_tool_use_id: "toolu_1", message: { content: [{ type: "text", text: "lo dice un subagente" }] } });
      if (failure) say({ type: "assistant", parent_tool_use_id: null, error: "authentication_failed", message: { model: "<synthetic>", content: [{ type: "text", text }] } });
      else say({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: process.env.FAKE_CLI_SAYS ?? text }] } });
    }
    const result = () => console.log(JSON.stringify({ type: "result", subtype: failure ? "error_during_execution" : "success", is_error: Boolean(failure),
      api_error_status: status, result: text, session_id: session ?? null, num_turns: 2, duration_ms: 4200, total_cost_usd: 0.05,
      usage: { input_tokens: 5, cache_creation_input_tokens: 300, cache_read_input_tokens: 700, output_tokens: 40 },
      modelUsage: { "claude-opus-5-5": { inputTokens: 5, outputTokens: 40, cacheReadInputTokens: 700, cacheCreationInputTokens: 300, thinkingTokens: 0, costUSD: 0.049 },
        "claude-haiku-5-5": { inputTokens: 100, outputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, thinkingTokens: 0, costUSD: 0.001 } } }));
    result();
    while (live && !failure) {
      if (inbox.length && !process.env.FAKE_CLI_DEAF) { hear(); say({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "atiendo lo último" }] } }); result(); }
      else if (closed) break;
      else await new Promise((done) => { wake = done; });
    }
  } else console.log("salida de " + name);
  console.error("progreso de " + name);
  if (process.env.FAKE_CLI_STDERR) console.error(process.env.FAKE_CLI_STDERR);
  process.exit(failure ? 1 : Number(process.env.FAKE_CLI_EXIT ?? 0));
}
`;

/** Un directorio con las CLIs falsas `names` y un entorno cuyo PATH sólo las encuentra a ellas (y lo que el sistema necesita). */
export async function fakeClis(directory, names) {
  const bin = join(directory, "bin");
  await mkdir(bin, { recursive: true });
  const program = join(directory, "fake-cli.mjs");
  await writeFile(program, PROGRAM, "utf8");
  const windows = process.platform === "win32";
  for (const name of names) {
    if (windows) await writeFile(join(bin, `${name}.cmd`), `@"${process.execPath}" "${program}" ${name} %*\r\n`, "utf8");
    else {
      await writeFile(join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${program}" ${name} "$@"\n`, "utf8");
      await chmod(join(bin, name), 0o755);
    }
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "PATH"));
  const system = windows ? [join(process.env.SystemRoot ?? "C:\\Windows", "System32")] : ["/usr/bin", "/bin"];
  env.PATH = [bin, ...system].join(windows ? ";" : ":");
  env.FAKE_CLI_LOG = join(directory, "log");
  return { bin, env, log: (name) => join(directory, "log", `${name}.json`), dirname: dirname(program) };
}
