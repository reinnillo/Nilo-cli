import test from "node:test";
import assert from "node:assert/strict";
import { readFile, rm } from "node:fs/promises";
import { readJson } from "#core/json";
import { harnessPaths } from "#core/paths";
import { agentAccounts, checkAgentAccounts, refreshAgentAccounts } from "#agents/agent-accounts";
import { setModelProfile } from "#agents/model-profile";
import { roleExecutor } from "#agents/role-executor";
import { shareAccounts } from "#autonomy/accounts";
import { accountEnvironmentPath } from "#autonomy/machine";
import { doctor } from "#validation/doctor";
import { accountsMachine, seen, spend } from "./support/accounts-machine.mjs";

/** CU4 (1.7.4): las cuentas que reciben agentes las dice el reparto, y se miran al elegirlas, no en la primera delegación. */
const OLD = "2020-01-01T00:00:00.000Z";
/** Una CLI de mentira: apunta a quién se miró y a la vez de cuántas, y deja la observación que diga `states`. Ninguna contesta hasta que hay `expected` a la vez. */
function observer(states = {}, expected = 1) {
  const looked = []; let live = 0; let arrived; const all = new Promise((resolve) => { arrived = resolve; }); const together = { most: 0 };
  const observe = async (root, provider, { account = "default" } = {}) => {
    looked.push(`${provider}:${account}`); live += 1; together.most = Math.max(together.most, live);
    if (live === expected) arrived();
    await Promise.race([all, new Promise((resolve) => { setTimeout(resolve, 30_000).unref(); })]);
    live -= 1;
    await seen(root, provider, account, states[`${provider}:${account}`]);
  };
  // El cupo se pregunta aparte (CU1): aquí no contesta nadie.
  return { observe, looked, together, run: async () => ({ code: 1, stdout: "", stderr: "" }) };
}
const checks = async (root) => (await doctor(root)).checks.filter((check) => check.id === "agent-account");

test("el nombre corto se guarda completo; uno que no existe o que puede ser de dos se rechaza sin tocar nada", async (t) => {
  const { root } = await accountsMachine(t, ["reinnillo-claude", "remaster", "trabajo"]);
  const set = (executor) => setModelProfile({ project: root, role: "developer", executor });
  const saved = async () => (await readJson(harnessPaths(root).config)).agent_runtime.roles?.developer?.executor;
  await set("claude:rein, codex,trabajo");
  assert.equal(await saved(), "claude:reinnillo-claude,codex,claude:trabajo");
  const before = await readFile(harnessPaths(root).config, "utf8");
  await assert.rejects(set("claude:re"), /ACCOUNT-AMBIGUOUS.*claude:reinnillo-claude, claude:remaster/);
  await assert.rejects(set("re"), /ACCOUNT-AMBIGUOUS/);
  await assert.rejects(set("claude:nadie"), /ACCOUNT-UNKNOWN.*claude:trabajo/);
  await assert.rejects(set("princpal"), /PROFILE-INVALID: roles\.developer\.executor/);
  await assert.rejects(setModelProfile({ project: root, role: "developer", risk: "high", executor: "claude:nadie" }), /ACCOUNT-UNKNOWN/);
  assert.equal(await readFile(harnessPaths(root).config, "utf8"), before);
});

test("al elegir una cuenta se mira en el momento, y el reparto ya la usa sin una primera delegación", async (t) => {
  const { root } = await accountsMachine(t, ["a", "b", "c"]);
  await seen(root, "claude", "b", { observed_at: OLD });
  await setModelProfile({ project: root, role: "developer", executor: "claude:b" });
  await setModelProfile({ project: root, role: "auditor", risk: "high", executor: "claude:c" });
  const stale = await roleExecutor(root, { role: "developer", principal: "claude" });
  assert.equal(stale.candidates[0].code, "observation-stale");
  const { observe, looked, run } = observer();
  assert.deepEqual(await checkAgentAccounts(root, { role: "developer", observe, run }), [{ account: "claude:b", roles: ["developer"], ready: true }]);
  assert.deepEqual(looked, ["claude:b"], "la vigente no se vuelve a mirar");
  const now = await roleExecutor(root, { role: "developer", principal: "claude" });
  assert.deepEqual([now.account, now.surface], ["b", "external-cli"]);
  assert.deepEqual((await agentAccounts(root)).map((entry) => [entry.account, entry.roles]), [["claude:b", ["developer"]], ["claude:c", ["auditor"]]], "también las de un solo riesgo");
});

test("doctor dice de cada cuenta que recibe agentes si puede, y con qué orden se arregla", async (t) => {
  const { root } = await accountsMachine(t, ["a", "b", "c", "d"]);
  assert.deepEqual(await checks(root), [], "sin cuentas elegidas no hay nada que decir");
  await shareAccounts({ names: ["a", "b", "c", "codex"], project: root });
  await setModelProfile({ project: root, role: "developer", executor: "claude:d" });
  await seen(root, "claude", "b", { logged_in: false });
  await spend(root, "claude", "c");
  await seen(root, "codex", "default", { logged_in: false });
  const found = Object.fromEntries((await checks(root)).map((check) => [/^\S+/.exec(check.detail)[0], [check.status, check.command ?? null]]));
  assert.deepEqual(found, { "claude:d": ["PASS", null], "claude:a": ["PASS", null], "claude:b": ["WARN", "nilo account:connect b"], "claude:c": ["INFO", null], "codex:default": ["WARN", "codex login"] });
  assert.match((await checks(root)).find((check) => check.detail.startsWith("claude:b")).detail, /no puede recibir agentes ahora \(.*auditor.*\): la sesión de la cuenta de Claude no está iniciada/);
  // La que falta en esta máquina también, con lo que la conecta.
  await rm(accountEnvironmentPath("claude:d"));
  assert.deepEqual((await checks(root)).filter((check) => check.detail.startsWith("claude:d")).map((check) => [check.status, check.command]), [["WARN", "nilo account:connect d"]]);
});

test("se vuelve a mirar la que no podía, aunque se mirara hace poco, y todas van a la vez", async (t) => {
  const { root } = await accountsMachine(t, ["a", "b", "c"]);
  await shareAccounts({ names: ["a", "b", "c"], project: root });
  for (const name of ["a", "b", "c"]) await seen(root, "claude", name, { logged_in: false });
  const { observe, looked, together, run } = observer({}, 4);
  await refreshAgentAccounts(root, { observe, run });
  assert.deepEqual(looked.sort(), ["claude:a", "claude:b", "claude:c", "claude:default"], "y la que usa el proyecto");
  assert.equal(together.most, 4);
  assert.deepEqual((await agentAccounts(root)).map((entry) => entry.ready), [true, true, true]);
});
