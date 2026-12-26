import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { render, terminal } from "#core/terminal";
import { humanOutput } from "#cli/human-output";
import { chosenTerminals, leaveTerminals, useAccount } from "#autonomy/accounts";
import { accountEnvironmentPath, readRegistry } from "#autonomy/machine";
import { checkTerminals, prepareTerminals, releaseTerminals, terminalShells } from "#autonomy/terminal-profile";
import { uninstallGenerated } from "#install/uninstall";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { ACTIONS } from "#view/actions";

/**
 * AC1 (1.8.1): al elegir una cuenta, una terminal nueva entra con ella de verdad, con permiso del propietario y sin
 * tocar nada más de su perfil. Los perfiles son de una carpeta temporal: `NILO_TERMINALS` no deja abrir los suyos.
 */
const secret = (name) => `sk-ant-oat01-${name}-${"x".repeat(90)}`;
const MARKS = ["NILO_ACCOUNT_CLAUDE", "NILO_ACCOUNT_CODEX", "NILO_UNATTENDED", "NILO_EXTERNAL_RUN", "NILO_AGENT", "NILO_PROVIDER", "NILO_CHAT", "CLAUDECODE", "CODEX_THREAD_ID", "CODEX_CI", "CODEX_SANDBOX",
  "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR", "ZDOTDIR"];

/** Un intérprete de verdad, si esta máquina lo tiene. En Windows, bash es el de Git, nunca el de WSL. */
function shellPath(name) {
  if (process.platform !== "win32") return ["/bin", "/usr/bin", "/usr/local/bin"].map((folder) => join(folder, name)).find(existsSync) ?? null;
  const git = name === "bash" ? spawnSync("git", ["--exec-path"], { encoding: "utf8" }).stdout?.trim() : null;
  const path = git ? join(git, "..", "..", "..", "bin", "bash.exe") : null;
  return path && existsSync(path) ? path : null;
}

async function machine(t, { shell = "bash", ...more } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "nilo terminal ñ "));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5 }));
  const home = join(directory, "home");
  const env = { ...process.env, NILO_HOME: join(directory, "nilo home"), HOME: home, USERPROFILE: home, SHELL: shellPath(shell) ?? "", NILO_TERMINALS: shell, ...more };
  for (const key of MARKS) if (!(key in more)) delete env[key];
  await mkdir(home, { recursive: true });
  for (const name of ["omar", "ana"]) {
    const path = accountEnvironmentPath(`claude:${name}`, env);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `CLAUDE_CODE_OAUTH_TOKEN=${secret(name)}\n`);
  }
  return { directory, home, env, file: (name) => join(home, name), read: (name) => readFile(join(home, name)).catch(() => null) };
}
const said = (value) => humanOutput("account:use", value, terminal({ columns: 100 }, { env: { NO_COLOR: "1" } }), { detail: false }).replace(/\s+/g, " ");
const person = (...answers) => { const seen = []; return { seen, ui: { say: (blocks) => seen.push(JSON.stringify(blocks)), ask: async (question) => { seen.push(question); return answers.shift(); } } }; };
const bash = { skip: shellPath("bash") ? false : "sin bash" };

test("sin permiso no se toca nada y se dice; con él, una terminal nueva entra, con y sin inicio de sesión, y repetirlo no duplica", bash, async (t) => {
  const data = await machine(t);
  await writeFile(data.file(".bashrc"), "alias ll='ls -l'"); // sin salto final
  await writeFile(data.file(".bash_profile"), "export MIA=1\n"); // no carga .bashrc
  const before = [await data.read(".bashrc"), await data.read(".bash_profile")];
  const no = person("n");
  const refused = await useAccount({ name: "omar", env: data.env, ui: no.ui });
  assert.deepEqual([refused.applied, refused.terminal.loads], [true, false]);
  assert.match(no.seen.join(" "), /todavía no entra con claude:omar.*Remote Control.*¿La añado\?/);
  assert.deepEqual([await data.read(".bashrc"), await data.read(".bash_profile")], before);
  assert.match(said(refused), /Una terminal nueva de bash no entra con claude:omar.*nilo account:use omar --terminals.*Si prefieres hacerlo tú/);

  const yes = await useAccount({ name: "omar", env: data.env, ui: person("").ui });
  assert.deepEqual([yes.terminal.loads, yes.terminal.checked], [true, [{ terminal: "bash", loads: true, changed: [join("~", ".bashrc"), join("~", ".bash_profile")] }]]);
  assert.match(said(yes), /Comprobado: una terminal nueva entra con claude:omar \(bash\).*account:use --off.*ya estaba abierta/);
  const written = [await data.read(".bashrc"), await data.read(".bash_profile")];
  for (const [index, content] of written.entries()) assert.equal(content.indexOf(before[index]), 0, "lo suyo sigue igual, y lo de Nilo va al final");
  // Otra cuenta: ya entra sola, sin preguntar ni escribir.
  const quiet = person();
  const other = await useAccount({ name: "ana", env: data.env, ui: quiet.ui });
  assert.deepEqual([other.terminal.loads, quiet.seen], [true, []]);
  await useAccount({ name: "ana", terminals: true, env: data.env });
  assert.deepEqual([await data.read(".bashrc"), await data.read(".bash_profile")], written);
  assert.doesNotMatch(JSON.stringify([refused, yes, other, no.seen, written.map(String)]), /sk-ant-oat01/);

  const off = await leaveTerminals({ env: data.env });
  assert.deepEqual([off.removed, off.kept], [[join("~", ".bashrc"), join("~", ".bash_profile")], []]);
  assert.deepEqual([await data.read(".bashrc"), await data.read(".bash_profile")], before, "byte a byte como estaba");
  assert.equal((await readRegistry(data.env)).principal.claude, "ana", "la principal no cambia");
});

test("un perfil que no existía se crea y se va entero; el que ya la carga a mano no recibe otra", bash, async (t) => {
  const data = await machine(t);
  await useAccount({ name: "omar", terminals: true, env: data.env });
  assert.match(String(await data.read(".bashrc")), /^# >>> nilo account:use >>>\n/);
  await leaveTerminals({ env: data.env });
  assert.equal(await data.read(".bashrc"), null);
  const line = `. '${join(data.env.NILO_HOME, "account.sh")}'\n`;
  await writeFile(data.file(".bashrc"), line);
  await writeFile(data.file(".bash_profile"), ". ~/.bashrc\n");
  assert.deepEqual((await useAccount({ name: "omar", terminals: true, env: data.env })).terminal.checked, [{ terminal: "bash", loads: true }]);
  assert.equal(String(await data.read(".bashrc")), line);
  assert.deepEqual((await leaveTerminals({ env: data.env })).kept, [join("~", ".bashrc")]);
  assert.equal(String(await data.read(".bashrc")), line);
});

test("un perfil que no llega al final no se da por bueno, y uno que no termina no deja a Nilo esperando", bash, async (t) => {
  const data = await machine(t);
  await writeFile(data.file(".bashrc"), "return\n");
  await writeFile(data.file(".bash_profile"), ". ~/.bashrc\n");
  const early = await useAccount({ name: "omar", terminals: true, env: data.env });
  assert.equal(early.terminal.loads, false);
  assert.doesNotMatch(said(early), /Comprobado/);
  const state = await chosenTerminals({ open: true, env: data.env });
  assert.deepEqual([state.shells[0].loads, state.command], [false, "nilo account:use omar --terminals"]);
  assert.equal((await chosenTerminals({ env: data.env })).shells[0].ready, true, "account:list sólo mira si está la línea");
  await writeFile(data.file(".bashrc"), "sleep 30\n");
  const started = Date.now();
  const [stuck] = await checkTerminals({ claude: "omar" }, { shells: await terminalShells(data.env, process.platform, { timeoutMs: 1_500 }) });
  assert.equal(stuck.loads, null);
  assert.match(stuck.why, /no contestó a tiempo/);
  assert.ok(Date.now() - started < 20_000, "no espera a que termine");
});

test("un agente no cambia los perfiles, aunque pueda cambiar la cuenta; la página del propietario, sí", bash, async (t) => {
  const data = await machine(t, { CLAUDECODE: "1" });
  await writeFile(data.file(".bash_profile"), ". ~/.bashrc\n");
  await assert.rejects(useAccount({ name: "omar", terminals: true, env: data.env }), /ACCOUNT-OWNER-ONLY.*nilo account:use omar --terminals/);
  assert.equal(await readRegistry(data.env), null, "negarlo no cambia la cuenta");
  await assert.rejects(leaveTerminals({ env: data.env }), /ACCOUNT-OWNER-ONLY/);
  const asked = person("s");
  assert.equal((await useAccount({ name: "omar", ui: asked.ui, env: data.env })).terminal.loads, false);
  assert.deepEqual([asked.seen, await data.read(".bashrc")], [[], null]);
  const page = (more) => ACTIONS["account:use"]({ root: data.directory, env: data.env }, { account: "claude:omar", everywhere: true, ...more });
  assert.equal((await page({ terminals: true, preview: true })).terminal.loads, false);
  assert.equal((await page({})).terminal.loads, false);
  assert.equal(await data.read(".bashrc"), null, "sin marcarlo no se escribe");
  assert.equal((await page({ terminals: true })).terminal.loads, true);
  await assert.rejects(useAccount({ name: "omar", terminals: true, project: data.directory, env: data.env, byOwner: true }), /ACCOUNT-USE-OPTIONS/);
});

test("un perfil enlazado a otro sitio sigue enlazado", { skip: process.platform === "win32" || bash.skip }, async (t) => {
  const data = await machine(t);
  const real = join(data.directory, "dotfiles");
  await writeFile(real, "export MIA=1\n");
  await symlink(real, data.file(".bashrc"));
  await useAccount({ name: "omar", terminals: true, env: data.env });
  assert.match(await readFile(real, "utf8"), /^export MIA=1\n\n# >>> nilo/);
  await leaveTerminals({ env: data.env });
  assert.equal(await readFile(real, "utf8"), "export MIA=1\n");
});

test("zsh entra con ella", { skip: process.platform === "win32" || !shellPath("zsh") }, async (t) => {
  const data = await machine(t, { shell: "zsh" });
  assert.deepEqual((await useAccount({ name: "omar", terminals: true, env: data.env })).terminal.checked, [{ terminal: "zsh", loads: true, changed: [join("~", ".zshrc")] }]);
});

/** PowerShell saca su perfil de la carpeta Documentos de Windows, no del entorno: aquí se le da otro, cargado como él carga el suyo. */
function powershellWith(profile, policy) {
  const command = spawnSync("where", ["powershell"], { encoding: "utf8" }).stdout.split(/\r?\n/)[0];
  return async (env) => {
    const [shell] = await terminalShells({ ...env, NILO_TERMINALS: "powershell" }, "win32");
    const probe = async () => {
      const run = spawnSync(command, ["-NoProfile", "-NonInteractive", "-Command", `if (Test-Path -LiteralPath '${profile}') { . '${profile}' }; "$env:NILO_ACCOUNT_CLAUDE|$env:NILO_ACCOUNT_CODEX"`], { encoding: "utf8", env: { ...env, PSModulePath: "" } });
      return run.stdout.trim();
    };
    return { ...shell, openings: async () => [{ profile, probe }], blocked: async () => (policy ? { policy, command: "Set-ExecutionPolicy -Scope CurrentUser RemoteSigned" } : null) };
  };
}

test("Windows PowerShell entra con ella en un perfil de cualquier codificación, que después queda como estaba", { skip: process.platform !== "win32" }, async (t) => {
  for (const [name, original] of [["nuevo", null], ["ansi", Buffer.from("$mia = 'a\xf1o'\r\n", "latin1")], ["utf8", Buffer.from("\ufeff$mia = 'año'\r\n")], ["utf16", Buffer.from("\ufeff$mia = 'año'\r\n", "utf16le")]]) {
    const data = await machine(t, { shell: "off" });
    const profile = join(data.home, "Documentos", `${name}.ps1`);
    if (original) { await mkdir(dirname(profile), { recursive: true }); await writeFile(profile, original); }
    const shells = [await powershellWith(profile)(data.env)];
    const { terminal: result } = await useAccount({ name: "omar", terminals: true, env: data.env, shells });
    assert.deepEqual([result.loads, result.checked[0].terminal], [true, "Windows PowerShell"], `${name}: ${JSON.stringify(result.checked)}`);
    const once = await readFile(profile);
    await prepareTerminals({ claude: "omar" }, { env: data.env, shells });
    assert.deepEqual(await readFile(profile), once);
    await releaseTerminals({ env: data.env, shells });
    assert.deepEqual(await readFile(profile).catch(() => null), original, name);
  }
});

test("si Windows no deja cargar el perfil, no se crea y se dice cómo permitirlo", { skip: process.platform !== "win32" }, async (t) => {
  const data = await machine(t, { shell: "off" });
  const profile = join(data.home, "perfil.ps1");
  const used = await useAccount({ name: "omar", terminals: true, env: data.env, shells: [await powershellWith(profile, "Restricted")(data.env)] });
  assert.equal(used.terminal.loads, false);
  assert.equal(existsSync(profile), false);
  assert.match(said(used), /Restricted.*Set-ExecutionPolicy -Scope CurrentUser RemoteSigned/);
});

test("al quitar Nilo del último proyecto se va la línea; con otro proyecto, o si lo quita un agente, se queda", bash, async (t) => {
  const data = await machine(t);
  await writeFile(data.file(".bash_profile"), ". ~/.bashrc\n");
  await useAccount({ name: "omar", terminals: true, env: data.env });
  const project = async (name) => { const root = join(data.directory, name); await mkdir(root); await applyInstallPlan(await buildInstallPlan({ project: root, scm: "none" })); return root; };
  const [one, two, three] = [await project("uno"), await project("dos"), await project("tres")];
  const list = (projects) => writeFile(join(data.env.NILO_HOME, "installed-projects.json"), JSON.stringify({ schema_version: "1.0.0", projects }));
  await list([one, two]);
  assert.equal((await uninstallGenerated({ project: one, apply: true, env: data.env })).terminals, undefined);
  await list([]);
  assert.deepEqual((await uninstallGenerated({ project: two, apply: true, env: { ...data.env, CLAUDECODE: "1" } })).terminals, { command: "nilo account:use --off" });
  assert.notEqual(await data.read(".bashrc"), null);
  assert.deepEqual((await uninstallGenerated({ project: three, apply: true, env: data.env })).terminals.removed, [join("~", ".bashrc")]);
  assert.equal(await data.read(".bashrc"), null);
});
