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
  assert.equal(settings.hooks.Stop.filter((entry) => /claude-usage-hook\.mjs/.test(entry.hooks[0].command)).length, 1, "el sync instala el hook en Stop");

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
