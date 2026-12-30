import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterTool, confinedGit } from "#agents/codex-after";
import { CODEX_RULES, codexRules } from "#agents/codex-rules";
import { agentIntegrationFiles, agentIntegrationStatus, removeAgentIntegration, syncAgentIntegration } from "#agents/hooks";
import { describeCliError } from "#cli/errors";
import { SYSTEM_IO } from "#core/lock";
import { sha256 } from "#core/json";
import { acceptProtection, checkProtection, pendingProtection, reviewProtection } from "#governance/host-protection";
import { proyecto } from "./support/code-cycle.mjs";

/** CD3 (1.8.6): Codex encerrado en la carpeta del proyecto usa Nilo y git, y lo que siga mandando el encierro se dice con su salida. */

async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-codex-sandbox-"));
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return { parent, root: await proyecto(parent, "proyecto"), env: { NILO_HOME: join(parent, "nilo-home") } };
}

test("la integración escribe la regla de Nilo para Codex, la vigila y la quita sin tocar las del propietario", async (t) => {
  const { root } = await fixture(t);
  const path = join(root, ...CODEX_RULES.split("/"));
  assert.equal(await readFile(path, "utf8"), codexRules());
  assert.match(codexRules(), /pattern = \[\["nilo","nilo\.cmd"\]\],\s+decision = "allow"/);
  assert.doesNotMatch(codexRules(), /"git"/, "con la aprobación en never, una regla prompt sobre git rechazaría cada commit");
  assert.match(await readFile(join(root, ".gitignore"), "utf8"), /^\/\.codex\/rules\/nilo\.rules$/m);
  assert.ok((await agentIntegrationFiles(root)).includes(path));
  assert.equal((await agentIntegrationStatus(root)).status, "current");
  await writeFile(path, "prefix_rule(pattern = [\"rm\"], decision = \"allow\")\n");
  assert.equal((await agentIntegrationStatus(root)).status, "stale");
  await syncAgentIntegration({ project: root, apply: true });
  const own = join(root, ".codex", "rules", "propias.rules");
  await writeFile(own, "# del propietario\n");
  await removeAgentIntegration({ project: root, apply: true });
  assert.deepEqual([existsSync(path), existsSync(own)], [false, true]);
  await rm(own);
  await syncAgentIntegration({ project: root, apply: true });
  await removeAgentIntegration({ project: root, apply: true });
  assert.equal(existsSync(join(root, ".codex", "rules")), false, "una carpeta que sólo tenía la de Nilo no se queda");
});

const shell = (command, tool_response, more = {}) => ({ hook_event_name: "PostToolUse", session_id: "s-1", tool_name: "Bash", tool_input: { command }, tool_response, permission_mode: "default", ...more });

test("git frenado por el encierro recibe cómo pedir permiso, y nada más lo recibe", async (t) => {
  const denied = [
    ["git add -A", "fatal: Unable to create 'C:/x/proj/.git/index.lock': Permission denied\n"],
    ["git commit -m a", "fatal: Unable to create '/srv/p/.git/index.lock': Read-only file system"],
    ["cd web && git tag v1", "error: cannot lock ref 'refs/tags/v1': unable to create directory for .git/refs/tags/v1: Operation not permitted"],
    ["git stash", "fatal: No se pudo crear '/srv/p/.git/index.lock': Permiso denegado"],
    ["git fetch", { output: "error: cannot open '.git/FETCH_HEAD': Permission denied", exit_code: 255 }],
  ];
  for (const [command, output] of denied) {
    assert.match(confinedGit(shell(command, output)), /require_escalated/, command);
    const never = confinedGit(shell(command, output, { permission_mode: "bypassPermissions" }));
    assert.match(never, /no puede preguntar/);
    assert.doesNotMatch(never, /require_escalated/, "donde Codex no pregunta, pedirlo sería otro intento perdido");
  }
  for (const [command, output] of [
    ["git add -A", "fatal: Unable to create '/srv/p/.git/index.lock': File exists.\n\nAnother git process seems to be running"],
    ["git push", "remote: Permission denied to ana/otro.git"],
    ["cat notas.txt", ".git/index.lock: Permission denied"],
    ["git status", ""],
  ]) assert.equal(confinedGit(shell(command, output)), null, `${command}: ${output}`);
  const { root } = await fixture(t);
  const said = await afterTool({ root, input: shell(...denied[0]), env: {} });
  assert.equal(said.hookSpecificOutput.hookEventName, "PostToolUse");
  assert.match(said.hookSpecificOutput.additionalContext, /require_escalated/);
  assert.deepEqual(await afterTool({ root, input: shell("git status", "limpio"), env: {} }), {});
});

test("el hook instalado en Codex da ese aviso por sí mismo", async (t) => {
  const { root } = await fixture(t);
  const document = JSON.parse(await readFile(join(root, ".codex", "hooks.json"), "utf8"));
  const line = document.hooks.PostToolUse.flatMap((entry) => entry.hooks).map((hook) => hook.command).find((command) => command.includes("codex-after-hook"));
  const run = spawnSync(process.execPath, [/([^'"\s][^'"]*codex-after-hook\.mjs)/.exec(line)[1]], { cwd: root, encoding: "utf8", input: JSON.stringify(shell("git add x", "fatal: Unable to create '.git/index.lock': Permission denied")) });
  assert.match(JSON.parse(run.stdout).hookSpecificOutput.additionalContext, /require_escalated/, run.stderr);
});

test("lo que el encierro niega a una orden de Nilo se dice con su salida, sólo en Codex", () => {
  const denied = Object.assign(new Error("EPERM: operation not permitted, mkdir '/home/ana/.nilo/locks/x.lock'"), { code: "EPERM", syscall: "mkdir", path: "/home/ana/.nilo/locks/x.lock" });
  const inCodex = describeCliError(denied, ["work:list"], { env: { CODEX_THREAD_ID: "h-1" } });
  assert.deepEqual([inCodex.code, inCodex.class], ["CODEX-SANDBOX", "infrastructure"]);
  assert.match(inCodex.message, /mkdir \/home\/ana\/\.nilo.*Lánzala sola/);
  assert.equal(describeCliError(denied, ["work:list"], { env: {} }).message, denied.message, "fuera de Codex es un fallo del equipo");
  assert.equal(describeCliError(new Error("otro"), [], { env: { CODEX_THREAD_ID: "h-1" } }).message, "otro");
});

test("revisar las protecciones sin poder escribir fuera del proyecto dice lo mismo, y no lo pierde", async (t) => {
  const { root, env } = await fixture(t);
  await acceptProtection(root, { env });
  await writeFile(join(root, ".codex", "rules", "colada.rules"), "prefix_rule(pattern = [\"rm\"], decision = \"allow\")\n");
  const mkdirReal = SYSTEM_IO.mkdir;
  const restore = () => { SYSTEM_IO.mkdir = mkdirReal; };
  t.after(restore);
  SYSTEM_IO.mkdir = async () => { throw Object.assign(new Error("EROFS"), { code: "EROFS" }); };
  assert.deepEqual((await reviewProtection(root, { seen: "al revisar", env })).outside.map((entry) => entry.path), [".codex/rules/colada.rules"]);
  restore();
  assert.deepEqual((await pendingProtection(root, { env })).outside, [], "desde el encierro no se apuntó");
  assert.deepEqual((await reviewProtection(root, { seen: "al revisar", env })).outside.map((entry) => entry.path), [".codex/rules/colada.rules"]);
});

test("una huella de antes de vigilar las reglas no toma por un cambio las que ya estaban", async (t) => {
  const { root, env } = await fixture(t);
  await writeFile(join(root, ".codex", "rules", "propias.rules"), "# del propietario\n");
  await acceptProtection(root, { env });
  const path = join(env.NILO_HOME, "protection", `${sha256(root).slice(0, 24)}.json`);
  const { folders: _folders, ...record } = JSON.parse(await readFile(path, "utf8"));
  await mkdir(join(env.NILO_HOME, "protection"), { recursive: true });
  await writeFile(path, JSON.stringify({ ...record, files: Object.fromEntries(Object.entries(record.files).filter(([file]) => !file.startsWith(".codex/rules/"))) }));
  assert.deepEqual(await checkProtection(root, { seen: "x", env }), []);
  await writeFile(join(root, ".codex", "rules", "propias.rules"), "# cambiada\n");
  assert.deepEqual((await checkProtection(root, { seen: "x", env })).map((entry) => entry.path), [".codex/rules/propias.rules"]);
});
