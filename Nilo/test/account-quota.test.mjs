import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { refreshAccountLimits, refreshProjectLimits } from "#agents/account-quota";
import { autonomyHook } from "#agents/relay";
import { listAccounts } from "#autonomy/accounts";
import { accountEnvironmentPath, machinePaths } from "#autonomy/machine";
import { readAccountLimits, recordAccountLimits } from "#runtime/account-limits";
import { claudeUsageReport } from "#runtime/usage-formats";
import { fakeClis } from "./support/fake-cli.mjs";

const BIN = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));

/** CU1 (1.7.4): el cupo sólo llegaba por la barra de estado, y en VS Code o en un agente de otra cuenta no hay barra. */
async function machine(t, { accounts = ["uno", "dos"], usage = { uno: [23, 9], dos: [80, 40] } } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "nilo cupo "));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5 }));
  const { env, log } = await fakeClis(directory, ["claude"]);
  Object.assign(env, { NILO_HOME: join(directory, "home"), FAKE_CLI_USAGE: JSON.stringify(usage) });
  for (const key of ["CLAUDE_CODE_OAUTH_TOKEN", "NILO_ACCOUNT_CLAUDE", "ANTHROPIC_API_KEY"]) delete env[key];
  await mkdir(machinePaths(env).accounts, { recursive: true });
  for (const name of accounts) await writeFile(accountEnvironmentPath(`claude:${name}`, env), `CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-${name}-secreto\n`);
  const questions = async () => (await readFile(join(directory, "log", "usage.log"), "utf8").catch(() => "")).split("\n").filter(Boolean).sort();
  return { directory, env, log, questions };
}
const used = (entry) => entry.limits?.windows.map((window) => window.used_percent) ?? null;

test("CU1: cada cuenta da su cupo sin barra de estado, con de dónde salió, y la que no puede dice por qué", async (t) => {
  const { env, questions, directory } = await machine(t);
  assert.deepEqual((await refreshAccountLimits(null, { env })).sort(), ["claude:default", "claude:dos", "claude:uno"]);
  const { accounts } = await listAccounts({ env });
  const of = (name) => accounts.find((entry) => entry.account === `claude:${name}`);
  assert.deepEqual([used(of("uno")), used(of("dos")), used(of("default"))], [[23, 9], [80, 40], null]);
  assert.deepEqual([of("uno").limits.source, of("uno").limits.windows.map((window) => window.minutes)], ["asked", [300, 10_080]]);
  assert.match(of("default").limits_problem.why, /no da el cupo/);
  assert.deepEqual(await questions(), ["default", "dos", "uno"], "una pregunta por cuenta, cada una con la suya");
  for (const name of await readdir(join(directory, "home", "limits"))) assert.doesNotMatch(await readFile(join(directory, "home", "limits", name), "utf8"), /sk-ant/);
});

test("CU1: dos comandos seguidos preguntan una vez; pasados diez minutos se vuelve a preguntar, y a la que no contestó, a los treinta", async (t) => {
  const { env, questions } = await machine(t, { accounts: ["uno", "muda"], usage: { uno: [23, 9] } });
  const accounts = ["claude:uno", "claude:muda"];
  const now = new Date();
  const later = (minutes) => new Date(now.getTime() + minutes * 60_000);
  assert.equal((await refreshAccountLimits(accounts, { env, now })).length, 2);
  assert.deepEqual(await refreshAccountLimits(accounts, { env, now: later(9) }), []);
  assert.deepEqual(await refreshAccountLimits(accounts, { env, now: later(11) }), ["claude:uno"]);
  assert.deepEqual((await refreshAccountLimits(accounts, { env, now: later(31) })).sort(), ["claude:muda", "claude:uno"]);
  assert.equal((await questions()).length, 5);
});

test("CU1: no contestar no borra la última lectura, y una lectura nueva quita el aviso", async (t) => {
  const { env } = await machine(t, { accounts: ["uno"], usage: {} });
  const now = new Date();
  await recordAccountLimits({ provider: "claude", account: "uno", windows: [{ minutes: 300, used_percent: 12, resets_at: null }], source: "statusline" }, { env, now: new Date(now.getTime() - 3_600_000) });
  await refreshAccountLimits(["claude:uno"], { env, now });
  const kept = (await readAccountLimits({ env, now })).get("claude:uno");
  assert.deepEqual([used(kept), kept.limits.source, Boolean(kept.limits_problem)], [[12], "statusline", true]);
  await refreshAccountLimits(["claude:uno"], { env: { ...env, FAKE_CLI_USAGE: JSON.stringify({ uno: [15, 2] }) }, now: new Date(now.getTime() + 31 * 60_000) });
  const fresh = (await readAccountLimits({ env, now })).get("claude:uno");
  assert.deepEqual([used(fresh), fresh.limits.source, fresh.limits_problem], [[15, 2], "asked", undefined]);
});

test("CU1: a una versión que podría gastar no se le pregunta, y una respuesta que gastó no vale ni se repite ese día", async (t) => {
  const { env, questions } = await machine(t, { accounts: ["uno"], usage: { uno: "spent" } });
  const now = new Date();
  await refreshAccountLimits(["claude:uno"], { env: { ...env, FAKE_CLI_VERSION: "2.1.354" }, now });
  assert.deepEqual(await questions(), []);
  assert.match((await readAccountLimits({ env, now })).get("claude:uno").limits_problem.why, /2\.1\.355 o posterior/);
  const after = (minutes) => new Date(now.getTime() + minutes * 60_000);
  await refreshAccountLimits(["claude:uno"], { env, now: after(31) });
  assert.match((await readAccountLimits({ env, now })).get("claude:uno").limits_problem.why, /al modelo/);
  await refreshAccountLimits(["claude:uno"], { env, now: after(120) });
  assert.equal((await questions()).length, 1);
  assert.deepEqual(claudeUsageReport("no es json"), { problem: "Claude no contestó" });
});

test("CU1: account:list la pide y no enseña el token; un hook no arranca ninguna CLI", async (t) => {
  const { env, directory, questions } = await machine(t, { accounts: ["uno"], usage: { uno: [23, 9] } });
  await mkdir(join(directory, "proyecto"));
  const root = await resolveProject(join(directory, "proyecto"));
  await applyInstallPlan(await buildInstallPlan({ project: root, scm: "none" }));
  for (const event of ["SessionStart", "UserPromptSubmit", "Stop"]) await autonomyHook({ project: root, env, input: { hook_event_name: event, session_id: "s-1", prompt: "sigue" } });
  assert.deepEqual(await questions(), []);
  const listed = spawnSync(process.execPath, [BIN, "account:list"], { cwd: root, env, encoding: "utf8", windowsHide: true });
  assert.equal(listed.status, 0, listed.stderr);
  // Las del proyecto: su cuenta de Claude, una sola vez, y nada de los proveedores que no dicen su cupo así.
  assert.deepEqual(await refreshProjectLimits(root, ["gemini", "codex", "claude", "claude:default", "claude:uno"], { env, now: new Date(Date.now() + 31 * 60_000) }), ["claude:default", "claude:uno"]);
  assert.deepEqual(used(JSON.parse(listed.stdout).accounts.find((entry) => entry.account === "claude:uno")), [23, 9]);
  assert.doesNotMatch(listed.stdout + listed.stderr, /sk-ant/);
});
