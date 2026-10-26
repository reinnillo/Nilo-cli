import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { exists } from "#core/paths";
import { syncAgentIntegration } from "#agents/hooks";
import { readPresence } from "#agents/relay-state";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { liveSubagents, trackSubagent } from "#runtime/live-subagents";

/**
 * Los hooks trabajan sobre la instalación de la sesión (P2, 12.2.0). El cwd que
 * Claude Code les manda sigue a cada `cd` del agente: hasta 12.1.0 cada hook lo
 * pasaba como `--project`, y un `cd rrhh-service && npm test` dejaba el siguiente
 * `SubagentStart` en `rrhh-service/.Nilo/runtime/context/agents-*.json`. La
 * instalación de la sesión es la del propio hook, como ya hacían la statusline
 * y el hook del índice.
 */

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "nilo-hook-project-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "rrhh", docsProfile: "minimal" }));
  await syncAgentIntegration({ project: root, apply: true });
  const sub = join(root, "rrhh-service", "src");
  await mkdir(sub, { recursive: true });
  // Un servicio anidado con su propia instalación: una sesión de la raíz que hace `cd` a él sigue siendo de la raíz.
  const nested = join(root, "servicio");
  await mkdir(nested);
  await applyInstallPlan(await buildInstallPlan({ project: nested, name: "servicio", docsProfile: "minimal", scm: "none" }));
  return { root, sub, nested };
}

/** Ejecuta un hook generado con el cwd del proceso y el de la entrada en `cwd`. */
function runHook(root, file, cwd, input) {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [join(root, ".Nilo", "hooks", file)], { cwd }, (error, stdout) => resolve({ error, stdout }));
    child.stdin.end(JSON.stringify({ cwd, session_id: "s-cd-1111", ...input }));
  });
}

/** Cada `.Nilo/` bajo `root` que no es de una instalación. */
async function strayHarness(root) {
  const found = [];
  const walk = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const path = join(directory, entry.name);
      if (entry.name === ".Nilo") { if (!(await exists(join(path, "config.json")))) found.push(path); continue; }
      await walk(path);
    }
  };
  await walk(root);
  return found;
}

test("cada hook generado, con el cwd en una subcarpeta o en un servicio anidado, trabaja sobre la instalación de la sesión", async (t) => {
  const { root, sub, nested } = await fixture(t);
  for (const cwd of [sub, nested]) {
    const subagent = await runHook(root, "claude-subagent-hook.mjs", cwd,
      { hook_event_name: "SubagentStart", agent_id: `agente-${cwd === sub ? "a" : "b"}`, agent_type: "nilo-developer" });
    assert.equal(subagent.error, null);
    const context = await runHook(root, "claude-context-hook.mjs", cwd, { hook_event_name: "SessionStart", source: "startup" });
    assert.match(JSON.parse(context.stdout).hookSpecificOutput.additionalContext, /"next"/);
    const autonomy = await runHook(root, "claude-autonomy-hook.mjs", cwd, { hook_event_name: "UserPromptSubmit", prompt: "hola" });
    assert.equal(autonomy.error, null);
    for (const [file, input] of [["claude-request-hook.mjs", { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "ls" } }],
      ["claude-claim-hook.mjs", { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "ls" } }],
      ["claude-git-guard.mjs", { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "git commit -m x" } }]]) {
      assert.equal((await runHook(root, file, cwd, input)).error, null, file);
    }
    // El gate evalúa la ruta contra la raíz de la sesión: una vista derivada suya se niega con su vía.
    for (const target of [join(root, ".Nilo", "work", "index.json"), join("..", "..", ".Nilo", "work", "index.json")]) {
      if (cwd === nested && !target.startsWith(root)) continue;
      const gate = await runHook(root, "claude-write-gate.mjs", cwd, { hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: target } });
      const decision = JSON.parse(gate.stdout).hookSpecificOutput;
      assert.equal(decision.permissionDecision, "deny", target);
      assert.match(decision.permissionDecisionReason, /nilo work:add/, target);
    }
  }
  assert.deepEqual((await liveSubagents(root, "s-cd-1111")).map((agent) => agent.agent_id).sort(), ["agente-a", "agente-b"]);
  assert.ok((await readPresence(root))["s-cd-1111"], "la presencia de la sesión es de la raíz");
  assert.deepEqual(await liveSubagents(nested, "s-cd-1111"), []);
  assert.deepEqual(await strayHarness(root), []);
});

test("los manejadores del CLI usan el proyecto que se les pasa, no el cwd de la entrada", async (t) => {
  const { root, sub } = await fixture(t);
  await trackSubagent({ project: root, input: { hook_event_name: "SubagentStart", cwd: sub, session_id: "s-2", agent_id: "x" } });
  assert.deepEqual((await liveSubagents(root, "s-2")).map((agent) => agent.agent_id), ["x"]);
  assert.equal(await exists(join(sub, ".Nilo")), false);
});
