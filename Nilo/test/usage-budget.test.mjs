import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { recordUsage } from "#runtime/usage-ledger";
import { budgetProblems, budgetReport, budgetStatus } from "#runtime/usage-budget";
import { admission, admissionCapacity } from "#agents/admission";
import { validateProject } from "#validation/validate";

/**
 * CO2 (1.5.0): el presupuesto de consumo por ventana. Nilo medía lo gastado y
 * no lo usaba para nada: el automático frenaba sólo al agotar la cuenta. Con un
 * presupuesto declarado, al llegar a su corte deja de lanzar hasta que lo
 * antiguo sale de la ventana; sin presupuesto, nada cambia.
 */

process.env.NILO_HOME = join(tmpdir(), `nilo-home-budget-${process.pid}`);

const NOW = Date.parse("2026-12-14T15:00:00.000Z");
const hoursAgo = (hours) => new Date(NOW - hours * 3_600_000).toISOString();

async function project(t, budget) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-budget-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const created = join(parent, "presupuesto");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Presupuesto" }));
  const root = await resolveProject(created);
  if (budget !== undefined) {
    const path = join(root, ".Nilo", "config.json");
    const config = JSON.parse(await readFile(path, "utf8"));
    await writeFile(path, `${JSON.stringify({ ...config, agent_runtime: { ...config.agent_runtime, budget } }, null, 2)}\n`);
  }
  return root;
}

const spend = (root, id, tokens, recordedAt, provider = "claude") => recordUsage(root, { source: "subagent", provider, agent_id: id,
  tokens: { input: tokens, cache_read: 10 }, recorded_at: recordedAt });

test("lo gastado en la ventana llega al corte: alcanzado, con cuándo vuelve; la ventana se mueve con el reloj", async (t) => {
  const root = await project(t, { claude: { tokens_per_window: 1000 } });
  await spend(root, "viejo", 390, hoursAgo(6));
  await spend(root, "primero", 390, hoursAgo(4));
  await spend(root, "segundo", 390, hoursAgo(1));
  await spend(root, "otro-proveedor", 5000, hoursAgo(1), "codex");
  const status = await budgetStatus(root, "claude", { now: NOW });
  assert.deepEqual([status.spent, status.cache_read, status.cutoff, status.window_hours, status.stop_at_pct], [800, 20, 700, 5, 70],
    "sólo lo de este proveedor dentro de las 5 h; la caché se cuenta y se da aparte");
  assert.equal(status.reached, true);
  assert.equal(status.reopens_at, new Date(Date.parse(hoursAgo(4)) + 5 * 3_600_000).toISOString(), "cuando sale lo más antiguo de la ventana");
  // Dos horas después, lo de hace cuatro ya no está.
  const later = await budgetStatus(root, "claude", { now: NOW + 2 * 3_600_000 });
  assert.deepEqual([later.spent, later.reached, later.reopens_at], [400, false, null]);
  // Lo que corre reserva la media de una ejecución terminada.
  const withLive = await budgetStatus(root, "claude", { now: NOW + 2 * 3_600_000, live: 1 });
  assert.deepEqual([withLive.reserved, withLive.reached], [400, true]);
  assert.equal(await budgetStatus(root, "codex", { now: NOW }), null, "sin presupuesto de codex no se corta nada");
  assert.deepEqual((await budgetReport(root, { now: NOW })).map((entry) => [entry.provider, entry.spent, entry.reached]), [["claude", 800, true]]);
});

test("la admisión desatendida no deja lanzar con el presupuesto alcanzado; la atendida y sin presupuesto, igual que antes", async (t) => {
  const root = await project(t, { claude: { tokens_per_window: 1000, stop_at_pct: 50, window_hours: 2 } });
  await spend(root, "uno", 600, new Date(Date.now() - 30 * 60_000).toISOString());
  const unattended = await admissionCapacity(root, Date.now(), { unattended: true });
  const verdict = admission(unattended, { provider: "claude", model: "sonnet" });
  assert.equal(verdict.admitted, false);
  assert.equal(verdict.cap, "budget");
  assert.match(verdict.why, /gastó 610 tokens en las últimas 2 h: llega al corte de 500 \(el 50 % de 1000, agent_runtime\.budget\.claude\); vuelve a lanzar desde/);
  assert.equal(admission(unattended, { kind: "external-run", provider: "claude" }).cap, "budget", "un run externo de ese proveedor tampoco");
  assert.equal(admission(await admissionCapacity(root, Date.now(), { unattended: false }), { provider: "claude", model: "sonnet" }).admitted, true);

  const none = await project(t);
  await spend(none, "uno", 10_000_000, new Date().toISOString());
  assert.equal(admission(await admissionCapacity(none, Date.now(), { unattended: true }), { provider: "claude", model: "sonnet" }).admitted, true);
});

test("validate rechaza un presupuesto mal escrito", async (t) => {
  assert.deepEqual(budgetProblems({ claude: { tokens_per_window: 1000, window_hours: 5, stop_at_pct: 70 } }), []);
  assert.match(budgetProblems({ claude: { window_hours: 0, otro: 1 } }).join(), /tokens_per_window es un entero.*window_hours|otro/);
  const root = await project(t, { claude: { tokens_per_window: "mucho" } });
  assert.ok((await validateProject(root)).errors.some((error) => /config-agent-budget: budget\.claude\.tokens_per_window/.test(error)));
});
