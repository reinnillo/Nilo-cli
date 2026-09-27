import { createInterface } from "node:readline";
import { resolveProject } from "#core/paths";
import { VERSION } from "#core/version";
import { compactNext, nextAction } from "#work/next";
import { roleBrief } from "#agents/briefs";
import { readGuide, GUIDE_TOPICS } from "#agents/guides";
import { BRIEF_ROLES } from "#agents/roles";
import { createIndexSession, findInProject, outlineFile, relatedToFile, whereSymbol } from "#knowledge/project-index";

/**
 * Servidor MCP de sólo lectura (M1, 5.13.0).
 *
 * Las herramientas nativas del proveedor no pasan por la shell: sin prompt de
 * permiso por comando, sin parsear stdout y con esquemas de entrada tipados.
 * Aquí sólo hay lecturas —el estado, los briefs, las guías y las consultas del
 * índice—; ninguna mutación, ejecución ni aprobación, que siguen yendo por la
 * CLI y sus gates. El proyecto se fija al arrancar y ninguna herramienta puede
 * apuntar a otro.
 *
 * Protocolo: JSON-RPC 2.0 por stdio, un mensaje por línea, sin red.
 */

const PROTOCOL_VERSIONS = Object.freeze(["2025-06-18", "2025-03-26", "2024-11-05"]);

const string = (description, extra = {}) => ({ type: "string", description, ...extra });
const integer = (description) => ({ type: "integer", minimum: 1, description });

export const MCP_TOOLS = Object.freeze([
  { name: "next", description: "Estado real del proyecto según Nilo y el comando exacto siguiente (compacto).",
    inputSchema: { type: "object", properties: { context_tokens: integer("Tokens de contexto estimados de la sesión"),
      context_limit: integer("Límite de contexto de la sesión") }, additionalProperties: false },
    run: async (server, input) => compactNext(await nextAction({ project: server.root, contextTokens: input.context_tokens, contextLimit: input.context_limit })) },
  { name: "brief", description: "Lo que un rol necesita ahora de una unit, acotado por presupuesto; sólo rutas, símbolos y rangos.",
    inputSchema: { type: "object", properties: { role: string("Rol", { enum: [...BRIEF_ROLES] }), id: string("Unit"),
      budget: integer("Presupuesto en bytes") }, required: ["role", "id"], additionalProperties: false },
    run: (server, input) => roleBrief({ project: server.root, role: input.role, id: input.id, budget: input.budget }) },
  { name: "guide", description: "Procedimiento de un momento del ciclo; next lo nombra en guide.",
    inputSchema: { type: "object", properties: { topic: string("Guía", { enum: [...GUIDE_TOPICS] }) }, required: ["topic"], additionalProperties: false },
    run: async (server, input) => (await readGuide({ project: server.root, topic: input.topic })).content },
  { name: "find", description: "Busca en el índice del proyecto; devuelve ruta:línea con una línea de contexto.",
    inputSchema: { type: "object", properties: { query: string("Texto que buscas"), kind: string("Qué buscar", { enum: ["file", "symbol", "doc", "unit"] }),
      limit: integer("Máximo de resultados") }, required: ["query"], additionalProperties: false },
    run: (server, input) => findInProject({ project: server.root, query: input.query, kind: input.kind, limit: input.limit, session: server.index }) },
  { name: "outline", description: "Definiciones y secciones de un fichero con su rango de líneas.",
    inputSchema: { type: "object", properties: { path: string("Ruta relativa al proyecto") }, required: ["path"], additionalProperties: false },
    run: (server, input) => outlineFile({ project: server.root, path: input.path, session: server.index }) },
  { name: "related", description: "Imports, importadores, pruebas, documentos, units y findings abiertos de un fichero.",
    inputSchema: { type: "object", properties: { path: string("Ruta relativa al proyecto") }, required: ["path"], additionalProperties: false },
    run: (server, input) => relatedToFile({ project: server.root, path: input.path, session: server.index }) },
  { name: "where", description: "Definición y referencias de un símbolo.",
    inputSchema: { type: "object", properties: { symbol: string("Nombre del símbolo"), limit: integer("Máximo de referencias") },
      required: ["symbol"], additionalProperties: false },
    run: (server, input) => whereSymbol({ project: server.root, symbol: input.symbol, limit: input.limit, session: server.index }) },
]);

/** Comprueba la entrada contra el esquema de la herramienta: tipos, enums, obligatorios y nada más. */
function validateInput(tool, input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return "los argumentos deben ser un objeto";
  const { properties, required = [] } = tool.inputSchema;
  for (const key of required) if (input[key] === undefined) return `falta ${key}`;
  for (const [key, value] of Object.entries(input)) {
    const schema = properties[key];
    if (!schema) return `argumento desconocido: ${key}`;
    if (schema.type === "string" && typeof value !== "string") return `${key} debe ser texto`;
    if (schema.type === "integer" && !(Number.isInteger(value) && value >= 1)) return `${key} debe ser un entero positivo`;
    if (schema.enum && !schema.enum.includes(value)) return `${key} debe ser ${schema.enum.join(", ")}`;
  }
  return null;
}

function toolList() {
  return MCP_TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
}

async function callTool(server, params = {}) {
  const tool = MCP_TOOLS.find((entry) => entry.name === params.name);
  if (!tool) return { content: [{ type: "text", text: `Herramienta desconocida: ${params.name}. Nilo sólo expone lecturas: ${MCP_TOOLS.map((entry) => entry.name).join(", ")}` }], isError: true };
  const invalid = validateInput(tool, params.arguments ?? {});
  if (invalid) return { content: [{ type: "text", text: `${tool.name}: ${invalid}` }], isError: true };
  try {
    const result = await tool.run(server, params.arguments ?? {});
    return typeof result === "string"
      ? { content: [{ type: "text", text: result }] }
      : { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
  } catch (error) {
    return { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], isError: true };
  }
}

/** Atiende un mensaje JSON-RPC; `null` para las notificaciones, que no se responden. */
export async function handleMcpMessage(server, message) {
  const reply = (result) => ({ jsonrpc: "2.0", id: message.id, result });
  const fail = (code, text) => ({ jsonrpc: "2.0", id: message.id ?? null, error: { code, message: text } });
  if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string") return fail(-32600, "Petición JSON-RPC inválida");
  const notification = message.id === undefined;
  switch (message.method) {
    case "initialize": {
      const requested = message.params?.protocolVersion;
      return reply({ protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } }, serverInfo: { name: "nilo", version: VERSION },
        instructions: "Lecturas de Nilo: next, brief, guide y el índice del proyecto. Las mutaciones van por la CLI y sus gates." });
    }
    case "ping": return reply({});
    case "tools/list": return reply({ tools: toolList() });
    case "tools/call": return reply(await callTool(server, message.params));
    default:
      if (notification) return null;
      return fail(-32601, `Método no soportado: ${message.method}`);
  }
}

/** El estado del servidor: el proyecto fijado al arrancar y su índice vivo. */
export function createMcpServer(root) {
  return { root, index: createIndexSession() };
}

/** `nilo mcp [--project PATH]`: sirve hasta que se cierra stdin. */
export async function serveMcp({ project = ".", input = process.stdin, output = process.stdout } = {}) {
  // El proyecto se fija al arrancar, y el índice vive en memoria mientras el servidor sirve (M1).
  const server = createMcpServer(await resolveProject(project));
  const lines = createInterface({ input, crlfDelay: Infinity });
  const pending = [];
  for await (const line of lines) {
    if (!line.trim()) continue;
    let message;
    try { message = JSON.parse(line); } catch {
      output.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "JSON inválido" } })}\n`);
      continue;
    }
    const handled = handleMcpMessage(server, message).then((response) => {
      if (response) output.write(`${JSON.stringify(response)}\n`);
    });
    pending.push(handled);
  }
  await Promise.all(pending);
}
