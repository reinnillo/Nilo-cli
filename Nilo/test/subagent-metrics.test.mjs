import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { createDelegation, startAgentSession } from "#agents/agents";
import { subagentMetricsPath, summarizeSubagentMetrics, transcriptMetrics } from "#runtime/subagent-metrics";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

/**
 * Métricas de subagentes (S1, 6.0.0): cada subagente deja al terminar una línea
 * JSONL con lo que gastó, enlazada a la delegación de Nilo que lo lanzó. Sólo
 * se mide: el hook nunca bloquea ni hace fallar la sesión.
 */

async function fixture(name) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-subagentes-"));
  const created = join(parent, name);
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Subagentes" }));
  return { root: await resolveProject(created), parent, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

const line = (entry) => JSON.stringify(entry);
/** Un transcript de subagente como lo escribe Claude Code: una respuesta en varias líneas con el mismo id. */
function transcript(prompt) {
  const usage = (input, read, output) => ({ input_tokens: input, cache_creation_input_tokens: 100, cache_read_input_tokens: read, output_tokens: output });
  return [
    line({ type: "user", timestamp: "2026-09-26T10:00:00.000Z", message: { role: "user", content: prompt } }),
    line({ type: "assistant", timestamp: "2026-09-26T10:00:05.000Z", message: { id: "msg-1", model: "claude-sonnet-5", usage: usage(10, 5_000, 50),
      content: [{ type: "text", text: "Leo el brief" }] } }),
    line({ type: "assistant", timestamp: "2026-09-26T10:00:06.000Z", message: { id: "msg-1", model: "claude-sonnet-5", usage: usage(10, 5_000, 50),
      content: [{ type: "tool_use", name: "Bash", input: {} }] } }),
    line({ type: "user", timestamp: "2026-09-26T10:00:10.000Z", message: { role: "user", content: [{ type: "tool_result", content: "ok" }] } }),
    line({ type: "assistant", timestamp: "2026-09-26T10:01:00.000Z", message: { id: "msg-2", model: "claude-sonnet-5", usage: usage(20, 42_000, 300),
      content: [{ type: "tool_use", name: "Edit", input: {} }, { type: "tool_use", name: "Bash", input: {} }] } }),
    "{ línea cortada",
  ].join("\n");
}

function runHook(root, input) {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [join(root, ".Nilo", "hooks", "claude-subagent-hook.mjs")], (error, stdout) => resolve({ error, stdout }));
    child.stdin.end(typeof input === "string" ? input : JSON.stringify(input));
  });
}

test("un transcript de subagente da turnos, herramientas, tokens y contexto pico por respuesta, no por línea", () => {
  const metrics = transcriptMetrics(transcript("Implementa la unit"));
  assert.equal(metrics.turns, 2);
  assert.deepEqual(metrics.tools, { Bash: 2, Edit: 1 });
  assert.deepEqual(metrics.tokens, { input: 30, output: 350, cache_creation: 200, cache_read: 47_000 });
  assert.equal(metrics.peak_context, 20 + 100 + 42_000);
  assert.equal(metrics.duration_ms, 60_000);
  assert.equal(metrics.model, "claude-sonnet-5");
});

test("el hook SubagentStop registra la línea enlazada a la delegación de Nilo y nunca bloquea", async (t) => {
  const data = await fixture("hook"); t.after(data.cleanup);
  const settings = JSON.parse(await readFile(join(data.root, ".claude", "settings.local.json"), "utf8"));
  assert.match(settings.hooks.SubagentStop[0].hooks[0].command, /claude-subagent-hook\.mjs/);

  await addAuthorizedWorkItem({ project: data.root, id: "UNIT-METRICAS", goal: "Unit para medir a sus subagentes", risk: "low",
    readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["node --version"] });
  const session = await startAgentSession({ project: data.root, provider: "claude", supportsSubagents: true, workItemId: "UNIT-METRICAS" });
  const delegation = await createDelegation({ project: data.root, sessionId: session.session_id, id: "UNIT-METRICAS", role: "developer",
    agentId: "dev-metricas", mode: "sequential", objective: "Implementar la unit medida por sus metricas",
    skillDecision: { mode: "none", reason: "La unit no necesita capacidades adicionales" } });
  const path = join(data.parent, "agent-1.jsonl");
  await writeFile(path, transcript(delegation.launch_prompt), "utf8");

  const run = await runHook(data.root, { hook_event_name: "SubagentStop", cwd: data.root, session_id: "S-1", agent_id: "agent-1",
    agent_type: "nilo-developer", agent_transcript_path: path, stop_hook_active: false });
  assert.equal(run.error, null);
  assert.equal(run.stdout, "", "un hook que sólo mide no dice nada: nunca bloquea");
  const [recorded] = (await readFile(subagentMetricsPath(data.root), "utf8")).trim().split("\n").map((entry) => JSON.parse(entry));
  assert.equal(recorded.delegation_id, delegation.delegation_id);
  assert.deepEqual([recorded.role, recorded.unit, recorded.agent_type, recorded.turns, recorded.peak_context],
    ["developer", "UNIT-METRICAS", "nilo-developer", 2, 42_120]);
  assert.equal(recorded.prompt, undefined, "el prompt no se guarda");

  // Un subagente ajeno a Nilo también se mide; un transcript que no existe no rompe nada.
  const foreign = join(data.parent, "agent-2.jsonl");
  await writeFile(foreign, transcript("Busca dónde se define X"), "utf8");
  await runHook(data.root, { hook_event_name: "SubagentStop", cwd: data.root, agent_id: "agent-2", agent_type: "Explore", agent_transcript_path: foreign });
  for (const input of ["no es json", { cwd: data.root, agent_transcript_path: join(data.parent, "no-existe.jsonl") }, { cwd: data.root }]) {
    const broken = await runHook(data.root, input);
    assert.equal(broken.error, null, `el hook falló con ${JSON.stringify(input)}`);
  }

  const summary = await summarizeSubagentMetrics({ project: data.root });
  assert.equal(summary.total.runs, 2);
  assert.deepEqual(Object.keys(summary.by_role), ["developer", "sin-delegacion"]);
  assert.equal(summary.by_type.Explore.runs, 1);
  assert.deepEqual(summary.by_role.developer.top_tools[0], { name: "Bash", count: 2 });
  assert.equal((await summarizeSubagentMetrics({ project: data.root, role: "developer" })).total.runs, 1);
  assert.equal((await summarizeSubagentMetrics({ project: data.root, since: "2999-01-01T00:00:00.000Z" })).total.runs, 0);
  await assert.rejects(() => summarizeSubagentMetrics({ project: data.root, since: "ayer" }), /--since debe ser una fecha ISO/);
});
