import test from "node:test";
import assert from "node:assert/strict";
import { copyFile, mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { applyUpgrade } from "#install/migrations";
import { resolveProject } from "#core/paths";
import { VERSION } from "#core/version";
import { agentIntegrationStatus } from "#agents/hooks";
import { nextAction } from "#work/next";
import { handlerOf } from "./support/hook-entry.mjs";

/**
 * Integración por defecto (I2, 6.0.0).
 *
 * La integración era opt-in: `init` y `upgrade` nunca la creaban, y un proyecto
 * sin ella no se reanclaba, no medía el contexto ni se relevaba. Ahora `init`
 * la instala, `upgrade` la activa donde falta o está desfasada, y `next` avisa.
 */

async function fixture(name) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-integracion-"));
  const created = join(parent, name);
  await mkdir(created);
  const installed = await applyInstallPlan(await buildInstallPlan({ project: created, name: "Integracion" }));
  return { root: await resolveProject(created), installed, cleanup: () => rm(parent, { recursive: true, force: true }) };
}

const record = (root) => join(root, ".Nilo", "runtime", "agents", "integration.json");
const blocker = async (root) => (await nextAction({ project: root })).blockers.find((entry) => entry.code === "AGENT-INTEGRATION-STALE") ?? null;

test("la integración no configura una segunda carga automática del índice de Nilo", async (t) => {
  const data = await fixture("sin-memoria-duplicada"); t.after(data.cleanup);
  const settings = JSON.parse(await readFile(join(data.root, ".claude", "settings.local.json"), "utf8"));
  assert.notEqual(settings.autoMemoryDirectory, join(data.root, ".Nilo", "memory"));
});

test("comprobar con otro ejecutable de Node no invalida los hooks instalados", async (t) => {
  const data = await fixture("otro-node"); t.after(data.cleanup);
  const alternate = join(data.root, process.platform === "win32" ? "node-alterno.exe" : "node-alterno");
  await copyFile(process.execPath, alternate);
  const moduleUrl = new URL("../src/agents/hooks.mjs", import.meta.url).href;
  const script = `import { agentIntegrationStatus } from ${JSON.stringify(moduleUrl)}; console.log(JSON.stringify(await agentIntegrationStatus(process.argv[1])));`;
  const result = spawnSync(alternate, ["--input-type=module", "-e", script, data.root], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).status, "current");
  const metadata = JSON.parse(await readFile(record(data.root), "utf8"));
  for (const runtime of [null, join(data.root, "node-que-no-existe")]) {
    await writeFile(record(data.root), JSON.stringify({ ...metadata, runtime }));
    const status = await agentIntegrationStatus(data.root);
    assert.equal(status.status, "stale");
    assert.match(status.detail, /Node con el que se instalaron/);
  }
});

test("un hook de protección con tipo o plazo alterados no se considera vigente", async (t) => {
  const data = await fixture("hook-alterado"); t.after(data.cleanup);
  const path = join(data.root, ".codex", "hooks.json");
  const original = JSON.parse(await readFile(path, "utf8"));
  for (const [key, value] of [["type", "otro"], ["timeout", 1]]) {
    const changed = structuredClone(original);
    changed.hooks.PreToolUse[0].hooks[0][key] = value;
    await writeFile(path, JSON.stringify(changed));
    assert.equal((await agentIntegrationStatus(data.root)).status, "stale", key);
  }
});

test("una ruta de memoria duplicada puesta por el propietario se conserva y se explica", async (t) => {
  const data = await fixture("memoria-propia-duplicada"); t.after(data.cleanup);
  const { syncAgentIntegration } = await import("#agents/hooks");
  const path = join(data.root, ".claude", "settings.local.json");
  const own = `${join(data.root, ".Nilo", "memory")}/../memory`;
  const settings = JSON.parse(await readFile(path, "utf8"));
  await writeFile(path, JSON.stringify({ ...settings, autoMemoryDirectory: own }));
  await syncAgentIntegration({ project: data.root, apply: true });
  assert.equal(JSON.parse(await readFile(path, "utf8")).autoMemoryDirectory, own);
  const status = await agentIntegrationStatus(data.root);
  assert.equal(status.status, "stale");
  assert.match(status.detail, /configuración propia/);
  assert.equal(status.command, undefined, "sync no puede corregir una ruta que es del propietario");
});

test("los hooks Codex preservan rutas especiales en PowerShell y shell POSIX y detectan integración antigua", async (t) => {
  const data = await fixture("proyecto $nilo 'comillas' y espacios"); t.after(data.cleanup);
  const path = join(data.root, ".codex", "hooks.json");
  const hooks = JSON.parse(await readFile(path, "utf8"));
  for (const event of ["SessionStart", "UserPromptSubmit", "Stop"]) {
    const handler = hooks.hooks[event][0].hooks[0];
    assert.match(handler.commandWindows, /^& '/, `${event} necesita un comando PowerShell`);
  }
  if (process.platform === "win32") {
    const handler = hooks.hooks.SessionStart[0].hooks[0];
    const result = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", handler.commandWindows], {
      input: JSON.stringify({ hook_event_name: "SessionStart", session_id: "TEST-WINDOWS" }), encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(JSON.parse(result.stdout).hookSpecificOutput.additionalContext, /TEST-WINDOWS/);
  }
  const shell = process.platform === "win32" ? "C:\\Program Files\\Git\\bin\\bash.exe" : "/bin/sh";
  if (existsSync(shell)) {
    const handler = hooks.hooks.SessionStart[0].hooks[0];
    const result = spawnSync(shell, ["-c", handler.command], {
      input: JSON.stringify({ hook_event_name: "SessionStart", session_id: "TEST-POSIX" }), encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(JSON.parse(result.stdout).hookSpecificOutput.additionalContext, /TEST-POSIX/);
  }
  delete hooks.hooks.SessionStart[0].hooks[0].commandWindows;
  await writeFile(path, JSON.stringify(hooks));
  assert.equal((await agentIntegrationStatus(data.root)).status, "stale");
});

test("un proyecto nuevo sale de init con la integración instalada y al día", async (t) => {
  const data = await fixture("nuevo"); t.after(data.cleanup);
  assert.equal(data.installed.agentIntegration.status, "configured");
  assert.equal(data.installed.agentIntegration.settings, ".claude/settings.local.json");
  const local = JSON.parse(await readFile(join(data.root, ".claude", "settings.local.json"), "utf8"));
  assert.ok(local.hooks.Stop?.length, "la autonomía queda registrada");
  assert.match(local.statusLine.command, /claude-statusline\.mjs/);
  assert.equal(local.enabledMcpjsonServers, undefined, "sin servidor MCP desde 17.0.0");
  assert.equal(JSON.parse(await readFile(record(data.root), "utf8")).version, VERSION);
  assert.deepEqual(await agentIntegrationStatus(data.root), { status: "current" });
  assert.equal(await blocker(data.root), null);
});

test("un proyecto sin integración la recibe con upgrade --apply, y next avisa mientras falte", async (t) => {
  const data = await fixture("anterior"); t.after(data.cleanup);
  // Como lo deja 5.23.0: sin configuración local ni registro.
  await rm(join(data.root, ".claude"), { recursive: true, force: true });
  await rm(record(data.root), { force: true });
  const missing = await blocker(data.root);
  assert.match(missing.detail, /no está instalada/);
  assert.equal(missing.command, "nilo agents:integration --apply");
  assert.equal(missing.owner_decision, undefined, "la instala el agente: no es una decisión del propietario (F2, 8.0.0)");

  const preview = await applyUpgrade({ project: data.root });
  assert.deepEqual([preview.agent_integration.status, preview.agent_integration.action], ["missing", "sync"]);
  const upgraded = await applyUpgrade({ project: data.root, apply: true });
  assert.equal(upgraded.agent_integration.status, "configured");
  assert.equal(await blocker(data.root), null);
  // Al día, el upgrade no tiene nada que hacer con ella.
  assert.equal((await applyUpgrade({ project: data.root })).agent_integration.action, "noop");
});

test("una integración de otra versión o con un CLI que ya no existe está desfasada", async (t) => {
  const data = await fixture("desfasada"); t.after(data.cleanup);
  const current = JSON.parse(await readFile(record(data.root), "utf8"));
  await writeFile(record(data.root), JSON.stringify({ ...current, version: "4.0.0" }), "utf8");
  assert.match((await blocker(data.root)).detail, /la escribió Nilo 4\.0\.0/);
  await writeFile(record(data.root), JSON.stringify({ ...current, cli: join(data.root, "no-existe", "nilo.mjs") }), "utf8");
  assert.match((await blocker(data.root)).detail, /CLI que ya no está/);
  // Alguien quitó los hooks de la configuración local: falta.
  await writeFile(record(data.root), JSON.stringify(current), "utf8");
  await writeFile(join(data.root, ".claude", "settings.local.json"), JSON.stringify({ theme: "dark" }), "utf8");
  assert.equal((await agentIntegrationStatus(data.root)).status, "missing");
  // Ilegible: desfasada, con el comando que la reescribe, sin romper next.
  await writeFile(join(data.root, ".claude", "settings.local.json"), "{ roto", "utf8");
  assert.equal((await blocker(data.root)).command, "nilo agents:integration --apply");
});

/**
 * La sesión principal es el orchestrator (M2, 14.0.0): la integración fija su
 * modelo y su esfuerzo, los del perfil del orchestrator, y `--remove` devuelve
 * los que el propietario tenía.
 */
test("la integración fija la sesión principal en el modelo y el esfuerzo del orchestrator, y --remove devuelve los del propietario", async (t) => {
  const data = await fixture("sesion"); t.after(data.cleanup);
  const { syncAgentIntegration, removeAgentIntegration, sessionModelSettings } = await import("#agents/hooks");
  const { providerRoleProfile } = await import("#agents/roles");
  const orchestrator = providerRoleProfile("claude", "orchestrator");
  assert.deepEqual(sessionModelSettings(), { model: orchestrator.model, effortLevel: orchestrator.thinking });
  assert.deepEqual(sessionModelSettings(), { model: "opus", effortLevel: "high" });
  const path = join(data.root, ".claude", "settings.local.json");
  const read = async () => JSON.parse(await readFile(path, "utf8"));
  const installed = await read();
  assert.deepEqual([installed.model, installed.effortLevel], ["opus", "high"], "init la deja fijada");

  // Sin modelo propio, --remove los quita.
  await removeAgentIntegration({ project: data.root, apply: true });
  assert.deepEqual([(await read()).model, (await read()).effortLevel], [undefined, undefined]);

  // Con uno propio, sync lo reemplaza, un segundo sync no pierde el guardado y --remove lo devuelve.
  await writeFile(path, JSON.stringify({ model: "sonnet", effortLevel: "low", theme: "dark" }), "utf8");
  const applied = await syncAgentIntegration({ project: data.root, apply: true });
  assert.deepEqual(applied.session, { model: "opus", effortLevel: "high", profile: "equilibrado", replaced: true }, "el perfil de donde sale (P2, 22.5.0)");
  await syncAgentIntegration({ project: data.root, apply: true });
  assert.deepEqual([(await read()).model, (await read()).effortLevel, (await read()).theme], ["opus", "high", "dark"]);
  await removeAgentIntegration({ project: data.root, apply: true });
  assert.deepEqual(await read(), { model: "sonnet", effortLevel: "low", theme: "dark" });
});

/**
 * Una sola memoria (M1, 17.0.0): la memoria automática de Claude Code vive en
 * `.Nilo/memory/` de la instalación, donde Codex la lee por AGENTS.md. Una del
 * propietario se guarda y `--remove` la devuelve; una ruta que ya no es la de
 * esta instalación deja la integración desfasada.
 */
test("la integración retira la carga anterior de Nilo y recupera la memoria del propietario", async (t) => {
  const data = await fixture("memoria"); t.after(data.cleanup);
  const { syncAgentIntegration, removeAgentIntegration, memorySettings } = await import("#agents/hooks");
  const directory = join(data.root, ".Nilo", "memory");
  assert.deepEqual(memorySettings(data.root), { autoMemoryDirectory: directory });
  const path = join(data.root, ".claude", "settings.local.json");
  const read = async () => JSON.parse(await readFile(path, "utf8"));
  assert.equal((await read()).autoMemoryDirectory, undefined, "init no duplica el índice");
  assert.equal(data.installed.agentIntegration.status, "configured");
  assert.ok((await stat(directory)).isDirectory(), "el directorio existe");
  assert.match(await readFile(join(data.root, "AGENTS.md"), "utf8"), /\.Nilo\/memory\/[\s\S]*MEMORY\.md/, "Codex llega al índice por AGENTS.md");
  assert.equal((await agentIntegrationStatus(data.root)).status, "current");

  // Una instalación anterior apuntaba al índice de Nilo y guardaba la ruta propia.
  const integration = JSON.parse(await readFile(record(data.root), "utf8"));
  integration.written.claude.autoMemoryDirectory = directory;
  await writeFile(record(data.root), JSON.stringify(integration), "utf8");
  const saved = join(data.root, ".Nilo", "runtime", "agents", "session-model-previous.json");
  await writeFile(saved, JSON.stringify({ claude: { autoMemoryDirectory: "~/notas" }, codex: {} }), "utf8");
  await writeFile(path, JSON.stringify({ ...(await read()), autoMemoryDirectory: directory }), "utf8");
  assert.equal((await agentIntegrationStatus(data.root)).status, "stale");
  await syncAgentIntegration({ project: data.root, apply: true });
  assert.equal((await read()).autoMemoryDirectory, "~/notas");
  await syncAgentIntegration({ project: data.root, apply: true });
  await removeAgentIntegration({ project: data.root, apply: true });
  assert.equal((await read()).autoMemoryDirectory, "~/notas");
});

/**
 * Perfiles nativos siempre (M3, 14.0.0): `init` y `upgrade` los instalan como
 * parte de la integración, con el modelo y el esfuerzo del rol; uno del
 * propietario se conserva, y `--remove` sólo quita los que generó Nilo.
 */
test("init instala los perfiles nativos de cada rol delegable, upgrade los repone y --remove sólo quita los de Nilo", async (t) => {
  const data = await fixture("perfiles"); t.after(data.cleanup);
  const { syncAgentIntegration, removeAgentIntegration } = await import("#agents/hooks");
  const { DELEGATE_ROLE_IDS, providerRoleProfile } = await import("#agents/roles");
  const agents = join(data.root, ".claude", "agents");
  const profile = (role) => join(agents, `nilo-${role}.md`);
  for (const role of DELEGATE_ROLE_IDS) {
    const content = await readFile(profile(role), "utf8");
    const { model, thinking } = providerRoleProfile("claude", role);
    assert.match(content, new RegExp(`^---\\nname: nilo-${role}\\n.*\\nmodel: ${model}\\neffort: ${thinking}\\n---\\n`), role);
    assert.ok(content.includes(await readFile(join(data.root, ".Nilo", "prompts", `${role}.md`), "utf8")), `${role} lleva su prompt`);
  }
  assert.equal((await readFile(profile("ui-ux"), "utf8")).includes("effort: high"), true);
  assert.equal((await readFile(profile("developer"), "utf8")).includes("model: sonnet"), true);

  // Uno que falta deja la integración desfasada, y upgrade lo repone.
  await rm(profile("debugger"));
  assert.match((await blocker(data.root)).detail, /perfiles nativos nilo-debugger/);
  await applyUpgrade({ project: data.root, apply: true });
  assert.equal(await blocker(data.root), null);
  assert.ok(await readFile(profile("debugger"), "utf8"));

  // El del propietario (sin la marca) se conserva y se informa.
  await writeFile(profile("auditor"), "---\nname: nilo-auditor\n---\nMío.\n", "utf8");
  const synced = await syncAgentIntegration({ project: data.root, apply: true });
  assert.deepEqual(synced.native_profiles.preserved, [".claude/agents/nilo-auditor.md"]);
  assert.equal(await readFile(profile("auditor"), "utf8"), "---\nname: nilo-auditor\n---\nMío.\n");

  const removed = await removeAgentIntegration({ project: data.root, apply: true });
  assert.deepEqual(removed.native_profiles_removed.sort(), DELEGATE_ROLE_IDS.filter((role) => role !== "auditor").map((role) => `nilo-${role}`).sort());
  assert.equal(await readFile(profile("auditor"), "utf8"), "---\nname: nilo-auditor\n---\nMío.\n");
});

/**
 * Codex (X2, 12.0.0): la misma integración escribe sus hooks (autonomía y apertura de
 * sesión) en `.codex/hooks.json` y sus dos claves en `.codex/config.toml`,
 * conservando lo ajeno, sin duplicar en un segundo sync y quitándolo con --remove.
 */
test("agents:integration instala los hooks y la configuración de Codex sin tocar lo ajeno, y dice que Codex pide confiar en ellos", async (t) => {
  const data = await fixture("codex"); t.after(data.cleanup);
  const { syncAgentIntegration, removeAgentIntegration } = await import("#agents/hooks");
  const hooksPath = join(data.root, ".codex", "hooks.json");
  const configPath = join(data.root, ".codex", "config.toml");
  const foreignHook = { matcher: "Bash", hooks: [{ type: "command", command: "echo propio", timeout: 5 }] };
  await writeFile(hooksPath, JSON.stringify({ hooks: { PreToolUse: [foreignHook] }, otro: true }), "utf8");
  const ownConfig = "model = \"gpt-5.6-sol\"\n\n[features]\nweb_search = true\n\n[mcp_servers.propio]\ncommand = \"propio\"\n";
  await writeFile(configPath, ownConfig, "utf8");

  const applied = await syncAgentIntegration({ project: data.root, apply: true });
  assert.match(applied.codex.trust, /proyecto de confianza.*\/hooks/);
  // Desde 22.8.0 (K2) Nilo escribe en PreToolUse de Codex su protección (gate y guarda): el hook ajeno se conserva y se cuenta.
  assert.equal(applied.codex.preserved_hooks.PreToolUse, 1);
  for (let pass = 0; pass < 2; pass += 1) {
    if (pass) await syncAgentIntegration({ project: data.root, apply: true });
    const hooks = JSON.parse(await readFile(hooksPath, "utf8"));
    assert.equal(hooks.otro, true, "lo ajeno del documento se conserva");
    assert.deepEqual(hooks.hooks.PreToolUse[0], foreignHook, "el hook del propietario se conserva");
    // Sin límite de contexto (C1, 15.0.0); con la protección del run de un rol (K2, 22.8.0), una sola vez.
    assert.equal(hooks.hooks.PreToolUse.length, 2, `el hook del propietario y el de protección de Nilo (pase ${pass + 1})`);
    assert.match(handlerOf(hooks.hooks.PreToolUse[1].hooks[0]), /codex-tool-gate\.mjs/);
    assert.equal(hooks.hooks.PreToolUse[1].matcher, "apply_patch|Bash");
    // La autonomía (C2, 15.0.0: sin relevo) en presencia y fin de turno, una sola vez.
    for (const event of ["UserPromptSubmit", "Stop"]) {
      const autonomy = hooks.hooks[event].filter((entry) => /codex-autonomy-hook\.mjs/.test(handlerOf(entry.hooks[0])));
      assert.equal(autonomy.length, 1, `la autonomía en ${event} una sola vez`);
    }
    // Y la apertura de la sesión (S1, 14.0.0), también una sola vez, sola en SessionStart.
    assert.equal(hooks.hooks.SessionStart.filter((entry) => /codex-session-hook\.mjs/.test(handlerOf(entry.hooks[0]))).length, 1);
    assert.equal(hooks.hooks.SessionStart.length, 1);
    const config = await readFile(configPath, "utf8");
    assert.equal((config.match(/^\[features\]$/gm) ?? []).length, 1, "un [features] propio recibe la clave dentro");
    assert.match(config, /\[features\]\nweb_search = true\ndefault_mode_request_user_input = true\n/);
    assert.match(config, /\[shell_environment_policy\.set\]\nNILO_PROVIDER = "codex"\n/);
    assert.match(config, /\[mcp_servers\.propio\]\ncommand = "propio"/);
    assert.equal((config.match(/NILO_PROVIDER/g) ?? []).length, 1);
  }
  const autonomyHookFile = await readFile(join(data.root, ".Nilo", "hooks", "codex-autonomy-hook.mjs"), "utf8");
  assert.match(autonomyHookFile, /"autonomy:hook", \.\.\.\[\]/);
  assert.match(await readFile(join(data.root, ".gitignore"), "utf8"), /^\/\.codex\/hooks\.json$/m, "lleva rutas de esta máquina");
  const local = JSON.parse(await readFile(join(data.root, ".claude", "settings.local.json"), "utf8"));
  assert.equal(local.env.NILO_PROVIDER, "claude");
  assert.equal((await agentIntegrationStatus(data.root)).status, "current");

  // Sin lo de Codex, la integración falta.
  await writeFile(configPath, ownConfig, "utf8");
  assert.equal((await agentIntegrationStatus(data.root)).status, "missing");
  await syncAgentIntegration({ project: data.root, apply: true });

  await removeAgentIntegration({ project: data.root, apply: true });
  assert.deepEqual(JSON.parse(await readFile(hooksPath, "utf8")), { hooks: { PreToolUse: [foreignHook] }, otro: true });
  assert.equal(await readFile(configPath, "utf8"), ownConfig, "--remove deja la configuración del propietario como estaba");
});

/**
 * Sin `session:start` ni HARNESS-READY (S1, 14.0.0): el hook de SessionStart de
 * cada proveedor abre la sesión del orchestrator con el `session_id` y el
 * proveedor que ya conoce, y le dice su `--session-id`. Reanudar no la duplica.
 */
test("el hook de SessionStart de cada proveedor abre la sesión del orchestrator y le dice su --session-id", async (t) => {
  const data = await fixture("sesion-hook"); t.after(data.cleanup);
  const { execFileSync } = await import("node:child_process");
  const local = JSON.parse(await readFile(join(data.root, ".claude", "settings.local.json"), "utf8"));
  const codex = JSON.parse(await readFile(join(data.root, ".codex", "hooks.json"), "utf8"));
  const command = (entries, file) => entries.flatMap((entry) => entry.hooks).map(handlerOf).find((value) => value.includes(file));
  const claudeHook = command(local.hooks.SessionStart, "claude-session-hook.mjs");
  const codexHook = command(codex.hooks.SessionStart, "codex-session-hook.mjs");
  assert.ok(claudeHook && codexHook, "los dos proveedores la abren al arrancar");
  const run = (file, sessionId) => JSON.parse(execFileSync(process.execPath, [join(data.root, ".Nilo", "hooks", file)],
    { encoding: "utf8", input: JSON.stringify({ hook_event_name: "SessionStart", session_id: sessionId, source: "startup" }) }));
  const session = (id) => readFile(join(data.root, ".Nilo", "runtime", "agents", "sessions", `${id}.json`), "utf8").then(JSON.parse);

  const response = run("claude-session-hook.mjs", "S-CLAUDE");
  assert.match(response.hookSpecificOutput.additionalContext, /--session-id S-CLAUDE/);
  const opened = await session("S-CLAUDE");
  assert.deepEqual([opened.provider, opened.default_role, opened.supports_subagents, opened.work_item_id], ["claude", "orchestrator", false, null]);
  assert.equal(opened.subagent_capability.state, "unknown", "abrir la sesión no prueba que el host permita delegar (C2, 21.0.0)");
  assert.equal(opened.acknowledgement, undefined, "no hay HARNESS-READY que recitar");
  // Reanudar, /clear o compactar disparan SessionStart con el mismo id: no se duplica ni falla.
  assert.match(run("claude-session-hook.mjs", "S-CLAUDE").hookSpecificOutput.additionalContext, /--session-id S-CLAUDE/);
  assert.equal((await session("S-CLAUDE")).started_at, opened.started_at);
  run("codex-session-hook.mjs", "S-CODEX");
  assert.equal((await session("S-CODEX")).provider, "codex");
});

// Una instalación sin prompts (a medias, o sólo con la integración) no rompe el
// sync: los hooks no dependen de ellos, y los perfiles que no tienen de dónde
// salir se dicen en `missing_prompts` en vez de escribirse.
test("la integración se instala aunque falten prompts y dice qué perfiles no pudo generar", async (t) => {
  const data = await fixture("sin-prompts"); t.after(data.cleanup);
  const { syncAgentIntegration } = await import("#agents/hooks");
  await rm(join(data.root, ".Nilo", "prompts", "debugger.md"));
  await rm(join(data.root, ".claude", "agents", "nilo-debugger.md"));
  const synced = await syncAgentIntegration({ project: data.root, apply: true });
  assert.equal(synced.status, "configured");
  assert.deepEqual(synced.native_profiles.missing_prompts, [".Nilo/prompts/debugger.md"]);
  await rm(join(data.root, ".Nilo", "prompts"), { recursive: true });
  assert.equal((await syncAgentIntegration({ project: data.root, apply: true })).status, "configured");
});

// I3 (21.1.0, #95): los hooks instalados se comparan con lo que genera el mismo
// renderizador de agents:hooks:sync. Hasta 21.0.0 un gate alterado (que saliera sin
// decidir) dejaba la integración «current» y nadie lo decía.
test("I3: un hook alterado o ausente se señala en next y en doctor con agents:hooks:sync, que lo restaura", async (t) => {
  const data = await fixture("hooks-deriva"); t.after(data.cleanup);
  const { doctor } = await import("#validation/doctor");
  const integrationCheck = async () => (await doctor(data.root)).checks.find((check) => check.id === "agent-integration");
  assert.equal((await integrationCheck()).status, "PASS", "una instalación recién hecha sale limpia");
  const hooks = join(data.root, ".Nilo", "hooks");
  const original = await readFile(join(hooks, "claude-write-gate.mjs"), "utf8");
  for (const alter of [
    async () => writeFile(join(hooks, "claude-write-gate.mjs"), "process.exit(0);\n"),
    async () => writeFile(join(hooks, "claude-write-gate.mjs"), `${original}\n// una línea más\n`),
    async () => rm(join(hooks, "claude-statusline.mjs")),
    async () => writeFile(join(hooks, "codex-session-hook.mjs"), "process.exit(0);\n"),
  ]) {
    await alter();
    const status = await agentIntegrationStatus(data.root);
    assert.equal(status.status, "stale");
    assert.equal(status.code, "AGENT-HOOKS-DRIFT");
    assert.match(status.detail, /\.Nilo\/hooks\/(claude-write-gate|claude-statusline|codex-session-hook)\.mjs no es lo que genera Nilo/);
    assert.doesNotMatch(status.detail, /ataque|malicios/i, "puede venir de otra versión: el mensaje no acusa");
    assert.equal(status.command, "nilo agents:hooks:sync --apply");
    const next = (await nextAction({ project: data.root })).blockers.find((entry) => entry.code === "AGENT-HOOKS-DRIFT");
    assert.equal(next?.command, "nilo agents:hooks:sync --apply");
    const check = await integrationCheck();
    assert.deepEqual([check.status, check.code, check.command], ["WARN", "AGENT-HOOKS-DRIFT", "nilo agents:hooks:sync --apply"]);
    const cli = spawnSync(process.execPath, [join(import.meta.dirname, "..", "bin", "nilo.mjs"), "agents:hooks:sync", "--project", data.root, "--apply"], { encoding: "utf8" });
    assert.equal(cli.status, 0, cli.stderr);
    assert.deepEqual(await agentIntegrationStatus(data.root), { status: "current" });
    assert.equal((await integrationCheck()).status, "PASS");
  }
  assert.equal(await readFile(join(hooks, "claude-write-gate.mjs"), "utf8"), original);
});

/**
 * A1 (22.4.1): lo que Nilo escribe en la configuración de Claude Code y de Codex
 * se reconoce por su registro, no por coincidir con lo que escribiría hoy.
 * Hasta 22.4.0 un valor que Nilo había escrito con otra matriz, otra raíz u otro
 * env pasaba por del propietario: se guardaba, `session.replaced` decía true y
 * `--remove` lo «reponía».
 */
const localPath = (root) => join(root, ".claude", "settings.local.json");
const codexPath = (root) => join(root, ".codex", "config.toml");
const savedPath = (root) => join(root, ".Nilo", "runtime", "agents", "session-model-previous.json");
const readJsonFile = async (path) => JSON.parse(await readFile(path, "utf8"));
const readSaved = async (root) => (existsSync(savedPath(root)) ? readJsonFile(savedPath(root)) : null);

test("A1: un valor que Nilo escribió con otra matriz u otro env es de Nilo: no se guarda ni se repone", async (t) => {
  const data = await fixture("registro"); t.after(data.cleanup);
  const { syncAgentIntegration, removeAgentIntegration } = await import("#agents/hooks");
  // Lo que escribió una versión con otra matriz y otro env: el registro lo dice, y la configuración lo lleva.
  const local = await readJsonFile(localPath(data.root));
  const integration = await readJsonFile(record(data.root));
  const older = { model: "sonnet", effortLevel: "low", "env.CLAUDE_CODE_STOP_HOOK_BLOCK_CAP": "20" };
  integration.written.claude = { ...integration.written.claude, ...older };
  integration.written.codex["shell_environment_policy.set.NILO_PROVIDER"] = "\"codex-antiguo\"";
  await writeFile(record(data.root), JSON.stringify(integration), "utf8");
  await writeFile(localPath(data.root), JSON.stringify({ ...local, model: "sonnet", effortLevel: "low",
    env: { ...local.env, CLAUDE_CODE_STOP_HOOK_BLOCK_CAP: "20" } }), "utf8");
  const toml = await readFile(codexPath(data.root), "utf8");
  await writeFile(codexPath(data.root), toml.replace("NILO_PROVIDER = \"codex\"", "NILO_PROVIDER = \"codex-antiguo\""), "utf8");

  const applied = await syncAgentIntegration({ project: data.root, apply: true });
  assert.equal(applied.session.replaced, false, "el modelo que escribió Nilo no es un modelo propio");
  assert.equal(await readSaved(data.root), null, "nada del propietario que guardar");
  await removeAgentIntegration({ project: data.root, apply: true });
  const removed = await readJsonFile(localPath(data.root));
  assert.deepEqual([removed.model, removed.effortLevel, removed.env], [undefined, undefined, undefined], "--remove no repone lo que escribió Nilo");
  assert.equal(existsSync(codexPath(data.root)), false, "ni en Codex");
});

test("A1: mover la raíz del proyecto no convierte la memoria que escribió Nilo en la del propietario", async (t) => {
  const data = await fixture("origen"); t.after(data.cleanup);
  const { syncAgentIntegration, removeAgentIntegration } = await import("#agents/hooks");
  const { rename } = await import("node:fs/promises");
  const oldDirectory = join(data.root, ".Nilo", "memory");
  const legacyRecord = await readJsonFile(record(data.root));
  legacyRecord.written.claude.autoMemoryDirectory = oldDirectory;
  await writeFile(record(data.root), JSON.stringify(legacyRecord), "utf8");
  const legacySettings = await readJsonFile(localPath(data.root));
  await writeFile(localPath(data.root), JSON.stringify({ ...legacySettings, autoMemoryDirectory: oldDirectory }), "utf8");
  const moved = join(data.root, "..", "destino");
  await rename(data.root, moved);
  const root = await resolveProject(moved);
  const applied = await syncAgentIntegration({ project: root, apply: true });
  assert.equal(applied.memory.replaced, false);
  assert.equal((await readJsonFile(localPath(root))).autoMemoryDirectory, undefined);
  await removeAgentIntegration({ project: root, apply: true });
  assert.equal((await readJsonFile(localPath(root))).autoMemoryDirectory, undefined, "no repone la ruta de antes de mover");
});

test("A1: cada clave × (valor anterior de Nilo, valor propio, sin valor) × (apply, apply con otro valor, remove) conserva lo propio sin inventar", async (t) => {
  const data = await fixture("familia"); t.after(data.cleanup);
  const { syncAgentIntegration, removeAgentIntegration } = await import("#agents/hooks");
  const installed = { local: await readJsonFile(localPath(data.root)), codex: await readFile(codexPath(data.root), "utf8"),
    record: await readJsonFile(record(data.root)) };
  const today = installed.record.written;
  assert.deepEqual(Object.keys(today.claude).sort(), ["model", "effortLevel", "env.NILO_JSON_ERRORS", "env.NILO_AGENT", "env.CLAUDE_CODE_STOP_HOOK_BLOCK_CAP", "env.NILO_PROVIDER"].sort());
  assert.equal(Object.keys(today.codex).length, 2, "el registro lleva las claves escritas de Codex");
  const keys = [...Object.keys(today.claude).map((key) => ["claude", key]), ...Object.keys(today.codex).map((key) => ["codex", key])];
  const setClaude = (document, key, value) => {
    const next = structuredClone(document);
    const [target, name] = key.startsWith("env.") ? [next.env ??= {}, key.slice(4)] : [next, key];
    if (value === undefined) delete target[name]; else target[name] = value;
    return next;
  };
  const getClaude = (document, key) => (key.startsWith("env.") ? document.env?.[key.slice(4)] : document[key]);
  const codexLine = (text, key) => text.split("\n").find((entry) => entry.startsWith(`${key.slice(key.lastIndexOf(".") + 1)} = `));
  const setCodex = (text, key, value) => (value === undefined ? text.replace(`${codexLine(text, key)}\n`, "")
    : text.replace(codexLine(text, key), `${key.slice(key.lastIndexOf(".") + 1)} = ${value}`));
  const getCodex = (text, key) => codexLine(text, key)?.split(" = ")[1];
  for (const [provider, key] of keys) {
    const get = async () => (provider === "claude" ? getClaude(await readJsonFile(localPath(data.root)), key)
      : (existsSync(codexPath(data.root)) ? getCodex(await readFile(codexPath(data.root), "utf8"), key) : undefined));
    const other = provider === "claude" ? "valor-anterior" : "\"valor-anterior\"";
    const own = provider === "claude" ? "valor-propio" : "\"valor-propio\"";
    for (const state of ["nilo-anterior", "propio", "ausente"]) {
      const label = `${provider} ${key} ${state}`;
      // Parte de la instalación, con la clave en el estado del caso; «nilo-anterior» es lo que escribió otro valor de Nilo.
      const written = structuredClone(today);
      if (state === "nilo-anterior") written[provider][key] = other;
      const value = { "nilo-anterior": other, propio: own, ausente: undefined }[state];
      await writeFile(record(data.root), JSON.stringify({ ...installed.record, written }), "utf8");
      await writeFile(localPath(data.root), JSON.stringify(provider === "claude" ? setClaude(installed.local, key, value) : installed.local), "utf8");
      await writeFile(codexPath(data.root), provider === "codex" ? setCodex(installed.codex, key, value) : installed.codex, "utf8");
      await rm(savedPath(data.root), { force: true });
      for (let pass = 0; pass < 2; pass += 1) {
        await syncAgentIntegration({ project: data.root, apply: true });
        assert.equal(await get(), today[provider][key], `${label}: apply ${pass + 1} escribe el valor de hoy`);
        assert.equal((await readSaved(data.root))?.[provider]?.[key], state === "propio" ? own : undefined, `${label}: apply ${pass + 1} guarda sólo lo propio`);
        assert.deepEqual((await readJsonFile(record(data.root))).written, today, `${label}: el registro es lo que se escribió`);
      }
      await removeAgentIntegration({ project: data.root, apply: true });
      assert.equal(await get(), state === "propio" ? own : undefined, `${label}: remove devuelve lo propio y no inventa`);
      await syncAgentIntegration({ project: data.root, apply: true });
    }
  }
});

test("A1: la migración siembra el registro una vez con la regla de entonces, y repetirla lo deja igual", async (t) => {
  const data = await fixture("siembra"); t.after(data.cleanup);
  const { syncAgentIntegration, removeAgentIntegration } = await import("#agents/hooks");
  // Un registro anterior a 22.4.1 no dice qué escribió Nilo. El propietario cambió el modelo después.
  const { written: _written, ...legacy } = await readJsonFile(record(data.root));
  await writeFile(record(data.root), JSON.stringify({ ...legacy, version: "22.4.0" }), "utf8");
  await writeFile(localPath(data.root), JSON.stringify({ ...(await readJsonFile(localPath(data.root))), model: "sonnet" }), "utf8");
  const upgraded = await applyUpgrade({ project: data.root, apply: true });
  assert.equal(upgraded.applied, true);
  const seeded = (await readJsonFile(record(data.root))).written;
  assert.equal(seeded.claude.model, "opus", "el registro guarda lo que escribe ahora");
  assert.equal((await readSaved(data.root)).claude.model, "sonnet", "el modelo propio se guarda");
  assert.equal((await readSaved(data.root)).claude.effortLevel, undefined, "el esfuerzo que escribió Nilo no");
  await syncAgentIntegration({ project: data.root, apply: true });
  assert.deepEqual((await readJsonFile(record(data.root))).written, seeded);
  await removeAgentIntegration({ project: data.root, apply: true });
  const removed = await readJsonFile(localPath(data.root));
  assert.deepEqual([removed.model, removed.effortLevel], ["sonnet", undefined]);
});

test("A1: una clave propia de Codex se guarda al aplicar y --remove la devuelve", async (t) => {
  const data = await fixture("codex-propio"); t.after(data.cleanup);
  const { syncAgentIntegration, removeAgentIntegration } = await import("#agents/hooks");
  await removeAgentIntegration({ project: data.root, apply: true });
  const own = "[features]\ndefault_mode_request_user_input = false\n";
  await mkdir(join(data.root, ".codex"), { recursive: true });
  await writeFile(codexPath(data.root), own, "utf8");
  await syncAgentIntegration({ project: data.root, apply: true });
  assert.match(await readFile(codexPath(data.root), "utf8"), /default_mode_request_user_input = true/);
  await removeAgentIntegration({ project: data.root, apply: true });
  assert.equal(await readFile(codexPath(data.root), "utf8"), own);
});
