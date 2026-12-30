import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, realpath, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { HANDLERS, syncAgentIntegration } from "#agents/hooks";
import { EXTERNAL_ENV, EXTERNAL_MARKER, SUBAGENT_MARKER } from "#agents/roles";
import { applyInstallPlan, buildInstallPlan } from "#install/install";

/**
 * El proceso de un agente de otro proveedor arranca en el proyecto y carga sus
 * hooks y su adaptador (E3, 21.2.0). Los hooks de orquestación no actúan en él:
 * no abren sesión, no reanclan en `next`, no deciden si sigue ni cuentan
 * subagentes. Los de protección responden igual que sin él.
 */

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "nilo-external-hooks-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await applyInstallPlan(await buildInstallPlan({ project: root, name: "Externo" }));
  await syncAgentIntegration({ project: root, apply: true });
  return root;
}

function runHook(root, file, input, env) {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [join(root, ".Nilo", "hooks", file)], { cwd: root, env, encoding: "utf8" },
      (error, stdout) => resolve({ code: error?.code ?? 0, stdout }));
    child.stdin.end(JSON.stringify({ cwd: root, ...input }));
  });
}

/** Cada fichero bajo el runtime con su tamaño y fecha: lo que un hook escribió. */
async function runtimeState(root) {
  const entries = [];
  const walk = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else { const info = await stat(path); entries.push(`${path}:${info.size}:${info.mtimeMs}`); }
    }
  };
  await walk(join(root, ".Nilo", "runtime"));
  return entries.sort();
}

/** Una entrada representativa del evento que atiende cada handler. */
const INPUTS = Object.freeze({
  context: { hook_event_name: "SessionStart", session_id: "S-EXT", source: "startup" },
  session: { hook_event_name: "SessionStart", session_id: "S-EXT", source: "startup" },
  codexSession: { hook_event_name: "SessionStart", session_id: "S-EXT", source: "startup" },
  autonomy: { hook_event_name: "UserPromptSubmit", session_id: "S-EXT", prompt: "hola" },
  codexAutonomy: { hook_event_name: "UserPromptSubmit", session_id: "S-EXT", prompt: "hola" },
  subagent: { hook_event_name: "SubagentStart", session_id: "S-EXT", agent_id: "agente-1", agent_type: "nilo-developer" },
  codexSubagent: { hook_event_name: "SubagentStart", session_id: "S-EXT", agent_id: "agente-2", agent_type: "default" },
  usage: { hook_event_name: "Stop", session_id: "S-EXT", stop_hook_active: false },
  failure: { hook_event_name: "StopFailure", session_id: "S-EXT", error: "rate_limit", last_assistant_message: "You've hit your 5-hour limit · resets 8:10pm (UTC)" },
  codexUsage: { hook_event_name: "Stop", session_id: "S-EXT", turn_id: "t-1", stop_hook_active: false, transcript_path: null, model: "gpt-6.1-terra" },
  write: { hook_event_name: "PreToolUse", session_id: "S-EXT", tool_name: "Write", tool_input: { file_path: ".Nilo/config.json", content: "{}" } },
  git: { hook_event_name: "PreToolUse", session_id: "S-EXT", tool_name: "Bash", tool_input: { command: "git push origin main" } },
  credentials: { hook_event_name: "PreToolUse", session_id: "S-EXT", tool_name: "Bash", tool_input: { command: "nilo claim --id U-1 --role developer" } },
  claim: { hook_event_name: "PostToolUse", session_id: "S-EXT", tool_name: "Bash", tool_input: { command: "nilo claim --id U-1" }, tool_response: { stdout: "{}" } },
  page: { hook_event_name: "PreToolUse", session_id: "S-EXT", tool_name: "Bash", tool_input: { command: "npm test" } },
  codexPermission: { hook_event_name: "PermissionRequest", session_id: "S-EXT", tool_name: "Bash", tool_input: { command: "git add a", sandbox_permissions: "require_escalated" }, permission_mode: "default" },
  codexAfter: { hook_event_name: "PostToolUse", session_id: "S-EXT", tool_name: "Bash", tool_input: { command: "git add a" }, tool_response: "fatal: Unable to create '.git/index.lock': Permission denied", permission_mode: "default" },
  memory: { hook_event_name: "PostToolUse", session_id: "S-EXT", tool_name: "Write", tool_input: { file_path: ".Nilo/memory/MEMORY.md", content: "" } },
  codexTool: { hook_event_name: "PreToolUse", session_id: "S-EXT", turn_id: "t-1", tool_name: "apply_patch",
    tool_input: { command: ["*** Begin Patch", "*** Update File: .Nilo/config.json", "*** End Patch"].join("\n") } },
});

test("con la variable del run externo, los hooks de orquestación no responden ni escriben, y los de protección responden igual", async (t) => {
  const handlers = Object.entries(HANDLERS).filter(([, definition]) => definition.template !== "claude-statusline.mjs");
  assert.deepEqual(handlers.map(([name]) => name).sort(), Object.keys(INPUTS).sort(), "cada handler tiene su entrada en la prueba");
  const orchestration = handlers.filter(([, definition]) => definition.orchestration).map(([name]) => name).sort();
  assert.deepEqual(orchestration, ["autonomy", "codexAutonomy", "codexSession", "codexSubagent", "codexUsage", "context", "failure", "session", "subagent", "usage"]);
  for (const [name, definition] of handlers) {
    const external = { ...process.env, [EXTERNAL_ENV]: "ext-prueba" };
    const plain = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== EXTERNAL_ENV));
    if (definition.orchestration) {
      const root = await fixture(t);
      const before = await runtimeState(root);
      const inside = await runHook(root, definition.file, INPUTS[name], external);
      assert.equal(inside.code, 0, name);
      assert.equal(inside.stdout, "", `${name} no responde en el proceso externo`);
      assert.deepEqual(await runtimeState(root), before, `${name} no escribe nada en el proceso externo`);
      // Sin la variable, el mismo hook sí actúa: abre la sesión, reancla, registra presencia o el subagente.
      const outside = await runHook(root, definition.file, INPUTS[name], plain);
      assert.ok(outside.stdout !== "" || JSON.stringify(await runtimeState(root)) !== JSON.stringify(before), `${name} actúa en la sesión del orchestrator`);
    } else {
      const root = await fixture(t);
      const inside = await runHook(root, definition.file, INPUTS[name], external);
      const outside = await runHook(root, definition.file, INPUTS[name], plain);
      assert.equal(inside.code, outside.code, name);
      assert.equal(inside.stdout, outside.stdout, `${name} protege igual en el proceso externo`);
    }
  }
  // El write gate sigue denegando lo que sólo cambia la CLI.
  const root = await fixture(t);
  const denied = await runHook(root, HANDLERS.write.file, INPUTS.write, { ...process.env, [EXTERNAL_ENV]: "ext-prueba" });
  assert.match(denied.stdout, /"permissionDecision":"deny"/);
});

test("el adaptador instalado le dice a un agente externo y a un subagente que sigan sólo su instrucción", async (t) => {
  const root = await fixture(t);
  const adapter = await readFile(join(root, "AGENTS.md"), "utf8");
  assert.ok(adapter.includes(EXTERNAL_MARKER), "nombra la marca del agente externo");
  assert.ok(adapter.includes(SUBAGENT_MARKER), "y la del subagente");
});
