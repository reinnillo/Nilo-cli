import test from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { recordProviderEnding } from "#agents/external-providers";
import { normalizeMeasurement, readUsage, recordUsage, usageLedgerPath, usageTotals } from "#runtime/usage-ledger";
import { projectView } from "#view/project-view";
import { usageView } from "#view/usage-view";

/**
 * La sección `usage` de la vista (O1, 22.2.0): sale sólo del registro de
 * consumo y de las pausas de los proveedores, con las mismas cifras que el
 * registro, y lo que no se midió cuenta aparte, nunca como cero tokens.
 */

async function installed(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-consumo-vista-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "proyecto");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Consumo" }));
  return resolveProject(created);
}

const tokens = (input, output, cacheRead = 0) => ({ input, output, cache_read: cacheRead, cache_write: 0, reasoning: 0 });

/** Tres proveedores, dos modelos de Claude, una ejecución sin medir y dos finales distintos. */
async function threeProviders(root, at = (hour) => `2026-11-20T${String(hour).padStart(2, "0")}:15:00.000Z`) {
  await recordUsage(root, { source: "subagent", provider: "claude", model: "claude-opus-5-5", agent_id: "a-1", role: "developer", initiative: "ini",
    tokens: tokens(10, 100, 1000), duration_ms: 60_000, turns: 4, recorded_at: at(9) });
  await recordUsage(root, { source: "subagent", provider: "claude", model: "claude-sonnet-5-5", agent_id: "a-2", role: "auditor", initiative: "ini",
    tokens: tokens(5, 50), duration_ms: 30_000, turns: 2, recorded_at: at(10) });
  await recordUsage(root, { source: "external-run", provider: "codex", model: "gpt-5.5", run_id: "ext-1", initiative: "otra", tokens: tokens(200, 20, 80),
    ending: "COMPLETED", cost_usd: 0.25, recorded_at: at(11) });
  await recordUsage(root, { source: "external-run", provider: "gemini", run_id: "ext-2", initiative: "otra", unmeasured: "sin formato contrastado",
    ending: "EXHAUSTED", recorded_at: at(11) });
}

test("con el registro vacío la sección existe, sin series ni filas, y entra en la huella del modelo", async (t) => {
  const root = await installed(t);
  const view = await projectView(root);
  assert.ok(view.section_hash.usage);
  assert.deepEqual([view.usage.totals.executions, view.usage.totals.total, view.usage.range], [0, 0, null]);
  assert.deepEqual(view.usage.series.buckets, []);
  assert.deepEqual(view.usage.rows, []);
  assert.deepEqual(view.usage.pauses, []);
  assert.equal(view.usage.source, ".Nilo/runtime/metrics/usage.jsonl");
});

test("tres proveedores dan en la vista los mismos totales que el registro, y lo sin medir cuenta aparte", async (t) => {
  const root = await installed(t);
  await threeProviders(root);
  const { usage } = await projectView(root);
  const ledger = usageTotals(await readUsage(root));
  assert.deepEqual([usage.totals.executions, usage.totals.measured, usage.totals.unmeasured, usage.totals.total], [ledger.executions, ledger.measured, ledger.unmeasured, ledger.total]);
  assert.deepEqual(usage.totals.by_provider, ledger.by_provider);
  assert.deepEqual(usage.totals.by_model, ledger.by_model);
  assert.deepEqual(usage.providers, ["claude", "codex", "gemini"]);
  assert.equal(usage.totals.unmeasured, 1);
  assert.deepEqual(usage.unmeasured_reasons, { "sin formato contrastado": 1 });
  const gemini = usage.rows.find((row) => row.provider === "gemini");
  assert.deepEqual([gemini.executions, gemini.measured, gemini.unmeasured, gemini.total], [1, 0, 1, 0], "la fila sin medir dice que no se midió");
  assert.equal(usage.series.by_provider.gemini, undefined, "lo sin medir no dibuja una serie de ceros");
  assert.equal(usage.totals.cost_usd, 0.25, "el coste sólo cuando el proveedor lo informa");
  assert.equal(usage.rows.find((row) => row.model === "claude-opus-5-5").duration.avg_ms, 60_000);
  assert.deepEqual(usage.endings, { COMPLETED: 1, EXHAUSTED: 1, "sin-final": 2 });
});

test("las series van por hora en menos de 48 h y por día si no, contiguas y con lo sin medir aparte", async (t) => {
  const root = await installed(t);
  await threeProviders(root);
  const hourly = await usageView(root);
  assert.equal(hourly.series.bucket, "hour");
  assert.deepEqual(hourly.series.buckets, ["09", "10", "11"].map((hour) => `2026-11-20T${hour}:00:00.000Z`));
  assert.deepEqual(hourly.series.by_provider.claude, [1110, 55, 0]);
  assert.deepEqual(hourly.series.by_provider.codex, [0, 0, 300]);
  assert.deepEqual([hourly.series.executions, hourly.series.unmeasured], [[1, 1, 2], [0, 0, 1]]);

  await recordUsage(root, { source: "session", provider: "claude", model: "claude-opus-5-5", session_id: "s-1", tokens: tokens(1, 1), recorded_at: "2026-11-23T08:00:00.000Z" });
  const daily = await usageView(root);
  assert.equal(daily.series.bucket, "day");
  assert.deepEqual(daily.series.buckets, ["20", "21", "22", "23"].map((day) => `2026-11-${day}T00:00:00.000Z`));
  assert.deepEqual(daily.series.by_model["claude-opus-5-5"], [1110, 0, 0, 2]);
});

test("las pausas activas de los proveedores van en la sección", async (t) => {
  const root = await installed(t);
  const until = new Date(Date.now() + 3_600_000).toISOString();
  await recordProviderEnding(root, { provider: "codex", status: "EXHAUSTED", run_id: "ext-9", resets_at: until });
  const { usage } = await projectView(root);
  assert.deepEqual(usage.pauses.map((pause) => [pause.provider, pause.reason, pause.until]), [["codex", "EXHAUSTED", until]]);
});

test("con 10 000 mediciones la sección se construye dentro del presupuesto del modo en vivo", async (t) => {
  const root = await installed(t);
  const start = Date.parse("2026-11-01T00:00:00.000Z");
  const lines = Array.from({ length: 10_000 }, (_, index) => ({ source: "subagent", provider: ["claude", "codex", "gemini"][index % 3], model: `m-${index % 7}`,
    agent_id: `a-${index}`, role: ["developer", "auditor", "debugger"][index % 3], tokens: tokens(index % 50, 10), recorded_at: new Date(start + index * 60_000).toISOString() }));
  await recordUsage(root, lines[0]);
  await appendFile(usageLedgerPath(root), lines.slice(1).map((line) => `${JSON.stringify(normalizeMeasurement(line))}
`).join(""), "utf8");
  const started = Date.now();
  const usage = await usageView(root);
  const ms = Date.now() - started;
  t.diagnostic(`usageView con 10 000 mediciones: ${ms} ms`);
  assert.equal(usage.totals.executions, 10_000);
  assert.ok(ms < 3_000, `${ms} ms`);
});

test("el frontend lleva el Observatorio y su bundle es JavaScript válido (V1, 22.2.0)", async () => {
  const { UI_SCRIPTS, uiBundle } = await import("#view/bundle");
  assert.ok(UI_SCRIPTS.includes("views/observatory.js"));
  const bundle = await uiBundle();
  assert.doesNotThrow(() => new Function(bundle.script));
  assert.match(bundle.script, /id: "observatorio"/);
  for (const token of ["--series-1", "--heat-7"]) assert.ok(bundle.styles.includes(token), token);
});

test("la matriz rol × modelo cruza el registro con los code-runs y las auditorías, y una celda sin datos queda vacía, no en cero (V2, 22.2.0)", async (t) => {
  const { mkdtemp: temp } = await import("node:fs/promises");
  const { withClosedSibling } = await import("./support/planning.mjs");
  const { UNIT, auditar, entregar, proyecto } = await import("./support/code-cycle.mjs");
  const parent = await temp(join(tmpdir(), "nilo-matriz-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "matriz");
  await withClosedSibling(root, UNIT);
  // Dos rondas: la primera auditoría del bloque es FAIL, la segunda PASS; la unit termina.
  await entregar(root);
  await auditar(root, { result: "FAIL" });
  await entregar(root);
  await auditar(root);
  await recordUsage(root, { source: "subagent", provider: "claude", model: "claude-opus-5-5", agent_id: "dev-1", role: "developer", unit: UNIT, tokens: tokens(100, 300) });
  await recordUsage(root, { source: "subagent", provider: "claude", model: "claude-opus-5-5", agent_id: "dev-2", role: "developer", unit: UNIT, tokens: tokens(100, 100) });
  await recordUsage(root, { source: "subagent", provider: "claude", model: "claude-sonnet-5-5", agent_id: "aud-1", role: "auditor", unit: UNIT, tokens: tokens(50, 50) });
  await recordUsage(root, { source: "external-run", provider: "gemini", run_id: "ext-1", role: "developer", unit: UNIT, unmeasured: "sin formato" });
  await recordUsage(root, { source: "session", provider: "claude", model: "claude-opus-5-5", session_id: "s-1", tokens: tokens(5, 5) });

  const { matrix } = await usageView(root);
  assert.deepEqual(matrix.roles, ["auditor", "developer", "sin-rol"]);
  assert.deepEqual(matrix.models, ["claude-opus-5-5", "claude-sonnet-5-5", "sin-modelo"]);
  const cell = (role, model) => matrix.cells.find((entry) => entry.role === role && entry.model === model);
  const developer = cell("developer", "claude-opus-5-5");
  assert.deepEqual([developer.executions, developer.measured, developer.total], [2, 2, 600]);
  assert.deepEqual(developer.rounds, { runs: 1, avg: 2 });
  assert.deepEqual(developer.first_pass, { audits: 1, passed: 0, rate: 0 }, "un FAIL a la primera es cero, no vacío");
  assert.deepEqual(developer.tokens_per_done_unit, { units: 1, value: 600 });
  assert.equal(cell("auditor", "claude-sonnet-5-5").tokens_per_done_unit.value, 100);
  const unmeasured = cell("developer", "sin-modelo");
  assert.deepEqual([unmeasured.executions, unmeasured.measured, unmeasured.tokens_per_done_unit.value], [1, 0, null], "sin medir no da cero tokens por unit");
  const session = cell("sin-rol", "claude-opus-5-5");
  assert.deepEqual([session.rounds.avg, session.first_pass.rate, session.tokens_per_done_unit.value], [null, null, null], "sin units ni bloques, la celda queda vacía");
  assert.equal(cell("auditor", "claude-opus-5-5"), undefined, "sin ejecuciones no hay celda");
});

test("una sola vía para el consumo: el modelo ya no lleva agents.metrics y la vista Agentes lee la sección usage (X1, 22.2.0)", async (t) => {
  const { readFile, readdir } = await import("node:fs/promises");
  const root = await installed(t);
  await threeProviders(root);
  const view = await projectView(root);
  assert.equal(view.agents.metrics, undefined);
  const directory = new URL("../assets/view/js/", import.meta.url);
  const files = (await readdir(directory, { recursive: true })).filter((name) => name.endsWith(".js"));
  for (const name of files) assert.doesNotMatch(await readFile(new URL(name.replaceAll("\\", "/"), directory), "utf8"), /\.metrics\b/, name);
  const agents = await readFile(new URL("views/agents.js", directory), "utf8");
  assert.match(agents, /usage\(ctx\.view\.usage\)/, "Consumo por rol pinta la misma sección que el Observatorio");
  assert.equal(view.usage.totals.by_role.developer.total, 1110, "con las cifras del registro");
});

/**
 * G1 (22.4.1): un solo lector de resultados para `nilo metrics` y el
 * Observatorio. Hasta 22.4.0 `nilo metrics` tomaba la primera auditoría de la
 * historia del auditor por unit y la matriz del registro de bloque: con el
 * mismo filtro daban tasas distintas; `metrics` daba duración 0 sin datos y
 * cada celda heredaba las rondas y la primera auditoría de sus units.
 */
test("G1: nilo metrics y la matriz dan la misma primera auditoría, cada celda lleva sólo lo que su rol causa y lo no medido es null", async (t) => {
  const { mkdtemp: temp, readdir, readFile, writeFile } = await import("node:fs/promises");
  const { harnessPaths } = await import("#core/paths");
  const { collectMetrics } = await import("#runtime/metrics");
  const { withClosedSibling } = await import("./support/planning.mjs");
  const { ACTORS, UNIT, auditar, entregar, proyecto } = await import("./support/code-cycle.mjs");
  const parent = await temp(join(tmpdir(), "nilo-resultados-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await proyecto(parent, "resultados");

  // Sin datos: ninguna cifra en cero.
  const empty = await collectMetrics(root);
  assert.deepEqual([empty.first_pass_acceptance_rate, empty.cycles_per_work_item], [null, null]);

  await withClosedSibling(root, UNIT);
  // La primera auditoría del bloque es FAIL y la segunda PASS: dos rondas.
  await entregar(root);
  await auditar(root, { result: "FAIL" });
  await entregar(root);
  await auditar(root);
  // La historia por unit del auditor empieza en PASS (como la de una unit inocente de un bloque que falló).
  const events = harnessPaths(root).workHistoryEvents;
  for (const name of (await readdir(events)).filter((entry) => entry.endsWith(".json"))) {
    const history = JSON.parse(await readFile(join(events, name), "utf8"));
    for (const event of history.events ?? []) if (event.role === "auditor") event.outcome = "PASS";
    await writeFile(join(events, name), JSON.stringify(history), "utf8");
  }
  // Una unit con historia y sin nada medido.
  await writeFile(join(events, "SIN-MEDIR.json"), JSON.stringify({ work_item_id: "SIN-MEDIR", events: [{ role: "developer", work_item_id: "SIN-MEDIR" }] }), "utf8");
  await recordUsage(root, { source: "subagent", provider: "claude", model: "claude-opus-5-5", agent_id: "dev-1", role: "developer", unit: UNIT, tokens: tokens(100, 300) });
  await recordUsage(root, { source: "subagent", provider: "claude", model: "claude-opus-5-5", agent_id: "dev-2", role: "developer", unit: UNIT, tokens: tokens(100, 100) });
  await recordUsage(root, { source: "subagent", provider: "claude", model: "claude-sonnet-5-5", agent_id: ACTORS.auditor, role: "auditor", unit: UNIT, tokens: tokens(50, 50) });
  await recordUsage(root, { source: "subagent", provider: "claude", model: "claude-opus-5-5", agent_id: "dbg-1", role: "debugger", unit: UNIT, tokens: tokens(10, 10) });

  const metrics = await collectMetrics(root);
  const { matrix } = await usageView(root);
  const cell = (role, model) => matrix.cells.find((entry) => entry.role === role && entry.model === model);
  const developer = cell("developer", "claude-opus-5-5");
  assert.equal(metrics.first_pass_acceptance_rate, 0, "del registro de bloque, no de la historia del auditor");
  assert.equal(developer.first_pass.rate, metrics.first_pass_acceptance_rate, "las dos superficies, la misma cifra");
  assert.equal((await collectMetrics(root, { id: UNIT })).first_pass_acceptance_rate, developer.first_pass.rate, "también filtrando por la unit");
  assert.deepEqual(developer.rounds, { runs: 1, avg: 2 }, "dos ejecuciones de la misma unit cuentan su run una vez");
  assert.equal(metrics.per_work_item[UNIT].cycles, 2);
  assert.equal(metrics.per_work_item["SIN-MEDIR"].duration_ms, null, "sin medir es null, no 0");
  assert.equal(metrics.per_work_item["SIN-MEDIR"].cycles, null);
  // El auditor lleva las auditorías que hizo; ni él ni el debugger heredan rondas ni primera auditoría.
  const auditor = cell("auditor", "claude-sonnet-5-5");
  assert.deepEqual(auditor.audits, { count: 2, passed: 1, rate: 0.5 });
  for (const other of [auditor, cell("debugger", "claude-opus-5-5")]) {
    assert.deepEqual([other.rounds.avg, other.first_pass.rate], [null, null], `${other.role} no hereda lo que no causa`);
  }
});
