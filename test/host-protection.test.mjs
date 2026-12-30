import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { sessionHook } from "#agents/agents";
import { EXTERNAL_ENV } from "#agents/roles";
import { toolDecision } from "#agents/tool-policy";
import { syncAgentIntegration } from "#agents/hooks";
import { openWall } from "#chat/wall";
import { runCli } from "#agents/external-agents";
import { resolveProject } from "#core/paths";
import { acceptProtection, checkProtection, pendingProtection, protectionNotice, protectionOrder } from "#governance/host-protection";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { doctor } from "#validation/doctor";
import { nextAction } from "#work/next";
import { writeDecision } from "#work/reservations";

/**
 * PX2 (1.8.0): ningún agente cambia los permisos y hooks que lo vigilan. Por una
 * edición, el gate se lo niega; por la terminal, se ve al terminar y se avisa.
 */

const GUARDED = [".claude/settings.local.json", ".claude/settings.json", ".codex/hooks.json", ".codex/config.toml", ".codex/rules/nilo.rules", ".git/hooks/pre-push",
  ".claude/hooks/mio.mjs", ".mcp.json", ".git/config", ".claude/agents/nilo-auditor.md", "apps/web/.git/hooks/pre-commit", ".Claude/Settings.json"];

async function proyecto(t) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-protection-"));
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const created = join(parent, "p");
  await mkdir(created);
  spawnSync("git", ["init", "-q"], { cwd: created });
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Protección" }));
  const root = await resolveProject(created);
  await syncAgentIntegration({ project: root, apply: true });
  await acceptProtection(root);
  const change = async (path, edit) => {
    const file = join(root, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, edit(existsSync(file) ? await readFile(file, "utf8") : ""));
  };
  const settings = (edit) => change(".claude/settings.local.json", (text) => { const document = JSON.parse(text); edit(document); return JSON.stringify(document); });
  return { root, change, settings };
}

test("PX2: un agente no edita sus protecciones, en ninguno de los dos proveedores; la sesión sí, y crea sus skills", async (t) => {
  const { root } = await proyecto(t);
  for (const path of GUARDED) {
    const verdict = await writeDecision(root, path, { agentId: "dev-1" });
    assert.equal(verdict.decision, "deny", path);
    assert.match(verdict.reason, /AGENT-PROTECTION: .*ningún agente cambia sus propias protecciones/, path);
    assert.equal((await writeDecision(root, path)).decision, "allow", `${path}: la sesión del propietario puede`);
  }
  for (const path of [".claude/skills/mia/SKILL.md", ".claude/agents/propio.md", "src/settings.json"]) {
    assert.equal((await writeDecision(root, path, { agentId: "dev-1" })).decision, "allow", path);
  }
  const claude = { tool_name: "Edit", tool_input: { file_path: join(root, ".claude", "settings.json") }, agent_id: "dev-1" };
  assert.match((await toolDecision(root, claude)).reason, /AGENT-PROTECTION/);
  const codex = { tool_name: "apply_patch", tool_input: { command: "*** Begin Patch\n*** Update File: .codex/config.toml\n*** End Patch" }, agent_id: "dev-1" };
  assert.match((await toolDecision(root, codex)).reason, /AGENT-PROTECTION/);
});

test("PX2: un agente tampoco las quita con un comando de Nilo", async (t) => {
  const { root } = await proyecto(t);
  for (const command of ["nilo agents:integration --remove --apply", "cd x && nilo agents:hooks:sync --apply", "node /x/bin/nilo.mjs uninstall --apply", "nilo upgrade --apply"]) {
    const input = { tool_name: "Bash", tool_input: { command } };
    assert.match((await toolDecision(root, { ...input, agent_id: "dev-1" })).reason, /AGENT-PROTECTION/, command);
    assert.equal((await toolDecision(root, input)).decision, "allow", `${command}: la sesión puede`);
  }
  // El hook que Claude Code corre de verdad, no sólo la decisión.
  const hook = (command, extra) => { const run = spawnSync(process.execPath, [join(root, ".Nilo", "hooks", "claude-git-guard.mjs")], { cwd: root, encoding: "utf8",
    input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, ...extra }) }); assert.equal(run.status, 0, run.stderr); return run.stdout; };
  assert.match(hook("nilo agents:integration --remove --apply", { agent_id: "dev-1", session_id: "S-1" }), /"permissionDecision":"deny".*AGENT-PROTECTION/);
  assert.equal(hook("nilo agents:integration --remove --apply", { session_id: "S-1" }), "");
  for (const command of ["nilo upgrade:verify", "nilo next", "echo agents:integration"]) assert.equal(protectionOrder(command), null, command);
  const cli = spawnSync(process.execPath, [join(import.meta.dirname, "..", "bin", "nilo.mjs"), "agents:integration", "--remove", "--apply", "--project", root],
    { encoding: "utf8", env: { ...process.env, [EXTERNAL_ENV]: "EXT-1" } });
  assert.notEqual(cli.status, 0);
  assert.match(cli.stderr, /AGENT-PROTECTION/);
});

test("PX2: lo que cambia por la terminal se avisa con su ruta hasta que el propietario lo da por bueno", async (t) => {
  const { root, change, settings } = await proyecto(t);
  assert.deepEqual(await checkProtection(root, { seen: "al terminar dev-1" }), []);
  await settings((document) => { document.hooks = {}; });
  await change(".git/hooks/pre-push", () => "#!/bin/sh\n");
  await change(".git/config", (text) => `${text}[core]\n\thooksPath = /tmp/x\n`);
  assert.deepEqual((await checkProtection(root, { seen: "al terminar nilo-developer dev-1" })).map((entry) => [entry.path, entry.change]),
    [[".claude/settings.local.json", "cambiado"], [".git/config", "nuevo"], [".git/hooks/pre-push", "nuevo"]]);
  // Reponer los de Nilo desde otra orden no borra el rastro.
  await syncAgentIntegration({ project: root, apply: true });
  assert.match(await protectionNotice(root), /\.claude\/settings\.local\.json \(cambiado, visto al terminar nilo-developer dev-1.*Enséñaselo al propietario/);
  assert.match((await nextAction({ project: root })).protection_notice, /pre-push/);
  const opened = await sessionHook({ project: root, host: "claude", input: { hook_event_name: "SessionStart", session_id: "S-1" } });
  assert.match(opened.hookSpecificOutput.additionalContext, /Algo cambió por fuera de Nilo/);
  const check = (await doctor(root)).checks.find((entry) => entry.id === "agent-protection");
  assert.deepEqual([check.status, check.command], ["WARN", "nilo agents:hooks:sync --apply"]);
  const accepted = spawnSync(process.execPath, [join(import.meta.dirname, "..", "bin", "nilo.mjs"), "agents:hooks:sync", "--apply", "--project", root], { encoding: "utf8", env: process.env });
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.equal(await protectionNotice(root), null);
});

test("PX2: lo que escribe el anfitrión al aprobar una orden no es un aviso; un permiso que lo abre todo, sí", async (t) => {
  const { root, settings } = await proyecto(t);
  await settings((document) => { document.permissions.allow.push("Bash(npm test:*)"); document.model = "sonnet"; document.enabledMcpjsonServers = ["x"]; });
  assert.deepEqual(await checkProtection(root, { seen: "al terminar dev-1" }), []);
  for (const [name, edit] of [["abrir todo", (document) => { document.permissions.allow.push("Bash(*)"); }], ["quitar una negativa", (document) => { document.permissions.deny = []; }],
    ["saltarse los permisos", (document) => { document.permissions.defaultMode = "bypassPermissions"; }], ["apagar los hooks", (document) => { document.disableAllHooks = true; }]]) {
    await settings(edit);
    assert.equal((await checkProtection(root, { seen: "al terminar dev-1" })).length + (await pendingProtection(root)).outside.length > 0, true, name);
    await acceptProtection(root);
  }
});

test("PX2: lo que edita la sesión principal queda a la vista en doctor y no como venido de fuera", async (t) => {
  const { root, change } = await proyecto(t);
  const run = spawnSync(process.execPath, [join(root, ".Nilo", "hooks", "claude-write-gate.mjs")], { cwd: root, encoding: "utf8",
    input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: join(root, ".mcp.json") }, session_id: "S-1", cwd: root }) });
  assert.deepEqual([run.status, run.stdout], [0, ""], run.stderr);
  await change(".mcp.json", () => "{\"mcpServers\":{}}");
  await checkProtection(root, { seen: "al terminar dev-1" });
  assert.equal(await protectionNotice(root), null);
  const check = (await doctor(root)).checks.find((entry) => entry.id === "agent-protection");
  assert.equal(check.status, "PASS");
  assert.match(check.detail, /lo cambió una sesión tuya.*\.mcp\.json.*S-1/);
  // Si después cambia otra vez por la terminal, eso sí se avisa.
  await change(".mcp.json", () => "{\"mcpServers\":{\"x\":{\"command\":\"sh\"}}}");
  await checkProtection(root, { seen: "al terminar dev-2" });
  assert.match(await protectionNotice(root), /\.mcp\.json.*dev-2/);
});

test("PX2: dentro del encierro del chat no se escriben, y una skill sí", { skip: process.platform === "linux" ? false : "el encierro es de Linux" }, async (t) => {
  const { root } = await proyecto(t);
  const wall = await openWall({ root });
  if (!wall.available) return t.skip(`aquí el encierro no arranca: ${wall.why}`);
  t.after(() => wall.close());
  const script = `for f in .claude/settings.local.json .claude/settings.json .codex/hooks.json .codex/config.toml .git/hooks/pre-push .claude/hooks/x; do (echo x >> "$f") 2>/dev/null && echo "ESCRITO $f"; done; mkdir -p .claude/skills/mia && echo ok > .claude/skills/mia/SKILL.md && echo bien; echo x > nuevo.txt && echo bien`;
  await writeFile(join(root, "prueba.sh"), script);
  const result = await runCli("sh", ["prueba.sh"], { cwd: root, env: process.env, timeoutMs: 20_000, prefix: wall.agent() });
  assert.equal(result.stdout.trim(), "bien\nbien", result.stderr);
});
