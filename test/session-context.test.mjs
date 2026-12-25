import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { syncAgentIntegration } from "#agents/hooks";
import { measureSessionContext, sessionContextPath } from "#agents/session-context";
import { statuslineRecord } from "#agents/statusline";

/**
 * Contexto real (C1, 6.0.0).
 *
 * El hook estimaba bytes del transcript / 4 sobre 200k fijos: en una sesión con
 * 183 795 tokens reales daba 373 066, y con una ventana de 1M decía 128 %. La
 * medida sale ahora de datos del proveedor —la statusline o el `usage` del
 * último turno— y sin ellos la sesión queda sin medir, nunca con un número
 * inventado.
 */

async function fixture(name) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-contexto-"));
  const created = join(parent, name);
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Contexto" }));
  const root = await resolveProject(created);
  await syncAgentIntegration({ project: root, apply: true });
  return { root, parent, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

function runScript(path, input, env = {}) {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [path], { env: { ...process.env, NILO_CONTEXT_LIMIT: "", ...env } },
      (error, stdout) => resolve({ error, stdout }));
    child.stdin.end(JSON.stringify(input));
  });
}

const REAL_USAGE = { input_tokens: 2, cache_creation_input_tokens: 725, cache_read_input_tokens: 183_068, output_tokens: 184 };
const statuslineInput = (sessionId, extra = {}) => ({ session_id: sessionId, model: { id: "claude-opus-5-5", display_name: "Opus" },
  context_window: { context_window_size: 1_000_000, current_usage: REAL_USAGE, used_percentage: 18 }, ...extra });

const line = (entry) => JSON.stringify(entry);
const assistant = (usage, extra = {}) => line({ type: "assistant", isSidechain: false, timestamp: new Date().toISOString(),
  message: { role: "assistant", model: "claude-opus-5-5", usage }, ...extra });

async function hookSession(root, input, env = {}) {
  const { error, stdout } = await runScript(join(root, ".Nilo", "hooks", "claude-context-hook.mjs"),
    { hook_event_name: "SessionStart", cwd: root, ...input }, env);
  assert.equal(error, null, "un hook que falla bloquearía la sesión del propietario");
  const context = JSON.parse(stdout).hookSpecificOutput.additionalContext;
  return JSON.parse(context.split("\n").find((entry) => entry.startsWith("{"))).session;
}

test("la statusline guarda la ventana y el uso reales y el hook los lleva a next", async (t) => {
  const data = await fixture("statusline"); t.after(data.cleanup);
  const statusline = join(data.root, ".Nilo", "hooks", "claude-statusline.mjs");
  const painted = await runScript(statusline, statuslineInput("sesion-real"), { NO_COLOR: "1" });
  assert.equal(painted.error, null, "una statusline rota estorbaría la sesión");
  assert.equal(painted.stdout, "Nilo {orchestrator}\nctx ▓▓░░░░░░░░ 18% de 1M");

  // La plantilla no traduce nada: el registro es el del módulo, salvo la hora.
  const written = JSON.parse(await readFile(sessionContextPath(data.root, "sesion-real"), "utf8"));
  const { at: _at, ...expected } = statuslineRecord(statuslineInput("sesion-real"));
  const { at, ...record } = written;
  assert.deepEqual(record, expected);
  assert.deepEqual(record, { window: 1_000_000, tokens: 183_795, pct: 18, model: "claude-opus-5-5" });
  assert.ok(!Number.isNaN(Date.parse(at)));

  // Un transcript enorme sin usage: la estimación por bytes ya no existe.
  const transcript = join(data.parent, "grande.jsonl");
  await writeFile(transcript, `${line({ type: "user", message: { content: "x".repeat(4_000_000) } })}\n`, "utf8");
  const session = await hookSession(data.root, { session_id: "sesion-real", transcript_path: transcript });
  assert.equal(session.measured, true);
  assert.equal(session.used_pct, 18);
  assert.equal(session.window, 1_000_000);
  assert.equal(session.source, "statusline");

  // Sin datos del proveedor, no medido: nunca un número inventado.
  assert.equal((await hookSession(data.root, { session_id: "otra", transcript_path: transcript })).measured, false);
  // La statusline sin uso todavía (sesión recién abierta) no escribe nada.
  const empty = await runScript(statusline, statuslineInput("vacia", { context_window: { context_window_size: 200_000, current_usage: null } }));
  assert.match(empty.stdout, /ctx sin medir/);
  await assert.rejects(() => readFile(sessionContextPath(data.root, "vacia"), "utf8"));
});

test("sin statusline, el último turno principal del transcript da los tokens", async (t) => {
  const data = await fixture("transcript"); t.after(data.cleanup);
  const transcript = join(data.parent, "sesion.jsonl");
  await writeFile(transcript, [
    assistant({ input_tokens: 10, cache_read_input_tokens: 5_000, output_tokens: 3 }),
    assistant(REAL_USAGE),
    // Un subagente tiene su propia ventana: no cuenta para la sesión principal.
    assistant({ input_tokens: 900_000 }, { isSidechain: true }),
    // Un mensaje sintético sin tokens no es una medida.
    assistant({ input_tokens: 0, output_tokens: 0 }),
    line({ type: "user", message: { content: "sigue" } }),
    "{ línea cortada",
  ].join("\n"), "utf8");

  // Sin ventana conocida no hay porcentaje: no medido.
  assert.equal(await measureSessionContext({ root: data.root, sessionId: "s", transcriptPath: transcript, env: {} }), null);
  assert.deepEqual(await measureSessionContext({ root: data.root, sessionId: "s", transcriptPath: transcript, env: { NILO_CONTEXT_LIMIT: "200000" } }),
    { tokens: 183_795, window: 200_000, source: "transcript", window_source: "env", model: "claude-opus-5-5" });
  const session = await hookSession(data.root, { session_id: "s", transcript_path: transcript }, { NILO_CONTEXT_LIMIT: "1000000" });
  assert.equal(session.used_pct, 18);
  assert.equal(session.source, "transcript");
  assert.equal(session.window_source, "env");
});

test("una statusline que se quedó atrás cede los tokens al transcript y conserva su ventana", async (t) => {
  const data = await fixture("atrasada"); t.after(data.cleanup);
  const path = sessionContextPath(data.root, "s");
  await mkdir(join(data.root, ".Nilo", "runtime", "context"), { recursive: true });
  await writeFile(path, JSON.stringify({ window: 1_000_000, tokens: 50_000, pct: 5, model: "m", at: "2026-01-01T00:00:00.000Z" }), "utf8");
  const transcript = join(data.parent, "sesion.jsonl");
  await writeFile(transcript, assistant(REAL_USAGE), "utf8");
  assert.deepEqual(await measureSessionContext({ root: data.root, sessionId: "s", transcriptPath: transcript, env: {} }),
    { tokens: 183_795, window: 1_000_000, source: "transcript", window_source: "statusline", model: "claude-opus-5-5" });
  // Al día (posterior al último turno), manda la statusline.
  await writeFile(path, JSON.stringify({ window: 1_000_000, tokens: 190_000, pct: 19, model: "m", at: new Date(Date.now() + 1000).toISOString() }), "utf8");
  assert.equal((await measureSessionContext({ root: data.root, sessionId: "s", transcriptPath: transcript, env: {} })).source, "statusline");
});

test("un transcript ilegible, compactado tras el último turno o de una ruta rara da «no medido»", async (t) => {
  const data = await fixture("ilegible"); t.after(data.cleanup);
  const compacted = join(data.parent, "compactado.jsonl");
  await writeFile(compacted, [assistant(REAL_USAGE), line({ type: "system", subtype: "compact_boundary" })].join("\n"), "utf8");
  const binary = join(data.parent, "binario.jsonl");
  await writeFile(binary, Buffer.from([0, 255, 10, 13, 0]));
  for (const transcriptPath of [compacted, binary, join(data.parent, "no-existe.jsonl"), data.parent]) {
    assert.equal(await measureSessionContext({ root: data.root, sessionId: "../../fuera", transcriptPath, env: { NILO_CONTEXT_LIMIT: "200000" } }), null,
      `${transcriptPath} no puede dar una medida`);
  }
  // Un session_id con rutas no escapa del runtime.
  assert.ok(sessionContextPath(data.root, "../../fuera").startsWith(join(data.root, ".Nilo", "runtime", "context")));
  assert.ok(sessionContextPath(data.root, "..").startsWith(join(data.root, ".Nilo", "runtime", "context")));
  assert.notEqual(sessionContextPath(data.root, ".."), sessionContextPath(data.root, "."));
});

/**
 * Codex (X1, 12.0.0): el rollout trae en cada `token_count` el uso del último
 * turno y la ventana del modelo, y en `turn_context` el modelo. La fixture es un
 * rollout real recortado: tres turnos, una compactación y dos turnos después.
 */
test("el contexto de una sesión de Codex se mide con el uso del último turno y la ventana de su rollout", async (t) => {
  const data = await fixture("codex"); t.after(data.cleanup);
  const rollout = new URL("./support/codex-rollout.jsonl", import.meta.url);
  const lines = (await readFile(rollout, "utf8")).trim().split("\n");
  const full = join(data.parent, "rollout.jsonl");
  await writeFile(full, `${lines.join("\n")}\n`, "utf8");
  const measured = await measureSessionContext({ root: data.root, sessionId: "codex-1", transcriptPath: full, env: {} });
  assert.deepEqual(measured, { tokens: 32_493, window: 258_400, source: "transcript", window_source: "transcript", model: "gpt-5.6-sol" },
    "la ventana sale del propio turno: sin statusline ni NILO_CONTEXT_LIMIT");

  // Antes de compactar, el último turno ocupaba 221512 de 258400: el 86 %.
  const before = join(data.parent, "antes.jsonl");
  await writeFile(before, `${lines.slice(0, lines.findIndex((entry) => JSON.parse(entry).type === "compacted")).join("\n")}\n`, "utf8");
  assert.equal((await measureSessionContext({ root: data.root, sessionId: "codex-1", transcriptPath: before, env: {} })).tokens, 221_512);

  // Un `compacted` posterior anula la medida, como compact_boundary en Claude; el
  // token_count a 0 que Codex escribe justo después tampoco es una medida.
  for (const cut of ["compacted", "token_count"]) {
    const at = lines.findIndex((entry) => { const parsed = JSON.parse(entry); return parsed.type === "compacted" || (cut === "token_count" && parsed.payload?.info?.last_token_usage?.input_tokens === 0); });
    const end = cut === "compacted" ? at + 1 : lines.findIndex((entry) => JSON.parse(entry).payload?.info?.last_token_usage?.input_tokens === 0) + 1;
    const compacted = join(data.parent, `compactado-${cut}.jsonl`);
    await writeFile(compacted, `${lines.slice(0, Math.max(at + 1, end)).join("\n")}\n`, "utf8");
    assert.equal(await measureSessionContext({ root: data.root, sessionId: "codex-1", transcriptPath: compacted, env: { NILO_CONTEXT_LIMIT: "258400" } }), null, cut);
  }
});
