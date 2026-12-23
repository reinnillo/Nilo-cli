import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { exists, resolveProject } from "#core/paths";
import { sessionHook } from "#agents/agents";
import { syncAgentIntegration } from "#agents/hooks";
import { activePauses, freeAccounts, providerPause, recordProviderEnding, recordProviderPresence } from "#agents/external-providers";
import { recordSessionLimit, sessionFailureHook, sessionLimitNotice, sessionLimitPath } from "#agents/session-limit";
import { machinePaths, writeMachine } from "#autonomy/machine";
import { recordSessionUsage } from "#runtime/session-usage";
import { nextAction } from "#work/next";

/** MC3 (1.7.3): el cupo que se agota en la conversación del propietario queda en su cuenta, con su hora, para toda la máquina. */
const NOW = Date.parse("2026-12-22T10:00:00.000Z");

async function machine(t) {
  const directory = await mkdtemp(join(tmpdir(), "nilo cupo "));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5 }));
  const roots = [];
  for (const name of ["uno", "dos"]) {
    await mkdir(join(directory, name));
    await applyInstallPlan(await buildInstallPlan({ project: join(directory, name), name }));
    roots.push(await resolveProject(join(directory, name)));
  }
  const env = { ...process.env, NILO_HOME: join(directory, "nilo-home") };
  for (const key of ["NILO_ACCOUNT_CLAUDE", "NILO_ACCOUNT_CODEX", "NILO_UNATTENDED", "NILO_EXTERNAL_RUN"]) delete env[key];
  const previous = process.env.NILO_HOME;
  process.env.NILO_HOME = env.NILO_HOME;
  t.after(() => { if (previous === undefined) delete process.env.NILO_HOME; else process.env.NILO_HOME = previous; });
  await mkdir(machinePaths(env).accounts, { recursive: true });
  for (const name of ["a", "b"]) await writeFile(join(machinePaths(env).accounts, `claude@${name}.env`), `CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-falso-${name}\n`);
  await writeFile(join(machinePaths(env).accounts, "claude@vacia.env"), "# sin credenciales\n");
  await writeMachine({ type: "server", projects: roots.map((root) => ({ root, account: "claude:a" })) }, env);
  return { directory, roots, env, marked: { ...env, NILO_ACCOUNT_CLAUDE: "a", NILO_ACCOUNT_CODEX: "default" } };
}

/** La entrada real de StopFailure (Claude Code 2.1.355), con el texto que se pida. */
const failure = (message, error = "rate_limit") => ({ session_id: "35cf012a-326f-42c6-9019-409c017f3d2b", transcript_path: "/t.jsonl", cwd: "/p", prompt_id: "p-1",
  hook_event_name: "StopFailure", error, last_assistant_message: message });

test("cada mensaje real del cupo pausa la cuenta de la sesión hasta su hora", async (t) => {
  const data = await machine(t);
  const cases = [["You've hit your weekly limit · resets Dec 23, 3pm (UTC)", "2026-12-23T15:00:00.000Z"],
    ["You've hit your 5-hour limit · resets 8:10pm (UTC)", "2026-12-22T20:10:00.000Z"],
    ["You've hit your session limit · resets 1:30pm (America/Panama)", "2026-12-22T18:30:00.000Z"]];
  for (const [message, until] of cases) {
    const limit = await sessionFailureHook({ project: data.roots[0], input: failure(message), env: data.marked, now: NOW });
    assert.deepEqual([limit.account, limit.resets_at], ["a", until], message);
    const pause = await providerPause(data.roots[0], "claude", { now: NOW, account: "a", env: data.env });
    assert.deepEqual([pause.reason, pause.until, pause.session_id], ["EXHAUSTED", until, failure("").session_id]);
  }
  assert.equal(await providerPause(data.roots[0], "claude", { now: NOW, account: "b", env: data.env }), null, "la otra cuenta sigue libre");
});

test("un error que no es el cupo no pausa nada, tampoco un exceso pasajero", async (t) => {
  const data = await machine(t);
  for (const [message, error] of [["API Error: Server is temporarily limiting requests (not your usage limit) · Rate limited", "rate_limit"],
    ["API Error: Request rejected (429) · This request would exceed your account's rate limit", "rate_limit"],
    ["Failed to authenticate. API Error: 401 OAuth access token is invalid.", "authentication_failed"],
    ["API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)", "server_error"], ["", "unknown"]]) {
    assert.equal(await sessionFailureHook({ project: data.roots[0], input: failure(message, error), env: data.marked, now: NOW }), null, message);
  }
  assert.deepEqual(await activePauses(data.roots[0], { now: NOW, env: data.env }), []);
  assert.equal(await exists(sessionLimitPath(data.roots[0], "claude")), false);
});

test("la pausa es de la cuenta: otro proyecto de la máquina la ve, y que funcione en uno la levanta en los dos", async (t) => {
  const { roots: [one, two], env, marked } = await machine(t);
  await sessionFailureHook({ project: one, input: failure("You've hit your weekly limit · resets Dec 23, 3pm (UTC)"), env: marked, now: NOW });
  const seen = await providerPause(two, "claude", { now: NOW, account: "a", env });
  assert.deepEqual([seen.reason, seen.project], ["EXHAUSTED", one]);
  assert.deepEqual((await activePauses(two, { now: NOW, env })).map((pause) => pause.key), ["claude:a"]);
  // El segundo proyecto la vio funcionar después: el cupo volvió antes de lo dicho.
  await recordProviderEnding(two, { run_id: "ext-1-ab", provider: "claude", account: "a", status: "COMPLETED" }, { now: NOW + 60_000, env });
  for (const root of [one, two]) assert.equal(await providerPause(root, "claude", { now: NOW + 60_000, account: "a", env }), null);
  // Un agotado posterior vuelve a contar.
  await recordProviderEnding(two, { run_id: "ext-2-ab", provider: "claude", account: "a", status: "EXHAUSTED", resets_at: "2026-12-22T20:00:00.000Z" }, { now: NOW + 120_000, env });
  assert.equal((await providerPause(one, "claude", { now: NOW + 120_000, account: "a", env })).until, "2026-12-22T20:00:00.000Z");
  assert.equal(await providerPause(one, "claude", { now: Date.parse("2026-12-22T20:00:01.000Z"), account: "a", env }), null, "vence sola");
});

test("la siguiente sesión y next dicen qué cuenta se agotó, hasta cuándo y cuáles quedan", async (t) => {
  const { roots: [root], env, marked } = await machine(t);
  const until = new Date(Math.ceil(Date.now() / 60_000) * 60_000 + 3 * 3_600_000).toISOString();
  await recordProviderPresence(root, "codex", { installed: true, logged_in: true, version: "0.178.0" }, { account: "default" });
  await recordSessionLimit(root, { provider: "claude", session_id: "S-cortada", resets_at: until }, { env: marked });
  assert.deepEqual(await freeAccounts(root, { env }), ["claude:b", "codex:default"], "sin la agotada ni la que no tiene credenciales");
  const opened = await sessionHook({ project: root, input: { hook_event_name: "SessionStart", session_id: "S-nueva", source: "startup" }, env: marked });
  const context = opened.hookSpecificOutput.additionalContext;
  for (const text of ["claude:a", "S-cortada", until, "claude:b, codex:default"]) assert.ok(context.includes(text), text);
  const payload = await nextAction({ project: root });
  assert.deepEqual(payload.external_paused.map((pause) => [pause.provider, pause.account, pause.until]), [["claude", "a", until]]);
  assert.deepEqual(payload.accounts_free, ["claude:b", "codex:default"]);
  assert.equal(await sessionLimitNotice(root, { env, now: Date.parse(until) + 1 }), null, "vuelto el cupo no se dice nada");
});

test("sin la marca de la cuenta se avisa y no se pausa ninguna", async (t) => {
  const { roots: [root], env } = await machine(t);
  const limit = await sessionFailureHook({ project: root, input: failure("You've hit your weekly limit · resets Dec 23, 3pm (UTC)"), env, now: NOW });
  assert.deepEqual([limit.account, limit.resets_at], [null, "2026-12-23T15:00:00.000Z"]);
  assert.deepEqual(await activePauses(root, { now: NOW, env }), []);
  const notice = await sessionLimitNotice(root, { env, now: NOW });
  assert.match(notice, /Nilo no sabe cuál es/);
  assert.match(notice, /2026-12-23T15:00/);
});

test("la sesión desatendida no se anota aquí: la cierra su supervisor con la misma pausa", async (t) => {
  const { roots: [root], marked } = await machine(t);
  assert.equal(await sessionFailureHook({ project: root, input: failure("You've hit your weekly limit · resets Dec 23, 3pm (UTC)"),
    env: { ...marked, NILO_UNATTENDED: "una-abc123-0a1b2c" }, now: NOW }), null);
});

test("Codex: las ventanas de su registro al 100 % pausan su cuenta al terminar el turno", async (t) => {
  const { directory, roots: [root], env, marked } = await machine(t);
  const reset = Math.floor(Date.now() / 1000) + 7200;
  const line = (used) => JSON.stringify({ timestamp: new Date().toISOString(), type: "event_msg", payload: { type: "token_count",
    info: { total_token_usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5, total_tokens: 15 } },
    rate_limits: { primary: { used_percent: used, window_minutes: 300, resets_at: reset }, secondary: { used_percent: 40, window_minutes: 10080, resets_at: reset + 9999 } } } });
  const transcript = join(directory, "rollout.jsonl");
  const input = { hook_event_name: "Stop", session_id: "S-codex", transcript_path: transcript };
  await writeFile(transcript, `${line(99)}\n`);
  await recordSessionUsage({ project: root, host: "codex", input, env: marked });
  assert.equal(await providerPause(root, "codex", { account: "default", env }), null, "al 99 % aún hay cupo");
  await writeFile(transcript, `${line(100)}\n`);
  await recordSessionUsage({ project: root, host: "codex", input, env: marked });
  assert.equal((await providerPause(root, "codex", { account: "default", env })).until, new Date(reset * 1000).toISOString());
});

test("el hook instalado en Claude Code recibe el corte y lo anota sin decir nada", async (t) => {
  const { roots: [root], env, marked } = await machine(t);
  await syncAgentIntegration({ project: root, apply: true });
  const settings = JSON.parse(await readFile(join(root, ".claude", "settings.local.json"), "utf8"));
  assert.match(JSON.stringify(settings.hooks.StopFailure), /claude-failure-hook\.mjs/);
  const result = await new Promise((resolve) => {
    const child = execFile(process.execPath, [join(root, ".Nilo", "hooks", "claude-failure-hook.mjs")], { cwd: root, env: marked }, (error, stdout) => resolve({ error, stdout }));
    child.stdin.end(JSON.stringify(failure("You've hit your 5-hour limit · resets 8:10pm (UTC)")));
  });
  assert.equal(result.error, null);
  assert.equal((await providerPause(root, "claude", { account: "a", env })).reason, "EXHAUSTED");
});
