import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { exists, resolveProject } from "#core/paths";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { connectAccount, listAccounts, pastedToken, removeAccount, useAccount } from "#autonomy/accounts";
import { installAutonomy, uninstallAutonomy } from "#autonomy/autonomy";
import { accountEnvironmentPath, findAccount, machinePaths, readMachine, readRegistry, tokenWarnings } from "#autonomy/machine";
import { providerAccount } from "#agents/external-providers";
import { fakeClis } from "./support/fake-cli.mjs";
import { provenInstall } from "./support/autonomy.mjs";

/** MC4 (1.7.3): conectar las cuentas una vez, decir cuál es la principal y cambiar sin volver a iniciar sesión. */
const NOW = new Date("2026-12-23T12:00:00Z");
const token = (name) => `sk-ant-oat01-${name}-${"x".repeat(90)}`;
const CLI = new URL("../bin/nilo.mjs", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1").replaceAll("%20", " ");

async function machine(t) {
  const directory = await mkdtemp(join(tmpdir(), "nilo cuentas "));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5 }));
  const fake = await fakeClis(directory, ["claude", "codex"]);
  const env = { ...fake.env, NILO_HOME: join(directory, "nilo home"), HOME: join(directory, "home"), USERPROFILE: join(directory, "home") };
  for (const key of ["NILO_ACCOUNT_CLAUDE", "NILO_ACCOUNT_CODEX", "NILO_UNATTENDED", "NILO_EXTERNAL_RUN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR", "CLAUDECODE"]) delete env[key];
  await mkdir(env.HOME, { recursive: true });
  const project = async (name) => {
    await mkdir(join(directory, name));
    const root = await resolveProject(join(directory, name));
    await applyInstallPlan(await buildInstallPlan({ project: root, scm: "none" }));
    return root;
  };
  return { directory, env, project, log: fake.log };
}

/** Un propietario que pega cada uno de `pasted` en su turno; sin más, lo deja con Ctrl+C. */
function owner(pasted = [], { exit = 0 } = {}) {
  const said = [], commands = [];
  let turn = 0;
  return { said, commands,
    ui: { say: (blocks) => said.push(JSON.stringify(blocks)), ask: async () => { if (turn > pasted.length) throw Object.assign(new Error("CANCELLED"), { code: "CANCELLED" }); return ""; } },
    interactive: async (command, args, { env }) => { commands.push({ command: [command, ...args].join(" "), env }); return exit; },
    editor: async (path) => { const text = pasted[turn++]; if (text !== undefined) await writeFile(path, (await readFile(path, "utf8")).replace("OAUTH_TOKEN=", `OAUTH_TOKEN=${text}`)); } };
}
const connect = (data, name, who, more = {}) => connectAccount({ name, env: data.env, now: NOW, ui: who.ui, interactive: who.interactive, editor: who.editor, ...more });
const values = (data, key) => readFile(accountEnvironmentPath(key, data.env), "utf8");

test("se conectan tres cuentas y se pasa de una a otra con el nombre corto, sin otro inicio de sesión", async (t) => {
  const data = await machine(t);
  const [one, two] = [await data.project("uno"), await data.project("dos")];
  const everything = [];
  for (const name of ["alexander", "omar", "reinnillo"]) {
    const who = owner([token(name)]);
    const result = await connect(data, name, who);
    assert.deepEqual([result.account, result.status, result.checked, result.expires_at], [`claude:${name}`, "connected", true, "2027-12-23"]);
    assert.deepEqual(who.commands.map((entry) => entry.command), ["claude setup-token"]);
    everything.push(JSON.stringify(result), ...who.said);
  }
  // Conectar cuentas no instala la autonomía ni registra ningún proyecto: `wake` no despierta nada.
  assert.equal(await readMachine(data.env), null);
  const used = await useAccount({ name: "alex", env: data.env });
  assert.deepEqual([used.account, used.previous, used.applied], ["claude:alexander", "claude:default", true]);
  assert.equal(await providerAccount(one, "claude", { env: data.env }), "alexander", "la principal es la de un proyecto sin cuenta propia");
  assert.equal((await useAccount({ name: "omar", project: two, env: data.env })).project, two);
  assert.deepEqual(await Promise.all([one, two].map((root) => providerAccount(root, "claude", { env: data.env }))), ["alexander", "omar"]);
  const last = await useAccount({ name: "rei", env: data.env });
  assert.deepEqual([last.changed, last.kept], [[], [{ root: two, account: "claude:omar" }]], "el que eligió otra cuenta la conserva, y se dice");
  assert.equal(await providerAccount(one, "claude", { env: data.env }), "reinnillo");
  assert.equal(await providerAccount(one, "codex", { env: data.env }), "default", "la de otro proveedor no cambia");
  const { accounts } = await listAccounts({ env: { ...data.env, NILO_ACCOUNT_CLAUDE: "omar" }, now: NOW });
  assert.deepEqual(accounts.filter((account) => account.account.startsWith("claude:")).map((account) => [account.account, account.principal, account.this_terminal, account.projects.length, account.days_left ?? null]),
    [["claude:alexander", false, false, 0, 365], ["claude:omar", false, true, 1, 365], ["claude:reinnillo", true, false, 0, 365], ["claude:default", false, false, 0, null]]);
  everything.push(JSON.stringify([used, last, accounts]), await readFile(machinePaths(data.env).machine, "utf8"), await readFile(join(data.env.NILO_HOME, "account.sh"), "utf8"), await readFile(join(data.env.NILO_HOME, "account.ps1"), "utf8"),
    JSON.stringify(JSON.parse(await readFile(data.log("claude"), "utf8")).args));
  assert.doesNotMatch(everything.join("\n"), /sk-ant-oat01-/, "ninguna salida, argumento, aviso ni registro lleva un token");
  if (process.platform !== "win32") assert.equal((await stat(accountEnvironmentPath("claude:omar", data.env))).mode & 0o777, 0o600);
});

test("un token que auth status acepta y la petición rechaza no se conecta, y uno mal pegado se rechaza con su motivo", async (t) => {
  const data = await machine(t);
  data.env.FAKE_CLI_BAD_TOKEN = "falso";
  const who = owner([token("falso"), token("bueno")]);
  // El primero no entra; se abre otra vez el fichero, y el segundo se pega en su sitio.
  who.editor = ((paste, texts) => async (path) => { const text = texts.shift(); if (text) await writeFile(path, `CLAUDE_CODE_OAUTH_TOKEN=${text}\n`); else await paste(path); })(who.editor, [token("falso"), token("bueno")]);
  assert.equal((await connect(data, "omar", who)).status, "connected");
  assert.match(who.said.join("\n"), /no acepta ese token/);
  assert.match(await values(data, "claude:omar"), /-bueno-/);
  for (const [text, reason] of [["", /vacío/], [`${token("a").slice(0, 60)}\n${token("a").slice(60)}`, /partido/], [`${token("a").slice(0, 50)} ${token("a").slice(50)}`, /partido/], [token("a").slice(0, 40), /cortado/],
    [`sk-ant-api03-${"x".repeat(90)}`, /clave de la API/], ["hola", /empieza por/]]) {
    const { problem, token: found } = pastedToken(`# nota\nCLAUDE_CODE_OAUTH_TOKEN=${text}\nANTHROPIC_BASE_URL=https://x\n`);
    assert.match(problem, reason);
    assert.equal(found, undefined);
    assert.doesNotMatch(problem, /x{20}/, "el motivo no enseña lo pegado");
  }
  assert.equal(pastedToken(`${token("solo")}\r\n`).token, token("solo"), "vale pegarlo en vez de la línea entera");
  assert.equal(pastedToken(`export CLAUDE_CODE_OAUTH_TOKEN="${token("b")}"`).token, token("b"));
});

test("una renovación que falla conserva el token anterior, y un inicio cancelado no deja una cuenta a medias", async (t) => {
  const data = await machine(t);
  await connect(data, "omar", owner([token("primero")]));
  data.env.FAKE_CLI_BAD_TOKEN = "caduco";
  await assert.rejects(connect(data, "omar", owner([token("caduco")])), /CANCELLED/);
  assert.match(await values(data, "claude:omar"), /-primero-/);
  await assert.rejects(connect(data, "omar", owner([], { exit: 1 })), /ACCOUNT-CANCELLED/);
  assert.match(await values(data, "claude:omar"), /-primero-/);
  // Sin conexión no se sabe si vale: el nuevo espera, y repetir sólo lo comprueba.
  data.env.FAKE_CLI_ERROR = "unavailable";
  await assert.rejects(connect(data, "omar", owner([token("segundo")])), /ACCOUNT-UNCHECKED/);
  assert.match(await values(data, "claude:omar"), /-primero-/);
  delete data.env.FAKE_CLI_ERROR;
  const again = owner();
  assert.deepEqual([(await connect(data, "omar", again)).status, again.commands], ["renewed", []]);
  assert.match(await values(data, "claude:omar"), /-segundo-/);
  for (const who of [owner([], { exit: 1 }), owner([])]) await assert.rejects(connect(data, "nueva", who), /CANCELLED/);
  assert.deepEqual(await readdir(machinePaths(data.env).accounts), ["claude@omar.env"]);
  // Una cuenta nueva sin conexión se conecta y se dice que está sin comprobar; sin cupo, el token vale.
  data.env.FAKE_CLI_ERROR = "unavailable";
  assert.match((await connect(data, "luis", owner([token("luis")]))).warnings.join(), /sin comprobar/);
  data.env.FAKE_CLI_ERROR = "exhausted";
  assert.equal((await connect(data, "ana", owner([token("ana")]))).checked, true);
});

test("con --folder y en Codex, la cuenta tiene su propia carpeta; si no se inicia sesión, no queda nada", async (t) => {
  const data = await machine(t);
  const who = owner();
  const codex = await connect(data, "omar", who, { provider: "codex" });
  assert.equal(who.commands[0].command, "codex login");
  assert.equal(who.commands[0].env.CODEX_HOME, codex.folder);
  assert.match(codex.note, /\/hooks/);
  assert.equal(await exists(codex.folder), true);
  assert.match(await values(data, "codex:omar"), /^CODEX_HOME=/m);
  const claude = await connect(data, "omar", owner(), { folder: true });
  assert.equal(claude.warnings, undefined);
  await assert.rejects(findAccount("omar", { env: data.env }), /ACCOUNT-AMBIGUOUS.*claude:omar, codex:omar/);
  assert.equal((await findAccount("omar", { provider: "codex", env: data.env })).key, "codex:omar");
  data.env.FAKE_CLI_ORG = "la-misma";
  assert.match((await connect(data, "otra", owner(), { folder: true })).warnings.join(), /misma organización que claude:omar/);
  data.env.FAKE_CLI_LOGGED_OUT = "1";
  await assert.rejects(connect(data, "vacia", owner(), { provider: "codex" }), /ACCOUNT-CANCELLED/);
  assert.equal(await exists(join(machinePaths(data.env).accounts, "codex@vacia")), false);
  assert.equal(await exists(accountEnvironmentPath("codex:vacia", data.env)), false);
});

test("los ficheros hechos a mano se reconocen con su fecha, y cambiar de cuenta no toca la autonomía", async (t) => {
  const data = await machine(t);
  const [one, two] = [await data.project("uno"), await data.project("dos")];
  await mkdir(machinePaths(data.env).accounts, { recursive: true });
  for (const name of ["alexander", "omar"]) await writeFile(accountEnvironmentPath(`claude:${name}`, data.env), `CLAUDE_CODE_OAUTH_TOKEN=${token(name)}\n`);
  const calls = [];
  const run = (command, args) => { calls.push([command, ...args].join(" ")); return { code: 0, stdout: "", stderr: "" }; };
  const options = { type: "server", env: data.env, platform: "linux", home: join(data.directory, "home"), run, prove: provenInstall };
  await installAutonomy({ ...options, project: one, account: "claude:alexander", tokenCreated: "2026-01-02" });
  await installAutonomy({ ...options, project: two, account: "codex:default" });
  const timer = calls.length;
  const before = await readMachine(data.env);
  const dry = await useAccount({ name: "omar", dryRun: true, env: data.env });
  assert.deepEqual([dry.applied, dry.previous, dry.changed], [false, "claude:alexander", [{ root: one, from: "claude:alexander" }]], "sin haber elegido principal, lo es la que usan sus proyectos");
  assert.deepEqual(await readMachine(data.env), before);
  assert.equal(await exists(join(data.env.NILO_HOME, "account.sh")), false);
  await useAccount({ name: "omar", env: data.env });
  // Un proyecto de Codex puede tener además su cuenta de Claude, sin que su autonomía cambie de CLI.
  await useAccount({ name: "alexander", project: two, env: data.env });
  const after = await readMachine(data.env);
  assert.deepEqual(after.projects.map((entry) => entry.account), ["claude:omar", "codex:default"]);
  assert.deepEqual([await providerAccount(two, "claude", { env: data.env }), await providerAccount(two, "codex", { env: data.env })], ["alexander", "default"]);
  assert.equal(calls.length, timer, "el temporizador no se toca");
  assert.equal(after.accounts["claude:alexander"].token_created_at, "2026-01-02");
  const expiring = (await listAccounts({ env: data.env, now: NOW })).accounts.find((account) => account.account === "claude:alexander");
  assert.deepEqual([expiring.expires_at, expiring.warning.command], ["2027-01-02", "nilo account:connect alexander"]);
  assert.equal((await tokenWarnings({ env: data.env, now: NOW, root: two }))[0].command, "nilo account:connect alexander");
  assert.equal((await connectAccount({ name: "omar", tokenCreated: "2026-06-01", env: data.env, now: NOW })).expires_at, "2027-06-01", "anotar la fecha no pide terminal ni asigna nada");
  await assert.rejects(removeAccount({ name: "omar", env: data.env }), /ACCOUNT-IN-USE/);
  await useAccount({ name: "claude:default", env: data.env });
  assert.equal((await removeAccount({ name: "omar", dryRun: true, env: data.env })).removed, false);
  assert.equal((await removeAccount({ name: "omar", env: data.env })).removed, true);
  assert.equal(await exists(accountEnvironmentPath("claude:omar", data.env)), false);
  // Quitar la autonomía deja las cuentas.
  for (const root of [one, two]) await uninstallAutonomy({ project: root, env: data.env, platform: "linux", home: options.home, run });
  assert.equal(await readMachine(data.env), null);
  assert.equal((await readRegistry(data.env)).principal.claude, "default");
  assert.equal(await providerAccount(two, "claude", { env: data.env }), "alexander");
});

test("una terminal nueva de sh y otra de PowerShell cargan la principal; dentro de un agente, no", async (t) => {
  const data = await machine(t);
  await connect(data, "omar", owner([token("omar")]));
  const used = await useAccount({ name: "omar", env: data.env, platform: process.platform });
  assert.equal(used.terminal.loads, false);
  const [sh, ps1] = used.terminal.files;
  const terminals = process.platform === "win32"
    ? [["powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `. '${ps1}'; "$env:NILO_ACCOUNT_CLAUDE|$env:CLAUDE_CODE_OAUTH_TOKEN|$env:ANTHROPIC_API_KEY"`]], ["sh", ["-c", `. '${sh}'; echo "$NILO_ACCOUNT_CLAUDE|$CLAUDE_CODE_OAUTH_TOKEN|$ANTHROPIC_API_KEY"`]]]
    : [["sh", ["-c", `. '${sh}'; echo "$NILO_ACCOUNT_CLAUDE|$CLAUDE_CODE_OAUTH_TOKEN|$ANTHROPIC_API_KEY"`]]];
  let tried = 0;
  for (const [shell, args] of terminals) {
    const base = { ...process.env, ...data.env, PATH: process.env.PATH ?? process.env.Path, NILO_ACCOUNT_CLAUDE: "vieja", CLAUDE_CODE_OAUTH_TOKEN: "viejo", ANTHROPIC_API_KEY: "clave" };
    for (const key of ["CLAUDECODE", "NILO_EXTERNAL_RUN", "NILO_UNATTENDED"]) delete base[key];
    const open = (env) => spawnSync(shell, args, { encoding: "utf8", env });
    const opened = open(base);
    if (opened.error) continue;
    tried += 1;
    assert.equal(opened.stdout.trim(), `omar|${token("omar")}|`, `${shell}: ${opened.stderr}`);
    assert.equal(open({ ...base, CLAUDECODE: "1" }).stdout.trim(), "vieja|viejo|clave", `${shell}: lo abierto termina con su cuenta`);
  }
  assert.ok(tried, "se probó al menos una terminal");
});

test("lo que lanza Nilo y un agente no conectan ni cambian cuentas, y lo que manda sobre la cuenta se avisa", async (t) => {
  const data = await machine(t);
  await connect(data, "omar", owner([token("omar")]));
  for (const mark of ["NILO_UNATTENDED", "NILO_EXTERNAL_RUN"]) {
    const env = { ...data.env, [mark]: "x" };
    for (const action of [connect({ env }, "a", owner()), useAccount({ name: "omar", env }), removeAccount({ name: "omar", env })]) await assert.rejects(action, /ACCOUNT-OWNER-ONLY/);
  }
  await assert.rejects(connectAccount({ name: "luis", folder: true, env: data.env }), /ACCOUNT-TERMINAL.*nilo account:connect luis --folder/);
  await assert.rejects(connectAccount({ name: "default", env: data.env }), /ACCOUNT-NAME-RESERVED/);
  await assert.rejects(findAccount("nadie", { env: data.env }), /ACCOUNT-UNKNOWN.*claude:omar/);
  await mkdir(join(data.env.HOME, ".claude"));
  await writeFile(join(data.env.HOME, ".claude", "settings.json"), JSON.stringify({ apiKeyHelper: "secreto" }));
  const { warnings } = await useAccount({ name: "omar", env: { ...data.env, ANTHROPIC_API_KEY: "clave" } });
  assert.equal(warnings.length, 2);
  assert.doesNotMatch(warnings.join(), /=clave|secreto/);
  // El comando, fuera de cualquier proyecto.
  const listed = spawnSync(process.execPath, [CLI, "account:list"], { encoding: "utf8", env: data.env, cwd: data.directory });
  assert.equal(JSON.parse(listed.stdout).accounts[0].account, "claude:omar", listed.stderr);
});
