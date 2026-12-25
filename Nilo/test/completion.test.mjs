import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { COMMAND_GROUPS } from "#cli/help";
import { SHELLS, candidates, completionScript } from "#cli/completion";

/** TR5 (1.7.3): el tabulador completa comandos, opciones y nombres en los cuatro intérpretes, y nunca ensucia la pantalla. */
const CLI = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
const values = async (...words) => (await candidates(words)).map(([value]) => value);
const quoted = (value) => `'${value.replaceAll("'", "'\\''")}'`;

async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-tab-"));
  // Windows no borra la carpeta en la que se está.
  const here = process.cwd();
  t.after(() => { process.chdir(here); return rm(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const root = join(parent, "tienda"); const home = join(parent, "casa"); const bin = join(parent, "bin");
  for (const path of [root, bin, join(home, "accounts"), join(home, "profiles")]) await mkdir(path, { recursive: true });
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Tienda", scm: "none" }));
  await writeFile(join(home, "accounts", "claude@trabajo.env"), "CLAUDE_CODE_OAUTH_TOKEN=secreto-que-no-sale\n");
  await mkdir(join(root, ".Nilo", "work", "queue", "pagos-tarjeta"), { recursive: true });
  // Un nombre que la terminal podría ejecutar no se ofrece.
  await mkdir(join(root, ".Nilo", "work", "queue", "pagos$(calc)"), { recursive: true });
  // La `nilo` que encuentran los intérpretes es la de este árbol.
  await writeFile(join(bin, "nilo"), `#!/bin/sh\nexec ${quoted(process.execPath.replaceAll("\\", "/"))} ${quoted(CLI.replaceAll("\\", "/"))} "$@"\n`);
  await chmod(join(bin, "nilo"), 0o755);
  await writeFile(join(bin, "nilo.cmd"), `@"${process.execPath}" "${CLI}" %*\r\n`);
  const separator = process.platform === "win32" ? ";" : ":";
  const env = { ...process.env, NILO_HOME: home, PATH: `${bin}${separator}${process.env.PATH ?? process.env.Path}` };
  delete env.Path;
  return { root, env, bin };
}

test("lo que se ofrece sale de la ayuda y de los nombres del propietario", async (t) => {
  const { root, env } = await fixture(t);
  const previous = process.env.NILO_HOME;
  process.env.NILO_HOME = env.NILO_HOME; process.chdir(root);
  t.after(() => { if (previous === undefined) delete process.env.NILO_HOME; else process.env.NILO_HOME = previous; });
  assert.deepEqual(await values("account:u"), ["account:use"]);
  assert.ok((await values("")).includes("next") && (await values("")).length <= 25, "sin nada escrito, los de cada día");
  for (const internal of COMMAND_GROUPS.interno) assert.ok(!(await values(internal)).includes(internal), internal);
  assert.deepEqual(await values("next", "--proj"), ["--project"]);
  assert.ok(!(await values("next", "--project", ".", "--")).includes("--project"), "una opción ya puesta no se repite");
  assert.deepEqual(await values("validate", "--scope", ""), ["global-health", "integrity"]);
  assert.deepEqual(await values("account:use", "tr"), ["trabajo"]);
  assert.deepEqual(await values("account:use", ""), ["trabajo", "claude:default", "codex:default"]);
  assert.ok((await values("profile:set", "--executor", "claude:")).includes("claude:trabajo"));
  assert.ok((await values("profile:set", "--profile", "")).includes("adaptativo"));
  assert.deepEqual(await values("human-gate:list", "--initiative", ""), ["pagos-tarjeta"]);
  assert.deepEqual(await values("guide", "deb"), ["debugging"]);
  assert.deepEqual(await values("help", "instal"), ["instalacion"]);
  assert.deepEqual(await values("completion", "p"), ["powershell"]);
  assert.deepEqual(await values("no-existe", ""), []);
  process.chdir(join(root, ".."));
  assert.deepEqual(await values("human-gate:list", "--initiative", ""), [], "fuera de un proyecto, sin error");
  assert.deepEqual(await values("human-gate:list", "--project", root, "--initiative", "pa"), ["pagos-tarjeta"]);
});

test("un guion por intérprete, la línea que lo carga y nada en pantalla si algo falla", async (t) => {
  const { root, env } = await fixture(t);
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: root, env, encoding: "utf8" });
  for (const shell of SHELLS) {
    assert.equal(run("completion", shell).stdout.trimEnd(), completionScript(shell).trimEnd());
    assert.match(completionScript(), new RegExp(`nilo completion ${shell}`));
  }
  const unknown = run("completion", "tcsh");
  assert.equal(unknown.status, 2); assert.match(unknown.stderr, /bash, zsh, fish, powershell/);
  await writeFile(join(root, ".Nilo", "config.json"), "{ roto");
  const broken = run("completion", "words", "human-gate:list", "--initiative", "=pagos$(");
  assert.deepEqual([broken.status, broken.stdout, broken.stderr], [0, "", ""]);
  assert.doesNotMatch(run("completion", "words", "account:use", "=").stdout, /secreto/);
});

/** Lo que cada intérprete ofrece para una línea, preguntándoselo a él. */
const ASK = {
  bash: (line) => ["bash", ["--norc", "-c", `eval "$(nilo completion bash)"; COMP_LINE=${quoted(line)}; COMP_POINT=\${#COMP_LINE}; COMP_WORDBREAKS=$' \\t\\n"\\'><=;|&(:'; _nilo; printf '%s\\n' "\${COMPREPLY[@]}"`]],
  fish: (line) => ["fish", ["--no-config", "-c", `nilo completion fish | source; complete -C ${quoted(line)}`]],
  powershell: (line) => [process.platform === "win32" ? "powershell" : "pwsh", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command",
    `nilo completion powershell | Out-String | Invoke-Expression; $line = '${line}'; (TabExpansion2 $line $line.Length).CompletionMatches | ForEach-Object { $_.CompletionText }`]],
};
// bash ya da por escrito lo que va antes de los dos puntos; los demás completan la palabra entera.
const EXPECTED = [["nilo account:u", "account:use", "use"], ["nilo next --proj", "--project", "--project"], ["nilo account:use tr", "trabajo", "trabajo"], ["nilo profile:set --executor claude:t", "claude:trabajo", "trabajo"]];

for (const [shell, asking] of Object.entries(ASK)) {
  const [file] = asking("");
  const missing = spawnSync(file, shell === "powershell" ? ["-NoProfile", "-Command", "exit"] : ["--version"], { stdio: "ignore" }).error;
  test(`${shell} completa un comando con dos puntos, una opción y una cuenta`, { skip: missing ? `no hay ${file}` : false }, async (t) => {
    const { root, env } = await fixture(t);
    for (const [line, whole, afterColon] of EXPECTED) {
      const [, args] = asking(line);
      const { stdout, stderr } = spawnSync(file, args, { cwd: root, env, encoding: "utf8" });
      assert.deepEqual(stdout.split(/\r?\n/).filter(Boolean).map((entry) => entry.split("\t")[0]), [shell === "bash" ? afterColon : whole], `${line}: ${stderr}`);
    }
  });
}

test("el guion de zsh es válido donde hay zsh", { skip: spawnSync("zsh", ["--version"], { stdio: "ignore" }).error ? "no hay zsh" : false }, async (t) => {
  const { env, bin } = await fixture(t);
  await writeFile(join(bin, "nilo.zsh"), completionScript("zsh"));
  assert.equal(spawnSync("zsh", ["-n", join(bin, "nilo.zsh")], { env, encoding: "utf8" }).stderr, "");
  assert.ok((await readFile(join(bin, "nilo.zsh"), "utf8")).includes("compdef _nilo nilo"));
});
