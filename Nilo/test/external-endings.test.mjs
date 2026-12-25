import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { startAgentSession } from "#agents/agents";
import { runExternalAgent } from "#agents/external-agents";
import { EXTERNAL_AGENTS } from "#agents/external-catalog";
import { RUN_ENDINGS, classifyEnding, parseStructured, resetsAt } from "#agents/external-failures";
import { readExternalRun } from "#agents/external-runs";
import { providersDirectory } from "#agents/external-providers";
import { AUTHORIZE, answerQuestions, requireExternalConsent } from "#work/human-gate";
import { addAuthorizedWorkItem } from "./support/planning.mjs";
import { fakeClis } from "./support/fake-cli.mjs";

/** Salidas reales de un run trivial en este host (2026-11-11): Codex 0.159.0 y Claude 2.1.322, recortadas a lo que se lee. */
const CODEX_REAL = [
  '{"type":"thread.started","thread_id":"01a1cb76-1bb2-7e31-a109-ba5101ee36f4"}',
  '{"type":"turn.started"}',
  '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"OK"}}',
  '{"type":"turn.completed","usage":{"input_tokens":22676,"cached_input_tokens":13568,"output_tokens":5}}',
].join("\n");
const CLAUDE_REAL = JSON.stringify({ type: "result", subtype: "success", is_error: false, api_error_status: null, result: "OK",
  session_id: "7cf8d432-1e70-42c2-b5e2-8554ed8cc42a", terminal_reason: "completed", num_turns: 1 });
/** El stderr real de ese run de Codex, que terminó bien: un MCP ajeno pide autenticación. */
const CODEX_MCP_NOISE = 'ERROR rmcp::transport::worker: worker quit with fatal: Transport channel closed, when AuthRequired(AuthRequiredError { www_authenticate_header: "Bearer error=\\"invalid_token\\"" })';

test("la salida estructurada real de cada CLI da su sesión, su último mensaje y que terminó bien", () => {
  assert.deepEqual(parseStructured("codex-jsonl", CODEX_REAL), { session_id: "01a1cb76-1bb2-7e31-a109-ba5101ee36f4", last_message: "OK", completed: true, error: null });
  assert.deepEqual(parseStructured("claude-json", CLAUDE_REAL), { session_id: "7cf8d432-1e70-42c2-b5e2-8554ed8cc42a", last_message: "OK", completed: true, error: null });
  assert.equal(parseStructured("codex-jsonl", "salida de texto"), null, "sin eventos, no hay salida estructurada");
  assert.equal(parseStructured("claude-json", "{roto"), null);
  assert.equal(parseStructured(null, CLAUDE_REAL), null, "una CLI sin salida estructurada no se interpreta");
  // El ruido de un MCP en un run sano no lo convierte en un fallo de sesión.
  assert.deepEqual(classifyEnding({ access: "read", result: { code: 0, stdout: CODEX_REAL, stderr: CODEX_MCP_NOISE },
    structured: parseStructured("codex-jsonl", CODEX_REAL), patterns: EXTERNAL_AGENTS.codex.endings.patterns }), { status: "COMPLETED" });
});

test("sin salida estructurada, cada fuente en su orden: plazo, arranque, código de salida y los patrones del proveedor; lo desconocido es FAILED", () => {
  const patterns = EXTERNAL_AGENTS.gemini.endings.patterns;
  const ending = (result, extra = {}) => classifyEnding({ access: "read", patterns, result: { code: 1, stdout: "", stderr: "", ...result }, ...extra });
  assert.equal(ending({ timedOut: true, stderr: "quota" }).status, "TIMED_OUT");
  assert.equal(ending({ code: null, error: "spawn gemini ENOENT" }).status, "UNAVAILABLE");
  assert.equal(ending({ stderr: "Error: RESOURCE_EXHAUSTED: quota exceeded" }).status, "EXHAUSTED");
  assert.equal(ending({ stderr: "UNAUTHENTICATED: login required" }).status, "AUTH");
  assert.equal(ending({ stderr: "503 UNAVAILABLE" }).status, "UNAVAILABLE");
  assert.equal(ending({ stderr: "TypeError: cannot read properties of undefined" }).status, "FAILED");
  assert.equal(ending({ code: 0 }).status, "COMPLETED");
  assert.equal(classifyEnding({ access: "write", result: { code: 0, stdout: "", stderr: "" }, produced: [] }).status, "EMPTY");
  // Las formas con que Claude dice hoy que agotó el cupo, con su hora de reinicio (AU3, 1.3.0).
  const claude = (stderr) => classifyEnding({ access: "read", patterns: EXTERNAL_AGENTS.claude.endings.patterns, result: { code: 1, stdout: "", stderr },
    now: Date.parse("2026-11-25T09:32:00.000Z") });
  assert.deepEqual(claude("You've hit your 5-hour limit · resets 11:40am (UTC)"), { status: "EXHAUSTED", resets_at: "2026-11-25T11:40:00.000Z" });
  for (const said of ["You've hit your weekly limit · resets 3pm (UTC)", "You've hit your limit", "You've hit your usage limit", "Claude AI usage limit reached|1764063600"]) {
    assert.equal(claude(said).status, "EXHAUSTED", said);
  }
  // Y las dos con que dice que la sesión caducó, sin estado HTTP (2.1.357).
  for (const said of ["Failed to authenticate: OAuth session expired and could not be refreshed", "Login expired · Please run /login"]) assert.equal(claude(said).status, "AUTH", said);
  // Un error estructurado manda sobre el texto: con su estado HTTP no se miran patrones.
  assert.equal(ending({}, { structured: { error: { message: "rate limit", status: 401 } } }).status, "AUTH");
  // Y, si hay mensaje estructurado, los patrones se aplican a él, no al stderr.
  assert.equal(ending({ stderr: "quota" }, { structured: { error: { message: "otra cosa", status: null } } }).status, "FAILED");
  for (const value of ["TIMED_OUT", "UNAVAILABLE", "EXHAUSTED", "AUTH", "FAILED", "COMPLETED", "EMPTY", "INTERRUPTED"]) assert.ok(RUN_ENDINGS.includes(value), value);
});

test("cuándo vuelve el cupo sólo se saca de una forma que no es ambigua", () => {
  const now = Date.parse("2026-11-11T10:00:00.000Z");
  assert.equal(resetsAt("Claude AI usage limit reached|1762858800", now), "2025-11-11T11:00:00.000Z");
  assert.equal(resetsAt("You've hit your usage limit. Try again in 2 hours 30 minutes.", now), "2026-11-11T12:30:00.000Z");
  assert.equal(resetsAt("try again in 3 days", now), "2026-11-14T10:00:00.000Z");
  // Una hora de reloj con su zona (AU3, 1.3.0): la próxima vez que llega esa hora en esa zona.
  assert.equal(resetsAt("You've hit your 5-hour limit · resets 11:40am (UTC)", Date.parse("2026-11-25T09:32:00.000Z")), "2026-11-25T11:40:00.000Z", "el mensaje real de Claude");
  assert.equal(resetsAt("You've hit your limit · resets 3pm (Europe/Madrid)", now), "2026-11-11T14:00:00.000Z", "Madrid en invierno es UTC+1");
  assert.equal(resetsAt("resets 3pm (Europe/Madrid)", Date.parse("2026-07-01T10:00:00.000Z")), "2026-07-01T13:00:00.000Z", "en verano, UTC+2");
  assert.equal(resetsAt("resets 8am (UTC)", now), "2026-11-12T08:00:00.000Z", "una hora ya pasada hoy es la de mañana: cruza la medianoche");
  assert.equal(resetsAt("resets 12am (GMT)", now), "2026-11-12T00:00:00.000Z");
  assert.equal(resetsAt("resets 9:30pm (America/New_York)", now), "2026-11-12T02:30:00.000Z", "su día en la zona, no en UTC");
  for (const ambiguous of ["You've hit your limit · resets 3pm", "resets at 3pm", "resets 3pm (PST)", "resets 3pm (Mars/Olympus)", "resets 13pm (UTC)", "resets 25:00 (UTC)"]) {
    assert.equal(resetsAt(ambiguous, now), null, `${ambiguous}: sin una zona que se lea sin adivinar, la pausa por defecto`);
  }
  assert.equal(resetsAt("", now), null);
});

const TASK = "Genera una imagen de portada para la pantalla de inicio";

/** Sin el estado de los proveedores: sus pausas se prueban en external-providers.test.mjs. */
const unpause = (root) => rm(providersDirectory(root), { recursive: true, force: true });

/** Un proyecto con una initiative y el permiso de Codex y de Claude concedido, y las sesiones de orchestrator de cada uno. */
async function consented(t) {
  const directory = await mkdtemp(join(tmpdir(), "nilo endings "));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const created = join(directory, "proyecto");
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Endings" }));
  const root = await resolveProject(created);
  await addAuthorizedWorkItem({ project: root, id: "UNIT-UI", goal: "Pantalla de inicio con su imagen", risk: "medium",
    readSet: ["docs/**"], writeSet: ["docs/**"], acceptance: ["ok"], tests: ["node --version"] });
  for (const provider of ["codex", "claude"]) await startAgentSession({ project: root, provider, sessionId: `S-${provider}` });
  // El permiso por initiative lo cubre la decisión permanente del propietario (E3, 22.5.0): no hay pregunta que contestar.
  return { root, ...(await fakeClis(directory, ["codex", "claude"])) };
}

test("cada final de cada CLI queda con su clase, su mensaje, la sesión del proveedor y, si lo dice, cuándo vuelve el cupo", async (t) => {
  const data = await consented(t);
  // El proveedor y la sesión desde la que se le encarga (la de otro proveedor).
  const cases = { codex: "S-claude", claude: "S-codex" };
  const expected = { exhausted: "EXHAUSTED", auth: "AUTH", unavailable: "UNAVAILABLE", unknown: "FAILED" };
  for (const [provider, sessionId] of Object.entries(cases)) {
    for (const [failure, status] of Object.entries(expected)) {
      // Esta prueba es de la clase de cada final: la pausa que deja un agotado o una sesión cerrada es de K3.
      await unpause(data.root);
      const result = await runExternalAgent({ project: data.root, sessionId, initiative: "fixture", provider, task: TASK,
        env: { ...data.env, FAKE_CLI_ERROR: failure, FAKE_CLI_RESET_EPOCH: "1893456000" } });
      assert.equal(result.status, status, `${provider} ${failure}`);
      const record = await readExternalRun(data.root, result.run_id);
      assert.equal(record.status, status);
      assert.ok(record.ending_message, `${provider} ${failure}: el mensaje del proveedor queda`);
      assert.match(result.why, status === "EXHAUSTED" ? /agotó el cupo/ : status === "AUTH" ? /sesión .* no está iniciada/ : status === "UNAVAILABLE" ? /no respondió/ : /código 1/);
      assert.ok(record.provider_session, `${provider} ${failure}: la sesión del proveedor se guarda para reanudar`);
      if (status === "EXHAUSTED") {
        assert.equal(record.resets_at, provider === "claude" ? "2030-01-01T00:00:00.000Z" : record.resets_at);
        if (provider === "codex") assert.ok(Date.parse(record.resets_at) > Date.now() + 2 * 3_600_000, "en 2 h 30 min");
      }
    }
  }
  await unpause(data.root);
  // Bien, con el ruido real de un MCP en stderr: COMPLETED, con el último mensaje de la salida estructurada y la sesión.
  const codex = await runExternalAgent({ project: data.root, sessionId: "S-claude", initiative: "fixture", provider: "codex", task: TASK,
    env: { ...data.env, FAKE_CLI_STDERR: CODEX_MCP_NOISE } });
  assert.equal(codex.status, "COMPLETED");
  assert.equal(codex.provider_session, "0199aaaa-1111-7222-8333-444455556666");
  const claude = await runExternalAgent({ project: data.root, sessionId: "S-codex", initiative: "fixture", provider: "claude", task: TASK, env: data.env });
  assert.equal(claude.status, "COMPLETED");
  assert.equal(claude.last_message, "salida de claude", "del campo result, no del JSON entero");
  const seen = JSON.parse(await readFile(data.log("claude"), "utf8"));
  assert.equal(claude.provider_session, seen.args[seen.args.indexOf("--session-id") + 1], "la sesión que fijó Nilo es la que se guarda");
  assert.equal(await readFile(join(data.root, ".Nilo", "runtime", "external", claude.run_id, "last-message.md"), "utf8"), "salida de claude");
});

test("lo que deja un run que no terminó bien se lista como partial", async (t) => {
  const data = await consented(t);
  const cut = await runExternalAgent({ project: data.root, sessionId: "S-claude", initiative: "fixture", provider: "codex", task: TASK, write: true,
    env: { ...data.env, FAKE_CLI_WRITE: "borrador.png", FAKE_CLI_ERROR: "exhausted" } });
  assert.equal(cut.status, "EXHAUSTED");
  assert.equal(cut.partial, true);
  assert.deepEqual(cut.produced, [`.Nilo/runtime/external/${cut.run_id}/out/borrador.png`]);
  assert.equal((await readExternalRun(data.root, cut.run_id)).partial, true);
  await unpause(data.root);
  const done = await runExternalAgent({ project: data.root, sessionId: "S-claude", initiative: "fixture", provider: "codex", task: TASK, write: true,
    env: { ...data.env, FAKE_CLI_WRITE: "portada.png" } });
  assert.equal(done.status, "COMPLETED");
  assert.equal(Object.hasOwn(done, "partial"), false);
});
