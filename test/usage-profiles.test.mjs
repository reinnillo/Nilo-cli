import test from "node:test";
import assert from "node:assert/strict";
import "./support/codex-home.mjs";
import { appendFile, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { readUsage, recordUsage, usageLedgerPath, usageTotals } from "#runtime/usage-ledger";
import { recordSessionUsage } from "#runtime/session-usage";
import { createDelegation, declareSubagentCapability, startAgentSession } from "#agents/agents";
import { syncAgentIntegration } from "#agents/hooks";
import { setModelProfile } from "#agents/model-profile";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

/**
 * M0, 22.5.0: cada medición lleva el perfil, el esfuerzo y el ejecutor de su
 * delegación o su sesión, nunca deducidos del modelo; las anteriores quedan
 * `sin-perfil`.
 */

async function project(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo consumo perfiles "));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "proyecto");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Consumo" }));
  const root = await resolveProject(created);
  await syncAgentIntegration({ project: root, apply: true });
  return { root, parent };
}

test("la delegación registra perfil, esfuerzo y ejecutor, y la medición de su subagente los toma de ella (M0)", async (t) => {
  const { recordSubagentMetrics } = await import("#runtime/subagent-metrics");
  const { root, parent } = await project(t);
  await addAuthorizedWorkItem({ project: root, id: "UNIT-M0", goal: "Medir con el perfil de la delegación", risk: "medium", assignedRole: "developer",
    readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["ok"], tests: ["node --version"] });
  const session = await startAgentSession({ project: root, provider: "claude" });
  await declareSubagentCapability({ project: root, sessionId: session.session_id, state: "reported_available", runtime: "claude-code", evidence: ["Superficie simulada en la prueba"] });
  const delegation = await createDelegation({ project: root, sessionId: session.session_id, id: "UNIT-M0", role: "auditor", agentId: "aud-m0",
    mode: "sequential", objective: "Auditar con el perfil del proyecto." });
  assert.deepEqual([delegation.profile, delegation.effort, delegation.executor.provider, delegation.executor.surface], ["equilibrado", "medium", "claude", "subagent"]);
  // El transcript del subagente con el launch_prompt de su delegación: así se encuentra.
  const transcript = join(parent, "sub.jsonl");
  await writeFile(transcript, [
    JSON.stringify({ type: "user", message: { role: "user", content: delegation.launch_prompt }, timestamp: "2026-11-24T10:00:00.000Z" }),
    JSON.stringify({ type: "assistant", message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "hecho" }],
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }, timestamp: "2026-11-24T10:01:00.000Z" }),
  ].join("\n"));
  const { line } = await recordSubagentMetrics({ project: root, input: { hook_event_name: "SubagentStop", agent_id: "aud-m0", agent_transcript_path: transcript, session_id: session.session_id } });
  assert.deepEqual([line.delegation_id, line.profile, line.effort, line.executor], [delegation.delegation_id, "equilibrado", "medium", "claude:subagent"]);
});

test("la sesión lleva el perfil de la sesión registrada; en Codex, su modelo es el informado y su esfuerzo no se declara (M0)", async (t) => {
  const { root, parent } = await project(t);
  await setModelProfile({ project: root, profile: "maxima-calidad" });
  const claude = await startAgentSession({ project: root, provider: "claude", sessionId: "sesion-claude" });
  const transcript = join(parent, "claude.jsonl");
  await writeFile(transcript, JSON.stringify({ type: "assistant", message: { role: "assistant", model: "claude-opus-5-5", content: [],
    usage: { input_tokens: 3, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }, timestamp: "2026-11-24T10:00:00.000Z" }));
  const measured = await recordSessionUsage({ project: root, host: "claude", input: { session_id: claude.session_id, transcript_path: transcript } });
  assert.deepEqual([measured.line.profile, measured.line.effort, measured.line.executor], ["maxima-calidad", "high", "claude:session"]);

  await startAgentSession({ project: root, provider: "codex", sessionId: "sesion-codex" });
  const rollout = join(parent, "codex.jsonl");
  await writeFile(rollout, `${JSON.stringify({ type: "turn_context", payload: { model: "gpt-5.6-sol" } })}\n${JSON.stringify({ type: "event_msg", payload: { type: "token_count",
    info: { total_token_usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10, reasoning_output_tokens: 0, total_tokens: 110 } } } })}\n`);
  const codex = await recordSessionUsage({ project: root, host: "codex", input: { session_id: "sesion-codex", transcript_path: rollout } });
  assert.deepEqual([codex.line.profile, codex.line.effort, codex.line.executor], ["maxima-calidad", null, "codex:session"]);
  assert.notEqual(codex.line.model, "gpt-6.3-astra", "el modelo es el que informa Codex, no el que el perfil recomienda");
  // Una sesión sin registro no inventa perfil.
  const bare = await recordSessionUsage({ project: root, host: "claude", input: { session_id: "sin-registro", transcript_path: transcript } });
  assert.equal(bare.line.profile, null);
});

test("las líneas de antes de 22.5.0 quedan sin-perfil, no se deducen del modelo; se filtran y agrupan por perfil y ejecutor; un perfil que difiere sólo en esfuerzo se distingue (M0)", async (t) => {
  const { root } = await project(t);
  await mkdir(join(root, ".Nilo", "runtime", "metrics"), { recursive: true });
  // Una línea antigua de un modelo que equilibrado usaría: sigue sin perfil.
  await appendFile(usageLedgerPath(root), `${JSON.stringify({ key: "agent:viejo", source: "subagent", provider: "claude", model: "opus", role: "auditor",
    tokens: { input: 1, output: 1, cache_read: 0, cache_write: 0, reasoning: 0 }, recorded_at: "2026-11-01T00:00:00.000Z" })}\n`);
  await recordUsage(root, { source: "subagent", provider: "claude", agent_id: "a1", model: "opus", role: "auditor", profile: "equilibrado", effort: "medium", executor: "claude:subagent",
    tokens: { input: 1, output: 1 } });
  await recordUsage(root, { source: "subagent", provider: "claude", agent_id: "a2", model: "opus", role: "auditor", profile: "maxima-calidad", effort: "high", executor: "claude:subagent",
    tokens: { input: 1, output: 1 } });
  await recordUsage(root, { source: "external-run", provider: "claude", run_id: "ext-x-abc123", model: "sonnet", role: "developer", profile: "equilibrado", effort: "medium",
    executor: "claude:external-cli", tokens: { input: 1, output: 1 } });
  const all = await readUsage(root);
  const totals = usageTotals(all);
  assert.deepEqual(Object.keys(totals.by_profile), ["equilibrado", "maxima-calidad", "sin-perfil"]);
  assert.deepEqual(Object.keys(totals.by_executor), ["claude:external-cli", "claude:subagent", "sin-ejecutor"]);
  assert.equal((await readUsage(root, { profile: "sin-perfil" })).length, 1);
  assert.deepEqual((await readUsage(root, { executor: "claude:external-cli" })).map((entry) => entry.run_id), ["ext-x-abc123"]);
  assert.equal((await readUsage(root, { executor: "claude" })).length, 3, "por proveedor del ejecutor");
  // El mismo modelo (opus) con dos esfuerzos: dos perfiles distintos, no uno.
  const auditors = await readUsage(root, { role: "auditor", model: "opus" });
  assert.deepEqual(auditors.map((entry) => [entry.profile ?? "sin-perfil", entry.effort ?? null]).sort(),
    [["equilibrado", "medium"], ["maxima-calidad", "high"], ["sin-perfil", null]]);
});

test("medidas por unit y comparación de perfiles y ejecutores: mixto, sin medir y en curso aparte, la última medición de cada clave, y la misma cifra en nilo metrics y en la vista (M1)", async (t) => {
  const { unitMeasures, compareMeasures } = await import("#runtime/outcomes");
  const { collectMetrics } = await import("#runtime/metrics");
  const { usageView } = await import("#view/usage-view");
  const outcomes = { units: new Map([["A", { status: "DONE", block: "i/B-1" }], ["B", { status: "DONE", block: "i/B-1" }], ["C", { status: "IN_PROGRESS", block: "i/B-2" }], ["D", { status: "DONE", block: null }]]),
    rounds: new Map([["A", [1, 2]], ["B", [1]]]), firstAudit: new Map([["i/B-1", "PASS"]]), audits: new Map([["i/B-1", [{ verdict: "PASS" }]]]) };
  const line = (fields) => ({ source: "subagent", provider: "claude", recorded_at: "2026-11-24T10:00:00.000Z", tokens: { input: 100, output: 10, cache_read: 0, cache_write: 0, reasoning: 0 }, ...fields });
  const entries = [
    line({ unit: "A", role: "developer", model: "sonnet", profile: "equilibrado", executor: "claude:subagent", duration_ms: 60_000, cost_usd: 0.1 }),
    line({ unit: "A", role: "auditor", model: "opus", profile: "equilibrado", executor: "claude:subagent", duration_ms: 30_000, recorded_at: "2026-11-24T12:00:00.000Z" }),
    line({ unit: "B", role: "developer", model: "sonnet", profile: "equilibrado", executor: "claude:external-cli", duration_ms: 10_000 }),
    line({ unit: "B", role: "developer", model: "opus", profile: "maxima-calidad", executor: "claude:external-cli" }),
    line({ unit: "C", role: "developer", model: "sonnet", profile: "economico", executor: "codex:subagent", duration_ms: 5_000 }),
    line({ unit: "D", role: "developer", model: "sonnet", profile: "economico", executor: "claude:subagent", tokens: null, unmeasured: "sin transcript" }),
  ];
  const delegations = [{ work_item_id: "A", to_role: "developer" }, { work_item_id: "A", to_role: "developer" }, { work_item_id: "A", to_role: "auditor" }];
  const measures = unitMeasures(outcomes, entries, { delegations, externalRuns: [{ work_item_id: "A" }, { work_item_id: "A" }, { work_item_id: "A", role_run: {} }] });
  assert.deepEqual([measures.get("A").duration_ms, measures.get("A").rounds, measures.get("A").retries], [90_000, 2, { redelegations: 1, external_attempts: 1 }]);
  assert.deepEqual([measures.get("A").models, measures.get("A").roles], [["opus", "sonnet"], ["auditor", "developer"]], "varias ejecuciones y modelos por unit");
  assert.equal(measures.get("D").tokens, null, "lo no medido es null, no 0");
  const byProfile = compareMeasures(measures, "profiles");
  assert.deepEqual(Object.keys(byProfile), ["economico", "equilibrado", "mixto", "sin-medir"]);
  assert.deepEqual([byProfile.mixto.units, byProfile["sin-medir"].units], [1, 1], "B con dos perfiles va en mixto; D sin medir, aparte");
  assert.deepEqual([byProfile.economico.units, byProfile.economico.in_progress, byProfile.economico.duration_ms], [1, 1, null], "en curso no entra en las medias");
  assert.deepEqual(byProfile.equilibrado.period, { from: "2026-11-24T10:00:00.000Z", to: "2026-11-24T12:00:00.000Z" }, "con su periodo");
  assert.equal(byProfile.equilibrado.first_pass.rate, 1);
  assert.deepEqual(Object.keys(compareMeasures(measures, "executors")), ["claude:external-cli", "claude:subagent", "codex:subagent", "sin-medir"]);

  // Por la CLI y por la vista, sobre un proyecto real: el mismo lector, la misma cifra.
  const { root } = await project(t);
  await recordUsage(root, { source: "subagent", provider: "claude", agent_id: "x1", unit: "U-1", role: "developer", model: "sonnet", profile: "equilibrado",
    executor: "claude:subagent", tokens: { input: 5, output: 5 }, duration_ms: 1000 });
  await recordUsage(root, { source: "subagent", provider: "claude", agent_id: "x1", unit: "U-1", role: "developer", model: "sonnet", profile: "equilibrado",
    executor: "claude:subagent", tokens: { input: 50, output: 50 }, duration_ms: 2000 });
  const metrics = await collectMetrics(root);
  const view = await usageView(root);
  assert.deepEqual(metrics.comparison, view.comparison);
  assert.equal(metrics.comparison.by_profile.equilibrado.units, 1, "la última medición de cada clave, una vez");
  assert.deepEqual(view.profiles, ["equilibrado"]);
  assert.deepEqual((await usageView(root, { profile: "maxima-calidad" })).totals.executions, 0, "el filtro de perfil");
  assert.equal((await usageView(root, { executor: "claude:subagent" })).totals.executions, 1);
});
