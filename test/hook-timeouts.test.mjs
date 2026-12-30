import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { HANDLERS, HOST_EVENTS, agentIntegrationStatus, hooksFor, installedCodexHooks, syncAgentIntegration } from "#agents/hooks";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { liveLeases, takeLease } from "#agents/relay-state";

const SESSION = "11111111-aaaa-bbbb-cccc-000000000001";
/** Lo que Codex deja a un SessionEnd, en `codex-rs/hooks/src/events/session_end.rs` (SESSION_END_MAX_TIMEOUT_SEC, rust-v0.180.0). */
const CODEX_SESSION_END_SECONDS = 3;

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "nilo-plazos-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await applyInstallPlan(await buildInstallPlan({ project: root, scm: "none" }));
  await syncAgentIntegration({ project: root, apply: true });
  return { root, codexHooks: join(root, ".codex", "hooks.json"), claudeSettings: join(root, ".claude", "settings.local.json") };
}

const json = async (path) => JSON.parse(await readFile(path, "utf8"));
/** Los plazos instalados: `Evento fichero` → segundos. */
const timeouts = (document) => Object.fromEntries(Object.entries(document.hooks).flatMap(([event, entries]) => entries.flatMap(({ hooks }) =>
  hooks.map((hook) => [`${event} ${/[\\/]hooks[\\/]([\w-]+\.mjs)/.exec([hook.command, ...(hook.args ?? [])].join(" "))[1]}`, hook.timeout]))));

/** El menor tiempo de tres cierres: la carga de la máquina que corre la suite no es lo que se mide. */
async function bestOf(run) {
  const elapsed = [];
  for (let i = 0; i < 3 && !(elapsed.at(-1) < CODEX_SESSION_END_SECONDS * 1000); i += 1) elapsed.push(await run());
  return Math.min(...elapsed);
}

/** El hook tal como lo corre Codex: un proceso con la entrada por stdin. */
function endSession(root) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(root, ".Nilo", "hooks", HANDLERS.codexAutonomy.file)], { cwd: root, windowsHide: true, stdio: ["pipe", "ignore", "ignore"] });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, elapsed: Date.now() - started }));
    child.stdin.end(JSON.stringify({ hook_event_name: "SessionEnd", session_id: SESSION, cwd: root }));
  });
}

test("CX1: ningún hook instalado pide más de lo que su host deja a ese evento; el resto conserva su plazo", async (t) => {
  const data = await fixture(t);
  assert.equal(HOST_EVENTS.codex.max_timeout.seconds.SessionEnd, CODEX_SESSION_END_SECONDS);
  const codex = timeouts(await json(data.codexHooks));
  const claude = timeouts(await json(data.claudeSettings));
  for (const [provider, installed] of [["codex", codex], ["claude", claude]]) {
    assert.equal(Object.keys(installed).length, hooksFor(provider).length);
    for (const [name, seconds] of Object.entries(installed)) {
      const limit = HOST_EVENTS[provider].max_timeout?.seconds[name.split(" ")[0]] ?? Infinity;
      assert.ok(seconds <= limit, `${provider} ${name}: ${seconds} s sobre un máximo de ${limit}`);
    }
  }
  // Exactamente el máximo: Codex calcula con el plazo recortado la huella que se aprueba en /hooks, y otro valor obligaría a aprobar de nuevo.
  assert.deepEqual(codex, { "SessionStart codex-session-hook.mjs": 30, "PreToolUse codex-tool-gate.mjs": 30, "PostToolUse claude-claim-hook.mjs": 30, "PostToolUse codex-after-hook.mjs": 10,
    "PermissionRequest codex-permission-hook.mjs": 10, "SubagentStart codex-subagent-hook.mjs": 30, "SubagentStop codex-subagent-hook.mjs": 30, "SessionStart claude-context-hook.mjs": 23, "UserPromptSubmit claude-context-hook.mjs": 23,
    "UserPromptSubmit codex-autonomy-hook.mjs": 15, "Stop codex-autonomy-hook.mjs": 15, "Stop codex-usage-hook.mjs": 30,
    "SessionEnd codex-autonomy-hook.mjs": CODEX_SESSION_END_SECONDS });
  for (const event of ["UserPromptSubmit", "Stop", "SessionEnd"]) assert.equal(claude[`${event} claude-autonomy-hook.mjs`], 15, `Claude Code ${event}`);
});

test("CX1: una instalación con el plazo anterior sale desfasada y la integración la corrige sin tocar lo ajeno", async (t) => {
  const data = await fixture(t);
  assert.deepEqual(await agentIntegrationStatus(data.root), { status: "current" }, "el estado espera el mismo plazo que escribe el generador");
  assert.equal((await installedCodexHooks(data.root)).status, "present");
  const document = await json(data.codexHooks);
  document.hooks.SessionEnd[0].hooks[0].timeout = 15;
  const own = { hooks: [{ type: "command", command: "mi-hook", timeout: 2 }] };
  document.hooks.SessionEnd.unshift(own);
  await writeFile(data.codexHooks, JSON.stringify(document), "utf8");
  const status = await agentIntegrationStatus(data.root);
  assert.deepEqual([status.status, status.command], ["stale", "nilo agents:integration --apply"]);
  assert.match(status.detail, /SessionEnd de Codex/);
  await syncAgentIntegration({ project: data.root, apply: true });
  const [kept, nilo, ...rest] = (await json(data.codexHooks)).hooks.SessionEnd;
  assert.deepEqual(kept, own);
  assert.equal(nilo.hooks[0].timeout, CODEX_SESSION_END_SECONDS);
  assert.deepEqual(rest, []);
  assert.deepEqual(await agentIntegrationStatus(data.root), { status: "current" });
});

test("CX1: el cierre instalado suelta la sesión dentro del plazo de Codex, y con el lock ocupado también termina y lo anota", async (t) => {
  const data = await fixture(t);
  const free = await bestOf(async () => {
    await takeLease(data.root, SESSION, { initiative: "una" });
    const { code, elapsed } = await endSession(data.root);
    assert.equal(code, 0);
    assert.deepEqual(await liveLeases(data.root), {});
    return elapsed;
  });
  assert.ok(free < CODEX_SESSION_END_SECONDS * 1000, `el cierre tardó ${free} ms`);

  await takeLease(data.root, SESSION, { initiative: "una" });
  const lock = join(data.root, ".Nilo", "runtime", "locks", "lease.lock");
  await mkdir(lock, { recursive: true });
  const busy = await bestOf(async () => {
    await writeFile(join(lock, "owner.json"), JSON.stringify({ owner: "otro", pid: 1, acquired_at: new Date().toISOString() }), "utf8");
    const { code, elapsed } = await endSession(data.root);
    assert.equal(code, 0);
    return elapsed;
  });
  assert.ok(busy < CODEX_SESSION_END_SECONDS * 1000, `con el lock ocupado tardó ${busy} ms: Codex lo mataría sin dejar constancia`);
  assert.match(await readFile(join(data.root, ".Nilo", "runtime", "hooks", "errors.log"), "utf8"), /SessionEnd .*Timeout adquiriendo lock lease/);
});
