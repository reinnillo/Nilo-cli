import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { readJson } from "#core/json";
import { startAgentSession } from "#agents/agents";
import { listExternalAgents, runExternalAgent, superviseExternalRun } from "#agents/external-agents";
import { providerAccount, providerPause, readProviderState } from "#agents/external-providers";
import { readExternalRun } from "#agents/external-runs";
import { accountEnvironment, accountFile, machinePaths, markedAccount, usableAccount, writeMachine } from "#autonomy/machine";
import { recordSessionUsage } from "#runtime/session-usage";
import { readUsage } from "#runtime/usage-ledger";
import { doctor } from "#validation/doctor";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import { fakeClis } from "./support/fake-cli.mjs";

/** MC2 (1.7.3): lo que lanza Nilo trabaja con la cuenta del proyecto, y lo que se anota es la cuenta real. */
const TOKEN = { a: "sk-ant-oat01-falso-de-a", b: "sk-ant-oat01-falso-de-b" };

async function project(t, { registered = "claude:a" } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "nilo cuentas "));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5 }));
  const created = join(directory, "proyecto");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Cuentas" }));
  const root = await resolveProject(created);
  await addAuthorizedWorkItem({ project: root, id: "UNIT-A", goal: "Documentar el servicio", risk: "low",
    readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["ok"], tests: ["node --version"] });
  for (const provider of ["codex", "claude"]) await startAgentSession({ project: root, provider, sessionId: `S-${provider}` });
  const clis = await fakeClis(directory, ["claude", "codex"]);
  // El entorno de quien lanza no arrastra el de la máquina en que corre la prueba.
  const env = { ...clis.env, NILO_HOME: join(directory, "nilo-home") };
  for (const key of ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "CODEX_API_KEY", "OPENAI_API_KEY", "NILO_ACCOUNT_CLAUDE", "NILO_ACCOUNT_CODEX"]) delete env[key];
  const previous = process.env.NILO_HOME;
  process.env.NILO_HOME = env.NILO_HOME;
  t.after(() => { if (previous === undefined) delete process.env.NILO_HOME; else process.env.NILO_HOME = previous; });
  const { accounts } = machinePaths(env);
  await mkdir(accounts, { recursive: true });
  const connect = (name, lines) => writeFile(join(accounts, `${name}.env`), `${lines}\n`);
  await connect("claude@a", `CLAUDE_CODE_OAUTH_TOKEN=${TOKEN.a}`);
  await connect("claude@b", `CLAUDE_CODE_OAUTH_TOKEN=${TOKEN.b}`);
  if (registered) await writeMachine({ type: "server", projects: [{ root, account: registered }] }, env);
  const run = (provider, extra = {}) => runExternalAgent({ project: root, sessionId: provider === "claude" ? "S-codex" : "S-claude", initiative: "fixture", provider,
    task: "Resume el servicio", env: { ...env, ...extra } });
  return { directory, root, env, connect, run, seen: (provider) => readJson(clis.log(provider)) };
}

/** Todo lo escrito bajo una carpeta, para buscar en ello un token. */
async function written(path) {
  const entries = await readdir(path, { recursive: true, withFileTypes: true });
  return (await Promise.all(entries.filter((entry) => entry.isFile()).map((entry) => readFile(join(entry.parentPath, entry.name), "utf8")))).join("\n");
}

test("un run abre la cuenta del proyecto aunque quien lo lanza tenga otra cargada o ninguna, y su pausa cae en ella", async (t) => {
  const data = await project(t);
  const other = { CLAUDE_CODE_OAUTH_TOKEN: TOKEN.b, ANTHROPIC_API_KEY: "sk-ant-api-falsa", NILO_ACCOUNT_CLAUDE: "b" };
  const run = await data.run("claude", other);
  assert.equal(run.status, "COMPLETED");
  const seen = await data.seen("claude");
  assert.deepEqual(seen.credentials, { CLAUDE_CODE_OAUTH_TOKEN: TOKEN.a }, "su token y ninguna otra credencial que mande sobre él");
  assert.equal(seen.account.claude, "a");
  assert.equal((await readExternalRun(data.root, run.run_id)).account, "a");

  const spent = await data.run("claude", { FAKE_CLI_ERROR: "exhausted" });
  assert.equal(spent.status, "EXHAUSTED");
  assert.deepEqual((await data.seen("claude")).credentials, { CLAUDE_CODE_OAUTH_TOKEN: TOKEN.a }, "también desde dentro de una sesión, donde el token no llega");
  assert.equal((await providerPause(data.root, "claude", { account: "a" })).reason, "EXHAUSTED");
  assert.equal(await providerPause(data.root, "claude", { account: "b" }), null, "la otra queda libre");

  // El token no está en nada de lo que Nilo escribió en el proyecto, ni en los argumentos.
  const text = await written(join(data.root, ".Nilo"));
  for (const token of Object.values(TOKEN)) assert.equal(text.includes(token), false);
  assert.equal(JSON.stringify(seen.args).includes("sk-ant"), false);
});

test("una cuenta con carpeta propia abre su carpeta; la de otro proveedor no se toca", async (t) => {
  const data = await project(t, { registered: "codex:trabajo" });
  const home = join(data.directory, "codex trabajo");
  await mkdir(home);
  await data.connect("codex@trabajo", `CODEX_HOME="${home}"`);
  const run = await data.run("codex", { OPENAI_API_KEY: "sk-falsa", CODEX_HOME: join(data.directory, "otra"), CLAUDE_CODE_OAUTH_TOKEN: TOKEN.b });
  assert.equal(run.status, "COMPLETED");
  const seen = await data.seen("codex");
  assert.deepEqual(seen.credentials, { CLAUDE_CODE_OAUTH_TOKEN: TOKEN.b, CODEX_HOME: home });
  assert.deepEqual(seen.account, { claude: null, codex: "trabajo" });
  const state = await readProviderState(data.root, "codex", { account: "trabajo" });
  assert.equal(state.installed, true, "lo observado es de la cuenta que se va a usar");
  assert.ok(state.hooks_trust.config.startsWith(home), "la confianza de los hooks es la de su carpeta");
});

test("sin cuenta registrada manda la que nombra la terminal; sin marca, la de la máquina, con su entorno intacto", async (t) => {
  const data = await project(t, { registered: null });
  const marked = { ...data.env, NILO_ACCOUNT_CLAUDE: "b" };
  assert.equal(await providerAccount(data.root, "claude", { env: marked }), "b");
  assert.equal(await providerAccount(data.root, "claude", { env: data.env }), "default");
  assert.equal(await providerAccount(data.root, "claude", { env: { ...data.env, NILO_ACCOUNT_CLAUDE: "../x" } }), "default");
  const own = await accountEnvironment("claude", "default", { ...data.env, ANTHROPIC_API_KEY: "sk-del-propietario" });
  assert.equal(own.env.ANTHROPIC_API_KEY, "sk-del-propietario");
  assert.equal(own.env.NILO_ACCOUNT_CLAUDE, "default");
  // Lo que cargó Nilo para otra cuenta no pasa por la de la máquina.
  assert.equal((await accountEnvironment("claude", "default", { ...marked, CLAUDE_CODE_OAUTH_TOKEN: TOKEN.b })).env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.deepEqual((await accountEnvironment("gemini", "default", { UNO: "1" })).env, { UNO: "1" });
});

test("una cuenta sin fichero o sin credenciales en él se anota default, y doctor lo avisa", async (t) => {
  const data = await project(t, { registered: "claude:nueva" });
  assert.equal(await providerAccount(data.root, "claude", { env: data.env }), "default");
  await data.connect("claude@nueva", "# pendiente\nCLAUDE_CODE_OAUTH_TOKEN=\nPATH_EXTRA=x");
  assert.equal((await usableAccount("claude:nueva", data.env)).key, "claude:default");
  assert.equal((await accountFile("claude", "nueva", data.env)).credential, null);
  const run = await data.run("claude");
  assert.equal((await readExternalRun(data.root, run.run_id)).account, "default");
  const check = async () => (await doctor(data.root)).checks.find((entry) => entry.id === "account-file");
  assert.equal((await check()).status, "WARN");
  assert.match((await check()).detail, /claude:nueva.*no existe o no trae con qué entrar/);
  await data.connect("claude@nueva", `CLAUDE_CODE_OAUTH_TOKEN=${TOKEN.a}`);
  assert.equal(await check(), undefined);
});

test("la pausa de una sesión rechazada con token no la levanta la CLI, que da por buena cualquiera: la levanta un token nuevo", async (t) => {
  const data = await project(t);
  assert.equal((await data.run("claude", { FAKE_CLI_ERROR: "auth" })).status, "AUTH");
  const file = join(machinePaths(data.env).accounts, "claude@a.env");
  const old = new Date(Date.now() - 3_600_000);
  await utimes(file, old, old);
  const paused = async () => (await listExternalAgents({ project: data.root, env: data.env })).agents.find((agent) => agent.provider === "claude").pause?.reason ?? null;
  assert.equal(await paused(), "AUTH", "claude auth status dice que sí, pero el token es el mismo que se rechazó");
  const later = new Date(Date.now() + 60_000);
  await utimes(file, later, later);
  assert.equal(await paused(), null);
});

test("el consumo de una sesión lleva la cuenta de su marca; sin marca, sin identificar", async (t) => {
  const data = await project(t);
  const record = (sessionId, env) => recordSessionUsage({ project: data.root, host: "claude", input: { session_id: sessionId }, env });
  await record("S-1", { NILO_HOME: data.env.NILO_HOME, NILO_ACCOUNT_CLAUDE: "b" });
  await record("S-2", { NILO_HOME: data.env.NILO_HOME });
  const accounts = Object.fromEntries((await readUsage(data.root, { source: "session" })).map((entry) => [entry.session_id, entry.account]));
  assert.deepEqual(accounts, { "S-1": "b", "S-2": null });
  assert.equal(markedAccount("codex", { NILO_ACCOUNT_CLAUDE: "b" }), null);
});

test("si el fichero de la cuenta desaparece entre el encargo y el arranque, el run queda con la que abrió", async (t) => {
  const data = await project(t);
  let runId = null;
  const started = await runExternalAgent({ project: data.root, sessionId: "S-codex", initiative: "fixture", provider: "claude", task: "Resume el servicio", env: data.env, background: true,
    supervise: async (_root, id) => { runId = id; } });
  assert.equal(started.status, "RUNNING");
  await rm(join(machinePaths(data.env).accounts, "claude@a.env"));
  await superviseExternalRun({ project: data.root, runId, env: data.env });
  assert.equal((await readExternalRun(data.root, runId)).account, "default");
});
