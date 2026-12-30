import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createDelegation, openOrchestratorSession } from "#agents/agents";
import { codexLaunchHook, confirmDelegationLaunch, listDelegations } from "#agents/delegation-store";
import { setSessionPurpose } from "#agents/session-purpose";
import { toolDecision } from "#agents/tool-policy";
import { liveSubagents, retireSubagents, trackSubagent } from "#runtime/live-subagents";
import { codexTranscriptMetrics, recordSubagentMetrics } from "#runtime/subagent-metrics";
import { claimHook, claimWorkItem, releaseAgentClaims } from "#work/claims";
import { CODE_UNIT, UNIT, proyecto } from "./support/code-cycle.mjs";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

/** HK2 (1.8.6): los agentes que Codex abre por su cuenta, con las entradas de sus avisos capturadas en 0.180.0. */
const SESSION = "01a2c88e-c142-7430-8d48-595ae894e116";

async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-codex-agents-"));
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const root = await proyecto(parent, "proyecto");
  const env = { ...process.env, CODEX_HOME: join(parent, "codex") };
  await openOrchestratorSession({ project: root, provider: "codex", sessionId: SESSION, env });
  await setSessionPurpose({ project: root, sessionId: SESSION, purpose: "work" });
  const delegate = (id = UNIT) => createDelegation({ project: root, sessionId: SESSION, id, role: "developer", agentId: `dev-${id.toLowerCase()}`, objective: "Implementar la unit con su contrato", env });
  let count = 0;
  /** El registro de un agente como lo escribe Codex: de quién es, el nombre de su tarea y lo que gastó. */
  const rollout = async (agentId, path, lines = []) => {
    const file = join(parent, `rollout-${count += 1}.jsonl`);
    await writeFile(file, [{ type: "session_meta", payload: { id: agentId, session_id: SESSION, cli_version: "0.180.0", source: { subagent: { thread_spawn: { parent_thread_id: SESSION, depth: 1, agent_path: path } } } } }, ...lines]
      .map((entry, index) => `${JSON.stringify({ timestamp: new Date(1_798_000_000_000 + index * 60_000).toISOString(), ...entry })}\n`).join(""));
    return file;
  };
  const started = async (agentId, path) => ({ session_id: SESSION, turn_id: "t", transcript_path: await rollout(agentId, path), hook_event_name: "SubagentStart", model: "gpt-5.5", permission_mode: "default", agent_id: agentId, agent_type: "default" });
  const saved = async (id) => (await listDelegations(root)).find((entry) => entry.delegation_id === id);
  return { parent, root, env, delegate, rollout, started, saved };
}

const taskOf = (delegation) => `/root/${delegation.launch.arguments.task_name}`;

test("el agente queda ligado a su delegación por su aviso, con el id de verdad y sin que nadie lo copie", async (t) => {
  const { root, delegate, started, saved } = await fixture(t);
  const delegation = await delegate();
  assert.equal(delegation.launch.arguments.message, delegation.launch_prompt, "su primer mensaje ya es el encargo");
  await codexLaunchHook({ project: root, input: await started("ag-otro", "/root/explorar_docs") });
  await codexLaunchHook({ project: root, input: await started("ag-nada", null) });
  assert.equal((await saved(delegation.delegation_id)).status, "PREPARED", "sin una coincidencia segura no se liga");
  await codexLaunchHook({ project: root, input: await started("ag-1", taskOf(delegation)) });
  const bound = await saved(delegation.delegation_id);
  assert.deepEqual([bound.status, bound.runtime_agent_id, bound.launch_evidence.source], ["DISPATCHED", "ag-1", "host_hook"]);
  // Lo que la sesión declare después, con el nombre que le dio la herramienta, ni falla ni lo cambia.
  for (const name of [taskOf(delegation), delegation.launch.arguments.task_name]) {
    assert.equal((await confirmDelegationLaunch({ project: root, sessionId: SESSION, delegationId: delegation.delegation_id, runtimeAgentId: name })).runtime_agent_id, "ag-1");
  }
  await assert.rejects(confirmDelegationLaunch({ project: root, sessionId: SESSION, delegationId: delegation.delegation_id, runtimeAgentId: "ag-2" }), /ya consta lanzada con ag-1/);
});

test("la herramienta anterior de Codex no guarda el nombre: lo dice el prompt que recibe el agente", async (t) => {
  const { root, delegate, saved } = await fixture(t);
  const delegation = await delegate();
  const prompted = (prompt, more = {}) => codexLaunchHook({ project: root, input: { session_id: SESSION, hook_event_name: "UserPromptSubmit", agent_id: "ag-1", agent_type: "default", prompt, ...more } });
  await prompted("explora la carpeta docs");
  await prompted(delegation.launch_prompt, { session_id: "otra-sesion" });
  await prompted(delegation.launch_prompt, { agent_id: undefined });
  assert.equal((await saved(delegation.delegation_id)).status, "PREPARED");
  await prompted(delegation.launch_prompt);
  assert.equal((await saved(delegation.delegation_id)).runtime_agent_id, "ag-1");
});

test("con el nombre declarado en vez del id, el agente escribe en su parte y otro no, y dos a la vez no se cruzan", async (t) => {
  const { root, delegate, started, saved } = await fixture(t);
  await addAuthorizedWorkItem({ project: root, id: "UNIT-DOS", goal: "La otra unit que se lanza a la vez", kind: "code", risk: "medium", readSet: ["lib/**"], writeSet: ["lib/**"],
    acceptance: ["La suite termina en verde"], tests: ["node --test test/dos.test.mjs"], assignedRole: "developer",
    codeUnit: { ...CODE_UNIT, id: "UNIT-DOS", scope: { ...CODE_UNIT.scope, read_paths: ["lib/**"], write_paths: ["lib/**"] }, acceptance: { ...CODE_UNIT.acceptance, test_command: "node --test test/dos.test.mjs" } } });
  const one = await delegate();
  const two = await delegate("UNIT-DOS");
  await confirmDelegationLaunch({ project: root, sessionId: SESSION, delegationId: one.delegation_id, runtimeAgentId: taskOf(one) });
  await Promise.all([codexLaunchHook({ project: root, input: await started("ag-2", taskOf(two)) }), codexLaunchHook({ project: root, input: await started("ag-1", taskOf(one)) })]);
  assert.deepEqual([(await saved(one.delegation_id)).runtime_agent_id, (await saved(two.delegation_id)).runtime_agent_id], ["ag-1", "ag-2"]);
  const claim = await claimWorkItem({ project: root, id: UNIT, owner: one.agent_id, role: "developer" });
  await claimHook({ project: root, input: { hook_event_name: "PostToolUse", session_id: SESSION, agent_id: "ag-1", tool_name: "Bash", tool_input: { command: `nilo claim --id ${UNIT}` }, tool_response: JSON.stringify(claim) } });
  const write = (agent) => toolDecision(root, { tool_name: "apply_patch", session_id: SESSION, agent_id: agent, tool_input: { command: "*** Begin Patch\n*** Update File: src/lib.mjs\n*** End Patch" } }, { host: "codex" });
  assert.equal((await write("ag-1")).decision, "allow");
  assert.equal((await write("ag-2")).decision, "deny");
  assert.equal((await saved(one.delegation_id)).runtime_agent_id, "ag-1");
});

test("mientras trabaja consta vivo, y al terminar deja de contar, suelta lo suyo y su consumo queda con su encargo", async (t) => {
  const { root, env, delegate, rollout, started, saved } = await fixture(t);
  const delegation = await delegate();
  const start = await started("ag-1", taskOf(delegation));
  await Promise.all([trackSubagent({ project: root, input: start, provider: "codex", env }), codexLaunchHook({ project: root, input: start })]);
  const [alive] = (await liveSubagents(root, SESSION, { env })).agents;
  assert.deepEqual([alive.agent_id, alive.provider], ["ag-1", "codex"]);
  await claimWorkItem({ project: root, id: UNIT, owner: delegation.agent_id, role: "developer" });
  const usage = (input, total) => ({ type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: input }, total_token_usage: total } } });
  const transcript = await rollout("ag-1", taskOf(delegation), [{ type: "turn_context", payload: { model: "gpt-6.1-terra" } },
    { type: "response_item", payload: { type: "function_call", name: "exec_command" } }, usage(900, { input_tokens: 900, cached_input_tokens: 0, output_tokens: 10 }),
    { type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch" } }, usage(700, { input_tokens: 1_600, cached_input_tokens: 600, output_tokens: 40 }), { type: "event_msg", payload: { type: "task_complete" } }]);
  const stop = { ...start, hook_event_name: "SubagentStop", stop_hook_active: false, agent_transcript_path: transcript, last_assistant_message: "listo" };
  await trackSubagent({ project: root, input: stop, provider: "codex", env });
  await releaseAgentClaims({ project: root, agentId: "ag-1" });
  const { line } = await recordSubagentMetrics({ project: root, input: stop, provider: "codex", known: true, env });
  assert.deepEqual([line.provider, line.delegation_id, line.unit, line.model, line.peak_context, line.turns], ["codex", delegation.delegation_id, UNIT, "gpt-6.1-terra", 900, 1]);
  assert.deepEqual([line.tokens.input, line.tokens.cache_read, line.tokens.output], [1_000, 600, 40]);
  assert.deepEqual(line.tools, { apply_patch: 1, exec_command: 1 });
  assert.deepEqual((await liveSubagents(root, SESSION, { env })).agents, []);
  assert.ok((await saved(delegation.delegation_id)).agent_ended_at, "nadie lo da por vivo");
  assert.equal(codexTranscriptMetrics("").tokens, null, "sin medir no son ceros");
});

test("en Windows, un agente de Codex se retira cuando no queda un Codex que ya estuviera abierto, no por los Claude que haya", async (t) => {
  const { root, env, started } = await fixture(t);
  await trackSubagent({ project: root, input: await started("ag-1", null), provider: "codex", env });
  const path = (await import("#runtime/live-subagents")).liveSubagentsPath(root, SESSION);
  const record = JSON.parse(await readFile(path, "utf8"));
  await writeFile(path, JSON.stringify({ ...record, agents: record.agents.map((agent) => ({ ...agent, host: null })) }));
  const open = (name) => async () => [{ pid: 1, name, argv: [name], start: 0 }];
  assert.equal(await retireSubagents(root, { env, platform: "win32", listing: open("codex") }), 0);
  assert.equal(await retireSubagents(root, { env, platform: "win32", listing: open("claude") }), 1);
});
