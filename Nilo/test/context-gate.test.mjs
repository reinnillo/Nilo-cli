import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { sessionContextPath } from "#agents/session-context";
import { contextGate, readHeld } from "#agents/context-gate";
import { relayHook } from "#agents/relay";
import { RELAY_MARKER, REQUEST_MARKER } from "#agents/relay-state";

/**
 * El límite de contexto que se cumple (C1, 12.0.0).
 *
 * Al 30 % de la ventana real un mensaje del propietario no llega al modelo (se
 * retiene) y ninguna herramienta de la sesión principal se ejecuta; la de un
 * subagente sí. Se prueba con cada fuente de medida, por debajo, en y por encima
 * del límite, y sin medida, donde nunca se bloquea nada.
 */

const SESSION = "22222222-aaaa-bbbb-cccc-000000000002";
const WINDOW = 200_000;

async function fixture() {
  const parent = await mkdtemp(join(tmpdir(), "nilo-limite-"));
  const created = join(parent, "proyecto");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Limite" }));
  const root = await resolveProject(created);
  return { root, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

/** Cada fuente de medida deja `pct` % de la ventana y devuelve la entrada del hook y el env que la lee. */
const SOURCES = {
  async statusline(root, pct) {
    await mkdir(join(root, ".Nilo", "runtime", "context"), { recursive: true });
    await writeFile(sessionContextPath(root, SESSION), JSON.stringify({ window: WINDOW, tokens: pct * WINDOW / 100, pct,
      model: "claude-opus-5-5", at: new Date().toISOString() }), "utf8");
    return { input: { session_id: SESSION }, env: {} };
  },
  async "transcript de Claude"(root, pct) {
    const transcript = join(root, "transcript.jsonl");
    await writeFile(transcript, `${JSON.stringify({ type: "user", message: { content: "hola" } })}\n${JSON.stringify({ type: "assistant",
      timestamp: new Date().toISOString(), message: { model: "claude-opus-5-5", usage: { input_tokens: pct * WINDOW / 100, output_tokens: 10 } } })}\n`, "utf8");
    return { input: { session_id: SESSION, transcript_path: transcript }, env: { NILO_CONTEXT_LIMIT: String(WINDOW) } };
  },
  // Codex trae la ventana del modelo en el propio turno (X1): no necesita NILO_CONTEXT_LIMIT.
  async "transcript de Codex"(root, pct) {
    const transcript = join(root, "rollout.jsonl");
    await writeFile(transcript, `${JSON.stringify({ type: "turn_context", payload: { model: "gpt-5.6-sol" } })}\n${JSON.stringify({
      timestamp: new Date().toISOString(), type: "event_msg", payload: { type: "token_count", info: {
        last_token_usage: { input_tokens: pct * WINDOW / 100, cached_input_tokens: 0, output_tokens: 10 }, model_context_window: WINDOW } } })}\n`, "utf8");
    return { input: { session_id: SESSION, transcript_path: transcript }, env: {} };
  },
};

function runGateHook(root, input, env = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [join(root, ".Nilo", "hooks", "context-gate.mjs")],
      { env: { ...process.env, ...env } }, (error, stdout) => (error ? reject(error) : resolve(stdout ? JSON.parse(stdout) : {})));
    child.stdin.end(JSON.stringify({ hook_event_name: "PreToolUse", cwd: root, tool_name: "Bash", tool_input: { command: "ls" }, ...input }));
  });
}

const prompt = (root, input, text, env) => {
  const saved = { ...process.env };
  Object.assign(process.env, env);
  return relayHook({ project: root, deps: { cli: { run: async () => ({ code: 1, stdout: "", stderr: "sin claude" }), detached: () => {} } },
    input: { hook_event_name: "UserPromptSubmit", cwd: root, prompt: text, permission_mode: "default", ...input } })
    .finally(() => { for (const key of Object.keys(env)) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; } });
};

for (const [source, measure] of Object.entries(SOURCES)) {
  test(`${source}: por debajo del 30 % todo pasa; en y por encima, el mensaje se retiene y la sesión principal no ejecuta herramientas`, async (t) => {
    const data = await fixture(); t.after(data.cleanup);

    const below = await measure(data.root, 29);
    assert.equal((await contextGate({ root: data.root, input: below.input, env: below.env })).over, false);
    assert.equal((await prompt(data.root, below.input, "sigue", below.env)).decision, undefined, "al 29 % el mensaje llega");
    assert.deepEqual(await runGateHook(data.root, below.input, below.env), {}, "al 29 % la herramienta se ejecuta");

    for (const pct of [30, 45]) {
      const over = await measure(data.root, pct);
      const gate = await contextGate({ root: data.root, input: over.input, env: over.env });
      assert.equal(gate.over, true);
      assert.equal(gate.verdict.used_pct, pct);

      const blocked = await prompt(data.root, over.input, `mensaje al ${pct}`, over.env);
      assert.equal(blocked.decision, "block", `al ${pct} % el mensaje no llega al modelo`);
      assert.match(blocked.reason, /guardado/);
      assert.match(blocked.reason, /^\/clear$/m, "el comando para seguir va solo en su línea");

      const denied = await runGateHook(data.root, over.input, over.env);
      assert.equal(denied.hookSpecificOutput.permissionDecision, "deny", `al ${pct} % la sesión principal no ejecuta herramientas`);
      assert.match(denied.hookSpecificOutput.permissionDecisionReason, new RegExp(`${pct} %`));
      assert.deepEqual(await runGateHook(data.root, { ...over.input, agent_id: "agente-1" }, over.env), {},
        "un subagente tiene su propia ventana: termina lo suyo");
    }
    assert.deepEqual((await readHeld(data.root, SESSION)).map((entry) => entry.text), ["mensaje al 30", "mensaje al 45"],
      "los mensajes retenidos se conservan en orden");
  });
}

test("el primer mensaje de una sesión que abrió Nilo nunca se retiene", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  const over = await SOURCES.statusline(data.root, 40);
  for (const marker of [RELAY_MARKER, REQUEST_MARKER]) {
    assert.equal((await prompt(data.root, over.input, `${marker} sigue el trabajo`, over.env)).decision, undefined);
  }
  assert.deepEqual(await readHeld(data.root, SESSION), []);
});

test("sin medida real no se bloquea nada", async (t) => {
  const data = await fixture(); t.after(data.cleanup);
  // Un transcript sin ventana conocida no es una medida: nunca un número inventado.
  const transcript = join(data.root, "transcript.jsonl");
  await writeFile(transcript, `${JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(),
    message: { usage: { input_tokens: 190_000 } } })}\n`, "utf8");
  const input = { session_id: SESSION, transcript_path: transcript };
  const env = { NILO_CONTEXT_LIMIT: "" };
  assert.equal((await contextGate({ root: data.root, input, env: {} })).over, false);
  assert.equal((await prompt(data.root, input, "sigue", env)).decision, undefined);
  assert.deepEqual(await runGateHook(data.root, input, env), {});
  assert.deepEqual(await runGateHook(data.root, {}, env), {}, "sin sesión tampoco");
});
