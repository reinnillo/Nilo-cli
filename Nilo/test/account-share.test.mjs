import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readJson, writeJsonAtomic } from "#core/json";
import { accountMargin, rankAccounts } from "#agents/account-share";
import { createDelegation, declareSubagentCapability, startAgentSession } from "#agents/agents";
import { startRoleRun } from "#agents/external-agents";
import { writeExternalRun } from "#agents/external-runs";
import { setModelProfile, showModelProfile } from "#agents/model-profile";
import { detachedExecutor, roleExecutor, roleExecutorProviders } from "#agents/role-executor";
import { removeAccount, shareAccounts } from "#autonomy/accounts";
import { accountEnvironmentPath, findAccount, readRegistry, removeMachine, writeMachine } from "#autonomy/machine";
import { recordAccountLimits } from "#runtime/account-limits";
import { recordUsage } from "#runtime/usage-ledger";
import { nextAction } from "#work/next";
import { accountsMachine, seen, spend } from "./support/accounts-machine.mjs";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

/** CU2 (1.7.4): el propietario dice qué cuentas entran, y Nilo manda cada agente a la que tiene más margen. */
const HOUR = 3_600_000;
const NOW = Date.parse("2026-12-24T12:00:00.000Z");
const week = (used, hours, now = NOW) => ({ minutes: 10_080, used_percent: used, resets_at: new Date(now + hours * HOUR).toISOString() });
const short = (used, hours, now = NOW) => ({ minutes: 300, used_percent: used, resets_at: new Date(now + hours * HOUR).toISOString() });
const account = (key, windows, extra = {}) => ({ key, limits: windows ? { windows } : null, live: 0, spent: 0, full: false, ...extra });
const order = (accounts) => rankAccounts(accounts, NOW).accounts.map((entry) => entry.key);

test("gana la que tiene más margen, y con los agentes en marcha el trabajo se reparte", () => {
  // La ventana más apretada manda, aunque la otra esté casi entera.
  assert.deepEqual([accountMargin({ windows: [short(90, 4), week(10, 80)] }, NOW).minutes, accountMargin({ windows: [short(10, 4), week(95, 80)] }, NOW).minutes], [300, 10_080]);
  assert.deepEqual(order([account("claude:a", [week(65, 84)]), account("claude:b", [week(20, 84)])]), ["claude:b", "claude:a"]);
  // Con lo mismo gastado, antes la que se renueva antes: lo que no use se pierde.
  assert.deepEqual(order([account("claude:a", [week(50, 100)]), account("claude:b", [week(50, 12)])]), ["claude:b", "claude:a"]);
  // Una ventana ya renovada está entera; una agotada va la última, y la que no tiene hueco, detrás de las que sí.
  assert.equal(accountMargin({ windows: [{ minutes: 300, used_percent: null, renewed: true, resets_at: null }] }, NOW).free, 1);
  assert.deepEqual(order([account("claude:a", [week(100, 1)]), account("claude:b", [week(99, 160)]), account("claude:c", [week(0, 160)], { full: true })]), ["claude:b", "claude:c", "claude:a"]);
  assert.deepEqual(order([account("claude:a", [week(30, 84)]), account("claude:b", [week(30, 84)])]), ["claude:a", "claude:b"], "con un empate, la que se nombró antes");
  // Diez agentes seguidos: más a la que más margen tiene, y ninguna se queda sin ninguno.
  const three = [account("claude:a", [week(60, 84)], { live: 1 }), account("claude:b", [week(20, 84)]), account("claude:c", [week(40, 84)])];
  const given = { "claude:a": 0, "claude:b": 0, "claude:c": 0 };
  for (let index = 0; index < 10; index += 1) { const [first] = order(three); given[first] += 1; three.find((entry) => entry.key === first).live += 1; }
  assert.deepEqual(given, { "claude:a": 1, "claude:b": 5, "claude:c": 4 });
});

test("sin la lectura de una, se comparan todas por lo que Nilo ha medido, y una agotada sigue la última", () => {
  const accounts = [account("claude:a", [week(1, 160)], { spent: 9_000_000 }), account("claude:b", null, { spent: 1_000_000 }), account("codex:default", [week(100, 10)], { spent: 0 })];
  assert.equal(rankAccounts(accounts, NOW).by, "spent");
  assert.deepEqual(order(accounts), ["claude:b", "claude:a", "codex:default"]);
});

const who = async (root, role, more = {}) => { const found = await roleExecutor(root, { role, principal: "claude", ...more }); return `${found.provider}:${found.account ?? "sesión"}${found.waiting ? " espera" : ""}`; };
const used = (name, percent, provider = "claude") => recordAccountLimits({ provider, account: name, source: "asked", windows: [week(percent, 84, Date.now())] });

/** Tres cuentas de Claude (`a`, la de la sesión) y una de Codex sin ofrecer, con el reparto activado. */
async function sharing(t) {
  const { root } = await accountsMachine(t, ["a", "b", "c"]);
  await used("a", 60); await used("b", 20); await used("c", 40);
  const result = await shareAccounts({ names: ["b", "c", "a"], project: root });
  return { root, result };
}

test("sin activarlo todo sigue igual; activado, cada agente va a la de más margen y --off lo deja como estaba", async (t) => {
  const { root } = await accountsMachine(t, ["a", "b", "c"]);
  const before = [await who(root, "developer"), await who(root, "auditor")];
  assert.deepEqual(before, ["codex:default", "claude:sesión"]);
  await used("a", 60); await used("b", 20); await used("c", 40);
  assert.deepEqual([await who(root, "developer"), await who(root, "auditor")], before);
  const on = await shareAccounts({ names: ["b", "claude:c", "a"], project: root });
  assert.deepEqual([on.status, on.accounts, on.fixed], ["shared", ["claude:b", "claude:c", "claude:a"], undefined]);
  assert.match(on.warnings.join(), /Anthropic prohíbe eludir/);
  const chosen = await roleExecutor(root, { role: "auditor", principal: "claude" });
  assert.deepEqual([chosen.provider, chosen.account, chosen.surface], ["claude", "b", "external-cli"]);
  assert.match(chosen.why, /auditor va a Claude con la cuenta b: reparto entre tus cuentas .*a claude:b le queda el 80 % de su semana, que vuelve en 3 días; a claude:c le queda el 60 % de su semana, que vuelve en 3 días$/);
  // Con la suya por delante, corre como subagente de la sesión.
  await used("a", 0); await used("b", 90); await used("c", 90);
  assert.equal(await who(root, "developer"), "claude:sesión");
  assert.deepEqual((await showModelProfile({ project: root })).executors.developer, { executor: "shared", source: "share" });
  assert.deepEqual([(await shareAccounts({ project: root })).status, (await shareAccounts({ off: true, project: root })).status], ["shared", "off"]);
  assert.deepEqual([await who(root, "developer"), await who(root, "auditor")], before);
  await assert.rejects(shareAccounts({ all: true, off: true }), /ACCOUNT-SHARE-OPTIONS/);
  await assert.rejects(shareAccounts({ names: ["otra"] }), /ACCOUNT-UNKNOWN/);
  await assert.rejects(shareAccounts({ all: true, env: { ...process.env, NILO_UNATTENDED: "w-1" } }), /ACCOUNT-OWNER-ONLY/);
});

test("lo ya lanzado cuenta, la que está en pausa no recibe y Codex, sin ofrecer, tampoco", async (t) => {
  const { root } = await sharing(t);
  const config = join(root, ".Nilo", "config.json");
  const value = await readJson(config);
  await writeJsonAtomic(config, { ...value, agent_runtime: { ...value.agent_runtime, limits: { claude: { external_runs: 0 } } } });
  const given = [];
  for (let index = 0; index < 10; index += 1) {
    const to = await who(root, "developer");
    given.push(to);
    const at = new Date().toISOString();
    if (to !== "claude:sesión") await writeExternalRun(root, { schema_version: "1.0.0", run_id: `ext-vivo-${String(index).padStart(6, "a")}`, provider: "claude", account: to.split(":")[1], initiative_id: "otra", access: "role", status: "RUNNING", started_at: at, heartbeat_at: at });
  }
  const count = (key) => given.filter((entry) => entry === key).length;
  assert.equal(count("codex:default"), 0);
  assert.ok(count("claude:b") >= count("claude:c") && count("claude:c") >= 2, given.join());
  await spend(root, "claude", "b");
  assert.notEqual(await who(root, "auditor"), "claude:b");
  assert.deepEqual((await roleExecutorProviders(root, { role: "auditor", principal: "claude" })).sort(), ["claude:b", "claude:c"], "se observan las ofrecidas, y la de la sesión no hace falta");
});

test("una unit sigue en su cuenta, un rol fijado no se mueve, y next y delegation:add dicen lo mismo", async (t) => {
  const { root } = await sharing(t);
  await addAuthorizedWorkItem({ project: root, id: "UNIT-REPARTO", goal: "Documentar la puesta en marcha con varias cuentas", risk: "low", assignedRole: "developer",
    readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["ok"], tests: ["node --version"] });
  const session = await startAgentSession({ project: root, provider: "claude", sessionId: "claude-principal" });
  await declareSubagentCapability({ project: root, sessionId: session.session_id, state: "reported_available", runtime: "claude-code", evidence: ["Superficie simulada en la prueba"] });
  const payload = await nextAction({ project: root, sessionId: session.session_id });
  const intent = payload.next?.delegation ?? payload.launch?.units?.[0]?.delegation;
  const startRun = (where, delegation, options) => startRoleRun(where, delegation, { ...options, supervise: async () => {} });
  const delegation = await createDelegation({ project: root, sessionId: session.session_id, id: "UNIT-REPARTO", role: "developer", agentId: "dev-b", mode: "background", objective: "Trabajar la unit en la cuenta con más margen.", startRun });
  assert.deepEqual([intent.executor.account, delegation.executor.account], ["b", "b"]);
  assert.match(delegation.executor.why, /le queda el 80 %/, "cada delegación guarda el porqué");
  // Aunque otra tenga ahora más margen, la unit vuelve a la suya; otra unit, no.
  await used("b", 85); await used("c", 5);
  assert.equal(await who(root, "developer", { unit: "UNIT-REPARTO" }), "claude:b");
  assert.match((await roleExecutor(root, { role: "developer", principal: "claude", unit: "UNIT-REPARTO" })).why, /ya trabajó esto en claude:b/);
  assert.equal(await who(root, "developer", { unit: "UNIT-OTRA" }), "claude:c");
  await spend(root, "claude", "b");
  assert.equal(await who(root, "developer", { unit: "UNIT-REPARTO" }), "claude:c", "si la suya no puede, sigue en otra");
  // Lo fijado manda, y la orden que lo suelta conserva el modelo que tuviera.
  await setModelProfile({ project: root, role: "auditor", executor: "codex", model: "opus" });
  assert.equal(await who(root, "auditor"), "codex:default");
  assert.deepEqual((await shareAccounts({ project: root })).fixed, [{ role: "auditor", executor: "codex", commands: ["nilo profile:set --role auditor --clear", "nilo profile:set --role auditor --model opus"] }]);
});

test("con todas agotadas espera a la que vuelve antes, y una de Codex agotada no pasa a otra de Codex", async (t) => {
  const { root } = await sharing(t);
  await writeFile(accountEnvironmentPath("codex:d"), `CODEX_HOME=${join(process.env.NILO_HOME, "codex-d")}\n`);
  await mkdir(join(process.env.NILO_HOME, "codex-d"), { recursive: true });
  await seen(root, "codex", "d");
  await used("default", 10, "codex"); await used("d", 10, "codex");
  await shareAccounts({ names: ["codex:default", "codex:d", "b"], project: root });
  await used("b", 95);
  assert.equal(await who(root, "developer"), "codex:default");
  await spend(root, "codex", "default");
  assert.equal(await who(root, "developer"), "claude:b", "sigue en Claude, no en la otra de Codex");
  await spend(root, "claude", "b", "2098-01-01T00:00:00.000Z");
  assert.equal(await who(root, "developer"), "claude:b espera", "la que vuelve antes");
  assert.match((await roleExecutor(root, { role: "developer", principal: "claude" })).why, /ninguna otra de las que repartes puede ahora/);
  assert.equal((await detachedExecutor(root, { role: "auditor", principal: "claude" })).provider, null, "lo que lanza Nilo tampoco sale del reparto");
});

test("la sesión de la CLI y una cuenta conectada que son la misma cuentan una vez, y quitar una cuenta la saca del reparto", async (t) => {
  const { root } = await sharing(t);
  await writeMachine({ ...(await readRegistry() ?? { projects: [] }), accounts: { "claude:a": { cli_session: true } } });
  assert.deepEqual((await shareAccounts({ names: ["claude:default", "a", "b"], project: root })).accounts, ["claude:a", "claude:b"]);
  process.env.NILO_ACCOUNT_CLAUDE = "default";
  await used("a", 0); await used("b", 90);
  assert.equal(await who(root, "developer"), "claude:sesión", "la sesión iniciada en la CLI es la cuenta a");
  await removeAccount({ name: "b" });
  assert.deepEqual((await shareAccounts({ project: root })).accounts, ["claude:a"]);
  await removeMachine();
  assert.deepEqual((await shareAccounts({ project: root })).accounts, ["claude:a"], "quitar la autonomía no toca el reparto");
  await assert.rejects(findAccount("b"), /ACCOUNT-UNKNOWN/);
});

test("lo medido decide mientras falte una lectura", async (t) => {
  const { root } = await accountsMachine(t, ["a", "b", "c"]);
  for (const [name, input] of [["a", 100], ["b", 9_000_000], ["c", 2_000_000]])
    await recordUsage(root, { source: "external-run", provider: "claude", account: name, run_id: `ext-${name}`, session_id: null, role: "developer", model: "sonnet", tokens: { input, output: 0, cache_read: 0, cache_write: 0, reasoning: 0 } });
  await shareAccounts({ names: ["b", "c"], project: root });
  const found = await roleExecutor(root, { role: "developer", principal: "claude" });
  assert.equal(found.account, "c");
  assert.match(found.why, /falta la lectura del cupo de claude:b, claude:c|falta la lectura del cupo de claude:c, claude:b/);
});
