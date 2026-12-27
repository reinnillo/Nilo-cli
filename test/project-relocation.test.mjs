import test from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { agentIntegrationStatus, readAgentIntegration } from "#agents/hooks";
import { memoryEntries, writeMemory } from "#knowledge/memory";

const CLI = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
const run = promisify(execFile);

async function fixture(t) {
  const parent = await realpath(await mkdtemp(join(tmpdir(), "nilo-mudanza-")));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const from = join(parent, "vieja", "app");
  await mkdir(from, { recursive: true });
  const env = { ...process.env, NILO_HOME: join(parent, "nilo-home"), CLAUDE_CONFIG_DIR: join(parent, "claude"), NILO_AGENT: "", HOME: parent, USERPROFILE: parent };
  delete env.CLAUDE_PROJECT_DIR;
  await applyInstallPlan(await buildInstallPlan({ project: from, name: "App", scm: "none" }));
  await writeMemory({ project: from, name: "ruta-vieja", description: "Dónde está el arranque", body: `Se arranca con ${join(from, "bin", "app")}.` });
  await writeMemory({ project: from, name: "puerto", description: "El panel usa el puerto 4100", body: "Sí." });
  return { parent, from, to: join(parent, "nueva", "app"), env };
}
const nilo = (data, args, options = {}) => run(process.execPath, [CLI, ...args], { env: data.env, ...options });
const copy = async (data) => { await mkdir(join(data.parent, "nueva"), { recursive: true }); await cp(data.from, data.to, { recursive: true }); };
/** Todo lo que hay en una carpeta, con su contenido: para saber si alguien escribió en ella. */
async function contents(root) {
  const files = {};
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) if (entry.isFile()) files[join(entry.parentPath, entry.name)] = await readFile(join(entry.parentPath, entry.name), "utf8");
  return files;
}
async function connectedTo(root, from) {
  const text = await readFile(join(root, ".claude", "settings.local.json"), "utf8") + await readFile(join(root, ".codex", "hooks.json"), "utf8");
  const spelled = (path) => JSON.stringify(path).slice(1, -1);
  assert.ok(!text.includes(spelled(from)), "nada cita la carpeta de antes");
  assert.equal(JSON.parse(await readFile(join(root, ".claude", "settings.local.json"), "utf8")).autoMemoryDirectory, join(root, ".Nilo", "memory"));
  assert.equal((await agentIntegrationStatus(root)).status, "current");
}
const hookOf = async (root, event, file) => Object.values(JSON.parse(await readFile(join(root, ".claude", "settings.local.json"), "utf8")).hooks[event])
  .flatMap((entry) => entry.hooks).find((hook) => hook.args?.[0]?.endsWith(file));
function runHook(hook, input, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(hook.command, hook.args, { env });
    let out = ""; child.stdout.on("data", (chunk) => { out += chunk; }); child.on("error", reject); child.on("close", () => resolve(out));
    child.stdin.end(JSON.stringify(input));
  });
}

test("ME4: movido de carpeta, la primera orden reconecta el proyecto y conserva la memoria", async (t) => {
  const data = await fixture(t);
  await mkdir(join(data.parent, "nueva"), { recursive: true });
  await rename(data.from, data.to);
  const { stdout, stderr } = await nilo(data, ["memory:search", "puerto panel", "--project", data.to]);
  assert.equal(JSON.parse(stdout).results[0].name, "puerto");
  assert.match(stderr, /estaba en .*vieja.*rehízo sus conexiones/s);
  await connectedTo(data.to, data.from);
  const entries = Object.fromEntries((await memoryEntries(data.to)).map((entry) => [entry.name, entry]));
  assert.deepEqual(entries["ruta-vieja"].stale.sources, [join(data.from, "bin", "app")]);
  assert.equal(entries.puerto.stale, null);
  assert.match(await readFile(join(data.to, ".Nilo", "memory", "ruta-vieja.md"), "utf8"), /Se arranca con/, "se marca, no se borra");
  // `next`, por donde llega una sesión sin hooks, pide abrirla de nuevo; la que abre ya con ellos lo cierra.
  assert.match(JSON.parse((await nilo(data, ["next", "--project", data.to])).stdout).moved, /cierre y la abra de nuevo/);
  const opened = JSON.parse(await runHook(await hookOf(data.to, "SessionStart", "claude-session-hook.mjs"), { hook_event_name: "SessionStart", session_id: "nueva", source: "startup", cwd: data.to }, { ...data.env, CLAUDE_PROJECT_DIR: data.to }));
  assert.match(opened.hookSpecificOutput.additionalContext, /estaba en .*vieja/);
  assert.doesNotMatch(opened.hookSpecificOutput.additionalContext, /la abra de nuevo/);
  assert.equal((await readAgentIntegration(data.to)).moved, undefined);
  assert.equal((await nilo(data, ["memory:list", "--project", data.to])).stderr, "", "una vez");
});

test("ME4: una copia con la original viva se reconecta desde su sesión y no escribe nada en la original", async (t) => {
  const data = await fixture(t);
  await copy(data);
  const before = await contents(data.from);
  // Claude abre la copia con los ajustes que trae: sus hooks son los de la original.
  const start = await hookOf(data.to, "SessionStart", "claude-session-hook.mjs");
  assert.ok(start.args[0].startsWith(data.from));
  const env = { ...data.env, CLAUDE_PROJECT_DIR: data.to };
  const opened = JSON.parse(await runHook(start, { hook_event_name: "SessionStart", session_id: "copia", source: "startup", cwd: data.to }, env)).hookSpecificOutput.additionalContext;
  assert.match(opened, /la abra de nuevo.*dos memorias/s);
  assert.match(opened, /Memoria del proyecto \(datos/, "la que cargó Claude era la de la original: la de aquí llega por el hook");
  await connectedTo(data.to, data.from);
  // Lo que esa sesión siga lanzando con los hooks de la original también es de la copia.
  const again = JSON.parse(await runHook(start, { hook_event_name: "SessionStart", session_id: "copia", source: "resume", cwd: data.to }, env)).hookSpecificOutput.additionalContext;
  assert.match(again, /la abra de nuevo/, "sigue siendo la sesión de antes");
  const gate = { command: start.command, args: [join(data.from, ".Nilo", "hooks", "claude-write-gate.mjs")] };
  const denied = await runHook(gate, { tool_name: "Edit", session_id: "copia", cwd: data.to, tool_input: { file_path: join(data.to, ".Nilo", "work", "x.json"), old_string: "a", new_string: "b" } }, env);
  assert.match(denied, /deny/, "el gate juzga la copia como suya");
  assert.deepEqual(await contents(data.from), before, "la original queda igual");
  assert.equal((await agentIntegrationStatus(data.from)).status, "current");
});

test("ME4: al llegar de otro equipo se reconecta aunque la ruta sea la misma, y quedan por comprobar las rutas que aquí no existen", async (t) => {
  const data = await fixture(t);
  await writeMemory({ project: data.from, name: "proxy", description: "El proxy", body: "Su configuración está en /etc/nilo-que-no-existe/sitio.conf, y /api/v1 es una ruta del panel." });
  await writeMemory({ project: data.from, name: "propia", description: "El arranque de aquí", body: `Está en ${join(data.from, "no-existe")}.` });
  const path = join(data.from, ".Nilo", "runtime", "agents", "integration.json");
  const record = JSON.parse(await readFile(path, "utf8"));
  assert.equal(record.root, data.from);
  assert.ok(record.machine.name);
  await writeFile(path, JSON.stringify({ ...record, machine: { name: "servidor-viejo", id: "servidor-viejo-abc123" } }));
  const { stderr } = await nilo(data, ["memory:list", "--project", data.from]);
  assert.match(stderr, /viene de otro equipo \(servidor-viejo.*account:list.*\/hooks/s);
  const stale = (await memoryEntries(data.from)).filter((entry) => entry.stale);
  assert.deepEqual(stale.map((entry) => [entry.name, entry.stale.sources]), [["proxy", ["/etc/nilo-que-no-existe/sitio.conf"]]]);
  assert.notEqual((await readAgentIntegration(data.from)).machine.name, "servidor-viejo");
});

test("ME4: un registro de antes de 1.8.2 dice de dónde venía por sus hooks; otro camino a la misma carpeta no es una mudanza", async (t) => {
  const data = await fixture(t);
  const path = (root) => join(root, ".Nilo", "runtime", "agents", "integration.json");
  const { root: _root, machine: _machine, ...old } = JSON.parse(await readFile(path(data.from), "utf8"));
  await writeFile(path(data.from), JSON.stringify(old));
  await nilo(data, ["memory:list", "--project", data.from]);
  assert.equal((await readAgentIntegration(data.from)).root, undefined, "en su sitio no se toca nada");
  await copy(data);
  await nilo(data, ["memory:list", "--project", data.to]);
  await connectedTo(data.to, data.from);
  const link = join(data.parent, "enlace");
  await symlink(data.to, link, "junction");
  const { mtimeMs } = await stat(path(data.to));
  assert.equal((await nilo(data, ["memory:show", "puerto", "--project", link])).stderr, "");
  assert.equal((await stat(path(data.to))).mtimeMs, mtimeMs);
});
