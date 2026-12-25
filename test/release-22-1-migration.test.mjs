import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { applyUpgrade } from "#install/migrations";
import { summarizeSubagentMetrics } from "#runtime/subagent-metrics";
import { readUsage, recordUsage, usageLedgerPath } from "#runtime/usage-ledger";

/**
 * `upgrade` a 22.1.0 (U1): las líneas de `subagents.jsonl` pasan al registro de
 * consumo sin perder ni duplicar ninguna, el fichero se retira y un segundo
 * `upgrade` deja el registro igual.
 */

async function project(t) {
  const directory = await mkdtemp(join(tmpdir(), "nilo upgrade 22-1 "));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const created = join(directory, "proyecto");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Consumo", scm: "none" }));
  return { root: await resolveProject(created), env: { NILO_HOME: join(directory, "nilo-home") } };
}

// Lo que dejaba 22.0.0: un subagente detenido y reanudado (dos paradas), otro de bloque, uno sin agent_id y una línea rota.
const legacy = [
  { agent_id: "dev-1", agent_type: "nilo-developer", session_id: "S-1", delegation_id: "d-1", role: "developer", unit: "ini/U-000", stops: 1, turns: 2,
    tools: { Bash: 1 }, tokens: { input: 10, output: 100, cache_creation: 50, cache_read: 1000 }, peak_context: 1060, model: "claude-opus-5-5",
    duration_ms: 60_000, recorded_at: "2026-11-01T10:00:00.000Z" },
  { agent_id: "dev-1", agent_type: "nilo-developer", session_id: "S-1", delegation_id: "d-1", role: "developer", unit: "ini/U-000", stops: 2, turns: 4,
    tools: { Bash: 2 }, tokens: { input: 20, output: 200, cache_creation: 50, cache_read: 2000 }, peak_context: 2070, model: "claude-opus-5-5",
    duration_ms: 120_000, recorded_at: "2026-11-01T10:05:00.000Z" },
  { agent_id: "aud-1", agent_type: "nilo-auditor", session_id: "S-1", delegation_id: "d-2", role: "auditor", unit: null, block: "ini/P-000/B-000",
    units: ["ini/U-000"], stops: 1, turns: 1, tools: {}, tokens: { input: 5, output: 5, cache_creation: 0, cache_read: 0 }, peak_context: 5,
    model: "claude-sonnet-5-5", duration_ms: 1000, recorded_at: "2026-11-01T11:00:00.000Z" },
  { agent_id: null, agent_type: "Explore", session_id: "S-1", role: null, stops: 1, turns: 1, tools: {}, tokens: { input: 1, output: 1, cache_creation: 0, cache_read: 0 },
    recorded_at: "2026-11-01T12:00:00.000Z" },
];

test("las métricas de subagents.jsonl pasan al registro sin perder ni duplicar ninguna, y metrics:subagents da lo mismo (U1)", async (t) => {
  const { root, env } = await project(t);
  const metrics = join(root, ".Nilo", "runtime", "metrics");
  await mkdir(metrics, { recursive: true });
  await writeFile(join(metrics, "subagents.jsonl"), `${legacy.map((line) => JSON.stringify(line)).join("\n")}\n{ línea rota\n`);
  // Una medición que ya llegó al registro (un run externo) no se pierde.
  await recordUsage(root, { source: "external-run", provider: "codex", run_id: "ext-1-aa", tokens: { input: 1, output: 1 } });

  const preview = await applyUpgrade({ project: root, env });
  assert.ok(preview.actions.some((entry) => entry.path === ".Nilo/runtime/metrics/subagents.jsonl" && entry.action === "delete"));
  assert.equal(preview.usage_ledger.subagent_metrics_imported, 4);
  assert.ok(existsSync(join(metrics, "subagents.jsonl")), "el preview no escribe nada");

  await applyUpgrade({ project: root, apply: true, env });
  assert.equal(existsSync(join(metrics, "subagents.jsonl")), false, "subagents.jsonl se retira");
  const subagents = await readUsage(root, { source: "subagent" });
  assert.equal(subagents.length, 3, "dev-1 una vez (su última parada), aud-1 y la línea sin agent_id");
  const developer = subagents.find((entry) => entry.agent_id === "dev-1");
  assert.deepEqual([developer.stops, developer.provider, developer.key, developer.recorded_at], [2, "claude", "agent:dev-1", "2026-11-01T10:05:00.000Z"]);
  assert.deepEqual(developer.tokens, { input: 20, output: 200, cache_read: 2000, cache_write: 50, reasoning: 0 }, "cache_creation pasa a cache_write");
  assert.equal(subagents.find((entry) => entry.agent_id === "aud-1").block, "ini/P-000/B-000");
  assert.equal((await readUsage(root, { source: "external-run" })).length, 1, "lo que ya estaba en el registro sigue");

  const summary = await summarizeSubagentMetrics({ project: root });
  assert.deepEqual([summary.total.runs, summary.by_role.developer.runs, summary.by_role.developer.tokens.output, summary.by_role.auditor.runs], [3, 1, 200, 1]);
  assert.equal(summary.by_role.developer.avg_turns, 4);

  // Un segundo upgrade no importa nada otra vez.
  const ledger = await readFile(usageLedgerPath(root), "utf8");
  const again = await applyUpgrade({ project: root, apply: true, env });
  assert.equal(again.usage_ledger, undefined);
  assert.equal(await readFile(usageLedgerPath(root), "utf8"), ledger);
});

test("un proyecto sin subagents.jsonl sube sin tocar su registro (U1)", async (t) => {
  const { root, env } = await project(t);
  const preview = await applyUpgrade({ project: root, env });
  assert.equal(preview.usage_ledger, undefined);
  assert.equal(preview.actions.some((entry) => entry.path.startsWith(".Nilo/runtime/metrics/")), false);
});
