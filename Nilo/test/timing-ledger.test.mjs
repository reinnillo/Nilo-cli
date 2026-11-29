import test from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordStage, recordStages, readStages, timingLedgerPath } from "#runtime/timing-ledger";
import { transcriptStages, recordTranscriptTiming } from "#runtime/transcript-timing";
import { recordSessionUsage } from "#runtime/session-usage";

const at = (second) => new Date(Date.UTC(2026, 10, 28, 12, 0, second)).toISOString();
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "nilo-stages-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("el registro serializa escritores concurrentes y conserva sólo la revisión final de cada etapa", async (t) => {
  const root = await fixture(t);
  assert.deepEqual(await readStages(root), []);
  await Promise.all(Array.from({ length: 12 }, (_, index) => recordStage(root,
    { id: `s-${index}`, kind: "test", source: "fixture", started_at: at(0) })));
  await recordStage(root, { id: "s-0", kind: "test", source: "fixture", started_at: at(0), ended_at: at(3), unit: "ini/U-001" });
  assert.equal((await readStages(root)).length, 12);
  assert.equal((await readStages(root, { unit: "ini/U-001" }))[0].duration_ms, 3000);
  assert.equal((await readStages(root, { id: "s-1" }))[0].duration_ms, null);
  await appendFile(timingLedgerPath(root), "{incomplete");
  assert.equal((await readStages(root)).length, 12, "un append sin salto final todavía no es un evento");
});

test("las fechas desconocidas son null; el registro rechaza entradas inválidas sin escribir un lote parcial", async (t) => {
  const root = await fixture(t);
  const valid = { id: "s", kind: "test", source: "fixture" };
  const unknown = await recordStage(root, valid);
  assert.deepEqual([unknown.started_at, unknown.ended_at, unknown.duration_ms, unknown.unit, unknown.delegation], [null, null, null, null, null]);
  await assert.rejects(recordStages(root, [valid, { ...valid, kind: "imaginary" }]), /TIMING-STAGE-INVALID/);
  await assert.rejects(recordStage(root, { ...valid, started_at: "bad" }), /TIMING-DATE-INVALID/);
  assert.equal((await readStages(root)).length, 1);
});

test("los extremos invertidos conservan la evidencia con duración desconocida, para cualquier fuente", async (t) => {
  const root = await fixture(t);
  for (const kind of ["claim", "model", "tool", "test", "coordination", "cycle", "wait-owner", "wait-capacity", "wait-provider", "exploration", "provider+tool"]) {
    const stage = await recordStage(root, { id: kind, kind, source: "fixture", started_at: at(5), ended_at: at(1) });
    assert.deepEqual([stage.started_at, stage.ended_at, stage.duration_ms], [at(5), at(1), null]);
    assert.match(stage.unmeasured, /precede/);
  }
});

test("las herramientas paralelas se emparejan por id entre lecturas y no atribuyen su espera al modelo", () => {
  const line = (type, second, content, id) => JSON.stringify({ type, timestamp: at(second), message: { id, content } });
  const first = transcriptStages([
    line("user", 0, "Empieza"),
    line("assistant", 2, [{ type: "tool_use", id: "a", name: "Read" }], "m1"),
    line("assistant", 2, [{ type: "tool_use", id: "b", name: "Read" }], "m1"),
  ], { provider: "claude", scope: "s" });
  assert.equal(first.stages.filter((stage) => stage.kind === "model").length, 1);
  const next = transcriptStages([
    line("user", 3, [{ type: "tool_result", tool_use_id: "b" }]),
    line("user", 5, [{ type: "tool_result", tool_use_id: "a", is_error: true }]),
    line("assistant", 7, [{ type: "text", text: "Hecho" }], "m2"),
    line("user", 8, [{ type: "tool_result", tool_use_id: "missing" }]),
    "malformed",
  ], { provider: "claude", scope: "s", state: first.state });
  assert.deepEqual(next.stages.map((stage) => [stage.kind, stage.started_at, stage.ended_at]),
    [["tool", at(2), at(3)], ["tool", at(2), at(5)], ["model", at(5), at(7)]]);
  assert.equal(next.state.pending.length, 0);
  assert.equal(next.stages[1].outcome, "FAILED");
  assert.deepEqual(transcriptStages([JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "undated" }] } })],
    { provider: "claude", scope: "s" }).stages, []);
});

test("Codex registra sólo los pares observables y conserva el resultado desconocido de sus herramientas", async (t) => {
  const root = await fixture(t);
  const transcript = join(root, "rollout.jsonl");
  const lines = [
    { type: "event_msg", timestamp: at(0), payload: { type: "task_started" } },
    { type: "response_item", timestamp: at(2), payload: { type: "function_call", call_id: "c", name: "exec_command" } },
    { type: "response_item", timestamp: at(5), payload: { type: "function_call_output", call_id: "c", output: "untrusted" } },
    { type: "response_item", timestamp: at(7), payload: { type: "message", id: "m", role: "assistant", content: [] } },
  ].map(JSON.stringify);
  await writeFile(transcript, lines.join("\n"));
  const options = { project: root, host: "codex", input: { session_id: "s", transcript_path: transcript } };
  await recordSessionUsage(options);
  const before = await readFile(timingLedgerPath(root), "utf8");
  await recordSessionUsage(options);
  assert.equal(await readFile(timingLedgerPath(root), "utf8"), before, "releer el transcript no vuelve a añadir sus etapas");
  const events = await readStages(root);
  assert.deepEqual(events.map((stage) => [stage.kind, stage.duration_ms]), [["model", 2000], ["tool", 3000], ["model", 2000]]);
  assert.equal(events[1].outcome, "REPORTED");
  assert.ok(events.every((stage) => stage.source === "codex-transcript"));
  await writeFile(transcript, `${JSON.stringify({ type: "event_msg", payload: { type: "token_count" } })}\n`);
  await recordSessionUsage({ ...options, input: { ...options.input, session_id: "no-times" } });
  assert.equal((await readStages(root)).length, 3);
});

test("el lector de transcript completo conserva una herramienta entre paradas y una última línea parcial", async (t) => {
  const root = await fixture(t);
  const context = { provider: "claude", identity: "subagent", path: "transcript.jsonl", delegation: "d", unit: "ini/U-001" };
  const call = JSON.stringify({ type: "assistant", timestamp: at(1), message: { id: "m", content: [{ type: "tool_use", id: "a", name: "Read" }] } });
  const result = JSON.stringify({ type: "user", timestamp: at(3), message: { content: [{ type: "tool_result", tool_use_id: "a" }] } });
  await recordTranscriptTiming(root, `${call}\n${result.slice(0, 20)}`, context);
  assert.equal((await readStages(root))[0].ended_at, null);
  await recordTranscriptTiming(root, `${call}\n${result}`, context);
  const [closed] = await readStages(root);
  assert.equal(closed.duration_ms, 2000);
  assert.equal(closed.delegation, "d");
  const before = await readFile(timingLedgerPath(root), "utf8");
  await recordTranscriptTiming(root, `${call}\n${result}`, context);
  assert.equal(await readFile(timingLedgerPath(root), "utf8"), before);
});
