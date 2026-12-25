import test from "node:test";
import assert from "node:assert/strict";
import { accountConnectCommand, agentLaunchCommand, launchAccountConnect, launchAgent } from "../desktop/agent-launch.mjs";
import { AGENT_PROVIDERS, FIRST_REQUEST } from "#install/agent-providers";

test("en Windows abre una consola propia en la carpeta, con el CLI del proveedor y la petición como argumentos", () => {
  for (const { id, command } of Object.values(AGENT_PROVIDERS).filter(({ kind }) => kind === "cli")) {
    const launch = agentLaunchCommand({ provider: id, project: "C:\\Mis proyectos\\Tienda & Co", platform: "win32", comSpec: "C:\\Windows\\cmd.exe" });
    assert.equal(launch.command, "C:\\Windows\\cmd.exe");
    assert.deepEqual(launch.args, ["/d", "/k", command, FIRST_REQUEST]);
    assert.equal(launch.options.cwd, "C:\\Mis proyectos\\Tienda & Co");
    assert.equal(launch.options.detached, true);
    assert.ok(!launch.args.some((arg) => arg.includes("Tienda")), "la carpeta no viaja en la línea de órdenes");
  }
});

test("en Linux usa la primera terminal conocida y una shell interactiva, para que nvm ponga el CLI en el PATH", () => {
  const available = (names) => (name) => names.includes(name);
  const gnome = agentLaunchCommand({ provider: "codex", project: "/home/ana/mi proyecto", platform: "linux", exists: available(["gnome-terminal", "x-terminal-emulator"]) });
  assert.equal(gnome.command, "gnome-terminal");
  assert.deepEqual(gnome.args, ["--", "bash", "-ic", 'codex "$1"; exec bash', "nilo", FIRST_REQUEST]);
  assert.equal(gnome.options.cwd, "/home/ana/mi proyecto");
  const fallback = agentLaunchCommand({ provider: "claude", project: "/p", platform: "linux", exists: available(["x-terminal-emulator"]) });
  assert.deepEqual([fallback.command, fallback.args[0]], ["x-terminal-emulator", "-e"]);
  assert.equal(agentLaunchCommand({ provider: "claude", project: "/p", platform: "linux", exists: () => false }), null);
  assert.equal(agentLaunchCommand({ provider: "claude", project: "/p", platform: "darwin" }), null);
});

test("conectar otra cuenta abre una terminal con la orden, y el nombre no puede llevar otra cosa (MC4, 1.7.3)", async () => {
  const windows = accountConnectCommand({ provider: "claude", name: "trabajo", project: "C:\\p", platform: "win32", comSpec: "cmd.exe" });
  assert.deepEqual(windows.args, ["/d", "/k", "nilo", "account:connect", "trabajo", "--provider", "claude"]);
  const linux = accountConnectCommand({ provider: "codex", name: "trabajo", project: "/p", platform: "linux", exists: (name) => name === "konsole" });
  assert.deepEqual(linux.args, ["-e", "bash", "-ic", 'nilo "$1" "$2" "$3" "$4"; exec bash', "nilo", "account:connect", "trabajo", "--provider", "codex"]);
  let spawned = false;
  for (const name of ["", undefined, "a b", "x&calc", "\"", "--folder", "default", "ñ", "a".repeat(41)]) {
    await assert.rejects(launchAccountConnect({ provider: "claude", name, project: "/p", spawnProcess: () => { spawned = true; } }), /nombre corto/);
  }
  assert.equal(spawned, false);
});

test("un proveedor desconocido o un proyecto sin preparar no abren nada", async () => {
  assert.throws(() => agentLaunchCommand({ provider: "otro", project: "/p", platform: "linux" }), { code: "NILO_AGENT_PROVIDER_UNKNOWN" });
  assert.throws(() => agentLaunchCommand({ provider: "claude", project: "", platform: "win32" }), /prepara/);
  let spawned = false;
  await assert.rejects(launchAgent({ provider: "claude", project: null, spawnProcess: () => { spawned = true; } }), /prepara/);
  assert.equal(spawned, false);
});

test("cada proveedor guía a la instalación oficial del mismo CLI que se comprueba", () => {
  for (const provider of Object.values(AGENT_PROVIDERS).filter(({ kind }) => kind === "cli")) {
    assert.match(provider.guide, /^https:\/\//);
    assert.doesNotMatch(provider.guide, /desktop|\/app\b/, `${provider.id} no debe llevar a una aplicación de escritorio`);
    assert.ok(provider.command && provider.sessionArgs.length);
  }
  // La app de Claude (1.3.0): su guía es su descarga oficial, y no se abre como un CLI en una consola.
  assert.equal(AGENT_PROVIDERS.claudeApp.guide, "https://claude.ai/download");
  assert.throws(() => agentLaunchCommand({ provider: "claudeApp", project: "C:\p", platform: "win32" }), { code: "NILO_AGENT_PROVIDER_KIND" });
});
