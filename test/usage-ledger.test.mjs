import test from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { measurementKey, readUsage, recordUsage, usageLedgerPath, usageTotals } from "#runtime/usage-ledger";

/**
 * El registro de consumo (L1, 22.1.0): una línea por medición, una ejecución
 * por clave con su última medición, y los filtros con que lo leen la vista y
 * los comandos.
 */

async function fixture() {
  const parent = await mkdtemp(join(tmpdir(), "nilo-ledger-"));
  const created = join(parent, "project");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Ledger" }));
  return { parent, root: await resolveProject(created) };
}

const tokens = (input, output) => ({ input, output, cache_read: 0, cache_write: 0, reasoning: 0 });

test("cada fuente tiene su clave de ejecución, y lo que no tiene id no se une a nada", () => {
  assert.equal(measurementKey({ source: "subagent", agent_id: "a-1" }), "agent:a-1");
  assert.equal(measurementKey({ source: "external-run", run_id: "ext-1-ab" }), "run:ext-1-ab");
  assert.equal(measurementKey({ source: "session", session_id: "s-1" }), "session:s-1");
  for (const loose of [{ source: "subagent" }, { source: "session", session_id: "" }, { source: "otra", run_id: "x" }, null]) {
    assert.equal(measurementKey(loose), null, JSON.stringify(loose));
  }
});

test("de cada ejecución gana su última medición; una línea sin clave cuenta sola y una corrupta se ignora", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  // Familia de claves: un subagente reanudado, un run cerrado dos veces, una sesión medida tras cada turno.
  for (const output of [10, 20, 30]) await recordUsage(root, { source: "subagent", provider: "claude", agent_id: "a-1", role: "developer", tokens: tokens(1, output) });
  for (const output of [5, 7]) await recordUsage(root, { source: "external-run", provider: "codex", run_id: "ext-1-ab", initiative: "ini", tokens: tokens(100, output) });
  for (const output of [1, 2, 3, 4]) await recordUsage(root, { source: "session", provider: "claude", session_id: "s-1", model: "claude-opus-5-5", tokens: tokens(2, output) });
  await recordUsage(root, { source: "subagent", provider: "claude", tokens: tokens(1, 1) });
  await recordUsage(root, { source: "subagent", provider: "claude", tokens: tokens(1, 1) });
  await appendFile(usageLedgerPath(root), "{ línea rota\n[1]\n", "utf8");

  const all = await readUsage(root);
  assert.equal(all.length, 5, "a-1, el run, la sesión y las dos líneas sin clave");
  assert.equal(all.find((entry) => entry.key === "agent:a-1").tokens.output, 30, "la última, no la suma");
  assert.equal(all.find((entry) => entry.key === "run:ext-1-ab").tokens.output, 7);
  assert.equal(all.find((entry) => entry.key === "session:s-1").tokens.output, 4);

  const totals = usageTotals(all);
  assert.deepEqual([totals.executions, totals.measured, totals.total], [5, 5, 1 + 30 + 100 + 7 + 2 + 4 + 2 + 2]);
  assert.deepEqual(Object.keys(totals.by_provider), ["claude", "codex"]);
  assert.equal(totals.by_role.developer.executions, 1);
  assert.equal(totals.by_model["claude-opus-5-5"].total, 6);
});

test("una medición sin tokens queda sin medir con su motivo; el coste sólo si el proveedor lo informó", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  const line = await recordUsage(root, { source: "external-run", provider: "gemini", run_id: "ext-2-cd", tokens: null, unmeasured: "formato de salida de Gemini sin contrastar" });
  assert.deepEqual([line.tokens, line.unmeasured, line.cost_usd], [null, "formato de salida de Gemini sin contrastar", null]);
  const paid = await recordUsage(root, { source: "external-run", provider: "claude", run_id: "ext-3-ef", tokens: { input: 3, output: 1, cache_creation: 9 }, cost_usd: 0.25 });
  assert.deepEqual(paid.tokens, tokens(3, 1), "sólo el vocabulario neutral: una clave ajena no entra");
  const totals = usageTotals(await readUsage(root));
  assert.deepEqual([totals.measured, totals.unmeasured, totals.cost_usd], [1, 1, 0.25]);
  await assert.rejects(() => recordUsage(root, { source: "a-ojo", provider: "claude" }), /USAGE-SOURCE/);
  await assert.rejects(() => recordUsage(root, { source: "session", session_id: "s" }), /USAGE-PROVIDER/);
});

test("se filtra por rango, proveedor, modelo, rol, initiative, fuente y sesión", async (t) => {
  const { parent, root } = await fixture();
  t.after(() => rm(parent, { recursive: true, force: true }));
  await recordUsage(root, { source: "subagent", provider: "claude", agent_id: "a", role: "auditor", model: "claude-sonnet-5-5", initiative: "uno", session_id: "s-1",
    tokens: tokens(1, 1) }, { now: new Date("2026-11-01T00:00:00Z") });
  await recordUsage(root, { source: "external-run", provider: "codex", run_id: "ext-9-aa", model: null, initiative: "dos", tokens: tokens(1, 1) },
    { now: new Date("2026-11-20T00:00:00Z") });
  const ids = async (filter) => (await readUsage(root, filter)).map((entry) => entry.key);
  assert.deepEqual(await ids({ since: "2026-11-10T00:00:00Z" }), ["run:ext-9-aa"]);
  assert.deepEqual(await ids({ until: "2026-11-10T00:00:00Z" }), ["agent:a"]);
  assert.deepEqual(await ids({ provider: "codex" }), ["run:ext-9-aa"]);
  assert.deepEqual(await ids({ model: "claude-sonnet-5-5" }), ["agent:a"]);
  assert.deepEqual(await ids({ role: "auditor" }), ["agent:a"]);
  assert.deepEqual(await ids({ initiative: "dos" }), ["run:ext-9-aa"]);
  assert.deepEqual(await ids({ source: "subagent" }), ["agent:a"]);
  assert.deepEqual(await ids({ session: "s-1" }), ["agent:a"]);
  await assert.rejects(() => readUsage(root, { since: "ayer" }), /--since debe ser una fecha ISO/);
});
