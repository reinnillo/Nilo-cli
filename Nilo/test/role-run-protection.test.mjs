import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { codexHookTrust, tomlTables } from "#agents/hook-trust";

// K1–K4 (22.8.0): la otra CLI trabaja la unit con las mismas garantías que un subagente.

async function codexHome(t, config) {
  const home = await mkdtemp(join(tmpdir(), "nilo-codex-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  if (config !== null) await writeFile(join(home, "config.toml"), config);
  return { CODEX_HOME: home };
}

const quote = (path) => `'${path}'`;

// K1: Nilo observa, sin escribir, si Codex correrá sus hooks en el proyecto.
test("K1: proyecto de confianza con los PreToolUse de Nilo aprobados es trusted; sin aprobar o sin confianza, untrusted con su remedio", async (t) => {
  const root = join(tmpdir(), "Mi Proyecto", "Ventas");
  const hooks = join(root, ".codex", "hooks.json");
  const project = (platform) => (platform === "win32" ? root.toLowerCase() : root);
  const config = (approved) => `model = "gpt-5"\n\n[projects.${quote(project(process.platform))}]\ntrust_level = "trusted"\n\n[hooks.state]\n\n`
    + `[hooks.state.${quote(`${hooks}:session_start:0:0`)}]\ntrusted_hash = "abc"\nenabled = true\n`
    + (approved ? `\n[hooks.state.${quote(`${hooks}:pre_tool_use:0:0`)}]\ntrusted_hash = "def"\nenabled = true\n` : "");
  const trusted = await codexHookTrust(root, { env: await codexHome(t, config(true)) });
  assert.deepEqual([trusted.hooks, trusted.project_trusted, trusted.hooks_approved], ["trusted", true, true]);
  const unapproved = await codexHookTrust(root, { env: await codexHome(t, config(false)) });
  assert.deepEqual([unapproved.hooks, unapproved.hooks_approved], ["untrusted", false]);
  assert.match(unapproved.remedy, /aprueba los hooks de Nilo en su \/hooks, una vez y por el propietario: Nilo no escribe esa confianza/);
  const stranger = await codexHookTrust(join(tmpdir(), "otro"), { env: await codexHome(t, config(true)) });
  assert.deepEqual([stranger.hooks, stranger.project_trusted], ["untrusted", false]);
  const missing = await codexHookTrust(root, { env: await codexHome(t, null) });
  assert.equal(missing.hooks, "unknown");
});

test("K1: en Windows la ruta se compara sin mayúsculas, con espacios, y un directorio padre de confianza cubre al proyecto", async (t) => {
  const root = "C:\\Users\\Ana\\Mi Proyecto\\Ventas";
  const config = `[projects.'c:\\users\\ana\\mi proyecto']\ntrust_level = "trusted"\n\n[hooks.state.'C:\\Users\\Ana\\Mi Proyecto\\Ventas\\.codex\\hooks.json:pre_tool_use:0:0']\ntrusted_hash = "x"\nenabled = true\n`;
  const trust = await codexHookTrust(root, { env: await codexHome(t, config), platform: "win32" });
  assert.equal(trust.hooks, "trusted");
  assert.deepEqual(tomlTables("[a.'b.c']\nk = 'v'\n")[1], { keys: ["a", "b.c"], values: { k: "v" } });
});
