import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFile, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { syncAgentIntegration } from "#agents/hooks";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { recordSessionUsage } from "#runtime/session-usage";
import { readUsage } from "#runtime/usage-ledger";
import { handlerOf } from "./support/hook-entry.mjs";

/**
 * El consumo de la sesión principal (F1, 22.1.0): el hook Stop de cada
 * anfitrión deja su medición en el registro al terminar cada turno, y el
 * registro se queda con la última.
 */

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "nilo-session-usage-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "uso" }));
  await syncAgentIntegration({ project: root, apply: true });
  return root;
}

function runHook(root, file, input, env = {}) {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [join(root, ".Nilo", "hooks", file)], { cwd: root, env: { ...process.env, ...env } },
      (error, stdout) => resolve({ error, stdout }));
    child.stdin.end(JSON.stringify(input));
  });
}

const response = (id, model, usage) => JSON.stringify({ type: "assistant", message: { id, model, usage, content: [] } });

test("Claude: cada turno deja su medición con lo acumulado y la sesión cuenta una vez, con su último uso y su modelo", async (t) => {
  const root = await fixture(t);
  const settings = JSON.parse(await readFile(join(root, ".claude", "settings.local.json"), "utf8"));
  assert.equal(settings.hooks.Stop.filter((entry) => /claude-usage-hook\.mjs/.test(handlerOf(entry.hooks[0]))).length, 1, "el sync instala el hook en Stop");

  const transcript = join(root, "sesion.jsonl");
  await writeFile(transcript, `${response("m1", "claude-opus-5-5", { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100 })}\n`);
  const input = { hook_event_name: "Stop", session_id: "s-uso-1", transcript_path: transcript, stop_hook_active: false };
  const first = await runHook(root, "claude-usage-hook.mjs", input);
  assert.equal(first.error, null);
  assert.equal(first.stdout, "", "un hook que sólo mide no dice nada: nunca bloquea");
  await appendFile(transcript, `${response("m2", "claude-sonnet-5-5", { input_tokens: 1, output_tokens: 2, cache_creation_input_tokens: 30 })}\n`);
  await runHook(root, "claude-usage-hook.mjs", input);

  const [session, ...rest] = await readUsage(root, { source: "session" });
  assert.equal(rest.length, 0, "dos turnos, una ejecución");
  assert.deepEqual([session.key, session.provider, session.role, session.model, session.turns], ["session:s-uso-1", "claude", "orchestrator", "claude-sonnet-5-5", 2]);
  assert.deepEqual(session.tokens, { input: 11, output: 7, cache_read: 100, cache_write: 30, reasoning: 0 });

  // En el proceso de un agente externo que Nilo invocó no es el orchestrator: no mide (lo mide el cierre de su run).
  await runHook(root, "claude-usage-hook.mjs", { ...input, session_id: "s-externa" }, { NILO_EXTERNAL_RUN: "ext-1-ab" });
  assert.equal((await readUsage(root, { session: "s-externa" })).length, 0);
});

test("sin transcript la sesión queda sin medir con su motivo; sin session_id no se registra nada; un anfitrión desconocido es un error", async (t) => {
  const root = await fixture(t);
  const result = await recordSessionUsage({ project: root, host: "claude", input: { session_id: "s-sin" } });
  assert.deepEqual([result.line.tokens, result.line.unmeasured], [null, "el hook Stop de Claude Code no dio transcript_path"]);
  assert.deepEqual(await recordSessionUsage({ project: root, host: "claude", input: {} }), { recorded: false, reason: "sin session_id" });
  await assert.rejects(() => recordSessionUsage({ project: root, host: "otro", input: { session_id: "x" } }), /USAGE-HOST/);
  // Un hook roto nunca rompe la sesión.
  assert.equal((await runHook(root, "claude-usage-hook.mjs", { session_id: "s-roto", transcript_path: join(root, "no-existe.jsonl") })).error, null);
});

// El rollout de Codex 0.159.0, recortado: su contexto de turno con el modelo y dos token_count acumulados.
const rollout = (outputs) => [
  JSON.stringify({ timestamp: "2026-11-22T05:07:31.787Z", type: "session_meta", payload: { session_id: "01a201a6-fefa-78a0-9d93-894526c34e86" } }),
  JSON.stringify({ type: "turn_context", payload: { turn_id: "t-1", model: "gpt-6.1-terra", effort: "medium" } }),
  ...outputs.map((output) => JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: {
    total_token_usage: { input_tokens: 19617, cached_input_tokens: 13696, cache_write_input_tokens: 0, output_tokens: output, reasoning_output_tokens: 2, total_tokens: 19617 + output },
    last_token_usage: { input_tokens: 1, output_tokens: 1 }, model_context_window: 475000 }, rate_limits: { primary: { used_percent: 0 } } } })),
  JSON.stringify({ type: "event_msg", payload: { type: "task_complete", turn_id: "t-1", last_agent_message: "ok" } }),
].join("\n");

test("Codex: su Stop nombra el transcript de la sesión y su último token_count da lo acumulado, con el modelo del turno (F3)", async (t) => {
  const root = await fixture(t);
  const hooks = JSON.parse(await readFile(join(root, ".codex", "hooks.json"), "utf8"));
  assert.equal(hooks.hooks.Stop.filter((entry) => /codex-usage-hook\.mjs/.test(handlerOf(entry.hooks[0]))).length, 1, "el sync lo instala en el Stop de Codex");
  const transcript = join(root, "rollout.jsonl");
  await writeFile(transcript, rollout([3, 5]));
  // La entrada del esquema stop.command.input de Codex 0.159.0.
  const input = { hook_event_name: "Stop", session_id: "01a201a6-fefa", turn_id: "t-1", cwd: root, model: "gpt-6.1-terra", permission_mode: "default",
    stop_hook_active: false, last_assistant_message: "ok", transcript_path: transcript };
  assert.equal((await runHook(root, "codex-usage-hook.mjs", input)).error, null);
  const [session] = await readUsage(root, { source: "session", provider: "codex" });
  assert.deepEqual([session.key, session.model, session.turns], ["session:01a201a6-fefa", "gpt-6.1-terra", 1]);
  assert.deepEqual(session.tokens, { input: 5921, output: 5, cache_read: 13696, cache_write: 0, reasoning: 2 });
});

test("Codex sin transcript, con uno ilegible o sin token_count queda sin medir, y el motivo dice qué falta (F3)", async (t) => {
  const root = await fixture(t);
  const reasons = [];
  for (const [id, transcript] of [["sin", null], ["roto", join(root, "no-existe.jsonl")], ["vacio", join(root, "vacio.jsonl")]]) {
    if (id === "vacio") await writeFile(transcript, rollout([]).split("\n").filter((line) => !line.includes("token_count")).join("\n"));
    const { line } = await recordSessionUsage({ project: root, host: "codex", input: { session_id: `s-${id}`, model: "gpt-6.1-terra", transcript_path: transcript } });
    assert.equal(line.tokens, null);
    assert.equal(line.model, "gpt-6.1-terra", "el modelo que da el hook");
    reasons.push(line.unmeasured);
  }
  assert.match(reasons[0], /no dio transcript_path/);
  assert.match(reasons[1], /no se pudo leer el transcript de Codex/);
  assert.match(reasons[2], /no trae ningún token_count/);
});
