import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeJsonAtomic } from "#core/json";
import { agentPaths, confirmDelegationLaunch, completeDelegation } from "#agents/delegation-store";
import { writeExternalRun, externalRunPath } from "#agents/external-runs";
import { recordProviderEnding, liftAuthPause } from "#agents/external-providers";
import { addQuestions, answerQuestions, humanGatePath, PROJECT_GATE } from "#work/human-gate";
import { appendRun, updateRun, runsPath } from "#knowledge/exploration-runs";
import { recordSessionUsage } from "#runtime/session-usage";
import { admitDelegation, admissionCapacity, admission } from "#agents/admission";
import { runAuditSuite } from "#execution/code-run";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "nilo-timing-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

// Lee el contrato en disco también antes de que exista su módulo: reproduce el hueco actual.
async function stages(root) {
  const text = await readFile(join(root, ".Nilo/runtime/metrics/stages.jsonl"), "utf8").catch((error) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  return [...new Map(text.split("\n").filter(Boolean).map((line) => {
    const stage = JSON.parse(line);
    return [stage.id, stage];
  })).values()];
}
const at = (seconds) => new Date(Date.UTC(2026, 10, 28, 12, 0, seconds)).toISOString();

test("el despacho y el fallo de preparación cierran coordinación; confirmar dos veces no duplica", async (t) => {
  const root = await fixture(t);
  for (const id of ["ok", "failed"]) {
    await writeJsonAtomic(join(agentPaths(root).delegations, `${id}.json`), {
      delegation_id: id, session_id: "s", status: "PREPARED", prepared_at: at(0),
      timing_started_at: at(0), work_item_id: "ini/U-001",
    });
  }
  await confirmDelegationLaunch({ project: root, delegationId: "ok", sessionId: "s", runtimeAgentId: "a" });
  await confirmDelegationLaunch({ project: root, delegationId: "ok", sessionId: "s", runtimeAgentId: "a" });
  await completeDelegation({ project: root, delegationId: "failed", outcome: "FAILED" });
  const events = await stages(root);
  assert.equal(events.length, 2);
  assert.deepEqual(events.map((stage) => [stage.kind, stage.delegation, stage.started_at]),
    [["coordination", "ok", at(0)], ["coordination", "failed", at(0)]]);
  assert.ok(events.every((stage) => stage.ended_at && stage.source === "delegation"));
  assert.equal(events[1].outcome, "FAILED");
});

test("los runs externos conservan sólo provider+tool, incluido un final fallido, sin deducir etapas antiguas", async (t) => {
  const root = await fixture(t);
  const base = { run_id: "ext-1-aa", provider: "codex", status: "RUNNING", started_at: at(0), work_item_id: "ini/U-001" };
  const live = await writeExternalRun(root, base);
  assert.equal((await stages(root))[0]?.kind, "provider+tool");
  await writeExternalRun(root, { ...live, status: "FAILED", finished_at: at(8) });
  const [closed] = await stages(root);
  assert.deepEqual([closed.started_at, closed.ended_at, closed.duration_ms, closed.outcome], [at(0), at(8), 8000, "FAILED"]);
  await writeExternalRun(root, { ...base, run_id: "ext-2-bb", status: "FAILED", finished_at: at(9) });
  assert.equal((await stages(root)).length, 1, "un run antiguo sin marca de instrumentación no se reconstruye al tocarlo");
});

test("un latido que devuelve a RUNNING un run interrumpido vuelve a dejar su etapa abierta", async (t) => {
  const root = await fixture(t);
  const live = await writeExternalRun(root, { run_id: "ext-1-aa", status: "RUNNING", started_at: at(0), heartbeat_at: at(0) });
  await writeExternalRun(root, { ...live, status: "INTERRUPTED", finished_at: at(4), interrupted: { by: "heartbeat" } });
  await writeExternalRun(root, { ...live, heartbeat_at: at(5) });
  const [stage] = await stages(root);
  assert.equal(stage.outcome, "RUNNING");
  assert.equal(stage.ended_at, null);
  assert.equal(stage.observed_at, at(5));
});

test("el Human-Gate registra sólo preguntas nuevas que retienen y cierra su espera con la respuesta", async (t) => {
  const root = await fixture(t);
  const question = { header: "Salida", question: "¿Publicamos los cambios ahora?", kind: "authorization" };
  await addQuestions(root, PROJECT_GATE, [question, { ...question, question: "¿Usamos el servicio externo?", retains: false }], { source: "nilo" });
  const [open] = await stages(root);
  assert.equal(open?.kind, "wait-owner");
  assert.equal(open.ended_at, null);
  await answerQuestions(root, PROJECT_GATE, [{ question_id: "Q-001", choice: "No autorizar" }, { question_id: "Q-002", choice: "Autorizar" }]);
  const events = await stages(root);
  assert.equal(events.length, 1);
  assert.ok(events[0].ended_at);
});

test("una exploración mide hasta su clasificación, sin incluir la espera del lote ni su aplicación", async (t) => {
  const root = await fixture(t);
  const run = await appendRun(root, () => ({ id: "R-001", initiative: "exploration", started_at: at(0), classified_at: null }));
  assert.equal((await stages(root))[0]?.kind, "exploration");
  await updateRun(root, run.id, { classified_at: at(5) });
  await updateRun(root, run.id, { applied_at: at(9) });
  const events = await stages(root);
  assert.equal(events.length, 1);
  assert.equal(events[0].duration_ms, 5000);
});

test("una pausa de autenticación registra inicio y levantamiento; una pausa antigua no inventa su inicio", async (t) => {
  const root = await fixture(t);
  await recordProviderEnding(root, { provider: "codex", account: "default", run_id: "ext-1-aa", status: "AUTH" }, { now: Date.parse(at(0)) });
  const [open] = await stages(root);
  assert.equal(open?.kind, "wait-provider");
  assert.equal(open.ended_at, null);
  await liftAuthPause(root, "codex", { account: "default" });
  assert.ok((await stages(root))[0].ended_at);
});

test("el hook de sesión registra pares de herramientas, errores y modelo desde el transcript sin duplicar al releer", async (t) => {
  const root = await fixture(t);
  const transcript = join(root, "claude.jsonl");
  const entries = [
    { type: "user", timestamp: at(0), message: { content: "Trabaja" } },
    { type: "assistant", timestamp: at(2), message: { id: "m1", content: [{ type: "tool_use", id: "t1", name: "Bash" }] } },
    { type: "user", timestamp: at(7), message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: true }] } },
    { type: "assistant", timestamp: at(9), message: { id: "m2", content: [{ type: "text", text: "Terminó" }] } },
  ];
  await writeFile(transcript, `${entries.map(JSON.stringify).join("\n")}\n`);
  const options = { project: root, host: "claude", input: { session_id: "s", transcript_path: transcript } };
  await recordSessionUsage(options);
  await recordSessionUsage(options);
  const events = await stages(root);
  assert.deepEqual(events.map((stage) => [stage.kind, stage.duration_ms]), [["model", 2000], ["tool", 5000], ["model", 2000]]);
  assert.equal(events[1].outcome, "FAILED");
  assert.ok(events.every((stage) => stage.source === "claude-transcript"));
  await recordSessionUsage({ project: root, host: "claude", input: { session_id: "no-data" } });
  assert.equal((await stages(root)).length, 3);
});

test("la admisión registra una espera por intento, conserva el inicio y la cierra al admitir; medir no escribe", async (t) => {
  const root = await fixture(t);
  for (let index = 0; index < 4; index += 1) {
    await writeJsonAtomic(join(agentPaths(root).delegations, `busy-${index}.json`), {
      delegation_id: `busy-${index}`, agent_id: `agent-${index}`, status: "PREPARED", prepared_at: new Date().toISOString(),
      role_profile: { provider: "claude" }, model: "opus",
    });
  }
  const options = { provider: "claude", model: "opus", agentId: "waiting", unit: "ini/U-001" };
  const capacity = await admissionCapacity(root);
  assert.equal(admission(capacity, options).admitted, false);
  assert.equal((await stages(root)).length, 0);
  assert.equal((await admitDelegation(root, options)).admitted, false);
  const [open] = await stages(root);
  assert.equal(open?.kind, "wait-capacity");
  assert.equal(open.ended_at, null);
  await admitDelegation(root, options);
  await rm(join(agentPaths(root).delegations, "busy-0.json"));
  assert.equal((await admitDelegation(root, options)).admitted, true);
  const [closed] = await stages(root);
  assert.equal(closed.id, open.id);
  assert.equal(closed.started_at, open.started_at);
  assert.ok(closed.ended_at);
  assert.equal((await stages(root)).length, 1);
});

test("las esperas de bloques e initiatives conservan su ámbito y no se atribuyen a una unit", async (t) => {
  const root = await fixture(t);
  for (let index = 0; index < 4; index += 1) {
    await writeJsonAtomic(join(agentPaths(root).delegations, `busy-${index}.json`), {
      delegation_id: `busy-${index}`, agent_id: `agent-${index}`, status: "PREPARED", prepared_at: new Date().toISOString(),
      role_profile: { provider: "claude" }, model: "opus",
    });
  }
  const options = { provider: "claude", model: "opus", agentId: "waiting", initiative: "ini" };
  await admitDelegation(root, { ...options, block: "ini/B-001" });
  await admitDelegation(root, { ...options, block: "ini/B-002" });
  await admitDelegation(root, options);
  const opened = await stages(root);
  assert.deepEqual(opened.map((stage) => [stage.unit, stage.block, stage.initiative]),
    [[null, "ini/B-001", "ini"], [null, "ini/B-002", "ini"], [null, null, "ini"]]);
  await rm(join(agentPaths(root).delegations, "busy-0.json"));
  await admitDelegation(root, { ...options, block: "ini/B-001" });
  const closed = await stages(root);
  assert.ok(closed[0].ended_at);
  assert.equal(closed[1].ended_at, null);
  assert.equal(closed[2].ended_at, null);
});

test("cada comando del ciclo registra su intervalo real, incluso si el ejecutor lanza una excepción", async (t) => {
  const root = await fixture(t);
  const options = { root, unitId: "ini/U-001", validations: [{ id: "lint", command: "node --version" }] };
  await runAuditSuite({ ...options, runCommand: async () => ({ exit_code: 1, started_at: at(0), finished_at: at(3) }) });
  await assert.rejects(runAuditSuite({ ...options, runCommand: async () => { throw new Error("runner failed"); } }), /runner failed/);
  const events = await stages(root);
  assert.equal(events.length, 2);
  assert.ok(events.every((stage) => stage.kind === "test" && stage.source === "code-command" && stage.outcome === "FAILED"));
  assert.equal(events[0].duration_ms, 3000);
  assert.ok(events[1].ended_at);
});

test("tocar delegaciones, gates, exploraciones y runs anteriores no fabrica etapas históricas", async (t) => {
  const root = await fixture(t);
  await writeJsonAtomic(join(agentPaths(root).delegations, "legacy.json"), {
    delegation_id: "legacy", session_id: "s", status: "PREPARED", prepared_at: at(0),
  });
  await confirmDelegationLaunch({ project: root, delegationId: "legacy", sessionId: "s", runtimeAgentId: "old-agent" });
  await writeJsonAtomic(humanGatePath(root, PROJECT_GATE), { initiative_id: PROJECT_GATE, questions: [{ id: "Q-001",
    opened_at: at(0), answer: null, options: [{ label: "Sí" }], affects: [], needed_before: "work" }] });
  await answerQuestions(root, PROJECT_GATE, [{ question_id: "Q-001", choice: "Sí" }]);
  await writeJsonAtomic(runsPath(root), { runs: [{ id: "old", started_at: at(0), classified_at: null }] });
  await updateRun(root, "old", { classified_at: at(5) });
  const external = { run_id: "ext-1-aa", status: "RUNNING", started_at: at(0) };
  await writeJsonAtomic(externalRunPath(root, external.run_id), external);
  const heartbeat = await writeExternalRun(root, { ...external, heartbeat_at: at(2) });
  await writeExternalRun(root, { ...heartbeat, status: "FAILED", finished_at: at(5) });
  assert.deepEqual(await stages(root), []);
});
