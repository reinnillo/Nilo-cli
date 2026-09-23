import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { applyInstallPlan, buildInstallPlan } from "#install/install";
import { resolveProject } from "#core/paths";
import { syncClaudeHooks } from "#agents/hooks";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

const CLI = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
const READ_ONLY = ["brief", "find", "guide", "next", "outline", "related", "where"];

async function fixture(name) {
  const parent = await mkdtemp(join(tmpdir(), "nilo-mcp-"));
  const created = join(parent, name);
  await mkdir(join(created, "src"), { recursive: true });
  await applyInstallPlan(await buildInstallPlan({ project: created, name: "Mcp" }));
  await writeFile(join(created, "src", "precios.mjs"), "export function calcularPrecioFinal(base) {\n  return base;\n}\n", "utf8");
  return { root: await resolveProject(created), cleanup: () => rm(parent, { recursive: true, force: true }) };
}

/** Un cliente MCP mínimo: un mensaje JSON por línea, respuestas por id. */
function client(root) {
  const child = spawn(process.execPath, [CLI, "mcp", "--project", root], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, NILO_AGENT: "" } });
  const waiting = new Map();
  const extra = [];
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    const resolve = waiting.get(message.id);
    if (resolve) { waiting.delete(message.id); resolve(message); } else extra.push(message);
  });
  let next = 1;
  return {
    request(method, params) {
      const id = next++;
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      return new Promise((resolve) => waiting.set(id, resolve));
    },
    notify(method, params) { child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`); },
    raw(line) { child.stdin.write(`${line}\n`); },
    extra,
    close() { child.stdin.end(); return new Promise((resolve) => child.on("close", resolve)); },
  };
}

test("el servidor MCP abre por stdio, lista sólo lecturas y responde find y next", async (t) => {
  const data = await fixture("stdio"); t.after(data.cleanup);
  await addAuthorizedWorkItem({ project: data.root, id: "UNIT-MCP", goal: "Unit visible por el servidor MCP",
    risk: "low", readSet: ["src/**"], writeSet: ["src/**"], acceptance: ["ok"], tests: ["node --version"] });
  const mcp = client(data.root);
  t.after(() => mcp.close());

  const init = await mcp.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "prueba", version: "1" } });
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.equal(init.result.serverInfo.name, "nilo");
  assert.deepEqual(init.result.capabilities, { tools: { listChanged: false } });
  mcp.notify("notifications/initialized");

  const { result: { tools } } = await mcp.request("tools/list", {});
  assert.deepEqual(tools.map((tool) => tool.name).sort(), READ_ONLY, "sólo lecturas: ni mutaciones, ni ejecución, ni aprobaciones");
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(tool.inputSchema.additionalProperties, false, `${tool.name} acepta argumentos no declarados`);
  }

  const find = await mcp.request("tools/call", { name: "find", arguments: { query: "precio final" } });
  assert.equal(find.result.isError, undefined);
  assert.equal(find.result.structuredContent.results[0].at, "src/precios.mjs:1");
  assert.equal(JSON.parse(find.result.content[0].text).results[0].at, "src/precios.mjs:1");

  const next = await mcp.request("tools/call", { name: "next", arguments: {} });
  assert.equal(next.result.structuredContent.active.unit_id, "UNIT-MCP");
  assert.equal(next.result.structuredContent.project, undefined, "compacto: sin ruta absoluta");

  const guide = await mcp.request("tools/call", { name: "guide", arguments: { topic: "certification" } });
  assert.match(guide.result.content[0].text, /^# Guía: auditar y certificar/);
  assert.equal(mcp.extra.length, 0, "una notificación no se responde");
});

test("una herramienta inexistente o de mutación no existe, y una entrada mal tipada se rechaza", async (t) => {
  const data = await fixture("rechazos"); t.after(data.cleanup);
  const mcp = client(data.root);
  t.after(() => mcp.close());
  await mcp.request("initialize", { protocolVersion: "1999-01-01" }).then((init) => assert.equal(init.result.protocolVersion, "2025-06-18"));
  for (const name of ["claim", "close", "execution:run", "quality:approve", "inventada"]) {
    const call = await mcp.request("tools/call", { name, arguments: {} });
    assert.equal(call.result.isError, true, `${name} no puede ejecutarse por MCP`);
    assert.match(call.result.content[0].text, /Herramienta desconocida/);
  }
  const mal = await mcp.request("tools/call", { name: "find", arguments: { query: "x", project: "/otro/proyecto" } });
  assert.equal(mal.result.isError, true);
  assert.match(mal.result.content[0].text, /argumento desconocido: project/, "el proyecto se fija al arrancar");
  const tipo = await mcp.request("tools/call", { name: "find", arguments: { query: "x", limit: "diez" } });
  assert.match(tipo.result.content[0].text, /limit debe ser un entero positivo/);
  const metodo = await mcp.request("resources/list", {});
  assert.equal(metodo.error.code, -32601);
  const ruta = await mcp.request("tools/call", { name: "outline", arguments: { path: "../fuera.mjs" } });
  assert.match(ruta.result.content[0].text, /INDEX-PATH-INVALID/);
});

test("el registro en .mcp.json es opt-in, con preview, y conserva lo que el propietario tenía", async (t) => {
  const data = await fixture("registro"); t.after(data.cleanup);
  const sin = await syncClaudeHooks({ project: data.root, apply: true });
  assert.equal(sin.mcp.registered, false);
  await assert.rejects(() => readFile(join(data.root, ".mcp.json"), "utf8"));

  await writeFile(join(data.root, ".mcp.json"), JSON.stringify({ mcpServers: { propio: { command: "propio-mcp", args: [] } }, otro: true }), "utf8");
  const preview = await syncClaudeHooks({ project: data.root, mcp: true });
  assert.equal(preview.status, "preview");
  assert.equal(preview.mcp.preserved_servers, 1);
  assert.equal(JSON.parse(await readFile(join(data.root, ".mcp.json"), "utf8")).mcpServers.nilo, undefined, "preview no escribe");

  await syncClaudeHooks({ project: data.root, mcp: true, apply: true });
  await syncClaudeHooks({ project: data.root, mcp: true, apply: true });
  const config = JSON.parse(await readFile(join(data.root, ".mcp.json"), "utf8"));
  assert.deepEqual(config.mcpServers.propio, { command: "propio-mcp", args: [] });
  assert.equal(config.otro, true);
  assert.deepEqual(config.mcpServers.nilo.args.slice(1), ["mcp", "--project", data.root]);
  assert.equal(Object.keys(config.mcpServers).length, 2, "un segundo registro no duplica");
});
