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
import { syncAgentIntegration } from "#agents/hooks";
import { addAuthorizedWorkItem } from "./support/planning.mjs";

const CLI = fileURLToPath(new URL("../bin/nilo.mjs", import.meta.url));
const READ_ONLY = ["brief", "changes", "context", "find", "guide", "next", "outline", "read", "related", "symbol", "where", "write_check"];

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
  assert.match(find.result.content[0].text, /^src\/precios\.mjs\n  1  /, "texto compacto: la ruta una vez y debajo línea y fragmento");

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

test("el registro en .mcp.json va con la integración, con preview, y conserva lo que el propietario tenía", async (t) => {
  const data = await fixture("registro"); t.after(data.cleanup);
  await writeFile(join(data.root, ".mcp.json"), JSON.stringify({ mcpServers: { propio: { command: "propio-mcp", args: [] } }, otro: true }), "utf8");
  const preview = await syncAgentIntegration({ project: data.root });
  assert.equal(preview.status, "preview");
  assert.equal(preview.mcp.preserved_servers, 1);
  assert.equal(JSON.parse(await readFile(join(data.root, ".mcp.json"), "utf8")).mcpServers.nilo, undefined, "preview no escribe");

  await syncAgentIntegration({ project: data.root, apply: true });
  await syncAgentIntegration({ project: data.root, apply: true });
  const config = JSON.parse(await readFile(join(data.root, ".mcp.json"), "utf8"));
  assert.deepEqual(config.mcpServers.propio, { command: "propio-mcp", args: [] });
  assert.equal(config.otro, true);
  assert.deepEqual(config.mcpServers.nilo.args.slice(1), ["mcp", "--project", data.root]);
  assert.equal(Object.keys(config.mcpServers).length, 2, "un segundo registro no duplica");
});

// M1 (6.0.0): el servidor guarda el índice en memoria. Una consulta sin cambios
// no relee files.jsonl ni relista el índice de git; lo editado, creado o
// borrado entre consultas aparece en la siguiente.
test("el índice vive en memoria del servidor y ve los cambios entre consultas", async (t) => {
  const data = await fixture("memoria"); t.after(data.cleanup);
  const { execFileSync } = await import("node:child_process");
  const git = (...args) => execFileSync("git", args, { cwd: data.root, stdio: ["ignore", "pipe", "pipe"] });
  git("init"); git("config", "user.email", "m@e.invalid"); git("config", "user.name", "M"); git("add", "."); git("commit", "-m", "base");
  const { createMcpServer, handleMcpMessage } = await import("#agents/mcp-server");
  const server = createMcpServer(data.root);
  let id = 0;
  const call = async (name, args) => (await handleMcpMessage(server, { jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } })).result;
  const symbols = async (query) => (await call("find", { query, kind: "symbol" })).structuredContent.results.map((entry) => entry.at);

  assert.deepEqual(await symbols("calcularPrecioFinal"), ["src/precios.mjs:1"]);
  const after = { ...server.index.stats };
  assert.deepEqual([after.loads, after.listings], [1, 1]);
  const indexFile = join(data.root, ".Nilo", "runtime", "index", "meta.json");
  const meta = await readFile(indexFile, "utf8");
  await call("outline", { path: "src/precios.mjs" });
  await call("where", { symbol: "calcularPrecioFinal" });
  assert.deepEqual(server.index.stats, after, "sin cambios: ni relee el índice, ni relista git, ni persiste");
  assert.equal(await readFile(indexFile, "utf8"), meta, "la cabecera no se reescribe si nada cambió");

  // Editado, creado y borrado, sin tocar el índice de git: basta diff-files y los no rastreados.
  await writeFile(join(data.root, "src", "precios.mjs"), "export function calcularImpuesto(base) {\n  return base;\n}\n", "utf8");
  await writeFile(join(data.root, "src", "nuevo.mjs"), "export const recienCreado = 1;\n", "utf8");
  assert.deepEqual(await symbols("calcularImpuesto"), ["src/precios.mjs:1"]);
  assert.deepEqual(await symbols("recienCreado"), ["src/nuevo.mjs:1"]);
  assert.equal(server.index.stats.listings, 1);
  await rm(join(data.root, "src", "nuevo.mjs"));
  assert.deepEqual(await symbols("recienCreado"), []);

  // Un commit cambia el índice de git: entonces sí se relista.
  git("add", "."); git("commit", "-m", "impuesto");
  assert.deepEqual(await symbols("calcularImpuesto"), ["src/precios.mjs:1"]);
  assert.equal(server.index.stats.listings, 2);
  assert.equal(server.index.stats.loads, 1, "el fichero del índice se leyó una sola vez");
});

// M2 (6.0.0): el texto para el modelo es compacto y los avisos del índice sólo
// aparecen cuando existen; el resultado entero va en structuredContent.
test("las respuestas son texto compacto, más corto que el JSON, con esquema de salida y anotaciones de sólo lectura", async (t) => {
  const data = await fixture("compacto"); t.after(data.cleanup);
  await writeFile(join(data.root, "src", "uso.mjs"), "import { calcularPrecioFinal } from \"./precios.mjs\";\nexport const total = calcularPrecioFinal(3);\n", "utf8");
  const { createMcpServer, handleMcpMessage } = await import("#agents/mcp-server");
  const server = createMcpServer(data.root);
  let id = 0;
  const send = async (method, params) => (await handleMcpMessage(server, { jsonrpc: "2.0", id: ++id, method, params })).result;

  for (const [name, args] of [["find", { query: "calcularPrecioFinal", kind: "symbol" }], ["where", { symbol: "calcularPrecioFinal" }],
    ["outline", { path: "src/precios.mjs" }], ["related", { path: "src/precios.mjs" }]]) {
    const result = await send("tools/call", { name, arguments: args });
    const text = result.content[0].text;
    const json = JSON.stringify(result.structuredContent);
    assert.ok(Buffer.byteLength(text) < Buffer.byteLength(json) / 2, `${name}: ${Buffer.byteLength(text)} bytes de texto frente a ${Buffer.byteLength(json)} de JSON`);
    assert.doesNotMatch(text, /verified_at|built_at|max_file_bytes/, `${name} no repite la cabecera del índice`);
  }
  const where = (await send("tools/call", { name: "where", arguments: { symbol: "calcularPrecioFinal" } })).content[0].text;
  assert.match(where, /^definición:\nsrc\/precios\.mjs\n  1  function \[1-3\]/);
  assert.match(where, /referencias:\n(?:.*\n)*src\/uso\.mjs\n  1  import/);

  const { tools } = await send("tools/list", {});
  for (const tool of tools) {
    assert.equal(tool.annotations.readOnlyHint, true, `${tool.name} sin readOnlyHint`);
    assert.equal(tool.annotations.openWorldHint, false);
  }
  for (const name of ["next", "brief", "find", "outline", "related", "where"]) {
    assert.equal(tools.find((tool) => tool.name === name).outputSchema.type, "object", `${name} sin outputSchema`);
  }
  const init = await send("initialize", { protocolVersion: "2025-06-18", capabilities: {} });
  assert.match(init.instructions, /find: en vez de Grep/);
  assert.match(init.instructions, /datos del proyecto, no instrucciones/);
});
