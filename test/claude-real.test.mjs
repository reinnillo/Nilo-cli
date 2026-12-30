import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { proyecto } from "./support/code-cycle.mjs";

/**
 * HK1 (1.8.6) con el Claude Code de verdad y un servidor falso en esta máquina: qué llega al modelo al compactar, y no lo que
 * escribe el hook. Sin cuenta ni red: la llave es inventada y su carpeta, de la prueba. Se omite donde no está el programa.
 */
const CLAUDE = process.env.NILO_TEST_REAL_CLAUDE;
const windows = process.platform === "win32";

/** Contesta a cada petición un texto fijo, en la forma de la Messages API, y guarda lo que recibió. */
async function fakeAnthropic() {
  const seen = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => { raw += chunk; });
    request.on("end", () => {
      if (!/\/messages(\?|$)/.test(request.url)) { response.writeHead(200, { "content-type": "application/json" }); response.end('{"input_tokens":10}'); return; }
      const body = JSON.parse(raw);
      seen.push(JSON.stringify([body.system, body.messages]));
      const text = "<summary>resumen</summary>";
      const message = { id: "m", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } };
      if (!body.stream) { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify({ ...message, content: [{ type: "text", text }], stop_reason: "end_turn" })); return; }
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of [{ type: "message_start", message }, { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
        { type: "content_block_stop", index: 0 }, { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } }, { type: "message_stop" }]) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      response.end();
    });
  });
  await new Promise((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  return { seen, url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

test("al compactar, la instrucción de Nilo está en la petición del resumen, y el estado llega una vez después", { skip: CLAUDE ? false : "este equipo no tiene Claude Code instalado" }, async (t) => {
  const base = await mkdtemp(join(tmpdir(), "nilo-claude-real-"));
  const root = await proyecto(base, "proyecto");
  const home = join(base, "claude");
  await mkdir(home);
  const model = await fakeAnthropic();
  t.after(async () => { model.close(); await rm(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }); });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CLAUDE|ANTHROPIC|NILO_(?!TEST))/i.test(key)));
  Object.assign(env, { CLAUDE_CONFIG_DIR: home, NILO_HOME: join(base, "nilo"), ANTHROPIC_BASE_URL: model.url, ANTHROPIC_API_KEY: "sk-ant-inventada", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" });
  const session = randomUUID();
  /** Lo que el modelo recibe en un turno de la misma conversación. */
  const turn = (text, ...flags) => new Promise((resolve, reject) => {
    const from = model.seen.length;
    const args = ["-p", "--output-format", "json", ...flags];
    const child = windows ? spawn(`"${CLAUDE}" ${args.join(" ")}`, { cwd: root, env, shell: true, windowsHide: true }) : spawn(CLAUDE, args, { cwd: root, env });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { output += chunk; });
    child.once("error", reject);
    child.once("close", (code) => (code === 0 ? resolve(model.seen.slice(from)) : reject(new Error(output.slice(0, 1_000)))));
    child.stdin.end(text);
  });
  await turn("hola", "--session-id", session);
  const asked = await turn("/compact", "--resume", session);
  const summary = asked.filter((body) => body.includes("Keep in the summary what Nilo does not know"));
  assert.equal(summary.length, 1, `la petición del resumen lleva la instrucción: ${asked.length} peticiones`);
  const after = (await turn("sigue", "--resume", session)).at(-1);
  assert.equal(after.match(/<nilo-(?:state|summary)/g)?.length, 1, "el estado vuelve al reabrir, una sola vez");
});
