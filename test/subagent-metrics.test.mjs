import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { createDelegation, startAgentSession } from "./support/simulated-delegation.mjs";
import { readSubagentMetrics, recordSubagentMetrics, subagentSessionTokens, summarizeSubagentMetrics, transcriptMetrics } from "#runtime/subagent-metrics";
import { usageLedgerPath } from "#runtime/usage-ledger";
import { agentPaths } from "#agents/delegation-store";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import { handlerOf } from "./support/hook-entry.mjs";
import { roleMatrixDoctor } from "#agents/agents";
import { nextAction } from "#work/next";
import { bindClaim, claimWorkItem } from "#work/claims";
import { getWorkItem } from "#work/work-items";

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
  assert.deepEqual(metrics.tokens, { input: 30, output: 350, cache_read: 47_000, cache_write: 200, reasoning: 0 });
  assert.equal(metrics.peak_context, 20 + 100 + 42_000);
  assert.equal(metrics.duration_ms, 60_000);
  assert.equal(metrics.model, "claude-sonnet-5");
});

test("el hook SubagentStop registra la línea enlazada a la delegación de Nilo y nunca bloquea", async (t) => {
  const data = await fixture("hook"); t.after(data.cleanup);
  const settings = JSON.parse(await readFile(join(data.root, ".claude", "settings.local.json"), "utf8"));
  assert.match(handlerOf(settings.hooks.SubagentStop[0].hooks[0]), /claude-subagent-hook\.mjs/);

  await addAuthorizedWorkItem({ project: data.root, id: "UNIT-METRICAS", goal: "Unit para medir a sus subagentes", risk: "low",
    readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["node --version"] });
  const session = await startAgentSession({ project: data.root, provider: "claude", workItemId: "UNIT-METRICAS" });
  const delegation = await createDelegation({ project: data.root, sessionId: session.session_id, id: "UNIT-METRICAS", role: "developer",
    agentId: "dev-metricas", mode: "sequential", objective: "Implementar la unit medida por sus metricas" });
  const path = join(data.parent, "agent-1.jsonl");
  await writeFile(path, transcript(delegation.launch_prompt), "utf8");

  const run = await runHook(data.root, { hook_event_name: "SubagentStop", cwd: data.root, session_id: "S-1", agent_id: "agent-1",
    agent_type: "nilo-developer", agent_transcript_path: path, stop_hook_active: false });
  assert.equal(run.error, null);
  assert.equal(run.stdout, "", "un hook que sólo mide no dice nada: nunca bloquea");
  const [recorded] = (await readFile(usageLedgerPath(data.root), "utf8")).trim().split("\n").map((entry) => JSON.parse(entry));
  assert.equal(recorded.delegation_id, delegation.delegation_id);
  assert.deepEqual([recorded.role, recorded.unit, recorded.agent_type, recorded.turns, recorded.peak_context],
    ["developer", "UNIT-METRICAS", "nilo-developer", 2, 42_120]);
  assert.equal(recorded.prompt, undefined, "el prompt no se guarda");
  assert.deepEqual([recorded.source, recorded.provider, recorded.key, recorded.model], ["subagent", "claude", "agent:agent-1", "claude-sonnet-5"],
    "la medición va al registro de consumo (L2, 22.1.0)");
  assert.equal(existsSync(join(data.root, ".Nilo", "runtime", "metrics", "subagents.jsonl")), false, "subagents.jsonl deja de escribirse");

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

test("un subagente que se detiene y se reanuda cuenta una vez, con su última parada, y uno de bloque lleva su bloque (M1, 20.1.0)", async (t) => {
  const data = await fixture("paradas"); t.after(data.cleanup);
  // Una delegación de bloque, como la escribe `delegation:add --block`: sin `work_item_id`.
  const delegationId = "00000000-0000-4000-8000-0000000000b1";
  await mkdir(agentPaths(data.root).delegations, { recursive: true });
  await writeFile(join(agentPaths(data.root).delegations, `${delegationId}.json`), JSON.stringify({ schema_version: "1.0.0",
    delegation_id: delegationId, work_item_id: null, block: "ini/P-000/B-000", work_item_ids: ["ini/U-000", "ini/U-001"],
    to_role: "debugger", status: "DISPATCHED" }));
  // Cada parada trae el transcript acumulado: la tercera contiene a las dos primeras.
  const growing = (responses) => [line({ type: "user", timestamp: "2026-09-26T10:00:00.000Z", message: { role: "user", content: `delegation_id: ${delegationId}` } }),
    ...Array.from({ length: responses }, (_, index) => line({ type: "assistant", timestamp: `2026-09-26T10:0${index + 1}:00.000Z`,
      message: { id: `m-${index}`, model: "claude-opus-5-5", usage: { input_tokens: 10, output_tokens: 100, cache_read_input_tokens: 1_000 }, content: [] } }))].join("\n");
  for (const responses of [1, 2, 3]) {
    const path = join(data.parent, `debugger-${responses}.jsonl`);
    await writeFile(path, growing(responses), "utf8");
    await recordSubagentMetrics({ project: data.root, input: { session_id: "S-1", agent_id: "debugger-1", agent_type: "nilo-debugger", agent_transcript_path: path } });
  }
  const other = join(data.parent, "explore.jsonl");
  await writeFile(other, growing(1).replace(delegationId, "otra cosa"), "utf8");
  await recordSubagentMetrics({ project: data.root, input: { session_id: "S-1", agent_id: "explore-1", agent_type: "Explore", agent_transcript_path: other } });
  // Sin agent_id no se puede unir a nada: cuenta sola.
  for (let index = 0; index < 2; index += 1) await recordSubagentMetrics({ project: data.root, input: { session_id: "S-1", agent_transcript_path: other } });

  const agents = await readSubagentMetrics(data.root);
  assert.equal(agents.length, 4, "debugger-1 una vez, explore-1 una vez y las dos líneas sin agent_id");
  const debuggerLine = agents.find((agent) => agent.agent_id === "debugger-1");
  assert.deepEqual([debuggerLine.stops, debuggerLine.turns, debuggerLine.tokens.output], [3, 3, 300], "gana la última parada, no la suma");
  assert.deepEqual([debuggerLine.role, debuggerLine.unit, debuggerLine.block, debuggerLine.units],
    ["debugger", null, "ini/P-000/B-000", ["ini/U-000", "ini/U-001"]]);
  assert.equal(agents.find((agent) => agent.agent_id === "explore-1").block, undefined);

  const summary = await summarizeSubagentMetrics({ project: data.root });
  assert.deepEqual([summary.total.runs, summary.by_role.debugger.runs, summary.by_role.debugger.tokens.output], [4, 1, 300]);
  const session = await subagentSessionTokens(data.root, "S-1");
  assert.deepEqual([session.subagents, session.tokens.output], [4, 300 + 100 * 3], "la statusline suma un subagente una vez");
});

test("el modelo observado se contrasta con la delegación por familia, y next y roles:doctor muestran el mismo aviso (RL2)", async (t) => {
  const data = await fixture("modelos"); t.after(data.cleanup);
  const id = "00000000-0000-4000-8000-0000000000c1";
  await mkdir(agentPaths(data.root).delegations, { recursive: true });
  const path = join(data.parent, "modelo.jsonl");
  const measure = async (expected, observed, agentId = "medido") => {
    await writeFile(join(agentPaths(data.root).delegations, `${id}.json`), JSON.stringify({ delegation_id: id,
      to_role: "ui-ux", model: expected, model_source: "launch-override", status: "DISPATCHED" }));
    await writeFile(path, transcript(`delegation_id: ${id}`).replaceAll("claude-sonnet-5", observed ?? ""));
    return (await recordSubagentMetrics({ project: data.root, input: { agent_id: agentId, agent_transcript_path: path } })).line;
  };
  for (const [expected, observed, mismatch] of [
    ["sonnet", "claude-sonnet-5-5", false], ["opus", "claude-opus-5-5", false], ["haiku", "claude-haiku-4-5-20251001", false],
    ["sonnet", "claude-3-5-sonnet-20241022", false], ["opus", "opus", false],
    ["opus", "claude-sonnet-5-5", true], ["sonnet", "claude-haiku-4-5", true],
    ["sonnet", "modelo-desconocido", true], [null, "claude-sonnet-5-5", null], ["opus", null, null],
  ]) {
    const measured = await measure(expected, observed);
    assert.equal(measured.expected_model, expected);
    assert.equal(measured.model_source, "launch-override");
    assert.equal(measured.model_mismatch, mismatch, `${expected}/${observed}`);
  }
  await measure("opus", "claude-sonnet-5-5");
  const doctor = await roleMatrixDoctor(data.root);
  assert.equal(doctor.ok, true, "una divergencia avisa sin bloquear");
  assert.equal(doctor.model_warnings.length, 1);
  assert.deepEqual([doctor.model_warnings[0].expected_model, doctor.model_warnings[0].model, doctor.model_warnings[0].delegation_id],
    ["opus", "claude-sonnet-5-5", id]);
  assert.match(doctor.model_warnings[0].detail, /opus.*claude-sonnet-5-5/);
  assert.deepEqual((await nextAction({ project: data.root })).model_warnings, doctor.model_warnings);
  // Una nueva parada sustituye la medición acumulada anterior; no quedan avisos duplicados ni obsoletos.
  await measure("opus", "claude-opus-5-5");
  assert.deepEqual((await roleMatrixDoctor(data.root)).model_warnings, []);
  assert.equal((await nextAction({ project: data.root })).model_warnings, undefined);
});

test("MS1: sin transcript, un agente que Nilo no conoce no deja rastro; uno que conoce queda sin medir y suelta su claim; otro fallo sigue en el registro", async (t) => {
  const data = await fixture("sin-transcript"); t.after(data.cleanup);
  const errors = async () => readFile(join(data.root, ".Nilo", "runtime", "hooks", "errors.log"), "utf8").catch(() => "");
  const missing = (id) => join(data.parent, `${id}.jsonl`);
  const hook = (hook_event_name, agent_id, more = {}) => runHook(data.root, { hook_event_name, cwd: data.root, session_id: "S-1", agent_id, ...more });

  await hook("SubagentStop", "del-host", { agent_transcript_path: missing("del-host") });
  assert.deepEqual([await readSubagentMetrics(data.root), await errors()], [[], ""]);

  // Lo vio arrancar.
  await hook("SubagentStart", "visto", { agent_type: "nilo-auditor" });
  await hook("SubagentStop", "visto", { agent_type: "nilo-auditor", agent_transcript_path: missing("visto") });
  // No lo vio arrancar, pero tiene un claim.
  await addAuthorizedWorkItem({ project: data.root, id: "UNIT-SIN", goal: "Unit de un subagente sin transcript", risk: "low",
    readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["node --version"] });
  const claim = await claimWorkItem({ project: data.root, id: "UNIT-SIN", owner: "dev-sin", role: "developer" });
  await bindClaim({ project: data.root, claimId: claim.claim_id, agentId: "con-claim" });
  await hook("SubagentStop", "con-claim", { agent_type: "nilo-developer", agent_transcript_path: missing("con-claim") });
  // Consta en una delegación.
  const id = "00000000-0000-4000-8000-0000000000d1";
  await mkdir(agentPaths(data.root).delegations, { recursive: true });
  await writeFile(join(agentPaths(data.root).delegations, `${id}.json`), JSON.stringify({ delegation_id: id, to_role: "architect", status: "DISPATCHED", runtime_agent_id: "delegado" }));
  await hook("SubagentStop", "delegado", { agent_transcript_path: missing("delegado") });

  const lines = await readSubagentMetrics(data.root);
  assert.deepEqual(lines.map((entry) => [entry.agent_id, entry.role, entry.tokens]).sort(),
    [["con-claim", null, null], ["delegado", "architect", null], ["visto", null, null]]);
  for (const entry of lines) assert.match(entry.unmeasured, /transcript del subagente no existe/);
  assert.equal((await getWorkItem(data.root, "UNIT-SIN")).item.status, "READY", "el claim se soltó");
  assert.equal(await errors(), "");
  const session = await subagentSessionTokens(data.root, "S-1");
  assert.equal(session.total, 0);

  // Una parada ya medida no se pierde porque la siguiente llegue sin transcript.
  const measured = missing("medido");
  await writeFile(measured, transcript("algo"), "utf8");
  await recordSubagentMetrics({ project: data.root, known: true, input: { session_id: "S-1", agent_id: "medido", agent_transcript_path: measured } });
  await recordSubagentMetrics({ project: data.root, known: true, input: { session_id: "S-1", agent_id: "medido", agent_transcript_path: missing("ya-no") } });
  assert.equal((await readSubagentMetrics(data.root)).find((entry) => entry.agent_id === "medido").tokens.output, 350);

  // No poder leerlo por otra causa sí es un error: aquí, la ruta es una carpeta.
  await hook("SubagentStop", "ilegible", { agent_transcript_path: data.parent });
  assert.match(await errors(), /SubagentStop S-1: .*(EISDIR|EPERM|EACCES)/);
});
