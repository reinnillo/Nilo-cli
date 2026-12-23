import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { readJson, writeJsonAtomic } from "#core/json";
import { syncAgentIntegration } from "#agents/hooks";
import { admission, admissionCapacity } from "#agents/admission";
import { createDelegation, declareSubagentCapability, startAgentSession } from "#agents/agents";
import { startRoleRun, superviseExternalRun } from "#agents/external-agents";
import { providerStatePath } from "#agents/external-providers";
import { readExternalRun, writeExternalRun } from "#agents/external-runs";
import { setModelProfile } from "#agents/model-profile";
import { detachedExecutor, refreshObservations, roleExecutor, roleExecutorProviders } from "#agents/role-executor";
import { parseExecutor } from "#agents/roles";
import { accountEnvironmentPath, machinePaths } from "#autonomy/machine";
import { readUsage } from "#runtime/usage-ledger";
import { nextAction } from "#work/next";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import { fakeClis } from "./support/fake-cli.mjs";

/** MC6 (1.7.3): se reparte entre cuentas, no entre proveedores, y lo que pasa al agotarse una lo decide el propietario. */
const UNTIL = "2099-01-01T00:00:00.000Z";
const seen = (root, provider, account, state = {}) => writeJsonAtomic(providerStatePath(root, provider, account), { provider, account, pause: null, installed: true, version: "9.9.9",
  logged_in: true, confinement: { read: "enforced", write: "instructed" }, hooks: "trusted", hooks_last_confirmed: "trusted", observed_at: new Date().toISOString(), ...state });
const spend = (root, provider, account) => seen(root, provider, account, { pause: { reason: "EXHAUSTED", since: new Date().toISOString(), until: UNTIL } });

/** Una máquina con dos cuentas de Claude (`a`, la de la sesión, y `b`) y una de Codex, todas observadas. */
async function machine(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo reparto "));
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 5 }));
  await mkdir(join(parent, "proyecto"));
  const root = await resolveProject(join(parent, "proyecto"));
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Reparto" }));
  await syncAgentIntegration({ project: root, apply: true });
  const previous = Object.fromEntries(["NILO_HOME", "NILO_ACCOUNT_CLAUDE", "NILO_ACCOUNT_CODEX"].map((key) => [key, process.env[key]]));
  t.after(() => { for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  Object.assign(process.env, { NILO_HOME: join(parent, "home"), NILO_ACCOUNT_CLAUDE: "a" });
  delete process.env.NILO_ACCOUNT_CODEX;
  await mkdir(machinePaths().accounts, { recursive: true });
  for (const name of ["a", "b"]) await writeFile(accountEnvironmentPath(`claude:${name}`), `CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-${name}\n`);
  await seen(root, "claude", "a"); await seen(root, "claude", "b"); await seen(root, "codex", "default");
  const set = (role, executor) => setModelProfile({ project: root, role, executor });
  const who = async (role, principal = "claude") => { const found = await roleExecutor(root, { role, principal }); return [found.provider, found.account ?? null, found.surface, Boolean(found.waiting)]; };
  return { parent, root, set, who };
}

test("cada rol va a la cuenta que eligió el propietario; la de la sesión corre como su subagente", async (t) => {
  const { root, set, who } = await machine(t);
  await set("developer", "claude:b"); await set("explorer", "codex"); await set("auditor", "claude:a"); await set("hack", "claude");
  assert.deepEqual(await who("developer"), ["claude", "b", "external-cli", false], "otra cuenta del mismo proveedor exige otro proceso");
  assert.deepEqual(await who("explorer"), ["codex", "default", "external-cli", false]);
  assert.deepEqual(await who("auditor"), ["claude", null, "subagent", false], "es la de la sesión");
  assert.deepEqual(await who("hack"), ["claude", null, "subagent", false], "los valores de antes no cambian");
  assert.match((await roleExecutor(root, { role: "developer", principal: "claude" })).why, /developer va a Claude con la cuenta b: ajuste del propietario \(profile:set --role developer --executor claude:b\)/);
  // Sin sesión, también se lanza en la cuenta que dice.
  const alone = await detachedExecutor(root, { role: "developer", principal: "claude" });
  assert.deepEqual([alone.provider, alone.account], ["claude", "b"]);
  assert.deepEqual(await roleExecutorProviders(root, { role: "developer", principal: "claude" }), ["claude:b"]);
});

test("una lista usa la primera que pueda, y una agotada se espera o se sustituye según on_exhausted", async (t) => {
  const { root, set, who } = await machine(t);
  const exhausted = (onExhausted, provider) => setModelProfile({ project: root, onExhausted, provider });
  await set("developer", "claude:b,codex,principal");
  assert.deepEqual(await who("developer"), ["claude", "b", "external-cli", false]);
  await seen(root, "claude", "b", { logged_in: false });
  assert.deepEqual(await who("developer"), ["codex", "default", "external-cli", false], "sin sesión iniciada no hay nada que esperar: la siguiente");
  await spend(root, "claude", "b");
  assert.deepEqual(await who("developer"), ["claude", "b", "external-cli", true], "por defecto se espera a que vuelva");
  assert.match((await roleExecutor(root, { role: "developer", principal: "claude" })).why, /agotó su cupo hasta 2099.*--on-exhausted lo cambia/);
  await exhausted("other-provider");
  assert.deepEqual(await who("developer"), ["codex", "default", "external-cli", false]);
  await set("developer", "claude:b");
  assert.deepEqual(await who("developer"), ["codex", "default", "external-cli", false], "sin lista, el ajuste añade el otro proveedor");
  await seen(root, "codex", "default", { logged_in: false });
  assert.deepEqual(await who("developer"), ["claude", "b", "external-cli", true], "otro proveedor no es otra cuenta de Claude, ni la de la sesión");
  await exhausted("any-account", "claude");
  assert.deepEqual(await who("developer"), ["claude", "a", "external-cli", false]);
});

test("en Codex no se salta a otra cuenta propia al agotar una, ni con una lista que la nombre", async (t) => {
  const { root, set, who } = await machine(t);
  await mkdir(join(process.env.NILO_HOME, "codex-c"), { recursive: true });
  await writeFile(accountEnvironmentPath("codex:c"), `CODEX_HOME=${join(process.env.NILO_HOME, "codex-c")}\n`);
  await seen(root, "codex", "c"); await spend(root, "codex", "default");
  await assert.rejects(setModelProfile({ project: root, onExhausted: "any-account" }), /PROFILE-INVALID: on_exhausted\.codex: any-account no se ofrece.*OpenAI prohíben eludir sus límites/);
  assert.equal((await readJson(join(root, ".Nilo", "config.json"))).agent_runtime?.on_exhausted, undefined, "rechazado no escribe nada");
  await set("developer", "codex:default,codex:c");
  assert.deepEqual(await who("developer"), ["codex", "default", "external-cli", true]);
  await setModelProfile({ project: root, onExhausted: "other-provider" });
  assert.deepEqual(await who("developer"), ["claude", null, "subagent", false], "el otro proveedor es la sesión");
  const notice = await setModelProfile({ project: root, onExhausted: "any-account", provider: "claude" });
  assert.match(notice.warnings[0], /Anthropic prohíbe eludir sus medidas de protección/);
  assert.deepEqual(notice.on_exhausted, { claude: "any-account", codex: "other-provider" });
});

test("los valores de antes siguen igual con la otra CLI agotada, salvo que el propietario pida esperarla", async (t) => {
  const { root, who } = await machine(t);
  await spend(root, "codex", "default");
  assert.deepEqual(await who("developer"), ["claude", null, "subagent", false]);
  await setModelProfile({ project: root, onExhausted: "wait", provider: "codex" });
  assert.deepEqual(await who("developer"), ["codex", "default", "external-cli", true]);
});

test("el run abre la cuenta elegida, su límite no frena a otra y su consumo se le apunta a ella", async (t) => {
  const { parent, root, set } = await machine(t);
  await set("developer", "claude:b");
  const config = join(root, ".Nilo", "config.json");
  const value = await readJson(config);
  await writeJsonAtomic(config, { ...value, agent_runtime: { ...value.agent_runtime, limits: { claude: { external_runs: 1 } } } });
  // Un run vivo en la cuenta `a` llena la suya, no la `b`.
  await writeExternalRun(root, { schema_version: "1.0.0", run_id: "ext-vivo-abcdef", provider: "claude", account: "a", initiative_id: "otra", access: "read", status: "RUNNING",
    started_at: new Date().toISOString(), heartbeat_at: new Date().toISOString() });
  const capacity = await admissionCapacity(root, Date.now(), { parallelism: 16 });
  const fits = (account, reserved) => admission(capacity, { kind: "external-run", provider: "claude", account, ...(reserved ? { reserved } : {}) });
  assert.deepEqual([fits("a").admitted, fits("b").admitted], [false, true]);
  assert.match(fits("a").why, /1 runs de claude vivos y el límite es 1 por cuenta, en a/);
  assert.equal(fits("b", { external: 1, accounts: { "claude:b": 1 } }).admitted, false, "lo que el lote ya propone cuenta en su cuenta");
  assert.equal(fits("b", { external: 1, accounts: { "codex:default": 1 } }).admitted, true);

  await addAuthorizedWorkItem({ project: root, id: "UNIT-CUENTA", goal: "Documentar la puesta en marcha con la segunda cuenta", risk: "low", assignedRole: "developer",
    readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["ok"], tests: ["node --version"] });
  const session = await startAgentSession({ project: root, provider: "claude", sessionId: "claude-principal" });
  await declareSubagentCapability({ project: root, sessionId: session.session_id, state: "reported_available", runtime: "claude-code", evidence: ["Superficie simulada en la prueba"] });
  const payload = await nextAction({ project: root, sessionId: session.session_id });
  const intent = payload.next?.delegation ?? payload.launch?.units?.[0]?.delegation;
  assert.deepEqual([intent.executor.provider, intent.executor.account], ["claude", "b"], "next dice a qué cuenta va");
  const startRun = (where, delegation, options) => startRoleRun(where, delegation, { ...options, supervise: async () => {} });
  const delegate = () => createDelegation({ project: root, sessionId: session.session_id, id: "UNIT-CUENTA", role: "developer", agentId: "dev-b", mode: "background", objective: "Trabajar la unit en la segunda cuenta.", startRun });
  await spend(root, "claude", "b");
  await assert.rejects(delegate(), /DELEGATION-ADMISSION: claude \(b\) está en pausa por EXHAUSTED hasta 2099/);
  const waiting = await nextAction({ project: root, sessionId: session.session_id });
  assert.match(JSON.stringify([waiting.next, waiting.launch]), /2099-01-01/, "next dice hasta cuándo se espera");
  await seen(root, "claude", "b");
  const delegation = await delegate();
  assert.deepEqual([delegation.executor.account, (await readExternalRun(root, delegation.external_run)).account], ["b", "b"]);
  const clis = await fakeClis(parent, ["claude"]);
  await superviseExternalRun({ project: root, runId: delegation.external_run, env: { ...clis.env, NILO_HOME: process.env.NILO_HOME, NILO_ACCOUNT_CLAUDE: "a", CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-a" } });
  assert.equal((await readJson(clis.log("claude"))).account.claude, "b");
  assert.deepEqual((await readUsage(root, { role: "developer" })).map((entry) => [entry.provider, entry.account]), [["claude", "b"]]);
});

test("sólo se observan las cuentas que el rol puede usar, y una sin conectar se dice en vez de abrir otra", async (t) => {
  const { root, set, who } = await machine(t);
  const result = await setModelProfile({ project: root, role: "developer", executor: "claude:no-existe,codex" });
  assert.match(result.warnings[0], /claude:no-existe no está conectada en esta máquina.*nilo account:connect no-existe/);
  assert.deepEqual(await who("developer"), ["codex", "default", "external-cli", false]);
  await set("developer", "claude:b");
  await seen(root, "claude", "b", { observed_at: "2020-01-01T00:00:00.000Z" });
  const observed = [];
  const observe = async (where, provider, { account }) => { observed.push(`${provider}:${account}`); await seen(where, provider, account); };
  assert.deepEqual(await refreshObservations(root, { principal: "claude", providers: ["claude:b", "claude:no-existe"], observe }), ["claude:b"]);
  assert.deepEqual(observed, ["claude:b"]);
  for (const bad of ["claude:", "gemini:x", "claude:b,,codex", "otro", ""]) assert.equal(parseExecutor(bad), null, bad);
  await assert.rejects(set("developer", "gemini:x"), /PROFILE-INVALID: roles\.developer\.executor.*una cuenta como claude:trabajo/);
});
