import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { paintStatusline } from "#agents/statusline";
import { listAccounts } from "#autonomy/accounts";
import { accountEnvironmentPath, machinePaths } from "#autonomy/machine";
import { readAccountLimits, recordAccountLimits } from "#runtime/account-limits";
import { recordSessionUsage } from "#runtime/session-usage";
import { claudeRateLimits } from "#runtime/usage-formats";
import { readUsage, recordUsage } from "#runtime/usage-ledger";
import { usageDetail, usageView } from "#view/usage-view";
import { exportView } from "#view/export";

/** MC5 (1.7.3): qué gasta cada cuenta y cuánto le queda, con la hora de la lectura y sin estimar nada. */
const NOW = new Date("2026-12-23T12:00:00Z");
const epoch = (iso) => Date.parse(iso) / 1000;
const RATES = { five_hour: { used_percentage: 42.4, resets_at: epoch("2026-12-23T15:00:00Z") }, seven_day: { used_percentage: 91, resets_at: epoch("2026-12-26T09:00:00Z") } };

async function machine(t, accounts = ["a", "b"]) {
  const directory = await mkdtemp(join(tmpdir(), "nilo cupos "));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5 }));
  await mkdir(join(directory, "proyecto"));
  const root = await resolveProject(join(directory, "proyecto"));
  await applyInstallPlan(await buildInstallPlan({ project: root, scm: "none" }));
  const env = { NILO_HOME: join(directory, "home") };
  await mkdir(machinePaths(env).accounts, { recursive: true });
  for (const name of accounts) await writeFile(accountEnvironmentPath(`claude:${name}`, env), "CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-falso\n");
  return { directory, root, env };
}
const paint = (data, account, rates, now = NOW) => paintStatusline({ root: data.root, input: { session_id: "s-1", ...(rates ? { rate_limits: rates } : {}) }, env: { ...data.env, ...(account ? { NILO_ACCOUNT_CLAUDE: account } : {}) }, now });

test("la barra de estado guarda lo que queda de su cuenta y la vista y account:list lo enseñan con su hora", async (t) => {
  const data = await machine(t);
  await paint(data, "a", RATES);
  await paint(data, "b", { five_hour: { used_percentage: 0 } });
  const spend = (account, input) => recordUsage(data.root, { source: "session", provider: "claude", account, session_id: `s-${account}`, tokens: { input, output: 0 }, recorded_at: NOW.toISOString() });
  await spend("a", 100); await spend("b", 7); await spend(null, 3);
  const { accounts } = await usageView(data.root, {}, { now: NOW, env: data.env });
  assert.deepEqual(accounts.map((entry) => [entry.account, entry.total, entry.known]), [["claude:a", 100, true], ["claude:b", 7, true], ["claude:sin-cuenta", 3, false]]);
  assert.deepEqual(accounts[0].limits, { at: NOW.toISOString(), source: "statusline", windows: [{ minutes: 300, used_percent: 42.4, resets_at: "2026-12-23T15:00:00.000Z", renewed: false },
    { minutes: 10_080, used_percent: 91, resets_at: "2026-12-26T09:00:00.000Z", renewed: false }] });
  assert.deepEqual(accounts[1].limits.windows.map((window) => window.minutes), [300], "la semanal no llegó: no se inventa");
  assert.equal(accounts[2].limits, null);
  const listed = (await listAccounts({ env: data.env, now: NOW })).accounts;
  assert.deepEqual(listed.map((account) => [account.account, account.limits?.windows.length ?? null]).slice(0, 3), [["claude:a", 2], ["claude:b", 1], ["claude:default", null]]);
  const filtered = await usageDetail(data.root, { account: "claude:b" }, { now: NOW, env: data.env });
  assert.deepEqual([filtered.totals.total, filtered.executions.map((entry) => entry.account)], [7, ["claude:b"]]);
  assert.deepEqual((await readUsage(data.root, { account: "claude:sin-cuenta" })).length, 1);
});

test("sin dato no es cero, y una ventana que ya se renovó no enseña un porcentaje viejo", async (t) => {
  const data = await machine(t);
  await paint(data, "a", undefined);
  await paint(data, "a", {});
  await paint(data, null, RATES);
  assert.equal((await readAccountLimits({ env: data.env, now: NOW })).size, 0, "sin lectura no hay fichero, y sin saber la cuenta no se le apunta a nadie");
  await paint(data, "a", RATES);
  const later = await readAccountLimits({ env: data.env, now: new Date("2026-12-23T16:00:00Z") });
  assert.deepEqual(later.get("claude:a").limits.windows.map((window) => [window.used_percent, window.renewed]), [[null, true], [91, false]]);
  assert.equal(claudeRateLimits({ five_hour: { used_percentage: null } }), null);
  // La barra se repinta cada pocos segundos: la misma lectura no se reescribe hasta pasados cinco minutos.
  const windows = claudeRateLimits(RATES).windows;
  const at = async (minutes) => (await recordAccountLimits({ provider: "claude", account: "a", windows, source: "statusline" }, { env: data.env, now: new Date(NOW.getTime() + minutes * 60_000) })).at;
  assert.equal(await at(4), NOW.toISOString());
  assert.notEqual(await at(6), NOW.toISOString());
});

test("en Codex sale del registro de la sesión, y con una sola cuenta en la máquina el consumo es suyo sin marca", async (t) => {
  const data = await machine(t, []);
  const transcript = join(data.directory, "rollout.jsonl");
  await writeFile(transcript, `${JSON.stringify({ timestamp: NOW.toISOString(), type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 10, output_tokens: 1 } },
    rate_limits: { primary: { used_percent: 12, window_minutes: 300, resets_at: epoch("2099-01-01T00:00:00Z") }, secondary: { used_percent: 30, window_minutes: 10_080, resets_at: epoch("2099-01-02T00:00:00Z") } } } })}\n`);
  await recordSessionUsage({ project: data.root, host: "codex", input: { session_id: "c-1", transcript_path: transcript }, env: data.env });
  assert.deepEqual((await readAccountLimits({ env: data.env })).get("codex:default").limits.windows.map((window) => window.used_percent), [12, 30]);
  assert.deepEqual((await readUsage(data.root)).map((entry) => entry.account), ["default"]);
  // Con cuentas conectadas y sin marca no se sabe cuál es: no se le apunta a ninguna.
  const several = await machine(t);
  await recordSessionUsage({ project: several.root, host: "claude", input: { session_id: "s-1" }, env: several.env });
  assert.deepEqual((await readUsage(several.root)).map((entry) => entry.account), [null]);
});

test("la copia que se comparte no lleva el cupo ni las cuentas que no trabajaron en el proyecto", async (t) => {
  const data = await machine(t);
  const previous = process.env.NILO_HOME;
  process.env.NILO_HOME = data.env.NILO_HOME;
  t.after(() => { if (previous === undefined) delete process.env.NILO_HOME; else process.env.NILO_HOME = previous; });
  await paint(data, "a", RATES); await paint(data, "cuenta-que-no-trabajo", RATES);
  await recordUsage(data.root, { source: "session", provider: "claude", account: "a", session_id: "s-a", tokens: { input: 5, output: 0 } });
  const out = join(data.directory, "copia.html");
  await exportView({ project: data.root, out });
  const html = await readFile(out, "utf8");
  assert.match(html, /claude:a/);
  assert.doesNotMatch(html, /cuenta-que-no-trabajo|42\.4/);
});
