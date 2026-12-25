import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { applyUpgrade } from "#install/migrations";
import { exists } from "#core/paths";
import { proyecto } from "./support/code-cycle.mjs";

/**
 * Migración a 17.0.0: una sola memoria (M4). El índice del proyecto y su
 * servidor MCP se retiran: upgrade quita el hook que refrescaba el índice y el
 * índice derivado (sin archivar: no guardan nada que el código no tenga), y la
 * integración saca el servidor `nilo` de `.mcp.json` y conserva lo ajeno.
 */

const INDICE = Object.freeze([".Nilo/runtime/index/meta.json", ".Nilo/runtime/index/records/src.json", ".Nilo/hooks/claude-index-hook.mjs"]);

test("upgrade retira el hook del índice, el índice derivado y el servidor MCP de Nilo, y conserva los servidores del propietario", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "nilo-release-17-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  process.env.NILO_HOME = join(parent, "home");
  const root = await proyecto(parent, "proyecto");
  for (const path of INDICE) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), "{}\n", "utf8");
  }
  await writeFile(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { nilo: { command: "node", args: ["nilo", "mcp"] }, otro: { command: "otro" } } }), "utf8");

  const preview = await applyUpgrade({ project: root });
  for (const path of INDICE) assert.equal(preview.actions.find((entry) => entry.path === path)?.action, "delete", path);
  assert.ok(await exists(join(root, INDICE[0])), "la preview no borra");

  await applyUpgrade({ project: root, apply: true });
  for (const path of INDICE) assert.equal(await exists(join(root, path)), false, `${path} se retira`);
  assert.equal(await exists(join(root, ".Nilo", "runtime", "legacy-17")), false, "lo derivado no se archiva");
  assert.deepEqual(JSON.parse(await readFile(join(root, ".mcp.json"), "utf8")), { mcpServers: { otro: { command: "otro" } } });
  const local = JSON.parse(await readFile(join(root, ".claude", "settings.local.json"), "utf8"));
  assert.ok(!JSON.stringify(local).includes("claude-index-hook"));
  assert.notEqual(local.autoMemoryDirectory, join(root, ".Nilo", "memory"), "la integración actual entrega el índice sin la carga nativa duplicada");

  // Un segundo upgrade no tiene nada que retirar.
  const again = await applyUpgrade({ project: root });
  assert.ok(!again.actions.some((entry) => entry.action === "delete"));
});
