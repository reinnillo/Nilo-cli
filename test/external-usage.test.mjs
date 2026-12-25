import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { closeExternalRun } from "#agents/external-agents";
import { externalRunDirectory, writeExternalRun } from "#agents/external-runs";
import { OUTPUT_USAGE, outputUsage } from "#runtime/usage-formats";
import { readUsage } from "#runtime/usage-ledger";

/**
 * El uso de cada run externo (F2, 22.1.0): el cierre pasa la salida de la CLI
 * por el adaptador de su formato y deja la medición en el registro, o la deja
 * sin medir con su motivo. Las muestras son salidas reales recortadas.
 */

// `claude -p --output-format json` 2.1.327: el modelo principal y el auxiliar, cada uno con su coste.
const CLAUDE = JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok", session_id: "287a9c6b-3fc1-4695-a7a5-d052c91dc97f",
  duration_ms: 2780, num_turns: 1, total_cost_usd: 0.35348769999999996,
  usage: { input_tokens: 2, cache_creation_input_tokens: 44159, cache_read_input_tokens: 0, output_tokens: 4, output_tokens_details: { thinking_tokens: 0 } },
  modelUsage: {
    "claude-haiku-5-5": { inputTokens: 1172, outputTokens: 21, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, thinkingTokens: 0, costUSD: 0.00012770000000000001 },
    "claude-opus-5-5": { inputTokens: 2, outputTokens: 4, cacheReadInputTokens: 0, cacheCreationInputTokens: 44159, thinkingTokens: 0, costUSD: 0.35335999999999995 } } });
// `codex exec --json` 0.159.0.
const CODEX = [
  '{"type":"thread.started","thread_id":"01a201a6-498f-7dd3-ac98-a832aa0306e2"}', '{"type":"turn.started"}',
  '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"ok"}}',
  '{"type":"turn.completed","usage":{"input_tokens":23259,"cached_input_tokens":13696,"cache_write_input_tokens":0,"output_tokens":5,"reasoning_output_tokens":0}}',
].join("\n");

test("los adaptadores de salida dan tokens neutrales, modelo, coste y turnos; una salida que no casa es null, nunca un error", () => {
  const claude = OUTPUT_USAGE["claude-json"](CLAUDE);
  assert.deepEqual(claude.tokens, { input: 1174, output: 25, cache_read: 0, cache_write: 44159, reasoning: 0 }, "la suma de modelUsage, también el auxiliar");
  assert.deepEqual([claude.model, claude.cost_usd, claude.turns, claude.duration_ms], ["claude-opus-5-5", 0.35348769999999996, 1, 2780]);
  assert.deepEqual(Object.keys(claude.models).sort(), ["claude-haiku-5-5", "claude-opus-5-5"]);
  const codex = OUTPUT_USAGE["codex-jsonl"](CODEX);
  assert.deepEqual(codex.tokens, { input: 9563, output: 5, cache_read: 13696, cache_write: 0, reasoning: 0 });
  assert.deepEqual([codex.model, codex.cost_usd, codex.turns], [null, null, 1], "Codex no nombra el modelo ni el coste: no se inventan");
  for (const broken of ["", "no es json", "{\"type\":\"result\"}", "[1,2]", null]) {
    assert.equal(OUTPUT_USAGE["claude-json"](broken), null, String(broken));
    assert.equal(OUTPUT_USAGE["codex-jsonl"](broken), null, String(broken));
  }
  assert.deepEqual(outputUsage(null, "Gemini", "lo que sea"), { tokens: null, unmeasured: "Gemini no tiene un formato de salida contrastado: su uso no se mide" });
  assert.deepEqual(outputUsage({ format: "codex-jsonl" }, "Codex", "{}"), { tokens: null, unmeasured: "la salida de Codex (codex-jsonl) no trajo su uso" });
});

async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-external-usage-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "project");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Uso externo" }));
  return resolveProject(created);
}

/** Un run vivo, como lo deja `external:run`, con su directorio y su `out/`. */
async function liveRun(root, provider, runId, extra = {}) {
  const out = join(externalRunDirectory(root, runId), "out");
  await mkdir(out, { recursive: true });
  return writeExternalRun(root, { schema_version: "1.0.0", run_id: runId, session_id: "S-ORQ", provider, account: "default", initiative_id: "ini",
    work_item_id: "ini/U-000", access: "read", confinement: "instructed", consent: { question_id: "Q-1" }, out: `.Nilo/runtime/external/${runId}/out`,
    status: "RUNNING", started_at: new Date(Date.now() - 5_000).toISOString(), ...extra });
}

const result = (stdout) => ({ code: 0, stdout, stderr: "", timedOut: false, error: null });

test("el cierre de un run deja su uso en el registro con proveedor, modelo, unit y final; Gemini queda sin medir con su motivo", async (t) => {
  const root = await fixture(t);
  await closeExternalRun(root, await liveRun(root, "claude", "ext-1-aa"), result(CLAUDE));
  await closeExternalRun(root, await liveRun(root, "codex", "ext-2-bb"), result(CODEX));
  await closeExternalRun(root, await liveRun(root, "gemini", "ext-3-cc"), result("respuesta en texto"));
  const runs = Object.fromEntries((await readUsage(root, { source: "external-run" })).map((entry) => [entry.run_id, entry]));
  assert.deepEqual([runs["ext-1-aa"].provider, runs["ext-1-aa"].model, runs["ext-1-aa"].unit, runs["ext-1-aa"].initiative, runs["ext-1-aa"].ending, runs["ext-1-aa"].cost_usd],
    ["claude", "claude-opus-5-5", "ini/U-000", "ini", "COMPLETED", 0.35348769999999996]);
  assert.equal(runs["ext-1-aa"].duration_ms, 2780, "la duración que informa el proveedor");
  assert.deepEqual([runs["ext-2-bb"].provider, runs["ext-2-bb"].tokens.cache_read, runs["ext-2-bb"].model], ["codex", 13696, null]);
  assert.ok(runs["ext-2-bb"].duration_ms >= 5_000, "sin la del proveedor, la del run");
  assert.deepEqual([runs["ext-3-cc"].tokens, runs["ext-3-cc"].unmeasured, runs["ext-3-cc"].ending],
    [null, "Gemini no tiene un formato de salida contrastado: su uso no se mide", "COMPLETED"]);
});

test("un run cuenta una vez aunque se cierre dos veces, y el que lo reanuda cuenta su propia invocación", async (t) => {
  const root = await fixture(t);
  const run = await liveRun(root, "codex", "ext-4-dd");
  await closeExternalRun(root, run, result(CODEX));
  await closeExternalRun(root, run, result(CODEX));
  await closeExternalRun(root, await liveRun(root, "codex", "ext-5-ee", { resumed_from: "ext-4-dd" }), result(CODEX));
  const runs = await readUsage(root, { source: "external-run" });
  assert.deepEqual(runs.map((entry) => entry.key), ["run:ext-4-dd", "run:ext-5-ee"]);
  assert.equal(runs[1].resumed_from, "ext-4-dd");
  // Un cierre que falla también deja su final, sin tokens si la salida no los trae.
  await closeExternalRun(root, await liveRun(root, "claude", "ext-6-ff"), { code: null, stdout: "", stderr: "", timedOut: true, error: null });
  const [timedOut] = await readUsage(root, { source: "external-run", provider: "claude" });
  assert.deepEqual([timedOut.ending, timedOut.tokens, timedOut.unmeasured], ["TIMED_OUT", null, "la salida de Claude (claude-json) no trajo su uso"]);
});
