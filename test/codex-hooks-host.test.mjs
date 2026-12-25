import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { HOST_EVENTS, agentIntegrationStatus, hooksFor } from "#agents/hooks";

/**
 * Los hooks de Codex ejecutados como los ejecuta el host (C4, 21.0.0).
 *
 * Las pruebas anteriores llamaban al handler con `node` y JSON simulado: no
 * pasaban por el comando que Codex lanza ni comprobaban que la salida fuera una
 * que Codex acepta. Aquí cada entrada de `.codex/hooks.json` corre por el shell
 * real de la plataforma (PowerShell con `commandWindows` en Windows, `sh` con
 * `command` en POSIX), con la entrada que Codex manda en cada evento, y su
 * salida se valida contra lo que Codex CLI 0.159.0 rechaza. Sigue siendo una
 * simulación del host: no prueba que Codex cargue los hooks, que exige su
 * confianza. Un shell que no existe en la máquina omite la prueba con el motivo,
 * no la da por pasada.
 */

async function fixture(name) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-codex-host-"));
  const created = join(parent, name);
  await mkdir(created);
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Codex host", scm: "none" }));
  return { root: await resolveProject(created), cleanup: () => rm(parent, { recursive: true, force: true }) };
}

/** El shell con el que Codex lanza un hook en esta plataforma, o `null` si la máquina no lo tiene. */
function hostShell() {
  if (process.platform === "win32") {
    const probe = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", "exit 0"], { encoding: "utf8" });
    return probe.status === 0 ? { field: "commandWindows", run: (command, input) => spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", command], { input, encoding: "utf8" }) } : null;
  }
  return existsSync("/bin/sh") ? { field: "command", run: (command, input) => spawnSync("/bin/sh", ["-c", command], { input, encoding: "utf8" }) } : null;
}

/**
 * Lo que Codex CLI 0.159.0 acepta como salida de cada evento: vacío, o un objeto
 * JSON con estas claves. Texto que no es JSON invalida SessionStart, Stop y
 * UserPromptSubmit; `hookSpecificOutput` nombra su evento.
 */
const COMMON = ["continue", "stopReason", "systemMessage", "suppressOutput"];
const CODEX_OUTPUT = {
  SessionStart: { keys: [...COMMON, "hookSpecificOutput"], specific: ["hookEventName", "additionalContext"] },
  UserPromptSubmit: { keys: [...COMMON, "decision", "reason", "hookSpecificOutput"], specific: ["hookEventName", "additionalContext"] },
  Stop: { keys: [...COMMON, "decision", "reason"], specific: [] },
};

function assertCodexOutput(event, stdout, label) {
  if (stdout === "") return null;
  let output;
  assert.doesNotThrow(() => { output = JSON.parse(stdout); }, `${label}: Codex invalida una salida que no es JSON: ${stdout.slice(0, 120)}`);
  assert.equal(typeof output, "object", label);
  const contract = CODEX_OUTPUT[event];
  for (const key of Object.keys(output)) assert.ok(contract.keys.includes(key), `${label}: Codex no acepta ${key} en ${event}`);
  if (output.hookSpecificOutput) {
    assert.equal(output.hookSpecificOutput.hookEventName, event, label);
    for (const key of Object.keys(output.hookSpecificOutput)) assert.ok(contract.specific.includes(key), `${label}: Codex no acepta hookSpecificOutput.${key}`);
  }
  if (output.decision !== undefined) {
    assert.equal(output.decision, "block", `${label}: la única decisión de ${event} es block`);
    assert.ok(typeof output.reason === "string" && output.reason.length, `${label}: un block sin motivo`);
  }
  return output;
}

const sessionsOf = async (root) => {
  const directory = join(root, ".Nilo", "runtime", "agents", "sessions");
  return existsSync(directory) ? (await readdir(directory)).sort() : [];
};

test("cada hook que Nilo instala usa un evento que su host define", () => {
  for (const provider of Object.keys(HOST_EVENTS)) {
    for (const { event, handler } of hooksFor(provider)) {
      assert.ok(HOST_EVENTS[provider].events.includes(event), `${provider} no define ${event} (handler ${handler})`);
    }
  }
});

test("los hooks de Codex, por el shell real: arranque, reanudación, compactación, turno y cierre con salida que Codex acepta", async (t) => {
  const shell = hostShell();
  if (!shell) { t.skip(`host no disponible: no hay shell de hooks de Codex para ${process.platform}`); return; }
  const data = await fixture("ciclo"); t.after(data.cleanup);
  const document = JSON.parse(await readFile(join(data.root, ".codex", "hooks.json"), "utf8"));
  const run = (event, input) => (document.hooks[event] ?? []).flatMap((entry) => entry.hooks).map((hook) => {
    const result = shell.run(hook[shell.field], JSON.stringify({ hook_event_name: event, cwd: data.root, model: "gpt-5", ...input }));
    assert.equal(result.status, 0, `${event}: un hook que falla no puede bloquear la sesión: ${result.stderr}`);
    return assertCodexOutput(event, result.stdout, `${event} ${input.source ?? ""}`.trim());
  });

  const transcript = join(data.root, "transcript.jsonl");
  await writeFile(transcript, "", "utf8");
  const base = { session_id: "codex-host-1", transcript_path: transcript };
  const [opened] = run("SessionStart", { ...base, source: "startup" });
  assert.match(opened.hookSpecificOutput.additionalContext, /--session-id codex-host-1/);
  const session = JSON.parse(await readFile(join(data.root, ".Nilo", "runtime", "agents", "sessions", "codex-host-1.json"), "utf8"));
  assert.equal(session.provider, "codex");
  // Reanudar, limpiar o compactar llegan como SessionStart con el mismo id: la sesión no se duplica.
  for (const source of ["resume", "clear", "compact"]) {
    const [again] = run("SessionStart", { ...base, source });
    assert.match(again.hookSpecificOutput.additionalContext, /--session-id codex-host-1/, source);
  }
  assert.deepEqual(await sessionsOf(data.root), ["codex-host-1.json"]);
  assert.equal(JSON.parse(await readFile(join(data.root, ".Nilo", "runtime", "agents", "sessions", "codex-host-1.json"), "utf8")).started_at, session.started_at);

  run("UserPromptSubmit", { ...base, turn_id: "t-1", prompt: "sigue" });
  run("Stop", { ...base, turn_id: "t-1", stop_hook_active: false, last_assistant_message: "hecho" });
  run("Stop", { ...base, turn_id: "t-1", stop_hook_active: true, last_assistant_message: "hecho" });
  // Un evento sin session_id no abre una sesión ficticia.
  run("SessionStart", { source: "startup" });
  assert.deepEqual(await sessionsOf(data.root), ["codex-host-1.json"]);
});

test("un hook de Codex cuyo CLI desapareció sale limpio, sin sesión ficticia, y la integración queda desfasada", async (t) => {
  const shell = hostShell();
  if (!shell) { t.skip(`host no disponible: no hay shell de hooks de Codex para ${process.platform}`); return; }
  const data = await fixture("cli-perdido"); t.after(data.cleanup);
  const hookPath = join(data.root, ".Nilo", "hooks", "codex-session-hook.mjs");
  const recordPath = join(data.root, ".Nilo", "runtime", "agents", "integration.json");
  const record = JSON.parse(await readFile(recordPath, "utf8"));
  const missing = join(data.root, "no-existe", "nilo.mjs");
  await writeFile(hookPath, (await readFile(hookPath, "utf8")).replaceAll(record.cli, missing), "utf8");
  await writeFile(recordPath, JSON.stringify({ ...record, cli: missing }), "utf8");

  const document = JSON.parse(await readFile(join(data.root, ".codex", "hooks.json"), "utf8"));
  const hook = document.hooks.SessionStart[0].hooks[0];
  const result = shell.run(hook[shell.field], JSON.stringify({ hook_event_name: "SessionStart", session_id: "codex-roto", source: "startup", cwd: data.root }));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "", "sin CLI no hay identificador que anunciar: no se finge éxito");
  assert.deepEqual(await sessionsOf(data.root), []);
  const status = await agentIntegrationStatus(data.root);
  assert.equal(status.status, "stale");
  assert.match(status.detail, /CLI que ya no está/);
});
